/**
 * The shared test harness: one named check at a time, honest exit codes, and a
 * hard refusal to run against the real DSH_HOME.
 *
 * `test(name, body)` records a pass or a failure and never throws, so a suite
 * reports every check it can instead of stopping at the first red one;
 * `report()` turns the tally into the process exit code. Zero dependencies —
 * `node:assert/strict` is the whole assertion library.
 *
 * The temporary-DSH_HOME guard is deliberately fatal: `test/run.mjs` always
 * injects one, so a suite invoked directly as `node test/x.test.mjs` must not
 * silently write the developer's real `~/.dsh/dsh-ops/`.
 *
 * @module dsh-ops/test/harness
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tryResolveWorker } from '../../lib/execution/runtime.js'
import { pinnedBashExecutable } from '../../lib/shells/pinned.js'
import { fixtureOwnerSid } from './fixture-owner.mjs'
import { isInside } from './test-roots.mjs'

/** The repository root, resolved from this file (`test/lib/`). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The shipped package name: bundle row ids and profile bundle lists use it verbatim. */
export const PACKAGE_NAME = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).name

// Compilers/packers need parallel-load headroom, still below CI's 300s suite watchdog.
export const CPU_PROCESS_TIMEOUT_MS = 120_000

const home = process.env.DSH_HOME ?? ''
const resolvedHome = home === '' ? '' : path.resolve(home)
// The runner declares the dedicated root it created for this suite; a suite started
// by hand falls back to the platform temp directory, as before.
const runnerRoot = process.env.DSH_OPS_TEST_ROOT ?? ''
const allowedRoot = runnerRoot === '' ? tmpdir() : runnerRoot
if (resolvedHome === '' || !isInside(allowedRoot, resolvedHome) || isInside(PACKAGE_ROOT, resolvedHome)
  || (runnerRoot !== '' && isInside(PACKAGE_ROOT, runnerRoot))) {
  console.error(
    'dsh-ops test: refusing to run with DSH_HOME outside the dedicated test root (or the temporary '
    + `directory) or inside the checkout (${home === '' ? 'unset' : home}). A fixture root inside the `
    + "checkout resolves packages from the checkout's own node_modules and inherits its ACL; the "
    + "suite would answer a different question depending on the caller's TEMP. Run the suites through "
    + '`node test/run.mjs`, which creates a throwaway DSH_HOME per file outside the checkout.',
  )
  process.exit(2)
}

/** The throwaway DSH home this suite may write into. */
export const TEST_HOME = canonical(path.resolve(home))

/**
 * Canonicalize a fixture path.
 *
 * A fixture must hand the code under test a path that names the directory
 * without any symlink hop the platform forced on us: on macOS `os.tmpdir()` is
 * under `/var`, which is a symlink to `/private/var`, so a raw fixture path and
 * a path the same code resolved itself (through `fs.realpath` or
 * `require.resolve`) never compare equal — and a workspace root reached through
 * that hop is refused as a junction. Every temporary directory below
 * {@link TEST_HOME} is canonical for the same reason.
 *
 * A path that cannot be resolved (it does not exist) is returned unchanged: the
 * caller's own assertion is the place that has to notice.
 * @param {string} file - the path to canonicalize.
 * @returns {string} the canonical path, or the input when it cannot be resolved.
 */
export function canonical(file) {
  try {
    return realpathSync.native(file)
  } catch {
    return file
  }
}

let failures = 0
let skips = 0
const names = []
/** Whether the check currently running recorded a skip through {@link skipCheck}. */
let skippedInBody = false

/**
 * Run one named check.
 * @param {string} name - the check name.
 * @param {() => unknown | Promise<unknown>} body - the check.
 * @returns {Promise<void>} resolves after the check has been recorded.
 */
export async function test(name, body) {
  names.push(name)
  skippedInBody = false
  try {
    await body()
    // A body that only skipped did not pass: skipCheck already printed why.
    if (!skippedInBody) console.log(`  ok   ${name}`)
  } catch (error) {
    failures += 1
    console.error(`  FAIL ${name}\n       ${String(error?.stack ?? error).split('\n').join('\n       ')}`)
  }
}

/** The assertion library, re-exported so suites import one module. */
export { assert }

/**
 * Create a directory under the runner's temporary home that is removed when the
 * body resolves.
 * @param {string} prefix - directory-name infix, for readable leftovers.
 * @param {(dir: string) => unknown | Promise<unknown>} body - the work.
 * @returns {Promise<unknown>} whatever the body returned.
 */
let fixtureOwner
export function ownWindowsFixture(directory) {
  if (process.platform !== 'win32') return
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  if (!fixtureOwner) {
    const probe = spawnSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' })
    fixtureOwner = fixtureOwnerSid(probe)
    if (!fixtureOwner) throw new Error(`Cannot identify fixture owner: ${probe.stderr}`)
  }
  // Elevated hosted runners default to Administrators as owner. Change only the
  // directory this test created; never repair a user's workspace to make a test pass.
  const result = spawnSync(path.join(system32, 'icacls.exe'), [directory, '/setowner', `*${fixtureOwner}`], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`Cannot set fixture owner: ${result.stdout}${result.stderr}`)
}
export async function withTempDir(prefix, body) {
  const dir = canonical(mkdtempSync(path.join(TEST_HOME, `${prefix}-`)))
  ownWindowsFixture(dir)
  try {
    return await body(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Create a directory that outlives the body, for a scenario the suite asserts
 * about after the fact.
 * @param {...string} segments - path segments below the temporary home.
 * @returns {string} the created directory.
 */
export function scenarioDir(...segments) {
  const dir = path.join(TEST_HOME, ...segments)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** The real timers, captured before any suite swaps the globals out. */
const REAL_TIMERS = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }

/**
 * Wait for real time to pass, using the captured real timer.
 * @param {number} ms - milliseconds to wait.
 * @returns {Promise<void>} resolves after the delay.
 */
export const wait = (ms) => new Promise((resolve) => REAL_TIMERS.setTimeout(resolve, ms))

/**
 * Wait until a condition holds, or fail after a deadline.
 * @param {() => boolean | Promise<boolean>} condition - the predicate.
 * @param {object} [options] - wait inputs.
 * @param {number} [options.timeoutMs] - how long to keep asking.
 * @param {number} [options.intervalMs] - how long to wait between asks.
 * @param {string} [options.what] - what was being waited for, for the error.
 * @returns {Promise<void>} resolves once the condition holds.
 */
export async function waitFor(condition, { timeoutMs = 30_000, intervalMs = 50, what = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await wait(intervalMs)
  }
}

/** Let every queued microtask and macrotask settle. */
export const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Prove that a forbidden state does not appear during a bounded window.
 *
 * A sleep followed by one assertion only samples the state once: work that lands
 * after the sleep reads as "never happened". This polls until the deadline and
 * fails the moment the state appears, so the window is continuous observation
 * instead of a single blind spot.
 * @param {() => boolean | Promise<boolean>} condition - the forbidden state.
 * @param {object} [options] - observation inputs.
 * @param {number} [options.timeoutMs] - how long to keep proving its absence.
 * @param {number} [options.intervalMs] - how long to wait between proofs.
 * @param {string} [options.what] - what must stay absent, for the error.
 * @returns {Promise<void>} resolves once the window elapsed without the state.
 */
export async function waitAbsent(condition, { timeoutMs = 800, intervalMs = 20, what = 'forbidden state' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) throw new Error(`${what} appeared within ${timeoutMs} ms; it must not happen at all`)
    if (Date.now() >= deadline) return
    await wait(intervalMs)
  }
}

/**
 * The exit code `test/run.mjs` reads as "this suite skipped itself on purpose".
 *
 * A skip is explicitly NOT a pass: the runner counts it apart from the suites
 * that ran and prints it in the summary line, and `DSH_OPS_REQUIRE_RUNTIME=1`
 * turns it into a failure both in the suite and in the runner, so an
 * environment that lacks what a suite needs can never look like a green gate.
 */
export const SUITE_SKIPPED_EXIT = 77

/**
 * Skip the whole suite, visibly, before any check has run.
 *
 * The caller decides when a suite cannot answer here — `test/lib/boundary.mjs`
 * uses it when no native worker is built, and POSIX-only suites use it on
 * Windows — and the reason travels to the summary, so "nothing ran" is never
 * mistaken for "everything passed".
 * @param {string} label - the suite label used in the summary line.
 * @param {string} reason - why this suite cannot run in this environment.
 * @param {string} [code] - a short reason code the release gate matches against
 *   its per-platform allowlist; an unclassified skip outside that allowlist is a
 *   gate failure.
 * @returns {never} does not return.
 */
export function skipSuite(label, reason, code = 'unclassified') {
  // A skip after a red check must not launder it: the runner counts exit 77 as
  // "skipped", which would hide the failure that already happened.
  if (failures > 0) {
    console.error(`dsh-ops ${label}: skip requested after ${failures} failed check(s); reporting failure instead (${reason})`)
    process.exit(1)
  }
  if (names.length > 0) {
    console.error(`dsh-ops ${label}: WARNING skipping after ${names.length} check(s) already ran; the suite is counted as skipped, not passed (${reason})`)
  }
  // The bracketed code is the machine-readable half: the runner forwards it to
  // the release gate, which allows a skip only for a matching (suite, code) pair.
  console.log(`\ndsh-ops ${label}: skipped (${reason}) [code: ${code}]`)
  process.exit(SUITE_SKIPPED_EXIT)
}

/**
 * Resolve the native PTC worker at suite load, or skip the whole suite visibly.
 *
 * A checkout without a built worker cannot exercise the suites that mount the
 * PTC, discovery or resident file components; running them would report every
 * check as a failure and blur "this machine has no runtime" with a regression.
 * `DSH_OPS_REQUIRE_RUNTIME=1` rethrows instead, so an integration gate that
 * claims the runtime exists still fails.
 * @param {string} label - the suite label used in the summary.
 * @returns {string} the resolved worker executable.
 */
export function workerOrSkip(label) {
  const attempt = tryResolveWorker()
  if (attempt.ok) return attempt.file
  if (process.env.DSH_OPS_REQUIRE_RUNTIME === '1') throw new Error(attempt.reason)
  skipSuite(label, attempt.reason.split('\n')[0], 'runtime')
}

/**
 * Resolve the pinned Windows Bash payload at suite load, or skip the suite.
 *
 * The legacy MSYS suites cannot answer without the pinned payload. On a host
 * that has no payload this is an environment fact, not a regression, so the
 * suite skips (the same policy as {@link workerOrSkip}); requiring the runtime
 * turns it back into a failure.
 * @param {string} label - the suite label used in the summary.
 * @returns {string} the pinned Bash executable.
 */
export function bashOrSkip(label) {
  try {
    return pinnedBashExecutable({ file: process.env.DSH_OPS_TEST_BASH })
  } catch (error) {
    if (process.env.DSH_OPS_REQUIRE_RUNTIME === '1') throw error
    skipSuite(label, String(error?.message ?? error).split('\n')[0], 'runtime')
  }
}

/**
 * Record one check this host cannot exercise, without pretending it passed.
 *
 * A suite that lacks an optional tool prints why and moves on; the tally keeps
 * that apart from both a pass and a failure, and {@link report} prints it. Under
 * `DSH_OPS_REQUIRE_RUNTIME=1` the same policy as a whole-suite skip applies: an
 * unexercised check is a failure, because the caller has declared the runtime
 * required and a green gate must not hide the gap.
 *
 * A check written for one platform is different from a missing runtime: on
 * another platform it can never run, whatever is installed. Passing the
 * platforms it is written for keeps it a visible skip there, while the same
 * check still fails under `DSH_OPS_REQUIRE_RUNTIME=1` on a platform it was
 * supposed to exercise.
 * @param {string} name - the check name.
 * @param {string} reason - why it cannot run here.
 * @param {readonly string[]} [platforms] - the platforms this check is written
 *   for; omitted means every platform, which keeps the strict behaviour.
 * @returns {void}
 */
export function skipCheck(name, reason, platforms) {
  skippedInBody = true
  const inapplicable = platforms !== undefined && !platforms.includes(process.platform)
  if (process.env.DSH_OPS_REQUIRE_RUNTIME === '1' && !inapplicable) {
    failures += 1
    console.error(`  FAIL ${name}\n       skipped (${reason}) while DSH_OPS_REQUIRE_RUNTIME=1`)
    return
  }
  skips += 1
  console.log(`  skip ${name} (${reason})`)
}

/**
 * Print the tally and set the exit code, matching what `test/run.mjs` reads back
 * from the child process.
 *
 * The backstop is deliberate: a suite whose checks all pass can still fail to
 * terminate (a leaked interval, a live child process), and a hung suite must
 * become a bounded failure rather than a stalled gate.
 * @param {string} label - the suite label used in the summary line.
 * @returns {void}
 */
export function report(label) {
  const skipNote = skips === 0 ? '' : `, ${skips} check(s) skipped`
  // A suite where every check skipped executed nothing: saying "all passed"
  // would turn the skip tally back into a green claim.
  const allSkipped = names.length > 0 && failures === 0 && skips === names.length
  console.log(
    allSkipped
      ? `\ndsh-ops ${label}: 0 of ${names.length} checks executed (${skips} skipped)`
      : failures === 0
        ? `\ndsh-ops ${label}: all ${names.length} checks passed${skipNote}`
        : `\ndsh-ops ${label}: ${failures} of ${names.length} check(s) failed${skipNote}`,
  )
  process.exitCode = failures === 0 ? 0 : 1
  process.once('beforeExit', () => process.exit(failures === 0 ? 0 : 1))
  REAL_TIMERS.setTimeout(() => {
    console.error(`dsh-ops ${label}: did not terminate after report(); forcing exit (leaked handle?)`)
    process.exit(1)
  }, 5_000).unref?.()
}

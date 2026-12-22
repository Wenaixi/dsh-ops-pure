/**
 * The freshness record of `lib/`: which `src/` files the last build consumed,
 * and their exact bytes.
 *
 * Tests import `lib/`, the compiled output, while the build is only wired to
 * `pretest`. Running one suite directly (`node test/run.mjs <filter>`, which
 * AGENTS.md documents) would then quietly exercise a stale build after an edit
 * to `src/` and could report green for code that is no longer there. The stamp
 * turns that silent case into a refusal: the build writes it, the runner
 * verifies it, and a mismatch says to rebuild.
 *
 * @module dsh-ops/build/lib/stamp
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Where the build leaves its record, below `lib/`. */
export const BUILD_STAMP = '.build-stamp.json'
/** The explicit opt-out, for testing an existing `lib/` on purpose. */
export const SKIP_STAMP_ENV = 'DSH_OPS_SKIP_BUILD_STAMP'
/** The stamp format this reader understands. */
const STAMP_VERSION = 1

/**
 * Every file below a directory, as `/`-separated relative paths in sorted order.
 * Kept local so the stamp has no dependency that reads the checkout at import
 * time: it is loaded by both the build and the test runner.
 * @param {string} root - the directory.
 * @returns {string[]} the relative paths.
 */
function treeFiles(root) {
  /** @type {string[]} */
  const files = []
  /**
   * Walk one directory.
   * @param {string} current - the directory to walk.
   * @returns {void}
   */
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (entry.isFile()) files.push(path.relative(root, file).split(path.sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

/**
 * Hash every file below `src/`.
 * @param {string} root - the package checkout.
 * @returns {Record<string, string>} source-relative path to lowercase hex sha256.
 */
export function sourceDigest(root) {
  const source = path.join(root, 'src')
  /** @type {Record<string, string>} */
  const files = {}
  for (const name of treeFiles(source)) {
    files[name] = createHash('sha256').update(fs.readFileSync(path.join(source, name))).digest('hex')
  }
  return files
}

/**
 * Record the current `src/` tree as the input of this build.
 * @param {string} root - the package checkout.
 * @returns {{ version: number, files: Record<string, string> }} the written stamp.
 */
export function writeBuildStamp(root) {
  const stamp = { version: STAMP_VERSION, files: sourceDigest(root) }
  const target = path.join(root, 'lib', BUILD_STAMP)
  // Written beside the target and renamed over it: the runner may verify while
  // another suite rebuilds, and a reader must never see half a document.
  const temporary = `${target}.${process.pid}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(stamp, null, 2) + '\n')
  fs.renameSync(temporary, target)
  return stamp
}

/**
 * Refuse a `lib/` that is not the build of the current `src/`.
 *
 * Throws with a one-line cause plus the remedy; a missing or malformed stamp is
 * treated like a mismatch, because an unverifiable build is not a fresh one.
 * @param {string} root - the package checkout.
 * @param {object} [options] - check inputs.
 * @param {boolean} [options.skip] - bypass the check (defaults to the env opt-out).
 * @returns {{ skipped: boolean, files?: number }} the verdict.
 */
export function verifyBuildStamp(root, { skip = process.env[SKIP_STAMP_ENV] === '1' } = {}) {
  if (skip) return { skipped: true }
  /**
   * Report one reason and stop.
   * @param {string} reason - what is wrong.
   * @returns {never} never returns.
   */
  const fail = (reason) => {
    throw new Error(`lib/ is not a build of the current src/: ${reason}. Run npm run build first`
      + ` (or set ${SKIP_STAMP_ENV}=1 to test an existing lib/ on purpose).`)
  }
  let stamp
  try { stamp = JSON.parse(fs.readFileSync(path.join(root, 'lib', BUILD_STAMP), 'utf8')) }
  catch { fail(`no readable ${BUILD_STAMP} under lib/`) }
  if (!stamp || stamp.version !== STAMP_VERSION || typeof stamp.files !== 'object' || stamp.files === null) fail(`${BUILD_STAMP} has an unknown shape`)
  const current = sourceDigest(root)
  const names = [...new Set([...Object.keys(current), ...Object.keys(stamp.files)])].sort()
  for (const name of names) {
    if (current[name] === undefined) fail(`src/${name} was removed since the last build`)
    if (stamp.files[name] === undefined) fail(`src/${name} is newer than the last build`)
    if (current[name] !== stamp.files[name]) fail(`src/${name} changed since the last build`)
  }
  return { skipped: false, files: names.length }
}

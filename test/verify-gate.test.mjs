/** Exercise the gate CLI verdict with deterministic subprocess exits, not a release/security run. */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { assert, test, report, withTempDir, PACKAGE_ROOT } from './lib/harness.mjs'
import { REGISTERED_EXCLUDED_SUITES } from '../scripts/lib/registered-exclusions.mjs'

await test('--keep-going includes artifact subprocess failures in its exit code and JSON verdict', async () => {
  await withTempDir('verify-gate', root => {
    const preload = path.join(root, 'steps.cjs')
    const count = fs.readdirSync(path.join(PACKAGE_ROOT, 'test')).filter(name => name.endsWith('.test.mjs')).length
    // Only step subprocesses are replaced. The CLI, summary parsing, artifact discovery,
    // failure collection and final process.exit are real. No suite or sandbox is simulated as safe.
    fs.writeFileSync(preload, `
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  const joined = args.join(' ');
  let output = '', code = 0;
  if (joined === 'run validate:manifest') output = 'validate-manifest: all 89 checks passed';
  if (joined === 'test/run.mjs') {
    output = process.env.GATE_SKIP_REASON
      ? 'dsh-ops test: ${count - 1} suite(s) passed, 1 skipped\\n--- tui-host.test.mjs skipped: ' + process.env.GATE_SKIP_REASON
      : 'dsh-ops test: ${count} suite(s) passed';
    if (options.env.DSH_OPS_SUITE_TIMEOUT_MS !== '300000') code = 31;
  }
  if (args[0] === 'pack') fs.writeFileSync(path.join(args[args.indexOf('--pack-destination') + 1], 'fixture.tgz'), 'orchestration fixture');
  if (process.env.GATE_ARTIFACT_FAILURE === 'unpack' && args[0] === '-xzf') code = 23;
  if (process.env.GATE_ARTIFACT_FAILURE === 'closure' && args.includes('--root')) code = 29;
  return spawn(process.execPath, ['-e', 'console.log(' + JSON.stringify(output) + '); process.exitCode = ' + code],
    { ...options, shell: false });
};
require('node:module').syncBuiltinESMExports();
`)
    const loader = path.join(root, 'pinned-fixture.mjs')
    const pinnedUrl = pathToFileURL(path.join(PACKAGE_ROOT, 'lib/shells/pinned.js')).href
    // This is an orchestration test, not a payload verifier. Isolate the in-process
    // fixture-acquisition seam as well as subprocess steps; never borrow a host Bash.
    fs.writeFileSync(loader, `
export async function load(url, context, next) {
  if (url === ${JSON.stringify(pinnedUrl)}) return { format: 'module', shortCircuit: true,
    source: 'export function pinnedBashExecutable(options = {}) { return options.file ?? "fixture-bash.exe" }' };
  return next(url, context);
}
`)
    const runGate = (failure, extraArgs = [], extraEnv = {}, expectedStatus) => {
      const child = spawnSync(process.execPath, ['--experimental-loader', pathToFileURL(loader).href,
        '--import', pathToFileURL(preload).href,
        path.join(PACKAGE_ROOT, 'scripts/verify-gate.mjs'), '--skip-install', '--keep-going', '--json', ...extraArgs], {
        cwd: PACKAGE_ROOT, encoding: 'utf8', timeout: 30000,
        env: { ...process.env, DSH_OPS_TEST_BASH: '', DSH_OPS_SUITE_TIMEOUT_MS: undefined, GATE_ARTIFACT_FAILURE: failure, ...extraEnv },
      })
      assert.equal(child.error, undefined, String(child.error))
      assert.equal(child.status, expectedStatus ?? (failure === 'none' ? 0 : 1), child.stdout + child.stderr)
      const match = /\n(\{\n  "host":[\s\S]*?\n\})\n/.exec(child.stdout)
      assert.ok(match, child.stdout + child.stderr)
      return { child, result: JSON.parse(match[1]) }
    }
    const musl = runGate('none', ['--worker-target', 'x86_64-unknown-linux-musl']).result.steps.map(step => step.title)
    assert.ok(musl.indexOf('build and stage the x86_64-unknown-linux-musl worker') > musl.indexOf('build and stage the native worker'),
      'the cross worker is staged over the host worker')
    assert.ok(musl.indexOf('build and stage the x86_64-unknown-linux-musl worker') < musl.indexOf('full suite verification'),
      'the suites run against the cross worker, not before it')
    for (const failure of ['none', 'unpack', 'closure']) {
      const { child, result } = runGate(failure)
      assert.equal(result.steps.some(step => /--target/.test(step.command)), false, 'no cross worker unless --worker-target is given')
      assert.equal(result.steps.filter(step => /run build$/.test(step.command)).length, 1)
      assert.equal(result.steps.filter(step => /run validate:manifest$/.test(step.command)).length, 1)
      assert.equal(result.steps.find(step => step.title === 'full suite verification').command, 'node test/run.mjs')
      const title = failure === 'unpack' ? 'unpack the release artifact' : 'packed runtime closure'
      assert.equal(result.steps.at(-1).title, 'packed runtime closure', 'keep-going must complete the final step')
      if (failure === 'none') {
        assert.deepEqual(result.failures, [])
        assert.match(child.stdout, /gate green/)
      } else {
        assert.ok(result.failures.includes(`${title}: exited ${failure === 'unpack' ? 23 : 29}`), JSON.stringify(result))
        assert.doesNotMatch(child.stdout, /gate green/)
      }
    }
    // The allowlist is a (suite, reason) pair: the same allowed suite skipping for an
    // unlisted reason is a failure even though the runner and every step exited 0.
    const wrongReason = runGate('none', [], { GATE_SKIP_REASON: 'platform' }, 1).result
    assert.ok(wrongReason.failures.some(line => /tui-host \(platform\)/.test(line)), JSON.stringify(wrongReason))
    const rightReason = runGate('none', [], { GATE_SKIP_REASON: 'external' }).result
    assert.deepEqual(rightReason.suitesSkipped, [{ name: 'tui-host', reason: 'external' }])
    assert.deepEqual(rightReason.failures, [])
    assert.deepEqual(rightReason.excludedSuites, [...REGISTERED_EXCLUDED_SUITES], 'the gate and the default runner share one registered exclusion list')
  })
})

await test('the default runner follows the registered exclusions without hiding real failures', () => {
  assert.deepEqual([...REGISTERED_EXCLUDED_SUITES], ['alpha3-tools-compat', 'alpha3-publication-compat'])
  assert.equal(Object.isFrozen(REGISTERED_EXCLUDED_SUITES), true, 'the shared exclusion list is immutable')
  const run = (args, overrides = {}) => {
    const env = { ...process.env }
    delete env.DSH_OPS_EXCLUDE_SUITES
    delete env.DSH_OPS_REQUIRE_RUNTIME
    return spawnSync(process.execPath, ['test/run.mjs', ...args], {
      cwd: PACKAGE_ROOT, encoding: 'utf8', timeout: 120000, env: { ...env, ...overrides },
    })
  }
  const defaultAlpha3 = run(['alpha3'])
  assert.equal(defaultAlpha3.error, undefined, String(defaultAlpha3.error))
  assert.equal(defaultAlpha3.status, 1, defaultAlpha3.stdout + defaultAlpha3.stderr)
  assert.match(defaultAlpha3.stdout, /alpha3-tools-compat\.test\.mjs skipped: registered-exclusion/)
  assert.match(defaultAlpha3.stdout, /alpha3-publication-compat\.test\.mjs skipped: registered-exclusion/)
  assert.doesNotMatch(defaultAlpha3.stdout, /^=== alpha3-/m, 'registered exclusions are never executed by default')
  assert.match(defaultAlpha3.stderr, /no suites matched after registered exclusions/)
  const explicitAlpha3 = run(['alpha3'], { DSH_OPS_EXCLUDE_SUITES: 'alpha3-tools-compat,alpha3-publication-compat' })
  assert.equal(explicitAlpha3.status, 1, explicitAlpha3.stdout + explicitAlpha3.stderr)
  assert.match(explicitAlpha3.stdout, /alpha3-tools-compat\.test\.mjs skipped: registered-exclusion/)
  assert.match(explicitAlpha3.stdout, /alpha3-publication-compat\.test\.mjs skipped: registered-exclusion/)
  assert.doesNotMatch(explicitAlpha3.stdout, /^=== alpha3-/m, 'the explicit gate list has the same result as the default')
  const normal = run(['preset-enabled-gate'])
  assert.equal(normal.error, undefined, String(normal.error))
  assert.equal(normal.status, 0, normal.stdout + normal.stderr)
  assert.match(normal.stdout, /^=== preset-enabled-gate\.test\.mjs \(/m, 'a normal suite still executes by default')
  assert.doesNotMatch(normal.stdout, /registered-exclusion/, 'the exclusion note only names excluded suites')
  // The release gate allows the external-checkout suites to skip only for (suite, external).
  // Assert the code the suites really declare: a synthetic reason in a unit test cannot
  // notice an unclassified skip in the suite files themselves.
  const externalSkips = run(['tui-host', 'tui-native'], {
    DSH_OPS_TUI_ROOT: '', DSH_OPS_TUI_WORKER: '', DSH_OPS_REQUIRE_TUI: '', DSH_OPS_REQUIRE_NATIVE_TUI: '',
  })
  assert.equal(externalSkips.error, undefined, String(externalSkips.error))
  assert.equal(externalSkips.status, 0, externalSkips.stdout + externalSkips.stderr)
  assert.match(externalSkips.stdout, /tui-host\.test\.mjs skipped: external/,
    'tui-host must declare the external reason code the release gate allows')
  assert.match(externalSkips.stdout, /tui-native\.test\.mjs skipped: external/,
    'tui-native must declare the external reason code the release gate allows')
  const auditTools = run(['alpha3-tools-compat'], { DSH_OPS_EXCLUDE_SUITES: '' })
  assert.match(auditTools.stdout, /^=== alpha3-tools-compat\.test\.mjs \(/m, 'an explicit empty list audits the registered suites')
  assert.equal(auditTools.status, 0, auditTools.stdout + auditTools.stderr)
  const auditFailure = run(['alpha3-publication-compat'], { DSH_OPS_EXCLUDE_SUITES: '' })
  assert.equal(auditFailure.status, 1, auditFailure.stdout + auditFailure.stderr)
  assert.match(auditFailure.stdout, /^=== alpha3-publication-compat\.test\.mjs \(/m, 'the audit switch really executes the excluded suite')
  assert.match(auditFailure.stderr, /exited 1/, 'a real failure still propagates through the default runner')
})

report('verify-gate')

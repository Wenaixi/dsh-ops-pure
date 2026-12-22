/**
 * The harness's three outcomes: pass, fail, and the honest skip.
 *
 * `skipSuite` used to exit 77 unconditionally, so a suite that had already
 * recorded a failing check was reported as skipped and the failure disappeared
 * from the gate. `skipCheck` records one check this host cannot exercise; under
 * `DSH_OPS_REQUIRE_RUNTIME=1` it counts as a failure instead. Both behaviours
 * are observed through child processes, because each one ends or reports the
 * process rather than returning a value.
 *
 * @module dsh-ops/test/harness-protocol
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { assert, report, test, PACKAGE_ROOT } from './lib/harness.mjs'

const harness = pathToFileURL(path.join(PACKAGE_ROOT, 'test', 'lib', 'harness.mjs')).href

/**
 * Run one fixture suite that imports this harness.
 * @param {string} source - the fixture's module source.
 * @param {object} [env] - extra environment for the child.
 * @returns {{status: number|null, stdout: string, stderr: string}} the process facts.
 */
function runFixture(source, env = {}) {
  // 外层门禁可能带着 DSH_OPS_REQUIRE_RUNTIME=1；夹具默认必须是宽松环境，
  // 否则“正常跳过”的断言会在全量运行时变成失败。显式 env 仍可覆盖。
  const { DSH_OPS_REQUIRE_RUNTIME: _outerStrict, ...inherited } = process.env
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', source], {
    encoding: 'utf8',
    env: { ...inherited, ...env },
    timeout: 60_000,
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

await test('skipSuite after a failed check exits 1 instead of laundering it as a skip', () => {
  const result = runFixture(`
import { test, skipSuite } from ${JSON.stringify(harness)}
await test('a check that fails', () => { throw new Error('intentional fixture failure') })
skipSuite('fixture', 'no runtime here')
`)
  assert.equal(result.status, 1, `expected a failure exit, got ${result.status}: ${result.stdout}${result.stderr}`)
  assert.match(result.stderr, /skip requested after 1 failed check\(s\); reporting failure instead/)
})

await test('skipSuite after only passing checks still exits 77 and warns that checks already ran', () => {
  const result = runFixture(`
import { test, skipSuite } from ${JSON.stringify(harness)}
await test('a check that passes', () => {})
skipSuite('fixture', 'no runtime here')
`)
  assert.equal(result.status, 77, `expected the skip exit, got ${result.status}: ${result.stdout}${result.stderr}`)
  assert.match(result.stderr, /WARNING skipping after 1 check\(s\) already ran/)
})

await test('skipCheck is counted apart from a pass, and is a failure under DSH_OPS_REQUIRE_RUNTIME=1', () => {
  const source = `
import { test, skipCheck, report } from ${JSON.stringify(harness)}
await test('one skipped check', () => { skipCheck('ACL restore', 'setfacl is not installed') })
report('fixture')
`
  const lenient = runFixture(source)
  assert.equal(lenient.status, 0, lenient.stdout + lenient.stderr)
  assert.match(lenient.stdout, /skip ACL restore \(setfacl is not installed\)/)
  assert.doesNotMatch(lenient.stdout, /ok   one skipped check/, 'a skipped check must not also print ok')
  assert.match(lenient.stdout, /0 of 1 checks executed \(1 skipped\)/,
    'the summary must say nothing was executed instead of reporting an untouched pass')
  const strict = runFixture(source, { DSH_OPS_REQUIRE_RUNTIME: '1' })
  assert.equal(strict.status, 1, `expected a failure exit, got ${strict.status}: ${strict.stdout}${strict.stderr}`)
  assert.match(strict.stderr, /FAIL ACL restore/)
  assert.match(strict.stderr, /while DSH_OPS_REQUIRE_RUNTIME=1/)
})

await test('a suite that passed and skipped keeps the pass line and the honest skip tally', () => {
  const result = runFixture(`
import { test, skipCheck, report } from ${JSON.stringify(harness)}
await test('a check that passes', () => {})
await test('a check that skips', () => { skipCheck('optional tool', 'not installed here') })
report('fixture')
`)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /ok   a check that passes/)
  assert.doesNotMatch(result.stdout, /ok   a check that skips/)
  assert.match(result.stdout, /all 2 checks passed, 1 check\(s\) skipped/)
})

await test('a check written for another platform stays a skip under DSH_OPS_REQUIRE_RUNTIME=1', () => {
  const foreign = process.platform === 'win32' ? 'linux' : 'win32'
  const fixture = platforms => `
import { test, skipCheck, report } from ${JSON.stringify(harness)}
await test('platform check', () => { skipCheck('MSYS fixture', 'needs one platform', ${JSON.stringify(platforms)}) })
report('fixture')
`
  // Inapplicable here: visible as a skip, never as a pass, and strict mode
  // does not pretend the runtime is missing.
  const foreignRun = runFixture(fixture([foreign]), { DSH_OPS_REQUIRE_RUNTIME: '1' })
  assert.equal(foreignRun.status, 0, foreignRun.stdout + foreignRun.stderr)
  assert.match(foreignRun.stdout, /skip MSYS fixture \(needs one platform\)/)
  assert.match(foreignRun.stdout, /0 of 1 checks executed \(1 skipped\)/)
  // Applicable here: the strict contract is unchanged.
  const applicableRun = runFixture(fixture([process.platform]), { DSH_OPS_REQUIRE_RUNTIME: '1' })
  assert.equal(applicableRun.status, 1, `expected a failure exit, got ${applicableRun.status}: ${applicableRun.stdout}${applicableRun.stderr}`)
  assert.match(applicableRun.stderr, /FAIL MSYS fixture/)
})

report('harness-protocol')

/** The ruleset helper never guesses which repository it administers. */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { assert, test, report, PACKAGE_ROOT } from './lib/harness.mjs'

await test('apply-ruleset refuses to run without an explicit GH_REPO', () => {
  const env = { ...process.env }
  delete env.GH_REPO
  const result = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'scripts/apply-ruleset.mjs')], { encoding: 'utf8', env })
  assert.notEqual(result.status, 0, 'the script must fail rather than administer a guessed repository')
  assert.match(result.stderr, /GH_REPO is required/u)
  assert.match(result.stderr, /Wenaixi\/dsh-ops-pure/u)
})

report('apply-ruleset')

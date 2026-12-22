/**
 * The store sweep after a successful provision: a superseded version is
 * removed only when its own receipt names the installed pin.
 *
 * The store outlives one command, so a directory an operator or an older
 * provisioner put there must survive; `bash-runtime remove` applies the same
 * ownership rule. The receipt is the only ownership evidence.
 */
import fs from 'node:fs'
import path from 'node:path'
import { assert, report, test, withTempDir } from './lib/harness.mjs'
import { SHELL_RECEIPT_FILE, SHELL_RECEIPT_VERSION, sweepSupersededShellVersions } from '../lib/cli/provision-shells.js'

/** One version directory, with an optional receipt document. */
function seedVersion(store, name, receipt) {
  const directory = path.join(store, name)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'payload.txt'), name)
  if (receipt !== undefined) fs.writeFileSync(path.join(directory, SHELL_RECEIPT_FILE), JSON.stringify(receipt))
  return directory
}

await test('only a superseded version whose receipt names the installed pin is removed', async () => {
  await withTempDir('provision-sweep', (home) => {
    const store = path.join(home, 'dsh-ops', 'shells', 'bash')
    const pin = { name: 'bash', version: '2.0' }
    const current = seedVersion(store, '2.0', { schemaVersion: SHELL_RECEIPT_VERSION, name: 'bash', version: '2.0' })
    const superseded = seedVersion(store, '1.0', { schemaVersion: SHELL_RECEIPT_VERSION, name: 'bash', version: '1.0' })
    const unmarked = seedVersion(store, 'operator-copy', undefined)
    fs.writeFileSync(path.join(unmarked, 'notes.txt'), 'operator data')
    const foreign = seedVersion(store, '3.0', { schemaVersion: SHELL_RECEIPT_VERSION, name: 'pwsh', version: '3.0' })
    const oldSchema = seedVersion(store, '0.5', { schemaVersion: SHELL_RECEIPT_VERSION + 1, name: 'bash', version: '0.5' })
    const broken = path.join(store, 'broken')
    fs.mkdirSync(broken)
    fs.writeFileSync(path.join(broken, SHELL_RECEIPT_FILE), '{not json')
    const staging = seedVersion(store, '1.0.stage-abc', { schemaVersion: SHELL_RECEIPT_VERSION, name: 'bash', version: '1.0.stage-abc' })

    const result = sweepSupersededShellVersions({ pin, store, log: () => {} })
    assert.deepEqual(result.removed, [superseded])
    assert.deepEqual(result.kept.sort(), [foreign, unmarked, oldSchema, broken].sort())
    assert.equal(fs.existsSync(superseded), false)
    for (const directory of [current, unmarked, foreign, oldSchema, broken, staging]) {
      assert.equal(fs.existsSync(directory), true, 'kept: ' + directory)
    }
    assert.equal(fs.readFileSync(path.join(unmarked, 'notes.txt'), 'utf8'), 'operator data')
  })
})

report('provision-sweep')

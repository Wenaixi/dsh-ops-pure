/**
 * One DSH_HOME rule for every module: the home is paths.dshHome(), which trims
 * the variable and falls back to ~/.dsh for an unset, empty or blank value.
 *
 * Several modules used to resolve it themselves as `DSH_HOME ?? homedir()/.dsh`,
 * so an empty string or blanks split the state: paths.ts resolved ~/.dsh while
 * the others resolved the process cwd (an empty relative path). This suite pins
 * every reader to one answer for all four spellings.
 */
import os from 'node:os'
import path from 'node:path'
import { dshHome } from '../lib/paths.js'
import { niubashPreparedRoot } from '../lib/niubash/runtime.js'
import { NIUBASH_MANIFEST_SHA256 } from '../lib/cli/niubash-payload.js'
import { bashIpcInventory, bashIpcRoot } from '../lib/bash-ipc.js'
import { preparationSpawnSpec } from '../lib/workspace-preparation.js'
import { profileLayer } from '../lib/adapter/dsh/host.js'
import { assert, report, test } from './lib/harness.mjs'

const CASES = [
  ['unset', undefined],
  ['empty', ''],
  ['blank', '   '],
  ['set', path.join(os.tmpdir(), 'dsh-home-resolution-test')],
]

await test('every DSH_HOME reader agrees with paths.dshHome, including empty and blank values', () => {
  const saved = process.env.DSH_HOME
  try {
    for (const [label, value] of CASES) {
      if (value === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = value
      const home = dshHome(process.env)
      // The prepared Niubash root is the home plus its fixed suffix.
      assert.equal(niubashPreparedRoot(process.env), path.resolve(home, 'dsh-ops/shells/niubash-prepared', NIUBASH_MANIFEST_SHA256), label)
      // The Bash IPC inventory names its root from the same home.
      assert.equal(bashIpcInventory().root, bashIpcRoot(home), label)
      // Workspace preparation writes its ACL backups under the same home.
      const spec = preparationSpawnSpec(home)
      assert.equal(spec.args[spec.args.indexOf('-BackupDir') + 1], path.join(home, 'dsh-ops/acl-backups'), label)
      // The profile layer is <home>/profiles.
      assert.equal(profileLayer(), path.join(home, 'profiles'), label)
    }
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

report('dsh-home-resolution')

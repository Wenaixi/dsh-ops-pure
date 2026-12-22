/**
 * The legacy unseal never follows a link out of the tree it was given: the ACL
 * pass and the attribute pass must see the same no-follow tree.
 *
 * icacls' own recursion descends through junctions into their targets (its /L
 * covers symbolic links, not mount points), so the fixture is a junction whose
 * target carries a deny ACE: unsealing the payload must leave that ACE alone
 * while still unsealing a real payload file. Windows-only: the deny ACE is an
 * icacls concept.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { assert, report, skipCheck, test, withTempDir } from './lib/harness.mjs'
import { unsealDirectorySync } from '../lib/niubash/seal.js'

/** The deny mask the legacy seal wrote: no write, append, delete or delete-child. */
const DENY = '*S-1-1-0:(WD,AD,DE,DC)'
const icacls = (target, ...args) => spawnSync('icacls.exe', [target, ...args], { encoding: 'utf8' })
const listing = (target) => icacls(target).stdout

await test('unsealing a tree with a junction leaves the junction target untouched', async () => {
  if (process.platform !== 'win32') {
    skipCheck('junction unseal', 'icacls deny ACLs are Windows-only', ['win32'])
    return
  }
  await withTempDir('unseal-junction', (root) => {
    const payload = path.join(root, 'payload'), outside = path.join(root, 'outside')
    fs.mkdirSync(path.join(payload, 'sub'), { recursive: true })
    fs.mkdirSync(outside)
    const sealed = path.join(payload, 'sealed.txt')
    fs.writeFileSync(sealed, 'sealed')
    const target = path.join(outside, 'target.txt')
    fs.writeFileSync(target, 'outside')
    fs.symlinkSync(outside, path.join(payload, 'sub', 'link'), 'junction')
    try {
      for (const file of [sealed, target]) {
        const result = icacls(file, '/deny', DENY)
        assert.equal(result.status, 0, result.stderr)
      }
      const before = listing(target)
      assert.match(before, /DENY/u, 'the fixture really carries a deny ACE: ' + before)
      unsealDirectorySync(payload)
      assert.equal(listing(sealed).includes('DENY'), false, 'a real payload file is still unsealed')
      assert.equal(listing(target), before, 'the junction target keeps its ACL')
    } finally {
      for (const file of [sealed, target]) if (fs.existsSync(file)) icacls(file, '/remove:d', '*S-1-1-0')
    }
  })
})

report('unseal-links')

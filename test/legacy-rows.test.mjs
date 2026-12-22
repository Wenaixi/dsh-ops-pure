/**
 * The retired-row guard must recognise the shipped merged row by its real name.
 *
 * `mergedBundle()` decides whether a saved override for a pre-merge component
 * row stays inert. It used to match a hard-coded `dsh-ops` line, which the
 * renamed merged row no longer contains, so the protection silently never
 * applied. These checks pin the matcher to the manifest identity and prove a
 * quoted or plain YAML scalar both work.
 */
import { readFileSync } from 'node:fs'
import { mergedBundle, mergedRowIn } from '../lib/settings/legacy.js'
import { packageIdentity } from '../lib/package-manifest.js'
import { assert, test, report } from './lib/harness.mjs'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
const { name } = packageIdentity()

await test('the merged row is recognised from the manifest name, quoted or not', () => {
  assert.equal(mergedRowIn(patch, name), true, 'the shipped bundle inserts the merged row')
  assert.equal(mergedRowIn(`- insert:\n    - id: '${name}'\n      name: '${name}'\n`, name), true, 'single-quoted scalars')
  assert.equal(mergedRowIn(`- insert:\n    - id: "${name}"\n      name: "${name}"\n`, name), true, 'double-quoted scalars')
  assert.equal(mergedRowIn(`- insert:\n    - id: ${name}\n      name: ${name}\n`, name), true, 'plain scalars')
  assert.equal(mergedRowIn(patch, `${name}-legacy`), false, 'a different id is never this package')
  assert.equal(mergedRowIn('- insert:\n    - id: dsh-ops\n      name: dsh-ops\n', name), false, 'the pre-rename row is not the merged row')
})

await test('a dotted name is matched literally, not as a wildcard', () => {
  assert.equal(mergedRowIn("- id: 'pkg.name'\n  name: 'pkg.name'", 'pkg.name'), true)
  assert.equal(mergedRowIn("- id: 'pkgXname'\n  name: 'pkgXname'", 'pkg.name'), false, 'the dot must not match any character')
})

await test('mergedBundle reads the shipped bundle on a fresh module instance', async () => {
  // The module-level cache is per instance; a query string forces a new one.
  const fresh = await import(`../lib/settings/legacy.js?fresh=${Date.now()}`)
  assert.equal(fresh.mergedBundle(), true)
})
report('legacy-rows')

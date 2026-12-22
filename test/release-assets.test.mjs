/** Release byte guard: strict checksums, dist self-check and immutable Release assets. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assert, test, report, withTempDir } from './lib/harness.mjs'
import { parseChecksums, verifyDist, verifyReleaseAssets } from '../scripts/publish-release-guard.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function distWith(root, files) {
  const dist = path.join(root, 'dist')
  fs.mkdirSync(dist, { recursive: true })
  const lines = []
  for (const [name, content] of Object.entries(files)) {
    writeFile(path.join(dist, name), content)
    lines.push(`${digest(content)}  ${name}`)
  }
  fs.writeFileSync(path.join(dist, 'SHA256SUMS'), `${lines.join('\n')}\n`)
  return dist
}

await test('rejects malformed, duplicate, empty or non-digest checksum manifests', async () => {
  for (const text of [
    '',
    '\n',
    'not a checksum\n',
    `${'A'.repeat(64)}  a.tgz\n`,
    `${'a'.repeat(63)}  a.tgz\n`,
    `${'a'.repeat(64)} *a.tgz\n`,
    `${'a'.repeat(64)}  ../a.tgz\n`,
    `${'a'.repeat(64)}  a.tgz\n${'b'.repeat(64)}  a.tgz\n`,
  ]) {
    assert.throws(() => parseChecksums(text), /SHA256SUMS/u, `must reject ${JSON.stringify(text)}`)
  }
  const manifest = parseChecksums(`${'a'.repeat(64)}  a.tgz\n`)
  assert.equal(manifest.get('a.tgz'), 'a'.repeat(64))
})

await test('dist self-check rejects missing, extra or mismatched artifacts and accepts a complete manifest', async () => {
  await withTempDir('release-dist-guard', async root => {
    const dist = distWith(root, { 'a-1.0.0.tgz': 'A bytes', 'b-1.0.0.tgz': 'B bytes' })
    assert.equal(verifyDist(dist).size, 2)

    fs.writeFileSync(path.join(dist, 'b-1.0.0.tgz'), 'TAMPERED')
    assert.throws(() => verifyDist(dist), /b-1\.0\.0\.tgz.*hash|differs/u)
    fs.writeFileSync(path.join(dist, 'b-1.0.0.tgz'), 'B bytes')

    fs.writeFileSync(path.join(dist, 'unlisted-1.0.0.tgz'), 'C bytes')
    assert.throws(() => verifyDist(dist), /unlisted-1\.0\.0\.tgz/u)
    fs.rmSync(path.join(dist, 'unlisted-1.0.0.tgz'))

    fs.rmSync(path.join(dist, 'a-1.0.0.tgz'))
    assert.throws(() => verifyDist(dist), /a-1\.0\.0\.tgz/u)
  })
})

await test('existing Release assets must match this dist and only missing assets are returned', async () => {
  await withTempDir('release-existing-guard', async root => {
    const dist = distWith(root, { 'a-1.0.0.tgz': 'A bytes', 'b-1.0.0.tgz': 'B bytes' })
    const existing = path.join(root, 'existing')
    fs.mkdirSync(existing)
    writeFile(path.join(existing, 'a-1.0.0.tgz'), 'A bytes')
    fs.copyFileSync(path.join(dist, 'SHA256SUMS'), path.join(existing, 'SHA256SUMS'))
    assert.deepEqual(verifyReleaseAssets(dist, existing), ['b-1.0.0.tgz'])

    writeFile(path.join(existing, 'b-1.0.0.tgz'), 'B bytes')
    assert.deepEqual(verifyReleaseAssets(dist, existing), [])

    fs.writeFileSync(path.join(existing, 'a-1.0.0.tgz'), 'OLD bytes')
    assert.throws(() => verifyReleaseAssets(dist, existing), /a-1\.0\.0\.tgz/u)
    writeFile(path.join(existing, 'a-1.0.0.tgz'), 'A bytes')

    writeFile(path.join(existing, 'old-0.9.0.tgz'), 'OLD bytes')
    assert.throws(() => verifyReleaseAssets(dist, existing), /old-0\.9\.0\.tgz/u)
    fs.rmSync(path.join(existing, 'old-0.9.0.tgz'))

    fs.appendFileSync(path.join(existing, 'SHA256SUMS'), `${'0'.repeat(64)}  stale.tgz\n`)
    assert.throws(() => verifyReleaseAssets(dist, existing), /SHA256SUMS/u)
  })
})

report('release-assets')

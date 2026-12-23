import fs from 'node:fs'
import path from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { assert, test, report, withTempDir } from './lib/harness.mjs'
import { tar, UNIX_WORKERS, fixUnixWorkerModes, checkUnixWorkerModes } from '../scripts/lib/build/tar-modes.js'
import { packDirectory, writeReleaseRecords } from '../scripts/lib/build/pack.js'
import { bundledNpmCli, sha256File } from '../scripts/lib/build/util.js'
import { stepCheck, flatTarball } from '../scripts/lib/build/check.js'
import { copyFixtureModules, stageFixtureNiubash } from './lib/niubash-distribution-fixture.mjs'
import { NIUBASH_PACKAGE_PATH } from '../lib/cli/niubash-payload.js'
import { pathToFileURL } from 'node:url'

await test('npm CLI resolver finds the bundled npm under the Node distribution lib tree', () => withTempDir('npm-resolver', root => {
  const node = path.join(root, 'bin', 'node')
  const unix = path.join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const adjacent = path.join(root, 'bin', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const lifecycle = path.join(root, 'custom', 'npm-cli.js')
  const make = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '') }
  assert.equal(bundledNpmCli(node, ''), undefined)
  make(lifecycle)
  assert.equal(bundledNpmCli(node, lifecycle), lifecycle)
  make(unix)
  assert.equal(bundledNpmCli(node, lifecycle), unix)
  make(adjacent)
  assert.equal(bundledNpmCli(node, lifecycle), adjacent)
}))

const names = [...UNIX_WORKERS, 'package/runtime/win32-x64/dsh-ops-worker.exe', 'package/docs/中文.txt']
function archive(file, entries = names.map(name => ({ path: name }))) {
  const blocks = []
  for (const entry of entries) {
    const body = Buffer.from([0, 255, 1, 2, 3, 10, 128])
    const header = new tar.Header({ mode: 0o644, uid: 12, gid: 34, size: body.length,
      mtime: new Date(123456000), type: 'File', ...entry })
    header.encode()
    blocks.push(header.block, body, Buffer.alloc(512 - body.length))
  }
  fs.writeFileSync(file, gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)])))
}

await test('0644 input becomes 0755 only for three Unix workers; every other tar byte survives', () =>
  withTempDir('tar-modes', async root => {
    const file = path.join(root, 'input.tgz')
    archive(file)
    await assert.rejects(checkUnixWorkerModes(file), /0755/u)
    const before = gunzipSync(fs.readFileSync(file))
    await fixUnixWorkerModes(file)
    await checkUnixWorkerModes(file)
    const after = gunzipSync(fs.readFileSync(file))
    assert.equal(after.length, before.length)
    for (let i = 0; i < 3; i++) {
      const offset = i * 1024
      assert.equal(new tar.Header(after.subarray(offset, offset + 512)).mode, 0o755)
      before.copy(after, offset + 100, offset + 100, offset + 108)
      before.copy(after, offset + 148, offset + 148, offset + 156)
    }
    assert.deepEqual(after, before)
    const fixed = fs.readFileSync(file)
    await fixUnixWorkerModes(file)
    assert.deepEqual(fs.readFileSync(file), fixed, 'repair must be idempotent')
    // Put one worker back to 0644 with a valid header checksum: the gate must go red again,
    // otherwise "0755 verified" would only mean the mode field was never inspected.
    const corrupted = gunzipSync(fs.readFileSync(file))
    corrupted.write('0000644\0', 100, 8, 'ascii')
    corrupted.fill(32, 148, 156)
    const checksum = corrupted.subarray(0, 512).reduce((sum, byte) => sum + byte, 0)
    corrupted.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    fs.writeFileSync(file, gzipSync(corrupted))
    await assert.rejects(checkUnixWorkerModes(file), /0755/u)
  }))

await test('pack-variant repairs and verifies the variant tarball before printing it', () => {
  const source = fs.readFileSync(new URL('../scripts/pack-variant.mjs', import.meta.url), 'utf8')
  const packAt = source.indexOf("['pack', '--ignore-scripts'")
  const fixAt = source.indexOf('await fixUnixWorkerModes(tarball)')
  const checkAt = source.indexOf('await checkUnixWorkerModes(tarball)')
  const printAt = source.lastIndexOf('console.log(tarball)')
  assert.ok(packAt >= 0, 'pack-variant no longer runs npm pack')
  assert.ok(fixAt > packAt, 'the packed variant is not repaired by fixUnixWorkerModes')
  assert.ok(checkAt > fixAt, 'the repaired variant is not verified by checkUnixWorkerModes')
  assert.ok(printAt > checkAt, 'the tarball path is printed before its modes are verified')
  for (const platform of ['linux-x64', 'darwin-arm64', 'darwin-x64']) {
    assert.ok(source.includes(`'${platform}'`), `the repair no longer requires the ${platform} runtime`)
  }
  // 源包是 private 的；变体是发布物，清单里必须清掉该字段，否则 npm 报 EPRIVATE。
  assert.match(source, /j\.name = targetName; delete j\.private/u,
    'pack-variant no longer clears private from the variant manifest')
})

await test('reject missing targets, duplicates, unknown runtime, traversal, links and corrupt archives without replacing input', () =>
  withTempDir('tar-invalid', async root => {
    const entries = names.map(name => ({ path: name }))
    const variants = [entries.slice(1), [...entries, entries[0]],
      [...entries, { path: 'package/runtime/linux-arm64/dsh-ops-worker' }],
      [...entries, { path: 'package/../escape' }],
      entries.map((e, i) => i === 0 ? { ...e, type: 'SymbolicLink', linkpath: 'elsewhere' } : e)]
    for (const variant of variants) {
      const file = path.join(root, 'bad.tgz')
      archive(file, variant)
      const before = fs.readFileSync(file)
      await assert.rejects(fixUnixWorkerModes(file))
      assert.deepEqual(fs.readFileSync(file), before)
    }
    const file = path.join(root, 'truncated.tgz')
    fs.writeFileSync(file, Buffer.from('not gzip'))
    await assert.rejects(fixUnixWorkerModes(file))
  }))

await test('actual npm pack hashes, provenance and SHA256SUMS describe repaired bytes', () =>
  withTempDir('tar-pack', async root => {
    const stage = path.join(root, 'stage')
    const dist = path.join(root, 'dist')
    fs.mkdirSync(stage)
    fs.mkdirSync(dist)
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({name:JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).name,version:'0.0.0',type:'module',files:['runtime','lib']}))
    stageFixtureNiubash(path.join(stage, NIUBASH_PACKAGE_PATH))
    copyFixtureModules(stage)
    for (const name of names.slice(0, 4)) {
      const file = path.join(stage, name.slice('package/'.length))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'worker bytes', {mode:0o644})
    }
    const packed = await packDirectory(stage, dist)
    await checkUnixWorkerModes(packed.path)
    const extracted = path.join(root, 'unpacked')
    fs.mkdirSync(extracted)
    await tar.x({ file: packed.path, cwd: extracted, strict: true })
    const consumer = path.join(extracted, 'package')
    const { verifyNiubashTree } = await import(pathToFileURL(path.join(consumer, 'lib/cli/niubash-payload.js')).href)
    const { prepareNiubash, selectNiubash } = await import(pathToFileURL(path.join(consumer, 'lib/niubash/runtime.js')).href)
    const executable = verifyNiubashTree(path.join(consumer, NIUBASH_PACKAGE_PATH))
    assert.equal(selectNiubash(executable), executable, 'selection names the packaged payload')
    const signal = new AbortController().signal
    const prepared = await prepareNiubash(executable, '', signal)
    assert.notEqual(prepared.file, executable, 'the first command prepares a separate runtime without mutating the package')
    assert.equal(path.basename(path.dirname(path.dirname(prepared.file))), 'niubash-prepared')
    assert.equal((await prepareNiubash(executable, '', signal)).file, prepared.file, 'later commands reuse the version-keyed runtime')
    assert.equal(verifyNiubashTree(path.join(consumer, NIUBASH_PACKAGE_PATH)), executable)
    assert.equal(packed.sha256, await sha256File(packed.path))
    assert.equal(packed.bytes, fs.statSync(packed.path).size)
    await writeReleaseRecords({dist, packages:[], plan:{mainTarball:packed.path,
      mainTarballSha256:packed.sha256,mainTarballBytes:packed.bytes}}, [])
    const provenance = JSON.parse(fs.readFileSync(path.join(dist, 'provenance.json')))
    assert.equal(provenance.mainPackage.tarballSha256, packed.sha256)
    assert.equal(provenance.mainPackage.bytes, packed.bytes)
    assert.equal(fs.readFileSync(path.join(dist, 'SHA256SUMS'), 'utf8'), packed.sha256 + '  ' + packed.tarball + '\n')
  }))

await test('release check rejects 0644 even when SHA256SUMS matches the bad artifact', () =>
  withTempDir('tar-gate', async dist => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)))
    const name = flatTarball(manifest.name, manifest.version)
    const file = path.join(dist, name)
    archive(file)
    fs.writeFileSync(path.join(dist, 'SHA256SUMS'), await sha256File(file) + '  ' + name + '\n')
    const output = []
    const log = console.log
    console.log = (...args) => output.push(args.join(' '))
    try {
      assert.ok(await stepCheck({dist,packages:[]}) > 0)
    } finally { console.log = log }
    // A scoped package is packed under its flattened name; deriving anything else makes the
    // check report the artifact it just verified as missing and as an unlisted checksum.
    assert.ok(!output.some(line => line.includes('is not packed')), output.join('\n'))
    assert.ok(!output.some(line => line.includes('which this release does not produce')), output.join('\n'))
    assert.ok(output.some(line => line.includes('MISSING modes') && line.includes('0755')), output.join('\n'))
  }))

report('release-tar-modes')

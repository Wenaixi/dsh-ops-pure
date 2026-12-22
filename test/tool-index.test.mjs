import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test, report, withTempDir, PACKAGE_ROOT } from './lib/harness.mjs'
import { parseToolIndex, searchToolIndex, loadToolIndex } from '../lib/ptc/tool-index.js'
import { PARAMETERS } from '../lib/capabilities/file.js'
import { CAPABILITIES } from '../lib/capabilities/registry.js'

// The suite process starts with one runner-provided DSH_HOME. A test that points
// it at a throwaway directory must put this value back, because the next test's
// loadToolIndex() reads the environment it left behind.
const STARTUP_DSH_HOME = process.env.DSH_HOME

/** Run body with DSH_HOME set to home, restoring the previous value either way. */
async function withDshHome(home, body) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try { return await body() } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

await test('OPS index rejects unknown executors, duplicate ids and oversized metadata', () => {
  const entry = { id: 'alpha', name: 'Alpha', description: 'Find files', executor: 'glob' }
  // parseToolIndex stamps the trust domain onto every entry, so the prompt renderer
  // can filter without re-guessing which document an entry came from.
  assert.deepEqual(parseToolIndex({ version: 1, tools: [entry] }, 'fixture'), [{ ...entry, kind: 'executor', source: 'ops' }])
  assert.equal(parseToolIndex({ version: 1, tools: [entry] }, 'fixture', 'user')[0].source, 'user')
  assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, executor: 'bash' }] }, 'fixture'), /built-in OPS executor/u)
  assert.throws(() => parseToolIndex({ version: 1, tools: [entry, entry] }, 'fixture'), /duplicate id/u)
  assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, description: 'two\nlines' }] }, 'fixture'), /one line/u)
  assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, name: 'two\nlines' }] }, 'fixture'), /one line/u)
  assert.throws(() => parseToolIndex({ version: 3, tools: [] }, 'fixture'), /version 1 or 2/u)
})

await test('OPS index search ranks matching entries and bounds result count', () => {
  const entries = parseToolIndex({ version: 1, tools: [
    { id: 'read', name: 'Read files', description: 'Read workspace text', executor: 'read_files' },
    { id: 'search', name: 'Search files', description: 'Search workspace text', executor: 'grep' },
    { id: 'list', name: 'List paths', description: 'Find workspace paths', executor: 'glob' },
  ] }, 'fixture')
  const result = searchToolIndex({ entries, sourceCount: 1 }, 'workspace files', 2)
  assert.deepEqual(result.map(item => item.id), ['read', 'search'])
  assert.deepEqual(searchToolIndex({ entries, sourceCount: 1 }, 'no-match'), [])
})

await test('a version 2 catalog may name a host tool, but never a reserved or OPS name', () => {
  // A host entry is how a profile's own plugin tools reach the directory: the
  // target is the name the host registered, and selecting it lifts the surface
  // lock for that name on the next model step.
  assert.deepEqual(parseToolIndex({ version: 2, tools: [{ id: 'webctl', name: 'webctl_tools', description: 'Fetch and search web pages', kind: 'host', target: 'webctl_tools' }] }, 'fixture'),
    [{ id: 'webctl', name: 'webctl_tools', description: 'Fetch and search web pages', kind: 'host', executor: 'webctl_tools', source: 'ops' }])
  // Version 1 catalogues keep parsing unchanged, so an operator file does not break.
  assert.equal(parseToolIndex({ version: 1, tools: [{ id: 'g', name: 'G', description: 'g', executor: 'glob' }] }, 'fixture')[0].kind, 'executor')
  const rejects = (entry, pattern) => assert.throws(() => parseToolIndex({ version: 2, tools: [{ id: 'x', name: 'X', description: 'x', ...entry }] }, 'fixture'), pattern)
  rejects({ kind: 'host' }, /target is not a host tool name/u)
  // Bare owned names are reserved for this package, so a catalog may not claim one
  // as a host tool. Identity replacements (glob/grep) are the exception: their
  // public name is also the official host name, so naming them stays allowed.
  rejects({ kind: 'host', target: 'bash' }, /target is not a host tool name/u)
  for (const identity of ['glob', 'grep']) {
    assert.equal(parseToolIndex({ version: 2, tools: [{ id: 'x', name: 'X', description: 'x', kind: 'host', target: identity }] }, 'fixture')[0].executor, identity)
  }
  rejects({ kind: 'host', target: 'run_code' }, /target is not a host tool name/u)
  rejects({ kind: 'host', target: 'webctl_tools', executor: 'grep' }, /must use target, not executor/u)
  rejects({ kind: 'executor', target: 'webctl_tools', executor: 'grep' }, /must use executor, not target/u)
  rejects({ kind: 'sideways', target: 'webctl_tools' }, /kind must be "executor" or "host"/u)
  rejects({ kind: 'host', target: 'bad name' }, /target is not a host tool name/u)
  // Host entries arrived with version 2. Accepting one in a version 1 document would make
  // the format number meaningless and contradict the published grammar.
  assert.throws(() => parseToolIndex({ version: 1, tools: [
    { id: 'webctl', name: 'Web', description: 'x', kind: 'host', target: 'webctl_tools' },
  ] }, 'fixture'), /host entry, which needs version 2/u)
  assert.equal(parseToolIndex({ version: 2, tools: [
    { id: 'webctl', name: 'Web', description: 'x', kind: 'host', target: 'webctl_tools' },
  ] }, 'fixture')[0].kind, 'host')
})

await test('user catalog stays separate, cannot shadow OPS ids, and is loaded from DSH home', async () => {
  await withTempDir('tool-index', async home => {
    await withDshHome(home, async () => {
      const directory = path.join(home, 'catalogs')
      fs.mkdirSync(directory)
      const userFile = path.join(directory, 'custom.json')
      fs.writeFileSync(userFile, JSON.stringify({ version: 1, tools: [
        { id: 'my-search', name: 'My Search', description: 'Search code', executor: 'grep' },
      ] }))
      const loaded = loadToolIndex({ userFile: 'catalogs/custom.json' })
      assert.equal(loaded.sourceCount, 2)
      assert.ok(loaded.entries.some(item => item.id === 'inspect'))
      assert.ok(loaded.entries.some(item => item.id === 'my-search'))
      assert.equal(loaded.entries.find(item => item.id === 'inspect').source, 'ops')
      assert.equal(loaded.entries.find(item => item.id === 'my-search').source, 'user')
      fs.writeFileSync(userFile, JSON.stringify({ version: 1, tools: [
        { id: 'inspect', name: 'Override', description: 'No', executor: 'grep' },
      ] }))
      assert.throws(() => loadToolIndex({ userFile: 'catalogs/custom.json' }), /cannot shadow OPS/u)
      assert.throws(() => loadToolIndex({ userFile: '../outside.json' }), /under the DSH home/u)
    })
  })
})
await test('OPS index enforces the exact name and description caps', () => {
  const entry = { id: 'alpha', name: 'Alpha', description: 'Find files', executor: 'glob' }
  // D8: the caps are 80 and 96 characters. The old fixture used 2049, so lowering the
  // limit left this suite green; the boundary itself has to be the assertion.
  assert.equal(parseToolIndex({ version: 1, tools: [{ ...entry, name: 'n'.repeat(80) }] }, 'fixture')[0].name.length, 80)
  assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, name: 'n'.repeat(81) }] }, 'fixture'), /name must be one line/u)
  assert.equal(parseToolIndex({ version: 1, tools: [{ ...entry, description: 'x'.repeat(96) }] }, 'fixture')[0].description.length, 96)
  assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, description: 'x'.repeat(97) }] }, 'fixture'), /description must be one line/u)
})

await test('OPS index rejects separators, format characters and bidi overrides', () => {
  const entry = { id: 'alpha', name: 'Alpha', description: 'Find files', executor: 'glob' }
  // C1: each of these renders as a line break or reorders the text around it, so a
  // value holding one can forge an extra "- id: name — description" line. They sit in
  // the middle of the value so trimming cannot mask the check.
  for (const [label, char] of [['U+2028', '\u2028'], ['U+2029', '\u2029'], ['U+0085', '\u0085'], ['U+200B', '\u200b'], ['U+202E', '\u202e']]) {
    assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, name: 'Al' + char + 'pha' }] }, 'fixture'), /one line/u, 'name must reject ' + label)
    assert.throws(() => parseToolIndex({ version: 1, tools: [{ ...entry, description: 'Fi' + char + 'nd files' }] }, 'fixture'), /one line/u, 'description must reject ' + label)
  }
  // The wider classes must not reject legitimate text: CJK plus symbols stay valid.
  const cjk = parseToolIndex({ version: 1, tools: [{ ...entry, name: '查找文件', description: '在工作区中查找文件 ✨' }] }, 'fixture')
  assert.equal(cjk[0].name, '查找文件')
})

await test('the bundled catalog is tagged OPS-authored on the default branch', () => {
  // A1: the no-user-file branch used to return untagged entries. Filtering the prompt
  // by source was therefore unsafe: it would have emptied the default directory.
  // The earlier DSH_HOME test must not leak its throwaway (already deleted) home here.
  assert.equal(process.env.DSH_HOME, STARTUP_DSH_HOME, 'the previous test restored DSH_HOME')
  const bundled = loadToolIndex()
  assert.equal(bundled.sourceCount, 1)
  assert.equal(bundled.entries.length, 17)
  assert.ok(bundled.entries.every(entry => entry.source === 'ops'))
})

await test('an unreadable user catalog can fall back to the bundled catalog with a reason', async () => {
  await withTempDir('tool-index-fallback', async home => {
    await withDshHome(home, async () => {
      const directory = path.join(home, 'catalogs')
      fs.mkdirSync(directory)
      fs.writeFileSync(path.join(directory, 'broken.json'), '{"version": 1, "tools": [')
      // Without a fallback channel a malformed user file stays a hard error, and the
      // message names the document instead of a bare SyntaxError.
      assert.throws(() => loadToolIndex({ userFile: 'catalogs/broken.json' }), /user tool index is not valid JSON/u)
      // With one, the bundled catalog survives whole and the cause names the file.
      const reasons = []
      const loaded = loadToolIndex({ userFile: 'catalogs/broken.json', onUserError: reason => reasons.push(reason) })
      assert.equal(loaded.sourceCount, 1)
      assert.equal(loaded.entries.length, 17)
      assert.ok(loaded.entries.every(entry => entry.source === 'ops'))
      assert.equal(reasons.length, 1)
      assert.match(reasons[0], /user tool index is not valid JSON/u)
    })
  })
})
await test('a catalog replaced after path validation is rejected instead of read', async () => {
  await withTempDir('tool-index-toctou', async home => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-index-outside-'))
    try {
      await withDshHome(home, async () => {
        fs.mkdirSync(path.join(home, 'catalogs'), { recursive: true })
        const userFile = path.join(home, 'catalogs', 'custom.json')
        const outsideFile = path.join(outsideDir, 'outside.json')
        fs.writeFileSync(userFile, JSON.stringify({ version: 1, tools: [{ id: 'inside-only', name: 'Inside', description: 'Inside catalog', executor: 'read_files' }] }))
        fs.writeFileSync(outsideFile, JSON.stringify({ version: 1, tools: [{ id: 'outside-secret', name: 'Outside', description: 'Outside secret catalog', executor: 'read_files' }] }))
        const original = fs.realpathSync.native
        let swapped = false
        fs.realpathSync.native = function (target, ...rest) {
          const result = original.call(this, target, ...rest)
          if (!swapped && path.resolve(String(target)) === path.resolve(userFile)) {
            swapped = true
            fs.unlinkSync(userFile)
            fs.copyFileSync(outsideFile, userFile)
          }
          return result
        }
        try {
          const reasons = []
          const index = loadToolIndex({ userFile: 'catalogs/custom.json', onUserError: error => reasons.push(String(error)) })
          assert.equal(swapped, true, 'the path-validation hook replaced the file after validation')
          assert.equal(index.sourceCount, 1, 'the replaced catalog is rejected and the bundled catalog survives')
          assert.equal(index.entries.some(entry => entry.id === 'outside-secret'), false, 'no outside entry is read')
          assert.equal(reasons.length, 1, 'the rejection reason is reported')
          assert.match(reasons[0], /changed while it was being opened|must not be a symbolic link|regular JSON file/u)
        } finally { fs.realpathSync.native = original }
      })
    } finally { fs.rmSync(outsideDir, { recursive: true, force: true }) }
  })
})

await test('a symlinked user catalog outside the home is rejected', async () => {
  await withTempDir('tool-index-symlink', async home => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-index-outside-'))
    try {
      await withDshHome(home, async () => {
        fs.mkdirSync(path.join(home, 'catalogs'), { recursive: true })
        const userFile = path.join(home, 'catalogs', 'custom.json')
        const outsideFile = path.join(outsideDir, 'outside.json')
        fs.writeFileSync(userFile, JSON.stringify({ version: 1, tools: [{ id: 'inside-only', name: 'Inside', description: 'Inside catalog', executor: 'read_files' }] }))
        fs.writeFileSync(outsideFile, JSON.stringify({ version: 1, tools: [{ id: 'outside-secret', name: 'Outside', description: 'Outside secret catalog', executor: 'read_files' }] }))
        const original = fs.realpathSync.native
        let swapped = false
        let skipped = false
        fs.realpathSync.native = function (target, ...rest) {
          const result = original.call(this, target, ...rest)
          if (!swapped && path.resolve(String(target)) === path.resolve(userFile)) {
            swapped = true
            const link = userFile + '.link'
            try { fs.symlinkSync(outsideFile, link, 'file') } catch (error) {
              if (error?.code === 'EPERM' || error?.code === 'EACCES') { skipped = true; return result }
              throw error
            }
            fs.unlinkSync(userFile)
            fs.renameSync(link, userFile)
          }
          return result
        }
        try {
          const reasons = []
          const index = loadToolIndex({ userFile: 'catalogs/custom.json', onUserError: error => reasons.push(String(error)) })
          assert.equal(swapped, true, 'the path-validation hook swapped in a symlink')
          if (skipped) {
            console.log('受控跳过：当前环境不允许创建符号链接（EPERM/EACCES），symlink 变体未执行')
            return
          }
          assert.equal(index.sourceCount, 1, 'the symlink outside the home is rejected')
          assert.equal(index.entries.some(entry => entry.id === 'outside-secret'), false, 'no outside entry is read')
          assert.equal(reasons.length, 1, 'the rejection reason is reported')
        } finally { fs.realpathSync.native = original }
      })
    } finally { fs.rmSync(outsideDir, { recursive: true, force: true }) }
  })
})

await test('the bundled catalog describes only what each executor accepts', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'catalogs', 'ops-tools.json'), 'utf8'))
  const byId = Object.fromEntries(catalog.tools.map(entry => [entry.id, entry]))
  // inspect_local_file has text/hex views only: metadata is stat, lexical matching is grep.
  assert.doesNotMatch(byId.inspect.description, /metadata|lexical/iu)
  assert.match(byId.inspect.description, /text|hex/iu)
  // diff takes one path plus complete proposed content, not two files or two texts.
  assert.doesNotMatch(byId.diff.description, /two (?:texts|files)/iu)
  assert.match(byId.diff.description, /proposed content/iu)
  for (const entry of catalog.tools) {
    const fileTool = Object.hasOwn(PARAMETERS, entry.executor)
    const otherTool = CAPABILITIES.some(capability => capability.rawName === entry.executor)
    assert.ok(fileTool || otherTool, `catalog executor ${entry.executor} is not a registered capability`)
  }
})

report('tool-index')

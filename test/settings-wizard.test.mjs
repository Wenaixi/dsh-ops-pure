/** The catalog wizard's host half: routes, one call, and what may reach the disk. */
import fs from 'node:fs'
import path from 'node:path'
import { assert, test, report, withTempDir } from './lib/harness.mjs'
import { RUNTIME_DESCRIPTORS } from '../lib/settings/runtime-contract.js'
import { WizardActions } from '../lib/settings/wizard-actions.js'
import { resolveCatalogTarget, writeCatalogAtomic } from '../lib/settings/wizard-file.js'
import { parsePtcConfig } from '../lib/ptc/config.js'
import { loadToolIndex, parseToolIndex } from '../lib/ptc/tool-index.js'
import { ROW_ID } from '../lib/client/row-schema.js'

const OWN = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

const catalog = JSON.stringify({ version: 2, tools: [
  { id: 'web', name: 'Web tools', description: 'Fetch and search web pages.', kind: 'host', target: 'webctl_tools' },
  { id: 'office', name: 'Office files', description: 'Read and write office documents.', kind: 'host', target: 'office_tools' },
  // The target is refused on its own grammar (a space is never a host tool name),
  // not because it happens to be one of this package's names: the bare-name rename
  // made the old `bash` literal a legal host target.
  { id: 'bogus', name: 'Bogus', description: 'Refused target.', kind: 'host', target: 'not a tool name' },
] })
const answer = (body = catalog) => 'Here you go:\n\n' + body

/** One fake model service: every call is recorded so a test can prove none happened. */
const model = (chunks) => ({ calls: [], providers: [{ id: 'prov', name: 'Provider' }],
  listProviders() { return this.providers },
  async listModels() { return [{ id: 'model-a', name: 'Model A' }, { id: 'model-b' }] },
  stream(options) { this.calls.push(options); return (async function* () { for (const chunk of chunks) yield chunk })() },
})
const tools = (...names) => ({ definitions: () => names.map(name => ({ name, description: name + ' does things. More text.' })) })
const settings = () => ({ written: [], async update(namespace, value) { this.written.push({ namespace, value }) } })
const host = (home, overrides = {}) => new WizardActions({
  context: { get: () => undefined }, env: { DSH_HOME: home },
  config: () => ({ 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } }),
  ...overrides,
})

await test('wizard RPCs accept zero, one and one argument without a caller signal', () => {
  for (const [name, wires] of Object.entries({ wizardModels: [], wizardRun: ['choice'], wizardRemember: ['choice'] })) {
    const descriptor = RUNTIME_DESCRIPTORS.find(row => row.method === name)
    assert.deepEqual(descriptor.parameters.map(parameter => parameter.wire), wires)
    assert.equal(descriptor.cancellation, undefined)
  }
})

await test('registry failures stop the wizard before a model call', () => withTempDir('wizard-registry', async root => {
  const llm = model([])
  // A missing reader is "unavailable"; a reader that is present but throws is a
  // failed enumeration. Both dialects must make that distinction: legacy
  // definitions(), the alpha.3 registered view, and the 0.3 public root view.
  const registries = [
    [{}, 'unavailable'],
    [{ getAll() { throw new Error('offline') } }, 'failed'],
    [{ definitions() { throw new Error('offline') } }, 'failed'],
    [{ registered() {}, registrations: { getAll() { throw new Error('offline') } } }, 'failed'],
    [{ setHosts() {}, registered() {}, getAll() { throw new Error('offline') } }, 'failed'],
  ]
  for (const [registry, status] of registries) {
    const wizard = host(root, { llm: () => llm, tools: () => registry })
    const result = await wizard.run({ provider: 'prov', model: 'model-a' })
    assert.equal(result.status, status)
    assert.match(result.message, /registry/)
  }
  assert.equal(llm.calls.length, 0)
}))

await test('the dropdown lists every route the host offers and the row catalog path', () => withTempDir('wizard-routes', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const wizard = host(home, { llm: () => model([]), tools: () => tools('webctl_tools') })
  const listed = await wizard.models()
  assert.equal(listed.status, 'completed')
  assert.deepEqual(listed.models.map(entry => entry.provider + '/' + entry.model), ['prov/model-a', 'prov/model-b'])
  assert.equal(listed.target, 'ops-tools.user.json')
  assert.equal(listed.selected, undefined, 'nothing is remembered before the first run')
}))

for (const version of ['legacy', 'alpha3', 'v030']) await test(`${version} enumerates the profile and writes a validated catalog`, () => withTempDir('wizard-run', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const llm = model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }])
  const store = settings()
  const { definitions } = tools('webctl_tools', 'office_tools')
  const registry = {
    legacy: { definitions },
    alpha3: { registered() {}, registrations: { getAll: definitions }, getAll: () => [] },
    v030: { setHosts() {}, registered() {}, getAll: definitions, get registrations() { throw new Error('private') } },
  }[version]
  const wizard = host(home, { llm: () => llm, tools: () => registry, settings: () => store })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'written', JSON.stringify(result))
  assert.equal(result.file, 'ops-tools.user.json')
  assert.equal(result.kept, 2)
  assert.deepEqual(result.discarded.map(entry => entry.id), ['bogus'])
  // The document on disk is what the row will read, and the catalog parser accepts it.
  const text = fs.readFileSync(path.join(home, 'ops-tools.user.json'), 'utf8')
  assert.deepEqual(parseToolIndex(JSON.parse(text), 'written', 'user').map(entry => entry.id), ['web', 'office'])
  assert.equal(JSON.parse(text).version, 2)
  // Windows has no POSIX mode bits: an ordinary file always reports its owner read/write
  // mask (0666), so only the owner's access intent is observable there. The private mode
  // itself is asserted where the host can express it.
  const catalogMode = fs.statSync(path.join(home, 'ops-tools.user.json')).mode & 0o777
  if (process.platform === 'win32') assert.equal(catalogMode & 0o600, 0o600, 'the owner can read and write the catalog')
  else assert.equal(catalogMode, 0o600, 'the catalog is private: no group or other access')
  // The model saw the two enumerable tools and the rules, and the route it was told.
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'prov')
  assert.equal(llm.calls[0].model, 'model-a')
  assert.match(llm.calls[0].system, /Do not invent|Never invent a tool name/u)
  assert.match(llm.calls[0].messages[0].content[0].text, /- webctl_tools:/u)
  assert.deepEqual(store.written, [], 'a configured row needs no settings write')
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'dsh-ops', 'wizard.json'), 'utf8')).model, 'model-a')
  assert.equal((await wizard.models()).selected, 'prov\u0000model-a')
}))

await test('a second identical run reports unchanged and does not rewrite the file', () => withTempDir('wizard-same', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const chunks = () => [{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]
  const wizard = host(home, { llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  assert.equal((await wizard.run({ provider: 'prov', model: 'model-a' })).status, 'written')
  const before = fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs
  const again = host(home, { llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  assert.equal((await again.run({ provider: 'prov', model: 'model-a' })).status, 'unchanged')
  assert.equal(fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs, before)
}))

await test('an identical catalog on an unconfigured row still configures the row and remembers the route', () => withTempDir('wizard-same-unconfigured', async root => {
  const seedHome = path.join(root, 'seed')
  const home = path.join(root, 'home')
  fs.mkdirSync(seedHome); fs.mkdirSync(home)
  const chunks = () => [{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]
  const seeder = host(seedHome, { llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  assert.equal((await seeder.run({ provider: 'prov', model: 'model-a' })).status, 'written')
  fs.copyFileSync(path.join(seedHome, 'ops-tools.user.json'), path.join(home, 'ops-tools.user.json'))
  const before = fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs
  const store = settings()
  const wizard = host(home, { config: () => ({}), settings: () => store,
    llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.notEqual(result.status, 'failed', JSON.stringify(result))
  assert.equal(fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs, before, 'the identical catalog is not rewritten')
  assert.equal(store.written.length, 1, 'the unconfigured row must still be pointed at the catalog')
  assert.deepEqual(store.written[0], { namespace: OWN.name, value: { 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } } })
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'dsh-ops', 'wizard.json'), 'utf8')).model, 'model-a')
  assert.equal((await wizard.models()).selected, 'prov\u0000model-a')
}))

await test('a failed settings write is retried on the next identical answer instead of being reported unchanged', () => withTempDir('wizard-same-retry', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const chunks = () => [{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]
  const failing = { written: [], async update(namespace, value) { this.written.push({ namespace, value }); throw new Error('settings are read-only here') } }
  const first = host(home, { config: () => ({}), settings: () => failing,
    llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  const failed = await first.run({ provider: 'prov', model: 'model-a' })
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.match(failed.message, /settings are read-only here/u)
  assert.equal(failing.written.length, 1)
  assert.ok(fs.existsSync(path.join(home, 'ops-tools.user.json')))
  const healthy = settings()
  const retry = host(home, { config: () => ({}), settings: () => healthy,
    llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  const retried = await retry.run({ provider: 'prov', model: 'model-a' })
  assert.notEqual(retried.status, 'failed', JSON.stringify(retried))
  assert.equal(healthy.written.length, 1, 'the identical answer must retry the failed settings write')
  assert.deepEqual(healthy.written[0], { namespace: OWN.name, value: { 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } } })
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'dsh-ops', 'wizard.json'), 'utf8')).model, 'model-a')
}))

await test('an identical catalog still updates the remembered route when the model changes', () => withTempDir('wizard-same-route', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const chunks = () => [{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]
  const first = host(home, { llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  assert.equal((await first.run({ provider: 'prov', model: 'model-a' })).status, 'written')
  const before = fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs
  const second = host(home, { llm: () => model(chunks()), tools: () => tools('webctl_tools', 'office_tools') })
  const result = await second.run({ provider: 'prov', model: 'model-b' })
  assert.equal(result.status, 'unchanged', JSON.stringify(result))
  assert.equal(fs.statSync(path.join(home, 'ops-tools.user.json')).mtimeMs, before)
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'dsh-ops', 'wizard.json'), 'utf8')).model, 'model-b')
  assert.equal((await second.models()).selected, 'prov\u0000model-b')
}))

await test('a run merges into the existing catalog instead of overwriting entries it did not propose', () => withTempDir('wizard-merge', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const file = path.join(home, 'ops-tools.user.json')
  fs.writeFileSync(file, JSON.stringify({ version: 2, tools: [
    { id: 'mine', name: 'My tool', description: 'Hand-written entry.', kind: 'host', target: 'webctl_tools' },
    { id: 'web', name: 'Old web', description: 'Will be replaced.', kind: 'host', target: 'webctl_tools' },
  ] }, null, 2) + '\n')
  const mergeAnswer = JSON.stringify({ tools: [
    { id: 'web', name: 'Web tools', description: 'Fetch web pages.', kind: 'host', target: 'webctl_tools' },
    { id: 'office', name: 'Office files', description: 'Office documents.', kind: 'host', target: 'office_tools' },
  ] })
  const wizard = host(home, { llm: () => model([{ type: 'text-delta', text: mergeAnswer }, { type: 'finish', reason: { kind: 'stop' } }]),
    tools: () => tools('webctl_tools', 'office_tools') })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'written', JSON.stringify(result))
  assert.equal(result.kept, 2)
  assert.match(result.message, /1 replaced/u)
  assert.match(result.message, /1 kept/u)
  const written = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(written.tools.map(entry => entry.id), ['mine', 'web', 'office'])
  assert.equal(written.tools.find(entry => entry.id === 'web').name, 'Web tools', 'the same id is the deliberate replacement')
  assert.equal(written.tools.find(entry => entry.id === 'mine').name, 'My tool', 'the hand-written entry survives')
  // A document the parser refuses is never overwritten: the run reports and stops.
  fs.writeFileSync(file, 'not a catalog')
  const second = host(home, { llm: () => model([{ type: 'text-delta', text: mergeAnswer }, { type: 'finish', reason: { kind: 'stop' } }]),
    tools: () => tools('webctl_tools', 'office_tools') })
  const refused = await second.run({ provider: 'prov', model: 'model-a' })
  assert.equal(refused.status, 'failed')
  assert.match(refused.message, /existing catalog cannot be read/u)
  assert.equal(fs.readFileSync(file, 'utf8'), 'not a catalog', 'the unreadable document is left untouched')
}))

await test('a failed call, an unusable answer and a missing tool list all write nothing', () => withTempDir('wizard-failures', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const file = path.join(home, 'ops-tools.user.json')
  const failing = host(home, { llm: () => model([{ type: 'finish', reason: { kind: 'error' } }]), tools: () => tools('webctl_tools') })
  const failed = await failing.run({ provider: 'prov', model: 'model-a' })
  assert.equal(failed.status, 'failed')
  assert.match(failed.message, /ended as error/u)
  assert.equal(fs.existsSync(file), false)
  const garbled = host(home, { llm: () => model([{ type: 'text-delta', text: 'no json at all' }, { type: 'finish', reason: { kind: 'stop' } }]), tools: () => tools('webctl_tools') })
  assert.match((await garbled.run({ provider: 'prov', model: 'model-a' })).message, /unusable/u)
  assert.equal(fs.existsSync(file), false)
  const empty = host(home, { llm: () => model([]), tools: () => tools() })
  const none = await empty.run({ provider: 'prov', model: 'model-a' })
  assert.equal(none.status, 'failed')
  assert.match(none.message, /no tool a catalog could describe/u)
  assert.equal(fs.existsSync(file), false)
}))

await test('a catalog path that would escape the DSH home is refused before any model call', () => withTempDir('wizard-escape', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const llm = model([])
  for (const configured of ['../outside.json', '/etc/passwd', 'nested/../../up.json']) {
    const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home },
      config: () => ({ 'ops-ptc': { toolIndexFile: configured } }), llm: () => llm, tools: () => tools('webctl_tools') })
    const result = await wizard.run({ provider: 'prov', model: 'model-a' })
    assert.equal(result.status, 'failed', configured)
    // The row's own validation names the key; the wizard forwards it instead of
    // falling back to the default document, which the row would never read.
    assert.match(result.message, /toolIndexFile/u, result.message)
  }
  assert.equal(llm.calls.length, 0, 'no quota is spent on a request that cannot be written')
  assert.equal(fs.existsSync(path.join(root, 'outside.json')), false)
}))

await test('the wizard accepts the same relative catalog spellings as the reader', () => withTempDir('wizard-path-rules', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(path.join(home, 'a'), { recursive: true })
  for (const file of ['catalog.json', path.join('a', 'b.json')]) fs.writeFileSync(path.join(home, file), JSON.stringify({ version: 2, tools: [] }))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    // The row validator and the reader open both spellings; the wizard must not be
    // stricter than the side that actually reads the file.
    for (const spelling of ['./catalog.json', 'a//b.json']) {
      assert.equal(parsePtcConfig({ toolIndexFile: spelling }).toolIndexFile, spelling)
      const resolved = resolveCatalogTarget(spelling, home)
      assert.equal(resolved.absolute, path.resolve(home, spelling), spelling)
      assert.equal(loadToolIndex({ userFile: spelling }).sourceCount, 2, spelling)
    }
    // Escaping the home is still refused on both sides.
    for (const refused of ['../outside.json', 'a/../b.json', '/etc/passwd', 'C:/catalog.json']) {
      assert.ok(resolveCatalogTarget(refused, home).reason, refused)
      assert.throws(() => parsePtcConfig({ toolIndexFile: refused }), refused)
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}))

await test('an unconfigured row gets the default catalog and the setting that reads it', () => withTempDir('wizard-default', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const store = settings()
  const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home }, config: () => ({}),
    llm: () => model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]),
    tools: () => tools('webctl_tools', 'office_tools'), settings: () => store })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'written', JSON.stringify(result))
  assert.equal(result.file, 'ops-tools.user.json')
  assert.ok(fs.existsSync(path.join(home, 'ops-tools.user.json')))
  // The settings namespace is the mounted row id, which is the installed package
  // name: a pre-rename literal would address a row that does not exist.
  assert.equal(OWN.name, ROW_ID, 'the client row key and the manifest agree')
  assert.deepEqual(store.written, [{ namespace: OWN.name, value: { 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } } }])
}))

await test('an id the bundled catalog already uses is refused instead of written', () => withTempDir('wizard-collision', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  // 'stat' ships with the package. The reader rejects a user document that shadows it,
  // so writing one would degrade the whole row while reporting success.
  const shadow = JSON.stringify({ tools: [
    { id: 'stat', name: 'Shadowed', description: 'Collides with the bundled catalog.', kind: 'host', target: 'webctl_tools' },
    { id: 'web', name: 'Web tools', description: 'Fetch web pages.', kind: 'host', target: 'webctl_tools' },
  ] })
  const wizard = host(home, { llm: () => model([{ type: 'text-delta', text: answer(shadow) }, { type: 'finish', reason: { kind: 'stop' } }]), tools: () => tools('webctl_tools') })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'written', JSON.stringify(result))
  assert.equal(result.kept, 1)
  assert.deepEqual(result.discarded.map(entry => entry.id), ['stat'])
  const written = JSON.parse(fs.readFileSync(path.join(home, 'ops-tools.user.json'), 'utf8'))
  assert.deepEqual(written.tools.map(entry => entry.id), ['web'])
  assert.deepEqual(parseToolIndex(written, 'collision', 'user').map(entry => entry.id), ['web'])
  // A document made only of collisions would be rejected as a whole: refuse it.
  const onlyShadow = JSON.stringify({ tools: [
    { id: 'stat', name: 'Shadowed', description: 'Only a collision.', kind: 'host', target: 'webctl_tools' },
  ] })
  const second = host(home, { llm: () => model([{ type: 'text-delta', text: answer(onlyShadow) }, { type: 'finish', reason: { kind: 'stop' } }]), tools: () => tools('webctl_tools') })
  const refused = await second.run({ provider: 'prov', model: 'model-a' })
  assert.equal(refused.status, 'failed')
  assert.deepEqual(refused.discarded.map(entry => entry.id), ['stat'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'ops-tools.user.json'), 'utf8')).tools.map(entry => entry.id), ['web'])
}))

await test('a second click during a run is refused instead of racing the same document', () => withTempDir('wizard-concurrent', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slow = { calls: [], listProviders: () => [{ id: 'prov' }], async listModels() { return [{ id: 'model-a' }] },
    stream(options) { this.calls.push(options); return (async function* () { await gate; yield { type: 'text-delta', text: answer() } })() } }
  const wizard = host(home, { llm: () => slow, tools: () => tools('webctl_tools', 'office_tools') })
  const first = wizard.run({ provider: 'prov', model: 'model-a' })
  const second = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(second.status, 'failed')
  assert.match(second.message, /already in progress/u)
  // The flag is set before the first await, so the refusal does not depend on how far
  // the first run has got; the stream is reached once the route check resolves.
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(slow.calls.length, 1, 'the second click never reaches the model')
  release()
  assert.equal((await first).status, 'written')
}))

await test('a symlinked directory cannot carry the write outside the DSH home', () => withTempDir('wizard-symlink', async root => {
  const home = path.join(root, 'home')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(outside, { recursive: true })
  // A junction is the Windows spelling of a directory link; a plain 'dir' symlink
  // needs a privilege an ordinary shell does not have. Both resolve through
  // realpath the same way, which is the boundary this case exercises.
  fs.symlinkSync(outside, path.join(home, 'nested'), process.platform === 'win32' ? 'junction' : 'dir')
  const llm = model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }])
  const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home },
    config: () => ({ 'ops-ptc': { toolIndexFile: 'nested/ops-tools.json' } }), llm: () => llm, tools: () => tools('webctl_tools', 'office_tools') })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  // The lexical path is inside the home; the resolved parent is not.
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.match(result.message, /outside the DSH home/u)
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing was written through the link')
}))

await test('writeCatalogAtomic refuses a missing directory under a symlinked parent without creating it', () => withTempDir('wizard-link-parent', async root => {
  const home = path.join(root, 'home')
  const outside = path.join(root, 'outside')
  fs.mkdirSync(home); fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(home, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => writeCatalogAtomic(path.join(home, 'link', 'fresh', 'catalog.json'), '{}', home),
    /outside the DSH home/u)
  assert.equal(fs.existsSync(path.join(outside, 'fresh')), false, 'no outside directory may be created before the refusal')
  assert.deepEqual(fs.readdirSync(outside), [])
  assert.deepEqual(fs.readdirSync(home).filter(name => name.includes('.tmp')), [])
}))

await test('writeCatalogAtomic rolls back only the directories it created and keeps existing empty ones', () => withTempDir('wizard-rollback', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  assert.throws(() => writeCatalogAtomic(path.join(home, 'new', 'sub') + path.sep, '{}', home))
  assert.equal(fs.existsSync(path.join(home, 'new')), false, 'a failed write must remove the empty directory it created')
  const existing = path.join(home, 'keep')
  fs.mkdirSync(existing)
  writeCatalogAtomic(path.join(existing, 'catalog.json'), '{"kept":true}', home)
  assert.equal(fs.existsSync(existing), true, 'a pre-existing directory must not be removed')
  assert.equal(fs.readFileSync(path.join(existing, 'catalog.json'), 'utf8'), '{"kept":true}')
  writeCatalogAtomic(path.join(home, 'nested', 'deep', 'catalog.json'), '{"deep":true}', home)
  assert.equal(fs.readFileSync(path.join(home, 'nested', 'deep', 'catalog.json'), 'utf8'), '{"deep":true}')
  assert.deepEqual(fs.readdirSync(home).filter(name => name.includes('.tmp')), [])
}))

await test('a row that cannot be configured reports it instead of claiming a clean write', () => withTempDir('wizard-setting-failure', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const failing = { async update() { throw new Error('settings are read-only here') } }
  const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home }, config: () => ({}),
    llm: () => model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }]),
    tools: () => tools('webctl_tools', 'office_tools'), settings: () => failing })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  // A written document the row will never read is not a success: the file is reported,
  // but the status says what still has to be fixed.
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.equal(result.file, 'ops-tools.user.json')
  assert.match(result.message, /still reads the bundled catalog/u, 'the operator learns the file is not read')
  assert.match(result.message, /settings are read-only here/u)
}))

await test('a stream that never ends still returns instead of holding the card', () => withTempDir('wizard-timeout', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  // An adapter that ignores the abort signal: only the raced deadline bounds the call.
  const hanging = { calls: [], listProviders: () => [{ id: 'prov' }], async listModels() { return [{ id: 'model-a' }] },
    stream(options) { this.calls.push(options); return { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) } } } } }
  const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home }, timeoutMs: 20,
    config: () => ({ 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } }),
    llm: () => hanging, tools: () => tools('webctl_tools') })
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.match(result.message, /timed out after 20ms/u)
  assert.equal(fs.existsSync(path.join(home, 'ops-tools.user.json')), false)
}))

await test('an unloaded wizard cancels the run in flight and writes nothing', () => withTempDir('wizard-unload', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const store = settings()
  // The stream ignores the abort signal and answers only after a macrotask: the run
  // is already past the point of no return when the component unloads.
  const slow = { calls: [], listProviders: () => [{ id: 'prov' }], async listModels() { return [{ id: 'model-a' }] },
    stream(options) { this.calls.push(options); return (async function* () {
      await new Promise(resolve => setTimeout(resolve, 10))
      yield { type: 'text-delta', text: answer() }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })() } }
  // An unconfigured row: a run that got through would also write the setting.
  const wizard = new WizardActions({ context: { get: () => undefined }, env: { DSH_HOME: home }, config: () => ({}),
    llm: () => slow, tools: () => tools('webctl_tools', 'office_tools'), settings: () => store })
  const pending = wizard.run({ provider: 'prov', model: 'model-a' })
  await wizard.dispose()
  const result = await pending
  assert.equal(result.status, 'failed', JSON.stringify(result))
  assert.match(result.message, /unloaded/u)
  assert.equal(fs.existsSync(path.join(home, 'ops-tools.user.json')), false, 'the catalog is not written')
  assert.equal(fs.existsSync(path.join(home, 'dsh-ops', 'wizard.json')), false, 'the route is not remembered')
  assert.deepEqual(store.written, [], 'the row is not configured')
}))

await test('the host services are reached through context.get, not only through injected hooks', () => withTempDir('wizard-context', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const llm = model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }])
  const services = { llm, tools: tools('webctl_tools', 'office_tools'), settings: settings() }
  // No `llm`/`tools`/`settings` options: this is the shipped wiring, where the three
  // services are resolved from the live context by name.
  const wizard = new WizardActions({ context: { get: name => services[name] }, env: { DSH_HOME: home },
    config: () => ({ 'ops-ptc': { toolIndexFile: 'ops-tools.user.json' } }) })
  assert.equal((await wizard.models()).status, 'completed')
  const result = await wizard.run({ provider: 'prov', model: 'model-a' })
  assert.equal(result.status, 'written', JSON.stringify(result))
  assert.equal(llm.calls.length, 1)
}))

await test('a route the host does not offer is refused before anything is streamed', async () => withTempDir('wizard-route', async root => {
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  const llm = model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'stop' } }])
  const wizard = host(home, { llm: () => llm, tools: () => tools('webctl_tools') })
  // The dropdown is a convenience: a remote caller can name any provider and model,
  // and spending the operator's quota on one the host does not serve is not allowed.
  const refused = await wizard.run({ provider: 'elsewhere', model: 'model-z' })
  assert.equal(refused.status, 'failed', JSON.stringify(refused))
  assert.match(refused.message, /does not offer elsewhere · model-z/u)
  assert.equal(llm.calls.length, 0, 'no model call is made for an unoffered route')
  assert.equal(fs.existsSync(path.join(home, 'ops-tools.user.json')), false)
  // A cap means the model ran out of room, not that the call failed: the parser decides.
  const capped = host(home, { llm: () => model([{ type: 'text-delta', text: answer() }, { type: 'finish', reason: { kind: 'max-tokens' } }]),
    tools: () => tools('webctl_tools') })
  assert.equal((await capped.run({ provider: 'prov', model: 'model-a' })).status, 'written')
  const toolsy = host(home, { llm: () => model([{ type: 'finish', reason: { kind: 'tool-calls' } }]), tools: () => tools('webctl_tools') })
  const asked = await toolsy.run({ provider: 'prov', model: 'model-a' })
  assert.equal(asked.status, 'failed')
  assert.match(asked.message, /asked for tools/u)
}))
report('settings-wizard')

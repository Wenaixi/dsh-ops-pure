/**
 * A profile that still names the removed ops-ptc preset must not be stranded.
 *
 * Older versions registered `ops-ptc`, and an operator could select it as the
 * default agent preset. This version no longer registers it, so every new
 * session composed against that saved default would fail. The apply-time
 * migration restores the host default - and never touches a default that names
 * any other preset.
 */
import { Context } from '@deepseek-ai/cordis'
import { retireOpsPtcDefault } from '../lib/settings/legacy.js'
import { assert, test, report, waitFor } from './lib/harness.mjs'

/**
 * A registry double exposing the `config`/`defaultId` pair the migration reads.
 * @param {string} [selected] - the already-saved `selectedDefault`, if any.
 * @returns {object} the registry double with its recorded state.
 */
function stubRegistry(selected) {
  const state = { selected, updates: [] }
  return {
    state,
    config: { default: 'standard', selectedDefault: { get: () => state.selected } },
    get defaultId() { return state.selected ?? 'standard' },
  }
}

/**
 * A settings-service double: records each update and applies the volatile
 * write to the registry state, exactly as the host hot-applies it.
 * @param {object} registry - the registry the written default belongs to.
 * @returns {object} the settings service.
 */
function stubSettings(registry) {
  return {
    async update(namespace, patch) {
      registry.state.updates.push({ namespace, patch: { ...patch } })
      if (typeof patch.selectedDefault === 'string') registry.state.selected = patch.selectedDefault
    },
  }
}

/**
 * A context double that plays the row root, recording every warning.
 * @param {object} registry - the service exposed as `agentPresets`.
 * @param {object|null} [settings] - the service exposed as `settings`; null means none.
 * @returns {object} the stub root plus its recorded warnings.
 */
function stubRoot(registry, settings) {
  const events = { warnings: [] }
  const services = { agentPresets: registry, settings: settings === undefined ? stubSettings(registry) : settings }
  const root = {
    logger: { warn: message => { events.warnings.push(message) } },
    inject(deps, callback) { callback(root) },
    get(name) { return services[name] },
  }
  return { root, events }
}

/** Let the background write and its report settle. */
const settle = () => new Promise(resolve => setImmediate(resolve))

await test('apply restores a profile default that still names the removed preset', async () => {
  const registry = stubRegistry('ops-ptc')
  const { root, events } = stubRoot(registry)
  retireOpsPtcDefault(root)
  await settle()
  assert.deepEqual(registry.state.updates,
    [{ namespace: 'agent-preset-registry', patch: { selectedDefault: 'standard' } }],
    'the migration writes exactly the host default back')
  assert.ok(events.warnings.some(w => /restored the default agent preset/.test(w)),
    'the restore is reported so the operator can see what changed')
})

await test('the migration never touches a default that names another preset', async () => {
  const registry = stubRegistry('ptc')
  const { root, events } = stubRoot(registry)
  retireOpsPtcDefault(root)
  await settle()
  assert.deepEqual(registry.state.updates, [], 'a default another preset owns is never written')
  assert.equal(registry.state.selected, 'ptc', 'the operator default stays exactly as it was')
  assert.equal(events.warnings.length, 0, 'nothing is reported when nothing is wrong')
})

await test('a host without a settings service reports the leftover instead of guessing', async () => {
  const registry = stubRegistry('ops-ptc')
  const { root, events } = stubRoot(registry, null)
  retireOpsPtcDefault(root)
  await settle()
  assert.equal(registry.state.selected, 'ops-ptc', 'nothing was written without a settings service')
  assert.ok(events.warnings.some(w => /settings service is unavailable/.test(w)),
    'the warning tells the operator the profile keeps a dead default')
})

await test('a real Cordis row restores the stranded default at apply', async () => {
  const ctx = new Context()
  ctx.logger.level = 0
  const registry = stubRegistry('ops-ptc')
  ctx.provide('agentPresets', registry)
  ctx.provide('settings', stubSettings(registry))
  retireOpsPtcDefault(ctx)
  await waitFor(() => registry.state.selected === 'standard', { what: 'the restored host default' })
  assert.deepEqual(registry.state.updates,
    [{ namespace: 'agent-preset-registry', patch: { selectedDefault: 'standard' } }],
    'the migration wrote the host default back once')
})

report('preset-default-leftover')

/**
 * A mount that loses its fiber after taking an ownership row must give it back.
 *
 * `ownScopes` already refuses to create a row on an already-unloading fiber, but
 * the mount awaits other work after it returns: the early-attachment loops, the
 * host module joins. If the fiber enters UNLOADING in that window, the next
 * `ctx.on`/`ctx.effect` throws INACTIVE_EFFECT and - when the lifecycle effect was
 * registered last - no disposer ever reaches the row (or the entries attached
 * meanwhile). The family table then keeps the row, and the next mount of the same
 * family is refused or runs on a dead context.
 *
 * These tests use a fake context whose `effect` refuses exactly one labelled
 * registration, the way an unloading Cordis fiber does. The observable is the
 * ownership ordinal: a fresh row in a clean family is the first one, a row left
 * behind by a failed mount makes it the second.
 */
import { mountDiscovery } from '../lib/discovery/controller.js'
import { mountNative } from '../lib/publication/native.js'
import { mountPtc } from '../lib/publication/ptc.js'
import { ownScopes } from '../lib/publication/ownership.js'
import { assert, test, report } from './lib/harness.mjs'

const inactive = error => error?.code === 'INACTIVE_EFFECT'
function inactiveError() {
  const error = new Error('cannot create effect on inactive context')
  error.code = 'INACTIVE_EFFECT'
  return error
}

/**
 * A context that registers everything except one labelled effect, which an
 * unloading fiber refuses. `inject` runs the callback immediately and captures
 * only the promises, so the test can await the mount's own settlement.
 * @param {string} failLabel - the effect label that throws.
 * @param {Record<string, unknown>} services - what `ctx.get` answers.
 * @returns {{root: object, ctx: object, handlers: Map<string, Function>, injected: Promise<unknown>[]}}
 */
function racingContext(failLabel, services) {
  const handlers = new Map()
  const ctx = {
    fiber: { assertActive() {} },
    logger: { warn() {}, info() {}, debug() {} },
    get: name => services[name],
    on(name, handler) { handlers.set(name, handler); return () => {} },
    effect(factory, label) {
      if (label === failLabel) throw inactiveError()
      const dispose = factory()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  const injected = []
  const root = {
    logger: ctx.logger,
    inject(_dependencies, callback) {
      const result = callback(ctx)
      if (result && typeof result.then === 'function') injected.push(result)
      return result
    },
  }
  return { root, ctx, handlers, injected }
}

/** Run a mount with the provenance warning it may print silenced. */
function quietly(mount) {
  const warn = console.warn
  console.warn = () => {}
  try { return mount() } finally { console.warn = warn }
}

/** The row this mount family holds now, by its section ordinal. */
async function probe(ctx, family) {
  const row = await ownScopes(ctx, family, () => {})
  try { return row.sectionName('probe') } finally { row.dispose() }
}

const services = () => ({
  tools: {},
  systemPrompt: { section: () => () => {} },
  agents: { list: () => [] },
})

await test('a discovery mount whose lifecycle effect cannot register disposes its ownership row', async () => {
  const { root, ctx, injected } = racingContext('dsh-ops: discovery lifecycle', services())
  quietly(() => mountDiscovery(root, { binaryPath: process.execPath }, { allows: () => true }))
  await assert.rejects(injected[0], inactive)
  assert.equal(await probe(ctx, 'discovery'), 'probe', 'the failed mount must leave no ownership row behind')
})

await test('a native mount whose lifecycle effect cannot register disposes its ownership row', async () => {
  const { root, ctx, injected } = racingContext('dsh-ops: race-native native lifecycle', services())
  quietly(() => mountNative(root, { binaryPath: process.execPath, required: false, denyCredentialReads: false, promptPolicy: true, extraGuidance: '' },
    { id: 'race-native', tools: [], section: null, gate: { allows: () => true } }))
  await assert.rejects(injected[0], inactive)
  assert.equal(await probe(ctx, 'native-files'), 'probe', 'the failed mount must leave no ownership row behind')
})

await test('a PTC mount whose lifecycle effect cannot register disposes its ownership row', async () => {
  const { root, ctx, injected } = racingContext('dsh-ops: PTC lifecycle', services())
  quietly(() => mountPtc(root, { binaryPath: process.execPath }, { allows: () => true }))
  await assert.rejects(injected[0], inactive)
  assert.equal(await probe(ctx, 'ptc'), 'probe', 'the failed mount must leave no ownership row behind')
})

report('unload-race-mounts')

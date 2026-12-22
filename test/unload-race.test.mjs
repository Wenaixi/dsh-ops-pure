/**
 * A registration that loses its context to unload must not leave a global row.
 *
 * Each registry below pushes a row into root-level state after an `await`, then
 * hands that row's disposer to `ctx.effect`. When the fiber entered UNLOADING
 * during the await, the effect registration threw after the push: the row stayed
 * active, no disposer could reach it, and the next registration of the same
 * name/preset was refused as a duplicate forever.
 *
 * A disposed Cordis child fiber is exactly that state: `fiber.assertActive()`
 * and `ctx.effect()` both throw INACTIVE_EFFECT, while the child still shares
 * its root with the live parent, so the polluted table is the same one the next
 * registration reads. Every test therefore asserts the second registration
 * succeeds - the check that stays red without the fix.
 */
import { Context } from '@deepseek-ai/cordis'
import { registerNativeCapability } from '../lib/discovery/providers.js'
import { joinIntegration, integrationFor } from '../lib/consumer/registry.js'
import { mountIntegration } from '../lib/integration/index.js'
import { resolveIntegrationConfig } from '../lib/consumer/options.js'
import { ownScopes } from '../lib/publication/ownership.js'
import { assert, test, report } from './lib/harness.mjs'

const inactive = error => error?.code === 'INACTIVE_EFFECT'

function inactiveError() {
  const error = new Error('cannot create effect on inactive context')
  error.code = 'INACTIVE_EFFECT'
  return error
}

/** A context on its way out: a disposed child fiber still shares the parent's root. */
async function unloading(root) {
  let child
  const fiber = root.plugin({ apply(inner) { child = inner } })
  await fiber
  await fiber.dispose()
  return child
}

/** A context whose assertActive passes but whose effect registration fails. */
function effectFails(root) {
  return {
    [Symbol.for('cordis.root')]: root,
    fiber: { assertActive() {} },
    emit() {},
    effect() { throw inactiveError() },
  }
}

/** A context already unloading, with a working effect, so only the assert can stop it. */
function alreadyUnloading(root) {
  return {
    [Symbol.for('cordis.root')]: root,
    fiber: { assertActive() { throw inactiveError() } },
    emit() {},
    effect() {},
  }
}

function capability() {
  return { search: 'lookup an external item', authorize: () => true, definition: {
    name: 'acme_lookup', description: 'Look up an item.', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
  } }
}

await test('a capability registered on an unloading context leaves no provider behind', async () => {
  const ctx = new Context()
  try {
    await assert.rejects(registerNativeCapability(alreadyUnloading(ctx), capability()), inactive)
    const remove = await registerNativeCapability(ctx, capability())
    remove()
  } finally { await ctx.fiber.dispose() }
})

await test('a capability whose effect registration fails is disposed', async () => {
  const ctx = new Context()
  try {
    await assert.rejects(registerNativeCapability(effectFails(ctx), capability()), inactive)
    const remove = await registerNativeCapability(ctx, capability())
    remove()
  } finally { await ctx.fiber.dispose() }
})

const preset = resolveIntegrationConfig({ preset: 'race-preset', enabled: false })

await test('joining a preset on an unloading context leaves no binding behind', async () => {
  const ctx = new Context()
  try {
    await assert.rejects(joinIntegration(await unloading(ctx), preset), inactive)
    const binding = await joinIntegration(ctx, preset)
    binding.dispose()
  } finally { await ctx.fiber.dispose() }
})

await test('a preset binding whose effect registration fails is disposed', async () => {
  const ctx = new Context()
  try {
    const agent = { session: { id: 'race-agent', header: { agentPreset: 'race-preset' } } }
    await assert.rejects(mountIntegration(effectFails(ctx), preset), inactive)
    assert.equal(integrationFor(ctx, agent), undefined, 'the failed mount must not stay visible')
    const binding = await joinIntegration(ctx, preset)
    binding.dispose()
  } finally { await ctx.fiber.dispose() }
})

await test('an ownership row is never created on an unloading context', async () => {
  const ctx = new Context()
  try {
    let ghost = 0
    await assert.rejects(ownScopes(await unloading(ctx), 'race-family', () => { ++ghost }), inactive)
    const live = await ownScopes(ctx, 'race-family', () => {})
    live.refresh()
    assert.equal(ghost, 0, 'the abandoned row must not receive the next refresh')
    live.dispose()
  } finally { await ctx.fiber.dispose() }
})

report('unload-race')

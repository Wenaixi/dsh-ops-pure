/**
 * The shipped row answers `status` on every built-in mode session (#753).
 *
 * For a built-in mode session the diagnosis reports the visible tool names,
 * worker resolution and missing host execution services. The mode loop used to
 * skip one row silently while the comment above it claimed every built-in mode
 * answers, so the mount was indistinguishable from a migration leftover. This
 * suite pins the mount itself: restore the skip and the assertions below go red.
 */
import { createScope, scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { apply } from '../lib/index.js'
import { publicToolName } from '../lib/policy.js'
import { bootHost, shutdown, scopedToolNames } from './lib/host.mjs'
import { executeCall, prepareStep } from './lib/executor.mjs'
import { assert, test, report, withTempDir } from './lib/harness.mjs'

let sequence = 0

/** Create a child scope under `parent`; the scope key carries the preset identity. */
async function scoped(parent, key, parentKey) {
  let result
  await parent.plugin({ inject: ['tools'], apply(inner) {
    result = createScope(inner, key, parentKey ? { parent: parentKey } : undefined).ctx
  } })
  return result
}

await test('the shipped row mounts status for a cordis session', () => withTempDir('index-diag-cordis', async cwd => {
  const { ctx } = await bootHost({ withWorkingDirectory: true })
  try {
    const presets = new Map(), agents = []
    ctx.provide('agents', { list: () => [...agents] })
    ctx.provide('agentPresets', { composedPreset: inner => presets.get(scopeParentOf(scopeOf(inner))) })
    // A status tool visible in this session can only have been mounted by the
    // built-in mode loop that composes the shipped row.
    await ctx.plugin({ name: 'index-diagnostics-fixture', apply: inner => apply(inner, { cordis: { enabled: true } }) })
    const id = 'cordis-diagnostics-' + ++sequence
    const preset = await scoped(ctx, { preset: id })
    presets.set(scopeOf(preset), 'cordis')
    const agent = { id, session: { id, mode: 'danger-full-access', header: { cwd }, append() {}, read() { return [] } } }
    agent.ctx = await scoped(preset, agent, scopeOf(preset))
    agents.push(agent)
    await ctx.serial('agent/created', { agent })
    assert.ok(scopedToolNames(ctx, agent).includes(publicToolName('status')),
      'the cordis session sees its own status tool')
    const step = await prepareStep(ctx, agent)
    try {
      const result = await executeCall(ctx, { agent, name: publicToolName('status'), arguments: {},
        callId: 'cordis-status', toolSet: step.toolSet, signal: new AbortController().signal })
      assert.equal(result.isError, false, 'the status tool answers instead of refusing')
      assert.equal(result.value.preset, 'cordis', 'the diagnosis reports the composed preset identity')
    } finally { step.dispose() }
  } finally { await shutdown(ctx) }
}))

report('index-mode-diagnostics')

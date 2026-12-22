/**
 * A disabled preset contributes nothing, discovery included.
 *
 * The per-preset switch says "apply this mode to its sessions"; with it off the
 * row must not publish any of its tools. This suite pins the discovery entry
 * specifically: it used to mount regardless of the switch, so a disabled preset
 * still answered discover_tools and could load OPS tools through it.
 *
 * The worker path is deliberately absent and `required: true`: before the fix
 * the discovery mount resolved it and threw, so the failure is visible even on
 * a machine without a native build.
 */
import { createScope, scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { apply } from '../lib/index.js'
import { publicToolName } from '../lib/policy.js'
import { bootHost, shutdown, scopedToolNames } from './lib/host.mjs'
import { assert, test, report, waitAbsent, waitFor, withTempDir } from './lib/harness.mjs'
import { WORKER } from './lib/boundary.mjs'

const MODES = ['minimal', 'standard', 'ptc', 'ops-ptc', 'cordis']

await test('a disabled preset publishes no discovery entry even with dynamic tools on', () => withTempDir('preset-disabled', async cwd => {
  const { ctx } = await bootHost()
  const agents = [], presets = new Map()
  ctx.provide('agents', { list: () => [...agents] })
  ctx.provide('agentPresets', { composedPreset: inner => presets.get(scopeParentOf(scopeOf(inner))) })
  try {
    await ctx.plugin({ name: 'enabled-gate-fixture', apply: inner => apply(inner, {
      global: { dynamicTools: true },
      discovery: { binaryPath: cwd + '/missing-worker', required: true },
      ...Object.fromEntries(MODES.map(mode => [mode, { enabled: false }])),
    }) })
    let preset
    await ctx.plugin({ inject: ['tools'], apply(inner) { preset = createScope(inner, { preset: 'disabled-agent' }).ctx } })
    presets.set(scopeOf(preset), 'standard')
    const agent = { id: 'disabled-agent', session: { id: 'disabled-agent', mode: 'danger-full-access', header: { cwd }, append() {}, read() { return [] } } }
    await ctx.plugin({ inject: ['tools'], apply(inner) { agent.ctx = createScope(inner, agent, { parent: scopeOf(preset) }).ctx } })
    agents.push(agent)
    await ctx.serial('agent/created', { agent })
    // Keep proving the absence for the whole window: one sleep would only sample it.
    await waitAbsent(() => scopedToolNames(ctx, agent).includes(publicToolName('discover_tools')),
      { what: 'a discovery entry from a disabled preset' })
    // The read-only diagnosis stays outside the switch on purpose, so it is the
    // positive anchor proving the row ran before asserting the absence above.
    assert.equal(scopedToolNames(ctx, agent).includes(publicToolName('status')), true, 'diagnostics remain available to explain a disabled row')
  } finally { await shutdown(ctx) }
}))
await test('a disabled preset publishes no alwaysLoaded capability even when the worker resolves', () => withTempDir('preset-always-loaded', async cwd => {
  const mount = async config => {
    const { ctx } = await bootHost()
    const agents = [], presets = new Map()
    ctx.provide('agents', { list: () => [...agents] })
    ctx.provide('agentPresets', { composedPreset: inner => presets.get(scopeParentOf(scopeOf(inner))) })
    ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) })
    ctx.provide('subprocess', { spawn() { throw new Error('enabled-gate fixture never spawns a worker') } })
    await ctx.plugin({ name: 'enabled-gate-fixture', apply: inner => apply(inner, config) })
    let preset
    await ctx.plugin({ inject: ['tools'], apply(inner) { preset = createScope(inner, { preset: 'gate-agent' }).ctx } })
    presets.set(scopeOf(preset), 'standard')
    const agent = { id: 'gate-agent', session: { id: 'gate-agent', mode: 'danger-full-access', header: { cwd }, append() {}, read() { return [] } } }
    await ctx.plugin({ inject: ['tools'], apply(inner) { agent.ctx = createScope(inner, agent, { parent: scopeOf(preset) }).ctx } })
    agents.push(agent)
    await ctx.serial('agent/created', { agent })
    return { ctx, agent }
  }
  // 共享文件运行时按 agent 作用域复用：discovery 与模式行必须指向同一个 worker，
  // 否则两个不同二进制会在同一作用域报 “Conflicting shared file runtime configuration”。
  const discovery = { binaryPath: WORKER, required: true, allowedTools: ['stat'], alwaysLoaded: ['stat'] }
  const disabled = await mount({
    global: { dynamicTools: true },
    discovery,
    ...Object.fromEntries(MODES.map(mode => [mode, { enabled: false }])),
  })
  try {
    const names = scopedToolNames(disabled.ctx, disabled.agent)
    assert.equal(names.includes(publicToolName('stat')), false, 'a disabled preset must not publish its alwaysLoaded tools')
    assert.equal(names.includes(publicToolName('discover_tools')), false, 'a disabled preset must not publish its discovery entry')
    assert.equal(names.includes(publicToolName('status')), true, 'diagnostics remain available to explain a disabled row')
  } finally { await shutdown(disabled.ctx) }
  const enabled = await mount({ global: { dynamicTools: true }, discovery })
  try {
    await waitFor(() => scopedToolNames(enabled.ctx, enabled.agent).includes(publicToolName('stat'))
      && scopedToolNames(enabled.ctx, enabled.agent).includes(publicToolName('discover_tools')),
      { what: 'the enabled standard preset to publish its discovery entry and alwaysLoaded tools' })
  } finally { await shutdown(enabled.ctx) }
}))
report('preset-enabled-gate')

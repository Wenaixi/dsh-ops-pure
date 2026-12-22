/** host-mask 冲突、祖先执行宿主回退 restrict 与无冲突第三态回归。 */
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { mountReplacements } from '../lib/publication/replacements.js'
import { bootHost, shutdown } from './lib/host.mjs'
import { prepareStep, executeCall } from './lib/executor.mjs'
import { assert, test, report } from './lib/harness.mjs'

const tool = (name, execute = async () => ({ ran: name })) => ({ name, description: `fixture ${name}`, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] }, execute })
const tick = () => new Promise(resolve => setImmediate(resolve))
const captureWarnings = ctx => {
  const warnings = []
  ctx.logger.exporter({ levels: { default: 4 }, export(message) { if (message.type === 'warn') warnings.push(message.args.join(' ')) } })
  return warnings
}
const passthroughHost = stats => {
  let base
  return {
    include(included) { base = included; return () => { if (base === included) base = undefined } },
    get(name, viewer) { stats.get += 1; return base?.get(name, viewer) },
    getAll(viewer) { stats.getAll += 1; return base ? base.getAll(viewer) : [] },
  }
}
const derivedHost = stats => {
  let base
  const cache = new Map()
  const derive = def => {
    if (!def) return undefined
    if (!cache.has(def)) cache.set(def, { ...def, origin: def, resolveHost: () => undefined })
    return cache.get(def)
  }
  return {
    include(included) { base = included; return () => { if (base === included) base = undefined } },
    get(name, viewer) { stats.get += 1; return derive(base?.get(name, viewer)) },
    getAll(viewer) { stats.getAll += 1; return base ? base.getAll(viewer).map(derive) : [] },
  }
}
async function setup() {
  const { ctx, tools } = await bootHost()
  const warnings = captureWarnings(ctx)
  const agents = []
  ctx.provide('agents', { list: () => agents })
  tools.register(tool('read'))
  tools.register(tool('read_files'))
  let component
  const mount = async () => {
    component = await ctx.plugin({ apply(inner) { mountReplacements(inner, { id: 'host-mask-conflicts',
      targets: new Map([['read', 'read_files']]), gate: { allows: () => true }, keepOfficial: () => false }) } })
    await tick()
  }
  const addAgent = async id => {
    const agent = { id, session: { id } }
    agent.ctx = createScope(ctx, agent).ctx
    agents.push(agent)
    await ctx.serial('agent/created', { agent })
    await tick(); await tick()
    return agent
  }
  return { ctx, tools, warnings, agents, mount, addAgent, component: () => component }
}

await test('an existing host registry keeps its slot and replacements fall back to restrict', async () => {
  const { ctx, tools, warnings, mount, addAgent } = await setup()
  let removeHosts
  try {
    await mount()
    const stats = { get: 0, getAll: 0 }
    tools.register(tool('foreign_extra'))
    const agent = { id: 'host-mask-same-scope', session: { id: 'host-mask-same-scope' } }
    agent.ctx = createScope(ctx, agent).ctx
    removeHosts = agent.ctx.get('tools').setHosts(passthroughHost(stats))
    ctx.get('agents').list().push(agent)
    await ctx.serial('agent/created', { agent })
    await tick(); await tick()
    assert.equal(tools.get('read', agent), undefined, 'the official tool is hidden through restrict')
    assert.equal(tools.getAll(agent).some(entry => entry.name === 'read'), false, 'the admission view drops the official tool')
    assert.notEqual(tools.get('read_files', agent), undefined, 'the counterpart stays visible')
    const step = await prepareStep(ctx, agent)
    try {
      const result = await executeCall(ctx, { agent, name: 'read_files', arguments: {}, callId: 'host-mask-conflict-call', toolSet: step.toolSet })
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.deepEqual(result.value, { ran: 'read_files' })
    } finally { step.dispose() }
    const slotWarnings = () => warnings.filter(line => /Only one tool host registry/.test(line))
    assert.equal(slotWarnings().length, 1, warnings.join('\n'))
    const beforeReads = stats.get + stats.getAll
    ctx.emit('tools/change'); await tick()
    ctx.emit('tools/change'); await tick()
    assert.equal(slotWarnings().length, 1, 'replayed reconciles do not repeat the slot warning')
    assert.ok(stats.get + stats.getAll > beforeReads, 'the existing execution host registry is still read')
    assert.notEqual(tools.get('foreign_extra', agent), undefined, 'the existing execution host keeps serving its own tools')
    assert.equal(tools.get('read', agent), undefined, 'the replacement keeps working after replays')
  } finally { try { removeHosts?.() } catch {}; await shutdown(ctx) }
})

await test('an ancestor host registry is detected and not shadowed by an agent mask', async () => {
  const { ctx, tools, warnings, mount, addAgent } = await setup()
  const original = ToolsService.prototype.setHosts
  let calls = 0
  ToolsService.prototype.setHosts = function (...args) { calls += 1; return original.apply(this, args) }
  let removeHosts
  try {
    const stats = { get: 0, getAll: 0 }
    tools.register(tool('foreign_extra'))
    removeHosts = ctx.get('tools').setHosts(derivedHost(stats))
    assert.equal(calls, 1)
    await mount()
    const agent = await addAgent('host-mask-ancestor')
    assert.equal(calls, 1, 'no second setHosts attempt in the agent scope')
    assert.equal(tools.get('read', agent), undefined, 'the official tool is hidden through restrict')
    assert.equal(tools.getAll(agent).some(entry => entry.name === 'read'), false)
    assert.notEqual(tools.get('foreign_extra', agent), undefined, 'the ancestor execution host keeps its sentinel tool')
    const step = await prepareStep(ctx, agent)
    try {
      const result = await executeCall(ctx, { agent, name: 'read_files', arguments: {}, callId: 'host-mask-ancestor-call', toolSet: step.toolSet })
      assert.equal(result.isError, false, JSON.stringify(result))
      assert.deepEqual(result.value, { ran: 'read_files' })
    } finally { step.dispose() }
    const hostWarnings = warnings.filter(line => /host mask skipped|execution host registry|Only one tool host registry/.test(line))
    assert.equal(hostWarnings.length, 1, warnings.join('\n'))
  } finally { ToolsService.prototype.setHosts = original; try { removeHosts?.() } catch {}; await shutdown(ctx) }
})

await test('the conflict-free mask still keeps registered official visibility', async () => {
  const { ctx, tools, warnings, mount, addAgent } = await setup()
  try {
    await mount()
    const agent = await addAgent('host-mask-normal')
    assert.equal(tools.get('read', agent), undefined, 'the official tool is hidden from admission')
    assert.equal(tools.getAll(agent).some(entry => entry.name === 'read'), false)
    assert.notEqual(tools.registered('read', agent), undefined, 'the registered third state stays visible')
    assert.equal(warnings.filter(line => /host mask|Only one tool host registry/.test(line)).length, 0, warnings.join('\n'))
    const step = await prepareStep(ctx, agent)
    try {
      assert.equal(step.assembly.tools.some(entry => entry.name === 'read'), false)
      assert.equal(step.assembly.tools.some(entry => entry.name === 'read_files'), true)
    } finally { step.dispose() }
  } finally { await shutdown(ctx) }
})

report('host-mask-conflicts')

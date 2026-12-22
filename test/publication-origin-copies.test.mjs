/** 真实 rc.4 宿主上验证执行宿主派生副本（origin/resolveHost）的 step 身份归一。 */
import { createScope } from '@deepseek-ai/dsh-scope'
import { bootHost, shutdown } from './lib/host.mjs'
import { prepareStep } from './lib/executor.mjs'
import { acquire } from '../lib/publication/registrar.js'
import { buildToolStepSnapshot, sameToolChain, toolExecutable } from '../lib/adapter/dsh/tools-compat.js'
import { toolDefinitions, toolLookup } from '../lib/adapter/dsh/tools-compat.js'
import { visibleNames } from '../lib/publication/surface.js'
import { assert, test, report } from './lib/harness.mjs'

const definition = name => ({ name, description: `fixture ${name}`, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({ name }) })

await test('sameToolChain normalises derived copies without equating unrelated or absent definitions', () => {
  const original = definition('origin_unit')
  const derived = { ...original, origin: original, resolveHost: () => undefined }
  const nested = { ...original, origin: derived, resolveHost: () => undefined }
  const clone = definition('origin_unit')
  assert.equal(sameToolChain(derived, original), true)
  assert.equal(sameToolChain(original, original), true)
  assert.equal(sameToolChain(nested, original), true)
  assert.equal(sameToolChain(clone, original), false, 'an unrelated same-name clone is not the same tool')
  assert.equal(sameToolChain(undefined, original), false)
  assert.equal(sameToolChain(original, undefined), false)
  assert.equal(sameToolChain(undefined, undefined), false)
  const self = definition('origin_self')
  self.origin = self
  assert.equal(sameToolChain(self, self), true, 'a self-referencing origin terminates')
})

await test('a setHosts derived copy admits the published definition on a captured step', async () => {
  const { ctx, tools } = await bootHost({ withWorkingDirectory: true })
  let step, lease, removeHosts
  try {
    const agent = { id: 'origin-agent', session: { id: 'origin-session', header: { cwd: process.cwd() } } }
    agent.ctx = createScope(ctx, agent).ctx
    const name = 'origin_fixture'
    lease = await acquire(agent.ctx, agent, name, { description: 'origin fixture tool', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] } })
    let dispatchCalls = 0
    const revoke = lease.grant({ consumer: { id: 'origin-consumer' }, agent, token: {}, entitled: true,
      dispatch: async () => { dispatchCalls += 1; return { ok: true } } })
    const original = tools.registered(name, agent)
    let base
    const derivedCache = new Map()
    const derive = def => {
      if (!def) return undefined
      if (!derivedCache.has(def)) derivedCache.set(def, { ...def, origin: def, resolveHost: () => undefined })
      return derivedCache.get(def)
    }
    removeHosts = agent.ctx.get('tools').setHosts({
      include(included) { base = included; return () => { if (base === included) base = undefined } },
      get(n, viewer) { return derive(base.get(n, viewer)) },
      getAll(viewer) { return base.getAll(viewer).map(derive) },
    })
    const visible = tools.get(name, agent)
    assert.equal(visible?.origin, original, 'the host offers a derived copy of the registered definition')
    assert.equal(toolLookup(tools, name, agent)?.name, name, 'the publication lookup resolves the visible name')
    assert.ok(toolDefinitions(tools, agent).some(def => def.name === name), 'the visible definition list keeps the published name')
    assert.ok(visibleNames(tools, agent).includes(name), 'core read/discovery visibility includes the published name')
    step = await prepareStep(ctx, agent)
    const declared = step.toolSet.declarations.find(entry => entry.name === name)
    assert.equal(declared, visible, 'the captured step declares the derived copy')
    assert.equal(toolExecutable(tools, name, agent, step.toolSet), original, 'the executable lookup returns the registered original, not the derived copy')
    const snapshot = buildToolStepSnapshot(tools, agent)
    assert.equal(snapshot?.declares?.(visible), true, 'a snapshot accepts its own derived declaration')
    assert.equal(snapshot?.declares?.(original), true, 'a snapshot compares by origin chain')
    const result = await original.execute({}, { agent, toolSet: step.toolSet, signal: new AbortController().signal })
    assert.deepEqual(result, { ok: true }, 'the published definition dispatches through the derived step')
    assert.equal(dispatchCalls, 1)
    revoke()
  } finally {
    try { step?.dispose?.() } catch {}
    try { removeHosts?.() } catch {}
    try { lease?.dispose?.() } catch {}
    await shutdown(ctx)
  }
})

report('publication-origin-copies')

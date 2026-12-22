/** 真实 rc.4 宿主上的工具变更归因与登记排除边界回归。 */
import { bootHost, shutdown } from './lib/host.mjs'
import { onToolChange, withToolChange } from '../lib/publication/changes.js'
import { REGISTERED_EXCLUDED_SUITES } from '../scripts/lib/registered-exclusions.mjs'
import { assert, test, report } from './lib/harness.mjs'
import { createScope } from '@deepseek-ai/dsh-scope'

const definition = (name, description = `fixture ${name}`) => ({
  name, description, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({ name }),
})
const settle = () => new Promise(resolve => setImmediate(resolve))

await test('real host bare tool changes carry no scope/origin while withToolChange is attributed local', async () => {
  const { ctx, tools } = await bootHost()
  let dispose
  try {
    const seen = []
    dispose = onToolChange(ctx, (scopes, origin) => seen.push({ scopes, origin }))
    const agent = { id: 'notify-agent' }
    withToolChange([agent], () => tools.register(definition('notify_fixture')))
    await settle()
    const local = seen.find(entry => entry.origin === 'local')
    assert.ok(local, `tools.register inside withToolChange must be attributed local: ${JSON.stringify(seen)}`)
    assert.equal(local.scopes?.includes(agent), true)

    seen.length = 0
    const removeBare = tools.register(definition('bare_notify_fixture'))
    await settle()
    assert.ok(seen.some(entry => entry.origin === undefined && entry.scopes === undefined),
      `a real tools.register outside withToolChange is a bare notification: ${JSON.stringify(seen)}`)
    seen.length = 0
    const scopedAgent = { id: 'bare-scope', session: { id: 'bare-scope' } }
    const scope = createScope(ctx, scopedAgent)
    scopedAgent.ctx = scope.ctx
    try {
      const lift = scopedAgent.ctx.get('tools').restrict({ deny: ['bare_notify_fixture'] })
      await settle()
      assert.ok(seen.some(entry => entry.origin === undefined && entry.scopes === undefined),
        `a real scoped tools.restrict outside withToolChange is a bare notification: ${JSON.stringify(seen)}`)
      lift()
      await settle()
    } finally { await scope.dispose() }
    removeBare()
    await settle()
    seen.length = 0
    ctx.emit('tools/change')
    await settle()
    assert.ok(seen.some(entry => entry.origin === undefined && entry.scopes === undefined),
      `a bare host emit must not invent a scope or origin: ${JSON.stringify(seen)}`)
  } finally {
    try { dispose?.() } catch {}
    await shutdown(ctx)
  }
})

await test('the real-host regression suites are neither registered exclusions nor default-excluded by name', () => {
  const excluded = new Set(REGISTERED_EXCLUDED_SUITES)
  for (const suite of ['publication-origin-copies', 'host-mask-conflicts', 'publication-real-host-change']) {
    assert.equal(excluded.has(suite), false, `${suite} must stay in the default gate inventory`)
  }
})

report('publication-real-host-change')

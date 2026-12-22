import { bootHost } from './lib/host.mjs'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { assert, test, report } from './lib/harness.mjs'
import { definitionsOf } from './lib/tools-service.mjs'
import { hostToolKnown, mountSurfaceLock, LOCK_ALWAYS_VISIBLE, LOCK_OFFICIAL_TOOLS } from '../lib/ptc/surface-lock.js'

/** One inert definition: the surface lock filters names, never behaviour. */
const tool = name => ({ name, description: name, parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) })

/** A real tool registry plus one agent scope, mirroring how the host mints an agent. */
async function scopeFixture(profileTools) {
  const { ctx, tools } = await bootHost({})
  for (const name of profileTools) tools.register(tool(name))
  const base = createScope(ctx, { preset: 'fixture' }).ctx
  const agent = { id: 'lock-1', session: { id: 'lock-1', mode: 'danger-full-access', header: { cwd: process.cwd(), agentPreset: 'fixture' } } }
  await base.plugin({ inject: ['tools'], apply(inner) { agent.ctx = createScope(inner, agent, { parent: scopeOf(base) }).ctx } })
  return { ctx, agent, names: () => definitionsOf(tools, agent).map(definition => definition.name).sort() }
}

await test('the lock hides every profile tool the keep list does not name', async () => {
  const { ctx, agent, names } = await scopeFixture(['webctl_tools', 'codeidx_tools'])
  assert.deepEqual(await names(), ['codeidx_tools', 'webctl_tools'])
  const warnings = []
  const hidden = []
  // The compact preset's contract: a third-party plugin has no surface at all until a
  // catalog entry describes its tool. An undescribed name is hidden too, which is the
  // deliberate consequence the docs state rather than an oversight.
  const lock = mountSurfaceLock(agent, () => [], message => warnings.push(message), names => hidden.push([...names]))
  assert.deepEqual(await names(), [], 'a bare keep list hides every profile tool')
  assert.deepEqual(hidden, [['codeidx_tools', 'webctl_tools']], 'the report is the truth about what was hidden')
  assert.deepEqual(warnings, [], 'a successful lock is silent')
  lock.dispose()
  assert.deepEqual(await names(), ['codeidx_tools', 'webctl_tools'], 'disposing restores the profile surface')
  await ctx.fiber.dispose()
})

await test('the official host tools and every bare owned name survive the lockdown', async () => {
  const { ctx, agent, names } = await scopeFixture([...LOCK_OFFICIAL_TOOLS, 'webctl_tools', 'status', 'bash'])
  const lock = mountSurfaceLock(agent, () => [], () => {})
  // Replacing the host's file tools is a separate row's decision; the lock only hides
  // other plugins, so a compact session keeps touching files while every plugin's
  // schema stays out of the SDK.
  assert.deepEqual(await names(), [...LOCK_OFFICIAL_TOOLS, 'bash', 'status'].sort())
  lock.dispose()
  await ctx.fiber.dispose()
})

await test('refresh reveals a mounted selection and hides it again when withdrawn', async () => {
  const { ctx, agent, names } = await scopeFixture(['webctl_tools', 'codeidx_tools'])
  const kept = new Set()
  const lock = mountSurfaceLock(agent, () => [...kept], () => {})
  assert.deepEqual(await names(), [])
  // Selecting one directory entry lifts the lock for that name only: this is the
  // mount semantics of a host catalog entry.
  kept.add('webctl_tools')
  lock.refresh()
  assert.deepEqual(await names(), ['webctl_tools'])
  kept.add('codeidx_tools')
  lock.refresh()
  assert.deepEqual(await names(), ['codeidx_tools', 'webctl_tools'])
  kept.delete('webctl_tools')
  lock.refresh()
  assert.deepEqual(await names(), ['codeidx_tools'], 'withdrawing a selection hides the tool again')
  lock.dispose()
  await ctx.fiber.dispose()
})

/**
 * The host's delegation surface, copied from the rc.4 tool catalog and not from the
 * module under test: `subagent-control` is a Loader row id that loads
 * `@deepseek-ai/dsh-tool-subagent-control`, whose tools are the four control names.
 */
const HOST_DELEGATION_TOOLS = ['interrupt_agent', 'list_agents', 'send_message', 'subagent', 'subagent_fork', 'wait_agent']

await test('the keep list is exactly the host delegation catalog', () => {
  assert.deepEqual([...LOCK_ALWAYS_VISIBLE].sort(), HOST_DELEGATION_TOOLS, JSON.stringify(LOCK_ALWAYS_VISIBLE))
})

/**
 * rc.4's default file surface, copied from the host catalog and not from the
 * module under test: `tool-fs` registers read/read_image/write/edit/apply_patch
 * (`applyPatch` defaults to the resolved `edit` switch) and `tool-fs-search`
 * registers glob/grep. A profile that mounts the official file tools outside the
 * preset keeps all of them; a missing entry would hide the tool from the model.
 */
const RC4_DEFAULT_FILE_TOOLS = ['apply_patch', 'edit', 'glob', 'grep', 'read', 'read_image', 'write']

await test('the official table covers every default file tool of rc.4', () => {
  const missing = RC4_DEFAULT_FILE_TOOLS.filter(name => !LOCK_OFFICIAL_TOOLS.includes(name))
  assert.deepEqual(missing, [], `missing official tools: ${missing.join(', ')}`)
})

await test('the delegation tools stay visible without being named by the keep list', async () => {
  const { ctx, agent, names } = await scopeFixture([...HOST_DELEGATION_TOOLS, 'subagent-control', 'webctl_tools'])
  const lock = mountSurfaceLock(agent, () => [], () => {})
  // #1139's contract: the compact preset keeps delegation, so a lockdown that only
  // targets plugins must not quietly take it away again. The fixture is the host
  // catalog, so a keep list naming a row id cannot pass by keeping its own constant.
  const visible = await names()
  assert.deepEqual(visible, HOST_DELEGATION_TOOLS, JSON.stringify(visible))
  assert.equal(visible.includes('subagent-control'), false, 'a Loader row id is not a tool and must stay hidden')
  lock.dispose()
  await ctx.fiber.dispose()
})

await test('a restriction that announces itself synchronously cannot recurse', async () => {
  // The host emits `tools/change` from inside restrict() and from the disposer, before
  // the caller has stored anything. A refresh wired to that event re-enters the lock;
  // the guard has to swallow the change our own install caused.
  const installs = []
  const lifts = []
  const kept = new Set()
  let lock
  const fake = {
    view: () => ({ restrictableNames: new Set(['webctl_tools', 'codeidx_tools']) }),
    restrict({ deny }) {
      installs.push([...deny])
      // Exactly what dsh-tools does: announce synchronously, then return the disposer.
      lock?.refresh()
      return () => { lifts.push([...deny]); lock?.refresh() }
    },
  }
  const agent = { id: 'lock-reentrant', ctx: { get: name => name === 'tools' ? fake : undefined } }
  lock = mountSurfaceLock(agent, () => [...kept], () => {})
  assert.deepEqual(installs, [['codeidx_tools', 'webctl_tools']], 'the first install denies both names')
  assert.deepEqual(lifts, [], 'nothing was lifted during the install')
  // Keeping one name changes the deny list: the old filter is lifted, the new one
  // installed, and each of those announces a change the guard must swallow.
  kept.add('codeidx_tools')
  lock.refresh()
  assert.deepEqual(lifts, [['codeidx_tools', 'webctl_tools']], JSON.stringify(lifts))
  assert.deepEqual(installs, [['codeidx_tools', 'webctl_tools'], ['webctl_tools']], JSON.stringify(installs))
  lock.dispose()
})
await test('a refused restriction degrades to no lock and says so once', async () => {
  // The contract the docs promise: a host that refuses the filter leaves every profile
  // tool visible and logs one warning, instead of taking the row down.
  const warnings = []
  const reports = []
  const fake = {
    view: () => ({ restrictableNames: new Set(['webctl_tools', 'codeidx_tools']) }),
    restrict() { throw new Error('restriction refused by the host') },
  }
  const agent = { id: 'lock-refused', ctx: { get: name => name === 'tools' ? fake : undefined } }
  const lock = mountSurfaceLock(agent, () => [], message => warnings.push(message), names => reports.push([...names]))
  assert.deepEqual(warnings.length, 1, JSON.stringify(warnings))
  assert.match(warnings[0], /surface lock was not installed/u)
  assert.deepEqual(reports, [], 'a refused filter never claims to have hidden anything')
  lock.refresh()
  assert.equal(warnings.length, 2, 'each attempt reports its own refusal')
  lock.dispose()
})
await test('registry names survive masking and track late registration and removal', () => {
  const names = new Set(['read', 'run_code', 'extra'])
  let hidden = []
  const tools = {
    names(scope) { assert.equal(scope, agent); return { known: names, restrictable: names } },
    getAll: () => [{ name: 'run_code' }],
    restrict({ deny }) { hidden = deny; return () => { hidden = [] } },
  }
  const agent = { ctx: { get: () => tools } }
  const lock = mountSurfaceLock(agent, () => [], assert.fail)
  assert.deepEqual(hidden, ['extra'])
  assert.equal(hostToolKnown(tools, agent, 'extra'), true)
  names.add('late')
  lock.refresh()
  assert.deepEqual(hidden, ['extra', 'late'])
  names.delete('extra')
  lock.refresh()
  assert.deepEqual(hidden, ['late'])
  assert.equal(hostToolKnown(tools, agent, 'extra'), false)
  lock.dispose()
  assert.deepEqual(hidden, [])
})

await test('missing name views, empty filters and failed cleanup are diagnosed', () => {
  const warnings = []
  const tools = { restrict: () => () => { throw new Error('cleanup') } }
  const lock = mountSurfaceLock({ ctx: { get: () => tools } }, () => [], message => warnings.push(message))
  lock.refresh()
  tools.names = () => ({ restrictable: new Set() })
  lock.refresh()
  tools.names = () => ({ restrictable: new Set(['hidden']) })
  lock.refresh()
  lock.dispose()
  assert.equal(warnings.length, 3)
  assert.match(warnings[0], /missing tools.view and tools.names/)
  assert.match(warnings[1], /no inherited tools/)
  assert.match(warnings[2], /cleanup failed/)
})
report('ptc-surface-lock')

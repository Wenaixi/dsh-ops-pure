import assert from 'node:assert/strict'
import { presetOf } from '../lib/consumer/identity.js'

const calls = []
const warnings = []
// The public read path: the session's own read-only view, no service in between.
const view = { getState(key) {
  calls.push('view')
  return key === 'agentPreset' ? { value: 'projected', meta: { error: false } } : undefined
} }
const session = { header: { agentPreset: 'header' }, readonlyView: () => view }
const agent = { ctx: {}, session }
const registry = { composedPreset(ctx) {
  calls.push('registry')
  return ctx === agent.ctx ? 'composed' : undefined
} }
// Stand-in for the deprecated sessionProjections.stateOf(session, key): the fix
// must never reach it, so any call is recorded as the warning it would emit.
const legacy = { stateOf() {
  warnings.push('deprecated sessionProjections.stateOf')
  calls.push('legacy')
  return 'old'
} }
function data(value, error = false) {
  return { getState(subject, key) {
    calls.push('data')
    if (subject !== view || key !== 'agentPreset' || value === undefined) return undefined
    return { value, meta: { seq: 0, stateVersion: 1, registered: true, error } }
  } }
}
function check(services, expected, reads, subject = agent) {
  calls.length = 0
  assert.equal(presetOf({ get: name => services[name] }, subject), expected)
  assert.deepEqual(calls, reads)
}

const both = { sessionData: data('new'), sessionProjections: legacy }
check({ ...both, agentPresets: registry }, 'composed', ['registry'])
check(both, 'new', ['data'])
check({ sessionData: data('new') }, 'new', ['data'])
// Only the session view is available: the projection value is read from it and
// the deprecated service is never touched.
check({ sessionProjections: legacy }, 'projected', ['view'])
check({ ...both, agentPresets: { composedPreset: () => '' } }, 'new', ['data'])
for (const value of [undefined, null, '', 42]) {
  check({ ...both, sessionData: data(value) }, 'projected', ['data', 'view'])
}
check({ ...both, sessionData: data('stale', true) }, 'projected', ['data', 'view'])
check({ sessionData: { getState() { throw new Error('unavailable') } } }, 'projected', ['view'])
check({ sessionData: data(null), sessionProjections: { stateOf: () => undefined } }, 'projected', ['data', 'view'])
check({}, 'projected', ['view'])
check({}, undefined, [], { ctx: {}, session: {} })
assert.deepEqual(warnings, [], 'the deprecated projection reader must never run')

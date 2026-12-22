/**
 * The per-family ownership rows: a disposer removes exactly its own row.
 *
 * `dispose` is called from teardown paths that may run twice (a Cordis effect
 * disposer is registered as idempotent, but the handle is also returned to the
 * caller). Without an active guard the second call splices index -1, which
 * removes the array's last row, still live.
 */
import { Context } from '@deepseek-ai/cordis'
import { ownScopes } from '../lib/publication/ownership.js'
import { assert, test, report } from './lib/harness.mjs'

await test('disposing one ownership row twice never removes another live row', async () => {
  const ctx = new Context()
  try {
    const first = await ownScopes(ctx, 'family', () => {})
    const second = await ownScopes(ctx, 'family', () => {})
    const agent = {}
    assert.equal(second.owns(agent), true, 'the last mounted row owns an unscoped agent')
    first.dispose()
    assert.equal(second.owns(agent), true, 'the remaining row owns the agent after its sibling is gone')
    first.dispose()
    assert.equal(second.owns(agent), true, 'a repeated dispose of the first row must not remove the second')
    second.dispose()
    assert.equal(second.owns(agent), false, 'the second row stops owning once it is disposed itself')
  } finally { await ctx.fiber.dispose() }
})

report('publication-ownership')

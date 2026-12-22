/** 取消分类回归：jobs/files 两桥在准备阶段取消为 CANCELLED，且不启动 worker。 */
import { invoke as fileCall } from '../lib/file/worker.js'
import { invoke as ptcCall } from '../lib/ptc/worker.js'
import { bootHost, shutdown } from './lib/host.mjs'
import { assert, test, report, withTempDir } from './lib/harness.mjs'

await test('jobs bridge preparation cancellation is CANCELLED and never spawns', async () => {
  await withTempDir('authority-jobs-cancel', async root => {
    const { ctx } = await bootHost()
    const controller = new AbortController()
    let spawns = 0
    try {
      await ctx.plugin(inner => inner.provide('sandboxPolicy', { resolve: () => ({ mode: 'read-only', workspaceRoot: root }) }))
      await ctx.plugin(inner => inner.provide('sandbox', { confine: async () => {
        controller.abort()
        throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      } }))
      await ctx.plugin(inner => inner.provide('subprocess', { spawn() { spawns += 1; throw new Error('must not spawn') } }))
      const exec = { agent: { session: { id: 'authority-jobs-cancel', header: { cwd: root } } }, signal: controller.signal }
      const value = await ptcCall(ctx, 'unused', 'result', { action: 'page' }, exec, controller.signal)
      assert.equal(value.status, 'error', JSON.stringify(value))
      assert.equal(value.error.code, 'CANCELLED', JSON.stringify(value))
      assert.equal(value.error.phase, 'preflight')
      assert.equal(value.error.effectState, 'none')
      assert.equal(spawns, 0)
      assert.doesNotMatch(value.error.nextAction, /authority|permission|restore|retry/i)
    } finally { await shutdown(ctx) }
  })
})

await test('files bridge inner cancellation is CANCELLED for reads and replace, and never spawns', async () => {
  for (const tool of ['stat', 'replace']) {
    await withTempDir('authority-files-inner-cancel', async root => {
      const { ctx } = await bootHost()
      const controller = new AbortController()
      const mode = tool === 'replace' ? 'workspace-write' : 'read-only'
      let spawns = 0, resolves = 0
      try {
        await ctx.plugin(inner => inner.provide('sandboxPolicy', { resolve: () => {
          resolves += 1
          if (resolves === 2) {
            controller.abort()
            throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
          }
          return { mode, workspaceRoot: root }
        } }))
        await ctx.plugin(inner => inner.provide('subprocess', { spawn() { spawns += 1; throw new Error('must not spawn') } }))
        const exec = { agent: { session: { id: 'authority-files-inner-' + tool, header: { cwd: root } } }, signal: controller.signal }
        const value = await fileCall(ctx, 'unused', tool, { path: 'data.txt' }, exec, controller.signal)
        assert.equal(resolves >= 2, true, 'the cancellation fired inside invokeTrusted: ' + JSON.stringify(value))
        assert.equal(value.status, 'error', JSON.stringify(value))
        assert.equal(value.error.code, 'CANCELLED', JSON.stringify(value))
        assert.equal(value.error.phase, 'preflight')
        assert.equal(value.error.effectState, 'none')
        assert.equal(spawns, 0)
        assert.doesNotMatch(value.error.nextAction, /authority|permission|restore|retry/i)
      } finally { await shutdown(ctx) }
    })
  }
})

report('cancellation-bridge')

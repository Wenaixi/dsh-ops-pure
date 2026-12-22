/** files 与 jobs 共用的 copy/move 目标凭据围栏（不依赖 native worker）。 */
import path from 'node:path'
import { assert, report, test, withTempDir } from './lib/harness.mjs'
import { bootHost, shutdown } from './lib/host.mjs'
import { credentialDestinationTargets, credentialDestinationVerdict } from '../lib/credential-policy.js'
import { invoke as jobCall } from '../lib/ptc/worker.js'
import { invoke as fileCall } from '../lib/file/worker.js'

async function withHome(home, body) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  try { return await body() } finally {
    if (previous.HOME === undefined) delete process.env.HOME
    else process.env.HOME = previous.HOME
    if (previous.USERPROFILE === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previous.USERPROFILE
  }
}

await test('files and jobs share the same copy/move destination fence', async () => {
  await withTempDir('credential-destinations', async workspace => withHome(workspace, async () => {
    const deniedTargets = [
      '.env',
      'credentials.toml',
      'service-account-prod.json',
      '.ssh/authorized_keys',
      '.aws/credentials',
    ]
    for (const target of deniedTargets) {
      const fileVerdict = credentialDestinationVerdict('copy', { path: 'plain.txt', to: target }, workspace)
      assert.equal(fileVerdict.denied, true, `file copy to ${target}: ${JSON.stringify(fileVerdict)}`)
    }
    for (const op of ['copy', 'move']) {
      for (const target of ['.env', 'credentials.toml', '.ssh/authorized_keys']) {
        for (const action of ['plan', 'run']) {
          const batch = { action, operations: [{ op, path: 'plain.txt', to: target }] }
          const verdict = credentialDestinationVerdict('batch', batch, '/unrelated-cwd', workspace)
          assert.equal(verdict.denied, true, `batch ${action} ${op} -> ${target}: ${JSON.stringify(verdict)}`)
          assert.equal(verdict.target, path.resolve(workspace, target))
        }
      }
    }
    assert.equal(credentialDestinationVerdict('move', { path: 'plain.txt', to: '.ssh/config' }, workspace).denied, true)

    const safe = credentialDestinationVerdict('copy', { path: 'plain.txt', to: 'safe/out.txt' }, workspace)
    assert.deepEqual(safe, { denied: false })
    assert.deepEqual(credentialDestinationTargets('copy', { path: 'plain.txt', to: 'safe/out.txt' }, workspace),
      [path.resolve(workspace, 'safe/out.txt')])
    const safeBatch = { action: 'run', operations: [
      { op: 'copy', path: 'plain.txt', to: 'safe/out.txt' },
      { op: 'move', path: 'plain.txt', to: 'safe/moved.txt' },
      { op: 'remove', path: 'unused.txt' },
    ] }
    assert.deepEqual(credentialDestinationVerdict('batch', safeBatch, '/unrelated-cwd', workspace), { denied: false })
    assert.deepEqual(credentialDestinationTargets('batch', { action: 'resume', id: 'j-fixture' }, workspace, workspace), [],
      'resume carries no inline operations here; its persisted manifest remains worker-authoritative')
  }))
})

await test('jobs and files bridges refuse sensitive destinations before spawning a worker', async () => {
  await withTempDir('credential-bridge-dest', async workspace => withHome(workspace, async () => {
    const { ctx } = await bootHost()
    let spawns = 0
    try {
      await ctx.plugin(inner => inner.provide('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: workspace }) }))
      await ctx.plugin(inner => inner.provide('subprocess', { spawn() { spawns += 1; throw new Error('fake spawn stops after fence') } }))
      const exec = { agent: { session: { id: 'credential-bridge-dest', header: { cwd: workspace } } }, signal: new AbortController().signal }
      const batch = await jobCall(ctx, 'unused', 'batch', { action: 'run', operations: [
        { op: 'copy', path: 'plain.txt', to: 'safe/out.txt' },
        { op: 'move', path: 'plain.txt', to: '.env' },
      ] }, exec, exec.signal)
      assert.equal(batch.error?.code, 'CREDENTIAL_DENIED', JSON.stringify(batch))
      assert.equal(spawns, 0, 'a sensitive batch destination must fail before spawn')

      const files = await fileCall(ctx, 'unused', 'copy', { path: 'plain.txt', to: '.ssh/authorized_keys' }, exec, exec.signal)
      assert.equal(files.error?.code, 'CREDENTIAL_DENIED', JSON.stringify(files))
      assert.equal(spawns, 0, 'a sensitive file destination must fail before spawn')

      const allowed = await fileCall(ctx, 'unused', 'copy', { path: 'plain.txt', to: 'safe/out.txt' }, exec, exec.signal)
      assert.notEqual(allowed.error?.code, 'CREDENTIAL_DENIED', 'a safe destination must pass the fence')
      assert.equal(spawns, 1, 'the safe call reached the spawn step as the positive control')
    } finally { await shutdown(ctx) }
  }))
})

report('credential-destinations')

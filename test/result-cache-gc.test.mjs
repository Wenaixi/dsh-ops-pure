/** Result-cache retention: deferred cleanup ledger, structural sweep and aggregate budgets. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import { spawnSync } from 'node:child_process'
import { assert, test, report, withTempDir, waitFor, PACKAGE_ROOT } from './lib/harness.mjs'
import { bootHost, shutdown } from './lib/host.mjs'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../lib/index.js'
import { DEFAULT_RESULT_CACHE, resolveConfig, resolveResultCacheConfig } from '../lib/config.js'
import { resolveMergedConfig } from '../lib/settings/merged.js'
import { runResultCacheGc, configureResultCacheGc, resultCacheGcConfigured, scheduleStartupResultCacheGc, runConfiguredResultCacheGc } from '../lib/kernel/result-cache-gc.js'
import {
  completeCleanupRoot, listPendingCleanup, markCleanupRootLive, recordCleanupFailure, registerCleanupRoot,
  releaseCleanupRootLive, renameRecordFile, resetCleanupHostBoot, setCleanupRegistryDir,
} from '../lib/kernel/result-cleanup-registry.js'
import { mountResultLifecycle } from '../lib/kernel/result-lifecycle.js'
import { resultStorage } from '../lib/kernel/result-storage.js'

const POSIX = process.platform !== 'win32'
const SNAPSHOT = '11111111-1111-4111-8111-111111111111.json'
const digest = value => createHash('sha256').update(value).digest('hex')
const rootName = seed => `dsh-ops-results-${digest(seed)}`
const shardName = scope => `s-${digest(scope)}`
/** Default budget with the age grace removed: the fixture roots are seconds old, not hours. */
const budget = (overrides = {}) => ({ ...DEFAULT_RESULT_CACHE, maxAgeMs: 0, ...overrides })

function makeRoot(dir, seed, build) {
  const root = path.join(dir, rootName(seed))
  fs.mkdirSync(root, { mode: 0o700 })
  build?.(root)
  return root
}

function makeShard(root, scope, files = {}) {
  const shard = path.join(root, shardName(scope))
  fs.mkdirSync(shard, { mode: 0o700 })
  for (const [name, contents] of Object.entries(files)) fs.writeFileSync(path.join(shard, name), contents, { mode: 0o600 })
  return shard
}

/** Per-test registry isolation; production uses <tmpdir>/dsh-ops-cleanup-registry. */
async function withRegistry(dir, body) {
  setCleanupRegistryDir(dir)
  try { return await body() } finally {
    setCleanupRegistryDir(undefined)
    resetCleanupHostBoot()
  }
}

await test('the shipped retention budget is conservative and the patch section matches the resolver', () => {
  const shipped = resolveConfig({}).resultCache
  assert.deepEqual(shipped, { maxRoots: 0, maxTotalBytes: 0, maxAgeMs: 3600000, sweepEnabled: true })
  const row = parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'cordis.patch.yml'), 'utf8')).flatMap(entry => entry.insert ?? [])[0]
  assert.equal(row.config.resultCache.enabled, true)
  assert.deepEqual(resolveMergedConfig(row.config).resultCache.config, shipped,
    'cordis.patch.yml must repeat the code defaults')
  assert.deepEqual(resolveResultCacheConfig({ maxRoots: 3, maxTotalBytes: 1024, maxAgeMs: 0, sweepEnabled: false }),
    { maxRoots: 3, maxTotalBytes: 1024, maxAgeMs: 0, sweepEnabled: false })
  for (const bad of [{ maxRoots: -1 }, { maxTotalBytes: 1.5 }, { maxAgeMs: '1h' }, { sweepEnabled: 'yes' }, { maxRoot: 1 }]) {
    assert.throws(() => resolveResultCacheConfig(bad))
  }
  // A configured section keeps the switch but nowhere forbids the aggregate limits.
  const configured = resolveMergedConfig({ resultCache: { maxRoots: 2 } })
  assert.equal(configured.resultCache.enabled, true)
  assert.equal(configured.resultCache.config.maxRoots, 2)
})

if (POSIX) await test('the sweep reclaims roots whose cache data is gone and never a live root', () => withTempDir('result-gc-sweep', dir => {
  const empty = makeRoot(dir, 'empty')
  const emptyToo = makeRoot(dir, 'empty-too')
  const lockOnly = makeRoot(dir, 'lock-only', root => makeShard(root, 'one', { lock: '' }))
  const data = makeRoot(dir, 'data', root => makeShard(root, 'two', { lock: '', [SNAPSHOT]: 'x'.repeat(32) }))
  const live = makeRoot(dir, 'live')
  markCleanupRootLive(live)
  try {
    // Two completely empty disposed-session roots, plus the shapes a successful purge leaves:
    // a lock-only shard (retained: the lock inode is the native cross-process identity) and data.
    const swept = runResultCacheGc({ budget: budget(), dir, apply: true, scope: 'all' })
    assert.equal(swept.removed, 2, JSON.stringify(swept.errors))
    assert.equal(fs.existsSync(empty), false)
    assert.equal(fs.existsSync(emptyToo), false)
    assert.equal(fs.existsSync(lockOnly), true, 'a shard that still holds the native lock is retained')
    assert.equal(fs.existsSync(path.join(lockOnly, shardName('one'), 'lock')), true)
    assert.equal(swept.details.find(entry => entry.name === path.basename(lockOnly)).reason, 'blocked-awaiting-authorized-purge')
    assert.equal(fs.existsSync(data), true, 'a root that still holds a snapshot is never reclaimed by default')
    assert.equal(fs.existsSync(live), true, 'the live set is excluded even when the structure looks reclaimable')
    assert.equal(swept.states.data, 1)
    assert.equal(swept.states.live, 1)
    assert.equal(swept.details.find(entry => entry.name === path.basename(live)).reason, 'live-in-this-process')
    assert.equal(swept.details.find(entry => entry.name === path.basename(data)).reason, 'blocked-awaiting-authorized-purge')
    assert.equal(swept.removedBytes, 0)
    assert.deepEqual(swept.errors, [])
  } finally { releaseCleanupRootLive(live) }
  // The same root becomes reclaimable once the session stops using it.
  const after = runResultCacheGc({ budget: budget(), dir, apply: true, scope: 'all' })
  assert.equal(after.removed, 1)
  assert.equal(fs.existsSync(live), false)
}))

// Runs on every platform: Windows has no POSIX mode bits on directories (a synthesized 0o666),
// so a privacy check that reads them judged every root a foreign owner and the sweep reclaimed
// nothing there. The lock-only shape is what a disposed session leaves behind.
await test('a lock-only root keeps its native lock on every platform while an empty root is reclaimed', () => withTempDir('result-gc-lock-only', dir => {
  const lockOnly = makeRoot(dir, 'lock-only-everywhere', root => makeShard(root, 'one', { lock: '' }))
  const empty = makeRoot(dir, 'empty-everywhere')
  const swept = runResultCacheGc({ budget: budget(), dir, apply: true, scope: 'all' })
  const entry = swept.details.find(item => item.name === path.basename(lockOnly))
  assert.equal(entry?.state, 'lock-only')
  assert.equal(entry?.reason, 'blocked-awaiting-authorized-purge')
  assert.equal(swept.removed, 1, JSON.stringify(swept.details))
  assert.equal(fs.existsSync(empty), false, 'a completely empty root is still reclaimed')
  assert.equal(fs.existsSync(lockOnly), true, 'the shard that holds the lock is retained')
  assert.equal(fs.existsSync(path.join(lockOnly, shardName('one'))), true, 'its shard directory is retained too')
  assert.equal(fs.existsSync(path.join(lockOnly, shardName('one'), 'lock')), true,
    'the lock inode is the cross-process serialization identity and is never removed')
}))

if (POSIX) await test('reclaim plans without deleting until apply is requested', () => withTempDir('result-gc-dry-run', dir => {
  const empty = makeRoot(dir, 'dry-run')
  const planned = runResultCacheGc({ budget: budget(), dir, scope: 'all' })
  assert.equal(planned.applied, false)
  assert.equal(planned.reclaimable, 1)
  assert.equal(planned.removed, 0)
  assert.equal(planned.planned, 1)
  assert.equal(fs.existsSync(empty), true, 'a status pass never removes a root')
  const applied = runResultCacheGc({ budget: budget(), dir, scope: 'all', apply: true })
  assert.equal(applied.removed, 1)
  assert.equal(fs.existsSync(empty), false)
}))

if (POSIX) await test('structure validation skips symlinks, forged names, foreign modes and unknown contents', () => withTempDir('result-gc-structure', dir => {
  fs.mkdirSync(path.join(dir, 'elsewhere'), { mode: 0o700 })
  const target = path.join(dir, 'elsewhere')
  const link = path.join(dir, rootName('symlink'))
  fs.symlinkSync(target, link)
  const forged = path.join(dir, 'dsh-ops-results-not-a-digest')
  fs.mkdirSync(forged, { mode: 0o700 })
  const unknownEntry = makeRoot(dir, 'unknown-entry', root => { fs.writeFileSync(path.join(root, 'notes.txt'), 'keep me', { mode: 0o600 }) })
  const unknownShardFile = makeRoot(dir, 'unknown-shard-file', root => makeShard(root, 'three', { arbitrary: 'keep me' }))
  const publicMode = makeRoot(dir, 'public-mode')
  fs.chmodSync(publicMode, 0o750)
  const swept = runResultCacheGc({ budget: budget(), dir, apply: true, scope: 'all' })
  assert.equal(swept.removed, 0)
  assert.equal(fs.existsSync(link), true)
  assert.equal(fs.existsSync(forged), true)
  assert.equal(fs.existsSync(unknownEntry), true, 'one unknown name skips the whole root')
  assert.equal(fs.existsSync(unknownShardFile), true)
  assert.equal(fs.existsSync(publicMode), true)
  assert.equal(swept.scanned, 4, 'a forged name is never even considered a root')
  const reasons = new Map(swept.details.map(entry => [entry.name, [entry.state, entry.reason]]))
  assert.deepEqual(reasons.get(path.basename(link)), ['unknown', 'not-a-directory'])
  assert.deepEqual(reasons.get(path.basename(unknownEntry)), ['unknown', 'unknown-entry'])
  assert.deepEqual(reasons.get(path.basename(unknownShardFile)), ['unknown', 'unknown-entry'])
  assert.deepEqual(reasons.get(path.basename(publicMode)), ['unknown', 'foreign-owner'])
  assert.deepEqual(swept.errors, [])
}))

if (POSIX) await test('data-bearing roots are reported as blocked and never removed, even over budget', () => withTempDir('result-gc-budget', dir => {
  const older = makeRoot(dir, 'older', root => makeShard(root, 'four', { [SNAPSHOT]: 'x'.repeat(16) }))
  const newer = makeRoot(dir, 'newer', root => makeShard(root, 'five', { [SNAPSHOT]: 'y'.repeat(16) }))
  const past = new Date(Date.now() - 86_400_000)
  fs.utimesSync(older, past, past)
  const reported = runResultCacheGc({ budget: budget(), dir, apply: true, scope: 'all' })
  assert.equal(reported.removed, 0, 'both aggregate budgets are 0: report only')
  assert.equal(reported.overBudget, false)
  assert.equal(reported.reclaimable, 0)
  assert.equal(reported.details.find(entry => entry.name === path.basename(older)).reason, 'blocked-awaiting-authorized-purge')
  assert.equal(fs.existsSync(older), true)
  const bounded = runResultCacheGc({ budget: budget({ maxRoots: 1 }), dir, apply: true, scope: 'all' })
  assert.equal(bounded.overBudget, true)
  assert.equal(bounded.removed, 0, 'the sweep never deletes a root that still holds snapshot data')
  assert.equal(bounded.reclaimable, 0)
  for (const root of [older, newer]) {
    assert.equal(fs.existsSync(root), true)
    assert.equal(bounded.details.find(entry => entry.name === path.basename(root)).reason, 'blocked-over-budget')
  }
  const bytes = runResultCacheGc({ budget: budget({ maxTotalBytes: 8 }), dir, apply: true, scope: 'all' })
  assert.equal(bytes.overBudget, true)
  assert.equal(bytes.removed, 0)
  assert.equal(fs.existsSync(older), true)
  assert.equal(fs.existsSync(newer), true)
}))

// Runs on every platform: the Windows temp directory has no POSIX mode bits, so a POSIX-only
// privacy check silently disabled the whole ledger there (the Windows CI leg found exactly that).
await test('the ledger records, updates and clears a root on this platform', () => withTempDir('result-gc-ledger', dir => {
  const root = path.join(dir, rootName('ledger-root'))
  setCleanupRegistryDir(path.join(dir, 'registry'))
  try {
    assert.ok(registerCleanupRoot(root, { sessionHeading: 'heading', workspaceRoot: dir }))
    assert.deepEqual(listPendingCleanup().map(record => record.root), [root])
    const failed = recordCleanupFailure(root, 'timeout')
    assert.equal(failed.attempts, 1)
    assert.equal(listPendingCleanup()[0].lastReason, 'timeout')
    completeCleanupRoot(root)
    assert.deepEqual(listPendingCleanup(), [])
  } finally {
    resetCleanupHostBoot()
    setCleanupRegistryDir(undefined)
  }
}))

await test('a record rename retries the sharing window but never a permanent failure', () => {
  const waits = []
  let attempts = 0
  const busy = () => {
    attempts += 1
    if (attempts < 3) { const error = new Error('sharing violation'); error.code = 'EPERM'; throw error }
  }
  renameRecordFile('from.tmp', 'to.json', { rename: busy, wait: ms => waits.push(ms), delays: [10, 20, 30] })
  assert.equal(attempts, 3, 'a transient sharing error is retried within the bound')
  assert.deepEqual(waits, [10, 20])
  let hard = 0
  const missing = () => { hard += 1; const error = new Error('gone'); error.code = 'ENOENT'; throw error }
  assert.throws(() => renameRecordFile('a.tmp', 'b.json', { rename: missing, wait: () => assert.fail('must not wait for a permanent failure') }))
  assert.equal(hard, 1)
  let exhausted = 0
  const alwaysBusy = () => { exhausted += 1; const error = new Error('sharing violation'); error.code = 'EBUSY'; throw error }
  assert.throws(() => renameRecordFile('x.tmp', 'y.json', { rename: alwaysBusy, wait: () => undefined, delays: [10, 20] }))
  assert.equal(exhausted, 3, 'the retry budget is bounded')
})

if (POSIX) await test('a pre-created registry directory is refused unless it is private and ours', () => withTempDir('result-gc-registry-dir', dir => {
  const send = (registry, seed) => {
    setCleanupRegistryDir(registry)
    try { return registerCleanupRoot(path.join(dir, 'dsh-ops-results-' + seed.repeat(64)), { sessionHeading: 'heading', workspaceRoot: dir }) }
    finally { setCleanupRegistryDir(undefined) }
  }
  const publicDir = path.join(dir, 'public')
  fs.mkdirSync(publicDir, { mode: 0o755 }); fs.chmodSync(publicDir, 0o755)
  assert.equal(send(publicDir, 'b'), undefined, 'a world-traversable ledger directory is never written into')
  assert.deepEqual(fs.readdirSync(publicDir), [])
  const target = path.join(dir, 'target'); fs.mkdirSync(target, { mode: 0o700 }); fs.chmodSync(target, 0o700)
  const link = path.join(dir, 'linked')
  fs.symlinkSync(target, link)
  assert.equal(send(link, 'c'), undefined, 'a symlinked ledger directory is refused')
  assert.deepEqual(fs.readdirSync(target), [])
  const good = path.join(dir, 'good'); fs.mkdirSync(good, { mode: 0o700 }); fs.chmodSync(good, 0o700)
  assert.ok(send(good, 'd'), 'a private current-user directory accepts the record')
  assert.equal(fs.readdirSync(good).length, 1)
}))

if (POSIX) await test('a pending record survives a restart, reclaims its root and is then cleared', () => withTempDir('result-gc-pending', async dir => {
  const registry = path.join(dir, 'registry'), roots = path.join(dir, 'roots')
  fs.mkdirSync(roots, { mode: 0o700 })
  const pendingRoot = makeRoot(roots, 'pending')
  const missingRoot = path.join(roots, rootName('missing'))
  await withRegistry(registry, () => {
    assert.ok(registerCleanupRoot(pendingRoot, { sessionHeading: digest('session-a'), workspaceRoot: dir }))
    assert.ok(registerCleanupRoot(missingRoot, { sessionHeading: digest('session-b'), workspaceRoot: dir }))
    const before = listPendingCleanup().map(record => record.root)
    assert.deepEqual(before.sort(), [missingRoot, pendingRoot].sort())
    // Simulate the next host process: same ledger directory, new boot identity.
    resetCleanupHostBoot()
    assert.equal(listPendingCleanup().length, 2, 'a start-up reload sees the previous process records')
    const swept = runResultCacheGc({ budget: budget(), dir: roots, apply: true, scope: 'all' })
    assert.equal(swept.removed, 1)
    assert.equal(fs.existsSync(pendingRoot), false)
    assert.deepEqual(listPendingCleanup(), [], 'a completed cleanup and a vanished root both leave no record')
  })
}))

if (POSIX) await test('a root removed behind the session is recreated instead of failing the next call', () => withTempDir('result-gc-self-heal', async dir => {
  await withRegistry(path.join(dir, 'registry'), async () => {
    const ctx = { get: () => undefined, logger: { warn() {} } }
    const session = { id: 'self-heal', header: { cwd: dir } }
    const policy = { mode: 'workspace-write', workspaceRoot: dir, sessionId: session.id }
    const first = await resultStorage(ctx, session, undefined, 'worker', 'result', policy, [], false)
    assert.ok(first)
    try {
      assert.equal(fs.existsSync(first.root), true)
      fs.rmSync(first.root, { recursive: true, force: true })
      const second = await resultStorage(ctx, session, undefined, 'worker', 'result', policy, [], false)
      assert.equal(second.root, first.root, 'the same session keeps its cache identity')
      assert.equal(fs.existsSync(second.root), true, 'a removed root is recreated before the worker sees it')
    } finally {
      completeCleanupRoot(first.root)
      fs.rmSync(first.root, { recursive: true, force: true })
    }
  })
}))

if (POSIX) await test('the plugin lifecycle sweeps at start-up and again when the last owner unloads', () => withTempDir('result-gc-lifecycle', async dir => {
  const roots = path.join(dir, 'roots')
  fs.mkdirSync(roots, { mode: 0o700 })
  await withRegistry(path.join(dir, 'registry'), async () => {
    configureResultCacheGc(budget(), { dir: roots, startupDelayMs: 0 })
    const { ctx } = await bootHost()
    try {
      const startupRoot = makeRoot(roots, 'startup')
      markCleanupRootLive(startupRoot); releaseCleanupRootLive(startupRoot)
      const fiber = await ctx.plugin(inner => mountResultLifecycle(inner))
      await waitFor(() => !fs.existsSync(startupRoot), { what: 'the start-up retention sweep' })
      const unloadRoot = makeRoot(roots, 'unload')
      markCleanupRootLive(unloadRoot); releaseCleanupRootLive(unloadRoot)
      await fiber.dispose()
      assert.equal(fs.existsSync(unloadRoot), false, 'the shutdown sweep reclaims roots this process created')
    } finally {
      configureResultCacheGc(undefined)
      await shutdown(ctx)
    }
  })
}))

await test('unloading cancels the pending start-up sweep and the next activation schedules its own', () => withTempDir('result-gc-reconfigure', async dir => {
  const first = path.join(dir, 'first'), second = path.join(dir, 'second')
  fs.mkdirSync(first, { mode: 0o700 }); fs.mkdirSync(second, { mode: 0o700 })
  const firstRoot = makeRoot(first, 'startup-unloaded')
  configureResultCacheGc(budget(), { dir: first, startupDelayMs: 50 })
  scheduleStartupResultCacheGc()
  // The component unloads inside the delay window: its timer captured the old budget
  // and directory, so it must be cancelled rather than run after the plugin is gone.
  configureResultCacheGc(undefined)
  const secondRoot = makeRoot(second, 'startup-remounted')
  configureResultCacheGc(budget(), { dir: second, startupDelayMs: 0 })
  scheduleStartupResultCacheGc()
  try {
    // A stale timer would still be pending and would make this schedule a no-op.
    await waitFor(() => !fs.existsSync(secondRoot), { timeoutMs: 1000, what: 'the remounted start-up sweep' })
  } finally { configureResultCacheGc(undefined) }
  // Past the old 50 ms deadline: the unloaded activation's sweep must never have run.
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(fs.existsSync(firstRoot), true, 'the unloaded activation never sweeps its captured directory')
}))

// #16: an overlap that turns sweeping off cancels the pending start-up sweep, and
// its unload then restores the sweep-enabled activation. The cancelled sweep is
// still owed and must be re-armed under the restored budget, or the start-up
// sweep is lost for the whole process.
await test('a start-up sweep cancelled by a sweep-disabled overlap is re-armed when that overlap unloads', () => withTempDir('result-gc-owed-sweep', async dir => {
  const root = makeRoot(dir, 'owed-sweep')
  const restoreEnabled = configureResultCacheGc(budget(), { dir, startupDelayMs: 20 })
  scheduleStartupResultCacheGc()
  const restoreDisabled = configureResultCacheGc(budget({ sweepEnabled: false }), { dir, startupDelayMs: 20 })
  try {
    restoreDisabled()
    await waitFor(() => !fs.existsSync(root), { timeoutMs: 1000, what: 'the re-armed start-up sweep' })
  } finally {
    restoreEnabled()
    configureResultCacheGc(undefined)
  }
}))

// #31: two sweep-disabled activations stack and the inner restore lands on the
// other disabled one. The owed start-up sweep must survive that restore too, or
// the final restore to the enabled budget has nothing left to re-arm.
await test('a start-up sweep stays owed through nested sweep-disabled restores', () => withTempDir('result-gc-owed-nested', async dir => {
  const root = makeRoot(dir, 'owed-nested')
  const restoreEnabled = configureResultCacheGc(budget(), { dir, startupDelayMs: 20 })
  scheduleStartupResultCacheGc()
  const restoreDisabledOne = configureResultCacheGc(budget({ sweepEnabled: false }), { dir, startupDelayMs: 20 })
  const restoreDisabledTwo = configureResultCacheGc(budget({ sweepEnabled: false }), { dir, startupDelayMs: 20 })
  try {
    restoreDisabledTwo()
    restoreDisabledOne()
    await waitFor(() => !fs.existsSync(root), { timeoutMs: 1000, what: 'the sweep owed through two disabled restores' })
  } finally {
    restoreEnabled()
    configureResultCacheGc(undefined)
  }
}))

await test('a second activation keeps the process-wide retention budget after the first unloads', async () => {
  // The configured budget is one process-wide slot, shared by every root this
  // process mounts. Unloading one root must not clear it while another is live.
  const first = new Context(), second = new Context()
  try {
    await apply(first, {})
    assert.equal(resultCacheGcConfigured(), true, 'the first activation installs the budget')
    await apply(second, {})
    await first.fiber.dispose()
    assert.equal(resultCacheGcConfigured(), true, 'a still-active activation keeps the budget')
    await second.fiber.dispose()
    assert.equal(resultCacheGcConfigured(), false, 'the last unload clears the process-wide slot')
  } finally {
    await first.fiber.dispose()
    await second.fiber.dispose()
  }
})

// #16: a fiber that is already unloading rejects effect registration
// (INACTIVE_EFFECT). The budget and its user count must live inside that effect;
// installed before it, a rejection would leave the process-wide slot configured
// forever with no owner left to clear it.
await test('overlapping activations restore their own budget, in either unload order', () => withTempDir('result-gc-restore', async dir => {
  const roots = path.join(dir, 'roots')
  fs.mkdirSync(roots, { mode: 0o700 })
  // 15 fresh roots: older than nothing, so the age grace keeps them and only the
  // aggregate maxRoots budget can tell 10 from 20.
  for (let index = 0; index < 15; index++) fs.mkdirSync(path.join(roots, rootName('restore-' + index)), { mode: 0o700 })
  const budgetOf = maxRoots => ({ ...DEFAULT_RESULT_CACHE, maxRoots })
  await withRegistry(path.join(dir, 'registry'), async () => {
    const first = configureResultCacheGc(budgetOf(10), { dir: roots })
    const second = configureResultCacheGc(budgetOf(20), { dir: roots })
    assert.equal(runConfiguredResultCacheGc('all')?.overBudget, false, 'the newer activation budget is effective')
    second()
    assert.equal(runConfiguredResultCacheGc('all')?.overBudget, true, 'unloading the newer activation puts the older budget back')
    first()
    assert.equal(runConfiguredResultCacheGc('all'), undefined, 'the last restore clears the slot')
    // Reverse order: the older activation unloads first and must not clear the newer budget.
    const third = configureResultCacheGc(budgetOf(10), { dir: roots })
    const fourth = configureResultCacheGc(budgetOf(20), { dir: roots })
    third()
    assert.equal(runConfiguredResultCacheGc('all')?.overBudget, false, 'unloading the older activation leaves the newer one effective')
    fourth()
    assert.equal(runConfiguredResultCacheGc('all'), undefined)
  })
}))

await test('a retention effect that cannot register installs nothing', async () => {
  configureResultCacheGc(undefined)
  const failing = { effect() { throw new Error('INACTIVE_EFFECT: cannot create effect on inactive context') } }
  await assert.rejects(apply(failing, {}), /INACTIVE_EFFECT/)
  assert.equal(resultCacheGcConfigured(), false, 'a rejected effect must not leave the budget configured')
})

await test('the operator command reports the inventory and removes nothing without --apply', () => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'bin/dsh-ops.mjs'), 'result-cache', ...args], { encoding: 'utf8' })
  const status = cli('status', '--json')
  assert.equal(status.status, 0, status.stderr)
  const listed = JSON.parse(status.stdout)
  assert.equal(listed.action, 'status')
  assert.equal(listed.applied, false)
  assert.equal(listed.removed, 0)
  assert.equal(typeof listed.roots, 'number')
  assert.equal(typeof listed.states.empty, 'number')
  const preview = cli('reclaim')
  assert.equal(preview.status, 0, preview.stderr)
  assert.match(preview.stdout, /Preview only: no root was removed/)
  const refused = cli('nonsense')
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /Expected result-cache status or reclaim/)
})

report('result-cache-gc')

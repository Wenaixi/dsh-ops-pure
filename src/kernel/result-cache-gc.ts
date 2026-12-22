/**
 * Bounded garbage collection for result-cache roots under the system temp directory.
 *
 * A session cache root is created eagerly on the first non-read-only call and named after a
 * one-way digest, so nothing can address it later. The native purge deliberately keeps the root,
 * its `s-<hash>/` directory and the stable lock inode, so even a successful session disposal
 * leaves directory entries behind. This module is the host-side sweep that reclaims them.
 *
 * It never takes the native cache lock and never runs a worker: it validates the directory
 * structure itself (name, no symlink, owner, private mode, whitelisted contents) and only then
 * removes whitelisted names, bottom-up with `rmdir` so a concurrent writer makes the removal
 * fail instead of losing data. Four protections bound what it may touch:
 *
 * 1. the live set of this process is excluded, and an owned-scope sweep only considers roots this
 *    process created;
 * 2. a root must be idle for `maxAgeMs` (owned roots skip the grace during shutdown);
 * 3. every entry must be a whitelisted name — one unknown name skips the whole root;
 * 4. one pass is bounded by a root count and a wall-clock budget, and a failed removal stops it.
 *
 * Two budgets exist. The default only reclaims completely empty roots: a shard that still holds
 * its lock is retained, because the native cache uses that lock inode as the cross-process
 * serialization identity and this sweep never takes the lock, so it cannot prove the inode is
 * unused; `maxRoots`/`maxTotalBytes` are aggregate budgets over every `dsh-ops-results-*` root and
 * stay at 0 ("report only") until an operator opts in. The native 100 MiB session quota is a
 * per-nonce quota and is never used as a global budget here.
 *
 * @module dsh-ops/kernel/result-cache-gc
 */
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import {
  completeCleanupRoot, forgetCleanupRoot, listPendingCleanup, liveCleanupRoots, ownedCleanupRoots,
} from './result-cleanup-registry.js'

/** The only directory name the collector may remove. */
export const RESULT_CACHE_ROOT_NAME = /^dsh-ops-results-[0-9a-f]{64}$/
/** One session scope directory inside a root: `s-<sha256(scope)>`. */
const SHARD_NAME = /^s-[0-9a-f]{64}$/
/** Snapshot or staging name written by the native cache: `<uuid>.json` / `<uuid>.tmp`. */
const SNAPSHOT_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:json|tmp)$/
const LOCK_NAME = 'lock'
const DEFAULT_MAX_ROOTS_PER_TICK = 512
const DEFAULT_MAX_DURATION_MS = 2000
const MAX_REPORTED_ROOTS = 512

/** Operator-visible retention budget; the config resolver owns the shipped defaults. */
export interface ResultCacheBudget {
  /** Aggregate root count over every `dsh-ops-results-*` root; 0 reports without evicting data. */
  maxRoots: number
  /** Aggregate byte count over every `dsh-ops-results-*` root; 0 reports without evicting data. */
  maxTotalBytes: number
  /** Minimum idle time before a root is touched; 0 disables the grace period. */
  maxAgeMs: number
  /** When false the collector reports only and removes nothing. */
  sweepEnabled: boolean
}

/** How a root looks from the outside. */
export type ResultCacheRootState = 'empty' | 'lock-only' | 'data' | 'live' | 'unknown'

/** One scanned root, bounded to plain facts. */
export interface ResultCacheRootReport {
  name: string
  state: ResultCacheRootState
  bytes: number
  files: number
  ageMs: number
  pending: boolean
  reclaimable: boolean
  reason?: string
}

/** What one collector pass found and did. */
export interface ResultCacheGcReport {
  dir: string
  scanned: number
  roots: number
  totalBytes: number
  pending: number
  reclaimable: number
  reclaimableBytes: number
  planned: number
  /** True when an explicitly configured aggregate budget is exceeded; data roots are reported, never removed. */
  overBudget: boolean
  applied: boolean
  removed: number
  removedBytes: number
  retained: number
  durationMs: number
  /** How many scanned roots are in each state; unknown and live roots are not counted as roots. */
  states: Record<ResultCacheRootState, number>
  errors: string[]
  details: ResultCacheRootReport[]
}

/** Collector inputs; production supplies the validated budget. */
export interface ResultCacheGcOptions {
  budget: ResultCacheBudget
  /** Directory that holds `dsh-ops-results-*` roots; defaults to the canonical temp directory. */
  dir?: string
  /** false plans without deleting; true performs the planned removals. */
  apply?: boolean
  /** `all` scans every root; `owned` considers only roots this process created. */
  scope?: 'all' | 'owned'
  now?: number
  /** Bound on removed roots in one pass. */
  maxRootsPerTick?: number
  /** Bound on the wall-clock time spent removing in one pass. */
  maxDurationMs?: number
}

interface Shard { name: string; files: string[] }
interface Inspection {
  name: string
  root: string
  state: ResultCacheRootState
  bytes: number
  files: number
  ageMs: number
  mtimeMs: number
  shards: Shard[]
  reason?: string
}

let configured: ResultCacheBudget | undefined
let configuredDir: string | undefined
let startupDelayMs = 3000
let startupTimer: ReturnType<typeof setTimeout> | undefined
/**
 * A start-up sweep was scheduled, then cancelled by a later activation.
 * Without this the sweep is lost when the cancelling activation applied a
 * sweep-disabled budget: the restore saw no timer and never re-armed it.
 */
let sweepOwed = false

/** One activation's configuration, kept so its restore can put the previous one back. */
interface GcConfiguration {
  readonly budget: ResultCacheBudget | undefined
  readonly dir: string | undefined
  readonly startupDelayMs: number
}
const DEFAULT_STARTUP_DELAY_MS = 3000
const EMPTY_CONFIGURATION: GcConfiguration = { budget: undefined, dir: undefined, startupDelayMs: DEFAULT_STARTUP_DELAY_MS }
/**
 * Live configurations, oldest first. Activations unload in no fixed order, so the
 * effective slot is the top of the list, not the last configure's saved "previous":
 * a restore that is not on top removes only its own entry.
 */
const configurations: GcConfiguration[] = []

function applyConfiguration(configuration: GcConfiguration): void {
  configured = configuration.budget === undefined ? undefined : { ...configuration.budget }
  configuredDir = configuration.dir
  startupDelayMs = configuration.startupDelayMs
}

/**
 * Install the validated budget the result lifecycle should sweep with. An undefined budget
 * disables sweeping, which is what a row without the section, or a test, wants.
 *
 * The returned restore removes exactly this installation: when it was the effective one,
 * the previous live configuration (or none) is applied again and a pending start-up sweep
 * is re-armed under it, so an unloading activation never leaves its own budget behind.
 * @param budget - the validated retention budget.
 * @param options - startup delay override, used by tests.
 * @returns the restore for this installation; idempotent.
 */
export function configureResultCacheGc(budget: ResultCacheBudget | undefined,
  options: { startupDelayMs?: number; dir?: string } = {}): () => void {
  const entry: GcConfiguration = {
    budget: budget === undefined ? undefined : { ...budget },
    dir: options.dir,
    startupDelayMs: options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS,
  }
  configurations.push(entry)
  // An unload cancels the pending start-up sweep: the timer captured the budget and
  // directory of the activation that scheduled it, so letting it run would touch a
  // directory that activation no longer owns and would block the next schedule
  // (there is one timer per process). Re-arm it under the configuration that is
  // effective now, so the sweep still happens exactly once.
  // A sweep that is already owed counts as pending too: without it a later
  // activation could not re-arm the sweep a previous restore left owed.
  const pending = startupTimer !== undefined || sweepOwed
  if (startupTimer !== undefined) {
    clearTimeout(startupTimer)
    startupTimer = undefined
    // The sweep is still owed even when the new budget turns sweeping off:
    // the restore below must be able to re-arm it.
    sweepOwed = true
  }
  applyConfiguration(entry)
  if (pending && configured !== undefined) scheduleStartupResultCacheGc(startupDelayMs)
  let restored = false
  return () => {
    if (restored) return
    restored = true
    const at = configurations.lastIndexOf(entry)
    if (at < 0) return
    const wasEffective = at === configurations.length - 1
    configurations.splice(at, 1)
    if (!wasEffective) return
    const pendingAfter = startupTimer !== undefined || sweepOwed
    if (startupTimer !== undefined) {
      clearTimeout(startupTimer)
      startupTimer = undefined
    }
    applyConfiguration(configurations.at(-1) ?? EMPTY_CONFIGURATION)
    // scheduleStartupResultCacheGc clears sweepOwed once it really schedules:
    // a restore that lands on a sweep-disabled configuration must leave it owed.
    if (pendingAfter && configured !== undefined) scheduleStartupResultCacheGc(startupDelayMs)
  }
}

/** Whether a sweep is configured for this process. */
export function resultCacheGcConfigured(): boolean {
  return configured !== undefined
}

/**
 * Schedule the start-up sweep. It is deferred and unref'd so plugin start is never delayed by
 * scanning the temp directory, and one schedule per process is enough.
 * @param delayMs - override the configured delay.
 * @returns nothing; failures are the collector's own report, never a startup error.
 */
export function scheduleStartupResultCacheGc(delayMs = startupDelayMs): void {
  if (configured === undefined || configured.sweepEnabled !== true || startupTimer !== undefined) return
  const budget = { ...configured }, dir = configuredDir
  startupTimer = setTimeout(() => {
    startupTimer = undefined
    sweepOwed = false
    try { runResultCacheGc({ budget, dir, scope: 'all', apply: true }) } catch { /* best effort by design */ }
  }, Math.max(0, delayMs))
  startupTimer.unref?.()
  sweepOwed = false
}

/** Run the configured sweep now; undefined when no budget is configured. */
export function runConfiguredResultCacheGc(scope: 'all' | 'owned'): ResultCacheGcReport | undefined {
  if (configured === undefined) return undefined
  return runResultCacheGc({ budget: configured, dir: configuredDir, scope, apply: true })
}

function errorText(error: unknown): string {
  return String(error !== null && typeof error === 'object' && 'message' in error ? error.message ?? error : error)
}

function unknownInspection(name: string, root: string, reason: string, mtimeMs = 0, now = Date.now()): Inspection {
  return { name, root, state: 'unknown', bytes: 0, files: 0, ageMs: Math.max(0, now - mtimeMs), mtimeMs, shards: [], reason }
}

/** Private, current-user-owned directory or file — the same rule the native cache enforces. */
function privateOwner(info: fs.Stats): boolean {
  if (info.isSymbolicLink()) return false
  // Windows synthesizes meaningless POSIX mode bits for directories (usually 0o666) and reports
  // uid 0 for every file; its actual boundary is the per-user ACL on the directory, which the
  // native cache verifier owns. The temp directory is per-user there, so no-link is the whole
  // portable check, exactly as result-cleanup-registry decides it for the ledger directory.
  if (process.platform === 'win32') return true
  if ((info.mode & 0o077) !== 0) return false
  return typeof process.getuid !== 'function' || info.uid === process.getuid()
}

function inspectFile(parent: string, name: string): { bytes: number } | undefined {
  try {
    const info = fs.lstatSync(path.join(parent, name))
    if (!info.isFile() || !privateOwner(info) || info.nlink !== 1) return undefined
    return { bytes: info.size }
  } catch { return undefined }
}

/** Validate one root's complete structure; any unknown entry turns the whole root into 'unknown'. */
function inspectRoot(dir: string, name: string, now: number): Inspection {
  const root = path.join(dir, name)
  let rootInfo: fs.Stats
  try { rootInfo = fs.lstatSync(root) } catch (error) { return unknownInspection(name, root, 'unreadable', 0, now) }
  const mtimeMs = rootInfo.mtimeMs
  if (!rootInfo.isDirectory()) return unknownInspection(name, root, 'not-a-directory', mtimeMs, now)
  if (!privateOwner(rootInfo)) return unknownInspection(name, root, 'foreign-owner', mtimeMs, now)
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return unknownInspection(name, root, 'unreadable', mtimeMs, now) }
  const shards: Shard[] = []
  let bytes = 0, files = 0
  for (const entry of entries) {
    if (!SHARD_NAME.test(entry.name)) return unknownInspection(name, root, 'unknown-entry', mtimeMs, now)
    const shardRoot = path.join(root, entry.name)
    let shardInfo: fs.Stats
    try { shardInfo = fs.lstatSync(shardRoot) } catch { return unknownInspection(name, root, 'unreadable', mtimeMs, now) }
    if (!shardInfo.isDirectory() || !privateOwner(shardInfo)) return unknownInspection(name, root, 'foreign-shard', mtimeMs, now)
    let children: fs.Dirent[]
    try { children = fs.readdirSync(shardRoot, { withFileTypes: true }) } catch { return unknownInspection(name, root, 'unreadable', mtimeMs, now) }
    const snapshotNames: string[] = []
    for (const child of children) {
      if (child.name !== LOCK_NAME && !SNAPSHOT_NAME.test(child.name)) return unknownInspection(name, root, 'unknown-entry', mtimeMs, now)
      const checked = inspectFile(shardRoot, child.name)
      if (checked === undefined) return unknownInspection(name, root, 'unknown-entry', mtimeMs, now)
      files += 1; bytes += checked.bytes
      if (child.name !== LOCK_NAME) snapshotNames.push(child.name)
    }
    shards.push({ name: entry.name, files: snapshotNames })
  }
  const state: ResultCacheRootState = shards.length === 0 ? 'empty'
    : shards.every(shard => shard.files.length === 0) ? 'lock-only' : 'data'
  return { name, root, state, bytes, files, ageMs: Math.max(0, now - mtimeMs), mtimeMs, shards }
}

/** Remove only the names the inspection validated: snapshots first, then the directories.
 *  The lock inode is never removed: the native cache relies on it staying stable as the
 *  cross-process serialization identity (cache.rs: "The lock inode remains stable so a concurrent
 *  opener cannot form a second serialization domain"), and this sweep never takes that lock. */
function removeInspectedRoot(inspection: Inspection): void {
  let retainedShard = false
  for (const shard of inspection.shards) {
    const shardRoot = path.join(inspection.root, shard.name)
    if (shard.files.length > 0) for (const name of shard.files) fs.unlinkSync(path.join(shardRoot, name))
    // A shard that still holds its lock is left in place, and so is the root that contains it.
    if (fs.existsSync(path.join(shardRoot, LOCK_NAME))) { retainedShard = true; continue }
    fs.rmdirSync(shardRoot)
  }
  if (!retainedShard) fs.rmdirSync(inspection.root)
}

function defaultDir(): string {
  try { return fs.realpathSync(tmpdir()) } catch { return tmpdir() }
}

/**
 * Scan, plan and (optionally) apply one bounded collection pass.
 * @param options - budget, scope and bounds.
 * @returns the bounded report; never throws for a root it cannot inspect.
 */
export function runResultCacheGc(options: ResultCacheGcOptions): ResultCacheGcReport {
  const now = options.now ?? Date.now()
  const dir = path.resolve(options.dir ?? defaultDir())
  const scope = options.scope ?? 'all'
  const apply = options.apply === true
  const sweepEnabled = options.budget.sweepEnabled === true
  const started = Date.now()
  const live = liveCleanupRoots(), owned = ownedCleanupRoots()
  const pending = listPendingCleanup()
  const pendingRoots = new Set(pending.map(record => record.root))
  const report: ResultCacheGcReport = {
    dir, scanned: 0, roots: 0, totalBytes: 0, pending: pending.length, reclaimable: 0, reclaimableBytes: 0,
    planned: 0, overBudget: false, applied: apply && sweepEnabled, removed: 0, removedBytes: 0, retained: 0, durationMs: 0,
    states: { empty: 0, 'lock-only': 0, data: 0, live: 0, unknown: 0 }, errors: [], details: [],
  }
  let names: string[]
  try { names = fs.readdirSync(dir) } catch (error) {
    report.errors.push(`${dir}: ${errorText(error)}`)
    return report
  }
  const inspected: Inspection[] = []
  for (const name of names) {
    if (!RESULT_CACHE_ROOT_NAME.test(name)) continue
    if (scope === 'owned' && !owned.has(path.join(dir, name))) continue
    report.scanned += 1
    const inspection = inspectRoot(dir, name, now)
    if (live.has(inspection.root)) inspection.state = 'live'
    inspected.push(inspection)
    report.states[inspection.state] += 1
    if (inspection.state !== 'unknown' && inspection.state !== 'live') {
      report.roots += 1
      report.totalBytes += inspection.bytes
    }
  }
  // A pending record whose root is gone owes nothing any more.
  for (const record of pending) {
    if (!fs.existsSync(record.root)) completeCleanupRoot(record.root)
  }
  const budget = options.budget, grace = Math.max(0, budget.maxAgeMs)
  const eligible = (inspection: Inspection): boolean => {
    if (inspection.state === 'unknown' || inspection.state === 'live') return false
    if (scope === 'owned' && owned.has(inspection.root)) return true
    return inspection.ageMs >= grace
  }
  // Only completely empty roots are ever candidates: a root that still holds a snapshot is
  // reclaimed by the authorized session purge (or its deferred retry), and a root whose shards
  // still hold their lock is left to the authorized purge too, because the lock inode is the
  // native cache's cross-process serialization identity and this sweep never takes that lock.
  // The aggregate budgets therefore classify such roots as blocked and report them; they never
  // turn another session's data or lock into a deletion candidate.
  const selected = inspected.filter(inspection => eligible(inspection) && inspection.state === 'empty')
  const overBudget = (budget.maxRoots > 0 && report.roots > budget.maxRoots)
    || (budget.maxTotalBytes > 0 && report.totalBytes > budget.maxTotalBytes)
  report.overBudget = overBudget
  report.reclaimable = selected.length
  report.reclaimableBytes = selected.reduce((sum, inspection) => sum + inspection.bytes, 0)
  report.planned = selected.length
  const selectedNames = new Set(selected.map(inspection => inspection.name))
  for (const inspection of inspected) {
    const entry: ResultCacheRootReport = {
      name: inspection.name, state: inspection.state, bytes: inspection.bytes, files: inspection.files,
      ageMs: inspection.ageMs, pending: pendingRoots.has(inspection.root), reclaimable: selectedNames.has(inspection.name),
    }
    if (inspection.reason !== undefined) entry.reason = inspection.reason
    else if (inspection.state === 'live') entry.reason = 'live-in-this-process'
    else if (inspection.state === 'lock-only') entry.reason = 'blocked-awaiting-authorized-purge'
    else if (inspection.state === 'data' && overBudget) entry.reason = 'blocked-over-budget'
    else if (!entry.reclaimable) entry.reason = inspection.ageMs < grace ? 'within-age-grace' : 'blocked-awaiting-authorized-purge'
    if (report.details.length < MAX_REPORTED_ROOTS) report.details.push(entry)
  }
  const maxRoots = Math.max(1, options.maxRootsPerTick ?? DEFAULT_MAX_ROOTS_PER_TICK)
  const maxDuration = Math.max(1, options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS)
  if (apply && sweepEnabled) for (const inspection of selected) {
    if (report.removed >= maxRoots) break
    if (Date.now() - started > maxDuration) break
    try {
      removeInspectedRoot(inspection)
      completeCleanupRoot(inspection.root)
      report.removed += 1
      report.removedBytes += inspection.bytes
    } catch (error) {
      report.errors.push(`${inspection.name}: ${errorText(error)}`)
      break
    }
  }
  report.retained = inspected.length - report.removed
  report.durationMs = Date.now() - started
  return report
}

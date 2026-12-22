/**
 * The ownership ledger for host-created spill files.
 *
 * The host's `subprocess-local` provider keeps its complete-output spill files
 * "until external cleanup" and never unlinks them itself (the only unlink is
 * the provider discarding its own stream above the 64 MiB cap). It also has no
 * configuration surface that would let this plugin choose the directory, so the
 * only proof of ownership this plugin can ever have is the `spillPath` it
 * reads back at the settlement of a call it made.
 *
 * This module stores exactly those paths. It appends one JSON line per settled
 * stream to `$DSH_HOME/ops-spill-ledger.jsonl` (mode 0600), removes duplicate
 * paths on load and keeps only the most recent {@link MAX_SPILL_LEDGER_ENTRIES}
 * entries. A write failure never fails the command that produced the spill: the
 * entry stays in memory and the degradation is reported once, so a read-only or
 * revoked `DSH_HOME` degrades retention to a per-process report instead of
 * changing command results.
 *
 * The ledger is not a deletion list on its own. `spill-retention.ts` re-checks
 * every entry against the host's directory and file shape before it deletes
 * anything, and never touches a file that is not listed here.
 *
 * @module dsh-ops/shells/spill-ledger
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { dshHome } from '../paths.js'

/** File name of the ledger inside `DSH_HOME`. */
export const SPILL_LEDGER_FILE = 'ops-spill-ledger.jsonl'

/** Maximum entries kept after load and after every append. */
export const MAX_SPILL_LEDGER_ENTRIES = 4096

/** POSIX mode of the ledger file: it only ever names paths, but stays private. */
const LEDGER_MODE = 0o600

/** Cross-process write lock beside the ledger; the whole rewrite runs under it. */
const LOCK_SUFFIX = '.lock'
/** Bounded acquisition: 25 tries with a short synchronous backoff, then degrade. */
const LOCK_ATTEMPTS = 25
const LOCK_RETRY_MS = 20
/** A lock this old is reclaimed even when its recorded holder cannot be checked. */
const LOCK_STALE_MS = 30_000

/** One spill file this plugin's own settlement produced. */
export interface SpillLedgerEntry {
  /** Absolute path the host reported as `spillPath`. */
  path: string
  /** Stream length in bytes at settlement; what the retained file is expected to hold. */
  bytes: number
  /** Recording process id, matching the pid embedded in the host's file name. */
  pid: number
  /** Session whose call produced the stream, when the caller had one. */
  sessionId?: string
  /** Epoch milliseconds of the settlement that recorded the entry. */
  recordedAt: number
  /** Last deletion failure, retained so the next pass retries instead of forgetting. */
  lastError?: string
}

/** Construction seams; the defaults are the production ones. */
export interface SpillLedgerOptions {
  /** Entry cap; tests use a small one instead of writing 4096 lines. */
  maxEntries?: number
  /** Clock seam. */
  now?: () => number
  /** Called at most once when the ledger can no longer write to disk. */
  report?: (message: string) => void
}

/** What {@link SpillLedger.record} accepts from a settlement. */
export interface SpillLedgerRecord {
  path: string
  bytes: number
  pid?: number
  sessionId?: string
}

/**
 * The ledger path for one environment.
 * @param env - the environment to resolve `DSH_HOME` from.
 * @returns the absolute ledger file path.
 */
export function spillLedgerFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(dshHome(env), SPILL_LEDGER_FILE)
}

/**
 * Read one ledger line, rejecting anything a compromised or truncated file
 * could put there. A malformed line is skipped, never trusted.
 * @param line - one JSONL line.
 * @returns the validated entry, or undefined.
 */
function parseLedgerLine(line: string): SpillLedgerEntry | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.path !== 'string' || raw.path === '' || !path.isAbsolute(raw.path)) return undefined
  if (typeof raw.bytes !== 'number' || !Number.isFinite(raw.bytes) || raw.bytes < 0) return undefined
  if (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return undefined
  if (typeof raw.recordedAt !== 'number' || !Number.isFinite(raw.recordedAt)) return undefined
  if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') return undefined
  if (raw.lastError !== undefined && typeof raw.lastError !== 'string') return undefined
  return {
    path: raw.path,
    bytes: raw.bytes,
    pid: raw.pid,
    recordedAt: raw.recordedAt,
    ...(raw.sessionId === undefined ? {} : { sessionId: raw.sessionId }),
    ...(raw.lastError === undefined ? {} : { lastError: raw.lastError }),
  }
}

/**
 * Describe a filesystem error without leaking a stack into a report.
 * @param error - the thrown value.
 * @returns a compact code-and-message description.
 */
export function describeSpillError(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error)
  const code = 'code' in error && typeof error.code === 'string' ? error.code + ': ' : ''
  const message = 'message' in error ? String(error.message ?? '') : String(error)
  return code + message
}

/** Order entries oldest first; ties keep path order so a pass is deterministic. */
function oldestFirst(a: SpillLedgerEntry, b: SpillLedgerEntry): number {
  return a.recordedAt - b.recordedAt || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
}

/** Synchronous bounded backoff: this module runs inside settlement, which cannot await. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Whether a recorded lock holder still exists; an unreadable owner counts as alive. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return isCode(error, 'EPERM') }
}

/**
 * The settled-spill ledger.
 *
 * Construction is side-effect free; the file is read on first use and written
 * with an append plus an atomic rewrite when the entry cap or a state change
 * requires compaction.
 */
export class SpillLedger {
  /** Absolute path of the JSONL file. */
  readonly file: string
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly report: ((message: string) => void) | undefined
  private readonly entriesByPath = new Map<string, SpillLedgerEntry>()
  /** 本地已修改、需在下次持锁写盘时覆盖磁盘的条目。 */
  private readonly dirty = new Set<string>()
  /** 本地已删除、不得被后续合并重新带回磁盘的路径。 */
  private readonly tombstones = new Set<string>()
  private loaded = false
  private degradedReason: string | null = null
  private reported = false
  private directoryReady = false
  private modeChecked = false

  constructor(file: string, options: SpillLedgerOptions = {}) {
    this.file = file
    this.maxEntries = Math.max(1, options.maxEntries ?? MAX_SPILL_LEDGER_ENTRIES)
    this.now = options.now ?? (() => Date.now())
    this.report = options.report
  }

  /**
   * Load and normalise the file once: malformed lines are dropped, the last
   * record for one path wins and only the newest entries survive the cap.
   * @returns nothing; entries are available through {@link entries}.
   */
  load(): void {
    if (this.loaded) return
    this.loaded = true
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      // A missing ledger is the normal first run. Anything else (a directory in
      // its place, revoked permissions) is a degradation worth reporting once.
      if (!isCode(error, 'ENOENT')) this.degrade(`read failed: ${describeSpillError(error)}`)
      return
    }
    const seen = new Map<string, SpillLedgerEntry>()
    let malformed = 0
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const entry = parseLedgerLine(line)
      if (entry === undefined) {
        malformed++
        continue
      }
      // Re-insert so the most recent occurrence keeps the newest position.
      seen.delete(entry.path)
      seen.set(entry.path, entry)
    }
    const all = [...seen.values()].sort(oldestFirst)
    const kept = all.length > this.maxEntries ? all.slice(all.length - this.maxEntries) : all
    for (const entry of kept) this.entriesByPath.set(entry.path, entry)
    // Compact a file that carried duplicates, malformed lines or excess entries.
    if (malformed > 0 || kept.length !== all.length || this.rawEntryCount(text) !== kept.length) this.rewrite()
  }

  /**
   * Every retained entry, oldest first.
   * @returns a fresh snapshot; mutating it does not change the ledger.
   */
  entries(): SpillLedgerEntry[] {
    this.load()
    return [...this.entriesByPath.values()].sort(oldestFirst)
  }

  /** The one degradation reason, or null while the ledger can still write. */
  degraded(): string | null {
    return this.degradedReason
  }

  /**
   * Record one settled spill. Duplicate paths replace the previous entry.
   * A write failure degrades to memory without throwing.
   * @param input - the settled path and its facts.
   * @returns nothing.
   */
  record(input: SpillLedgerRecord): void {
    if (input === null || typeof input !== 'object') return
    if (typeof input.path !== 'string' || input.path === '' || !path.isAbsolute(input.path)) return
    this.load()
    const bytes = typeof input.bytes === 'number' && Number.isFinite(input.bytes) && input.bytes >= 0 ? input.bytes : 0
    const pid = typeof input.pid === 'number' && Number.isSafeInteger(input.pid) && input.pid > 0 ? input.pid : process.pid
    const entry: SpillLedgerEntry = {
      path: input.path,
      bytes,
      pid,
      recordedAt: Math.round(this.now()),
      ...(typeof input.sessionId === 'string' && input.sessionId !== '' ? { sessionId: input.sessionId } : {}),
    }
    this.entriesByPath.set(entry.path, entry)
    this.dirty.add(entry.path)
    this.tombstones.delete(entry.path)
    if (this.entriesByPath.size > this.maxEntries) {
      const all = this.entries()
      for (const stale of all.slice(0, all.length - this.maxEntries)) {
        this.entriesByPath.delete(stale.path)
        this.dirty.delete(stale.path)
      }
      this.rewrite()
      return
    }
    this.appendLine(entry)
  }

  /**
   * Drop entries whose files are gone or were just deleted.
   * @param paths - the paths to forget.
   * @returns nothing.
   */
  forget(paths: readonly string[]): void {
    if (paths.length === 0) return
    this.load()
    const removed: string[] = []
    for (const file of paths) {
      this.entriesByPath.delete(file)
      this.dirty.delete(file)
      this.tombstones.add(file)
      removed.push(file)
    }
    // The removed paths are excluded from the merged rewrite: another process may
    // still have them on disk, and re-reading alone would resurrect them.
    if (removed.length > 0) this.rewrite()
  }

  /**
   * Keep entries whose deletion failed, with the failure attached.
   * @param failures - the paths and their errors.
   * @returns nothing.
   */
  noteFailures(failures: readonly { path: string; error: string }[]): void {
    if (failures.length === 0) return
    this.load()
    let changed = false
    for (const failure of failures) {
      const entry = this.entriesByPath.get(failure.path)
      if (entry === undefined) continue
      this.entriesByPath.set(failure.path, { ...entry, lastError: failure.error })
      this.dirty.add(failure.path)
      changed = true
    }
    if (changed) this.rewrite()
  }

  /** Force the in-memory state to disk (used after a pass changed entries). */
  flush(): void {
    this.load()
    this.rewrite()
  }

  /** Append one record; on failure keep the memory entry and report once. */
  private appendLine(entry: SpillLedgerEntry): void {
    try {
      this.ensureDirectory()
      const appended = this.withWriteLock(() => {
        fs.appendFileSync(this.file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: LEDGER_MODE })
        return true
      })
      if (appended === undefined) return
      this.dirty.delete(entry.path)
      this.ensureMode()
    } catch (error) {
      this.degrade(`append failed: ${describeSpillError(error)}`)
    }
  }

  /**
   * Write the whole state atomically, merging with what other hosts appended.
   *
   * A DSH home can be shared by several host processes. Overwriting the file with
   * this process's memory snapshot would erase their just-appended records (and the
   * spill files would then never be cleaned). Under an exclusive lock the file is
   * therefore re-read and merged by path - a newer on-disk record wins, every other
   * process's entry is kept - and only then written with tmp+rename.
   */
  private rewrite(): void {
    const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`
    try {
      this.ensureDirectory()
      const kept = this.withWriteLock(() => {
        const merged = this.readDiskEntries()
        for (const file of this.tombstones) merged.delete(file)
        for (const file of this.dirty) {
          const entry = this.entriesByPath.get(file)
          if (entry === undefined) {
            merged.delete(file)
            continue
          }
          const onDisk = merged.get(entry.path)
          // A record another process wrote later than our snapshot wins; our own
          // state wins otherwise (it carries this process's deletions and failures).
          if (onDisk !== undefined && onDisk.recordedAt > entry.recordedAt) continue
          merged.set(entry.path, entry)
        }
        const all = [...merged.values()].sort(oldestFirst)
        const bounded = all.length > this.maxEntries ? all.slice(all.length - this.maxEntries) : all
        const body = bounded.length === 0 ? '' : bounded.map(entry => JSON.stringify(entry)).join('\n') + '\n'
        fs.writeFileSync(temporary, body, { encoding: 'utf8', mode: LEDGER_MODE })
        fs.renameSync(temporary, this.file)
        return bounded
      })
      if (kept === undefined) return
      // Adopt the merged view: entries other hosts added are now part of this
      // process's ledger too, so a later snapshot does not drop them again.
      this.entriesByPath.clear()
      for (const entry of kept) this.entriesByPath.set(entry.path, entry)
      this.dirty.clear()
      this.tombstones.clear()
      this.modeChecked = false
      this.ensureMode()
    } catch (error) {
      try { fs.rmSync(temporary, { force: true }) } catch { /* best effort */ }
      this.degrade(`write failed: ${describeSpillError(error)}`)
    }
  }

  /** Read and normalise the file on disk; a missing file is an empty ledger. */
  private readDiskEntries(): Map<string, SpillLedgerEntry> {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if (isCode(error, 'ENOENT')) return new Map()
      throw error
    }
    const entries = new Map<string, SpillLedgerEntry>()
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const entry = parseLedgerLine(line)
      if (entry === undefined) continue
      entries.delete(entry.path)
      entries.set(entry.path, entry)
    }
    return entries
  }

  /**
   * Run one write under the cross-process lock; bounded retries, stale recovery.
   * @param body - the write, executed while the lock file exists.
   * @returns the body's value, or undefined when the lock could not be taken.
   */
  private withWriteLock<T>(body: () => T): T | undefined {
    const lock = this.file + LOCK_SUFFIX
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      const token = randomUUID()
      let fd: number | undefined
      try {
        fd = fs.openSync(lock, 'wx', LEDGER_MODE)
      } catch (error) {
        if (!isCode(error, 'EEXIST')) {
          this.degrade(`lock failed: ${describeSpillError(error)}`)
          return undefined
        }
        if (this.reclaimStaleLock(lock)) continue
        if (attempt < LOCK_ATTEMPTS - 1) sleepSync(LOCK_RETRY_MS)
        continue
      }
      let created: fs.Stats | undefined
      try {
        created = fs.fstatSync(fd)
        try { fs.fchmodSync(fd, LEDGER_MODE) } catch { /* filesystems without POSIX modes */ }
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: this.now() }))
        fs.closeSync(fd)
        fd = undefined
      } catch (error) {
        if (fd !== undefined) try { fs.closeSync(fd) } catch { /* already closed */ }
        try {
          const current = fs.statSync(lock)
          if (created !== undefined && current.dev === created.dev && current.ino === created.ino) fs.unlinkSync(lock)
        } catch { /* never delete a replacement lock */ }
        this.degrade(`lock write failed: ${describeSpillError(error)}`)
        return undefined
      }
      try {
        return body()
      } finally {
        this.releaseLock(lock, token)
      }
    }
    this.degrade('write skipped: the spill ledger lock stayed held')
    return undefined
  }

  /** 仅当锁仍记录本次持有的 token 时删除，避免误删新持有者替换的锁。 */
  private releaseLock(lock: string, token: string): void {
    try {
      const owner = JSON.parse(fs.readFileSync(lock, 'utf8')) as { token?: unknown }
      if (owner?.token !== token) return
      fs.unlinkSync(lock)
    } catch { /* gone, unreadable or replaced: leave it for its owner/reclaimer */ }
  }

  /**
   * Remove a lock whose holder is provably gone or that is older than the stale window.
   * @param lock - the lock file.
   * @returns whether the lock was reclaimed (the caller retries immediately).
   */
  private reclaimStaleLock(lock: string): boolean {
    let info: fs.Stats
    let text: string
    try {
      info = fs.statSync(lock)
      text = fs.readFileSync(lock, 'utf8')
    } catch (error) {
      // The holder released between our open and stat: retry right away.
      return isCode(error, 'ENOENT')
    }
    let owner: { pid?: unknown } = {}
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) owner = parsed as { pid?: unknown }
    } catch { /* a half-written lock */ }
    const pid = typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0 ? owner.pid : undefined
    // 活 pid 的锁永不按 mtime 回收；只有死 pid 或超过窗口的畸形锁才可回收。
    if (pid !== undefined && processAlive(pid)) return false
    const stale = this.now() - info.mtimeMs > LOCK_STALE_MS
    if (pid === undefined && !stale) return false
    try {
      // 删除前重新核对身份与内容，避免在观察后换入的新锁被误删。
      const again = fs.statSync(lock)
      if (again.dev !== info.dev || again.ino !== info.ino || again.size !== info.size || again.mtimeMs !== info.mtimeMs) return false
      if (fs.readFileSync(lock, 'utf8') !== text) return false
      fs.unlinkSync(lock)
      return true
    } catch (error) {
      return isCode(error, 'ENOENT')
    }
  }

  /** Create `$DSH_HOME` when the first write happens before the host did. */
  private ensureDirectory(): void {
    if (this.directoryReady) return
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
    this.directoryReady = true
  }

  /** Keep the file at 0600 even when it predates this code path. */
  private ensureMode(): void {
    if (this.modeChecked || process.platform === 'win32') return
    try { fs.chmodSync(this.file, LEDGER_MODE) } catch { /* a filesystem without POSIX modes */ }
    this.modeChecked = true
  }

  /** Record once, and never throw out of a command's settlement path. */
  private degrade(reason: string): void {
    if (this.degradedReason === null) this.degradedReason = reason
    if (this.reported) return
    this.reported = true
    try {
      this.report?.(`dsh-ops: spill ledger cannot be written (${reason}); retaining entries in memory for this process only`)
    } catch { /* a hostile reporter must not fail the command */ }
  }

  /** Count non-empty lines to detect a file that needs compaction. */
  private rawEntryCount(text: string): number {
    let count = 0
    for (const line of text.split('\n')) if (line.trim() !== '') count++
    return count
  }
}

/**
 * A code comparison for a thrown filesystem error.
 * @param error - the thrown value.
 * @param code - the code to test.
 * @returns whether the error carries that code.
 */
export function isCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}

const ledgers = new Map<string, SpillLedger>()

/**
 * The process-wide ledger for the current `DSH_HOME`.
 * @param env - the environment to resolve the file from.
 * @returns the shared ledger instance.
 */
export function getSpillLedger(env: NodeJS.ProcessEnv = process.env): SpillLedger {
  const file = spillLedgerFile(env)
  let ledger = ledgers.get(file)
  if (ledger === undefined) {
    ledger = new SpillLedger(file)
    ledgers.set(file, ledger)
  }
  return ledger
}

/**
 * Record one settled stream when the host actually produced a spill file.
 * Never throws: settlement belongs to the command, not to retention.
 * @param input - the settled path and its facts.
 * @returns whether the entry reached the in-memory ledger.
 */
export function recordSettledSpill(input: SpillLedgerRecord): boolean {
  try {
    getSpillLedger().record(input)
    return true
  } catch {
    return false
  }
}

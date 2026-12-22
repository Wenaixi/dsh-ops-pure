/**
 * Where the wizard's catalog lives, and how it reaches the disk.
 *
 * The document is operator data under the DSH home, so it is written the way every
 * other OPS-owned file is: a private directory, a temporary file beside the target, a
 * rename, and a read-back that runs the catalog parser over what actually landed.
 *
 * @module dsh-ops/settings/wizard-file
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ProposedTool } from './wizard-parse.js'

/** Where a catalog document resolves to. */
export interface CatalogTarget { relative: string; absolute: string }

/** One refusal, in the shape the caller reports instead of throwing at the page. */
export interface CatalogRefusal { reason: string }

/**
 * Resolve the row's `toolIndexFile` against the DSH home.
 *
 * The same rules the reader applies, checked before a write instead of after: the
 * path is relative, has no `..` segment, and cannot leave the home. Empty and `.`
 * segments are allowed because `path.resolve` collapses them and the reader
 * (parsePtcConfig plus loadToolIndex) accepts them too; refusing here what the
 * reader opens would reject a working configuration. A configured value that
 * fails here means the reader would refuse the file as well, so writing it could
 * only produce a warning on the next mount.
 * @param userFile - the configured value.
 * @param home - the DSH home.
 * @returns the resolved target, or the reason it cannot be used.
 */
export function resolveCatalogTarget(userFile: string | undefined, home: string): CatalogTarget | CatalogRefusal {
  if (userFile === undefined || userFile.trim() === '') return { reason: 'the ops-ptc row has no toolIndexFile configured' }
  // path.win32.isAbsolute is checked on every platform: the reader refuses a
  // backslash-rooted or drive-relative spelling even on POSIX, where it would
  // otherwise be treated as an ordinary file name.
  if (path.isAbsolute(userFile) || path.win32.isAbsolute(userFile) || /^[A-Za-z]:/u.test(userFile)) {
    return { reason: 'toolIndexFile must be relative to the DSH home' }
  }
  if (userFile.split(/[\\/]+/u).includes('..')) return { reason: 'toolIndexFile must not contain ".." segments' }
  const absolute = path.resolve(home, userFile)
  const root = path.resolve(home)
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return { reason: 'toolIndexFile must stay inside the DSH home' }
  return { relative: userFile, absolute }
}

/**
 * Render the catalog document for accepted entries.
 * @param tools - the entries to write, already reduced to their allowed keys.
 * @returns the JSON text, newline-terminated.
 */
export function catalogDocument(tools: readonly ProposedTool[]): string {
  return JSON.stringify({ version: 2, tools }, null, 2) + '\n'
}

/**
 * Write one file atomically: temporary sibling, then rename.
 *
 * A half-written catalog would be refused by the parser and degrade the whole row to
 * the bundled document, so the rename is what makes the write all-or-nothing.
 *
 * The literal path check in `resolveCatalogTarget` cannot see a symlink: a directory
 * under the home that points elsewhere would put the temporary file — and the rename
 * that follows it — outside the home, which is exactly the boundary the reader
 * enforces with `realpath`. The same boundary is therefore re-checked here, against
 * the resolved parent, after the directory exists.
 * @param absolute - the target file.
 * @param text - the exact contents.
 * @param root - the directory the write must stay inside; omitted by fixtures only.
 */
export function writeCatalogAtomic(absolute: string, text: string, root?: string): void {
  const directory = path.dirname(absolute)
  const temporary = absolute + '.' + process.pid + '.' + randomUUID() + '.tmp'
  const created: string[] = []
  try {
    if (root === undefined) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    } else {
      const realRoot = fs.realpathSync.native(root)
      const inside = (candidate: string): boolean =>
        candidate === realRoot || candidate.startsWith(realRoot + path.sep)
      // 先只读找到最深已存在祖先并校验真实路径，确认安全之前不创建任何目录。
      let ancestor = directory
      const missing: string[] = []
      while (true) {
        try {
          fs.lstatSync(ancestor)
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          const parent = path.dirname(ancestor)
          if (parent === ancestor) throw error
          missing.unshift(path.basename(ancestor))
          ancestor = parent
        }
      }
      let realAncestor: string
      try {
        realAncestor = fs.realpathSync.native(ancestor)
      } catch {
        throw new Error('the catalog directory resolves outside the DSH home')
      }
      if (!inside(realAncestor) || !fs.statSync(ancestor).isDirectory()) {
        throw new Error('the catalog directory resolves outside the DSH home')
      }
      let current = ancestor
      for (const name of missing) {
        current = path.join(current, name)
        fs.mkdirSync(current, { mode: 0o700 })
        created.push(current)
        const info = fs.lstatSync(current)
        const real = fs.realpathSync.native(current)
        if (!info.isDirectory() || info.isSymbolicLink() || !inside(real)) {
          throw new Error('the catalog directory resolves outside the DSH home')
        }
      }
      if (!inside(fs.realpathSync.native(directory))) {
        throw new Error('the catalog directory resolves outside the DSH home')
      }
      try {
        // A symlink here is replaced by the rename rather than followed, but the reader
        // refuses a symlinked document, so overwriting one silently would hide the fact
        // that the operator pointed the row somewhere it will never load.
        if (!fs.lstatSync(absolute).isFile()) throw new Error('the catalog path exists and is not a regular file')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    fs.writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    if (root !== undefined) {
      // Re-check immediately before the rename. Node offers no openat-style write, so a
      // process that swaps a directory for a symlink between the first check and this one
      // cannot be excluded outright; re-resolving here narrows the window to the rename
      // itself, and the trust boundary is the operator's own home either way — the reader
      // makes the same assumption when it realpaths the document.
      const realRoot = fs.realpathSync.native(root)
      const realParent = fs.realpathSync.native(path.dirname(temporary))
      if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
        throw new Error('the catalog directory resolves outside the DSH home')
      }
    }
    fs.renameSync(temporary, absolute)
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }) } catch { /* the rename never happened; nothing else to clean */ }
    // 只回滚本次新建的空目录，既有目录或含并发写入的目录绝不能被递归删除。
    for (const directory of created.reverse()) {
      try { fs.rmdirSync(directory) } catch { /* keep non-empty or concurrently claimed directories */ }
    }
    throw error
  }
}

/**
 * Read the current document, if any.
 * @param absolute - the target file.
 * @returns the text, or undefined when the file does not exist.
 */
export function readCatalog(absolute: string): string | undefined {
  try { return fs.readFileSync(absolute, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

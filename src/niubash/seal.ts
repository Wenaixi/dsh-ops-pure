/** Compatibility cleanup for payloads sealed by 0.5.0–0.5.2; never used by command execution. */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** Remove the legacy Everyone deny ACE and READONLY attributes before replacement/deletion.
 * Failures surface through the subsequent filesystem operation.
 */
export function unsealDirectorySync(directory: string, options: { platform?: NodeJS.Platform } = {}): void {
  let stat: fs.Stats
  try { stat = fs.lstatSync(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return
  // One no-follow walk feeds both passes: a link inside the tree is neither
  // unsealed nor chmod-ed, so nothing outside the named directory is touched.
  const entries: string[] = [directory]
  const files: string[] = []
  let linked = false
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name)
      if (entry.isSymbolicLink()) { linked = true; continue }
      entries.push(file)
      if (entry.isDirectory()) walk(file)
      if (entry.isFile()) files.push(file)
    }
  }
  walk(directory)
  if ((options.platform ?? process.platform) === 'win32') {
    if (!linked) {
      spawnSync('icacls.exe', [directory, '/remove:d', '*S-1-1-0', '/T', '/C', '/Q'], { windowsHide: true, stdio: 'ignore' })
    } else {
      // icacls' recursion descends through junctions into their targets even with
      // /L (/L covers symbolic links, not mount points), so a tree that carries a
      // link is unsealed one plain path at a time from the no-follow list instead.
      for (const entry of entries) {
        spawnSync('icacls.exe', [entry, '/remove:d', '*S-1-1-0', '/C', '/Q', '/L'], { windowsHide: true, stdio: 'ignore' })
      }
    }
  }
  for (const file of files) {
    const mode = fs.lstatSync(file).mode
    if ((mode & 0o200) === 0) fs.chmodSync(file, mode | 0o200)
  }
}

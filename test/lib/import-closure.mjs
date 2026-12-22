/**
 * Static relative-import closure of one compiled `lib/` module.
 *
 * Fixtures that copy a subset of `lib/` into a synthetic package carry a copy of
 * the import graph at one moment. When the runtime gains a relative import, the
 * copied tree stops resolving and the whole suite fails with
 * `ERR_MODULE_NOT_FOUND` instead of naming the fixture gap. Deriving the list
 * from the module text keeps the fixture honest, and a fixture with a declared
 * list can assert the derived closure against it.
 *
 * Only relative specifiers are followed: Node builtins and package imports are
 * not part of a copied tree.
 *
 * @module dsh-ops/test/lib/import-closure
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** This checkout's root: this helper lives in `test/lib/`. */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// `import ... from 'x'`, `export ... from 'x'` and the side-effect `import 'x'`,
// which may span lines, plus dynamic `import('x')`. Comments cannot match: a
// statement has to start a line with `import`/`export` after whitespace.
const STATIC = /(?:^|\n)\s*(?:import|export)(?:[^;]*?\bfrom\s*)?['"]([^'"]+)['"]/gu
const DYNAMIC = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/gu

/**
 * Every relative import reachable from one module, as `lib/`-relative paths.
 * @param {string} entry - the entry module, relative to `lib/` (for example `niubash/runtime.js`).
 * @returns {string[]} the sorted closure, entry included.
 */
export function relativeImportClosure(entry) {
  const seen = new Set()
  const pending = [entry]
  while (pending.length > 0) {
    const name = pending.pop()
    if (seen.has(name)) continue
    seen.add(name)
    let text
    try {
      text = fs.readFileSync(path.join(PACKAGE_ROOT, 'lib', name), 'utf8')
    } catch (error) {
      throw new Error(`import closure names ${name}, which is not a readable module under lib/: ${error.message}`)
    }
    for (const pattern of [STATIC, DYNAMIC]) {
      for (const match of text.matchAll(pattern)) {
        if (!match[1].startsWith('.')) continue
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), match[1]))
        if (resolved.startsWith('..')) throw new Error(`import closure escapes lib/: ${name} imports ${match[1]}`)
        pending.push(resolved)
      }
    }
  }
  return [...seen].sort()
}

/** Real frozen distribution and its import closure for release/IPC fixtures only. */
import fs from 'node:fs'
import path from 'node:path'
import { PACKAGE_ROOT } from './harness.mjs'
import { relativeImportClosure } from './import-closure.mjs'
import { NIUBASH_PACKAGE_PATH, NIUBASH_PIN, stageNiubashArchive, verifyNiubashTree } from '../../lib/cli/niubash-payload.js'

export const NIUBASH_MODULES = ['niubash/runtime.js', 'niubash/faces.js', 'niubash/prepared-cache.js',
  'niubash/seal.js', 'cli/niubash-payload.js', 'cli/niubash-payload-manifest.json', 'cli-name.js', 'paths.js']

/**
 * Modules the runtime's relative-import closure needs but a fixture list omits.
 *
 * The list above is the import graph copied at one moment: a new relative import
 * in `lib/niubash/runtime.js` would otherwise turn the suites into
 * `ERR_MODULE_NOT_FOUND` from a half-copied tree instead of naming the gap.
 * @param {string[]} files - the fixture list to check.
 * @returns {string[]} the missing `lib/`-relative modules, empty when covered.
 */
export function missingNiubashModules(files = NIUBASH_MODULES) {
  return relativeImportClosure('niubash/runtime.js').filter(name => !files.includes(name))
}

export function copyFixtureModules(root, files = NIUBASH_MODULES) {
  const missing = missingNiubashModules(files)
  if (missing.length > 0) throw new Error(`fixture modules are missing the Niubash runtime import closure: ${missing.join(', ')}`)
  for (const file of files) {
    const target = path.join(root, 'lib', file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'lib', file), target)
  }
}

/** A tree with the pinned layout and sizes but sparse zero bytes: what metadata-only checks accept. */
export function syntheticNiubashTree(target) {
  for (const name of NIUBASH_PIN.directories) fs.mkdirSync(path.join(target, name), { recursive: true })
  for (const [name, size] of Object.entries(NIUBASH_PIN.sizes)) {
    const file = path.join(target, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '')
    fs.truncateSync(file, size)
  }
  return target
}

export function stageFixtureNiubash(target) {
  if (process.env.DSH_OPS_NIUBASH_ARCHIVE) {
    stageNiubashArchive(process.env.DSH_OPS_NIUBASH_ARCHIVE, target)
  } else {
    const source = path.join(PACKAGE_ROOT, NIUBASH_PACKAGE_PATH)
    verifyNiubashTree(source)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.cpSync(source, target, { recursive: true, dereference: false })
  }
  verifyNiubashTree(target)
  return target
}

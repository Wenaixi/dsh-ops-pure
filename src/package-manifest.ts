/**
 * This package's own manifest identity.
 *
 * The installed name is not a compile-time constant: the same source ships as
 * `@wenaixi/dsh-ops-pure` and as the `dsh-ops-pure` variant (scripts/pack-variant.mjs
 * rewrites package.json and the client row key before rebuilding), and a profile's
 * row id is whatever name the installed manifest carries. Every self-reference -
 * the settings namespace the catalog wizard writes, the profile dependency it
 * installs, the companion link it detects - therefore reads the manifest instead of
 * spelling a name that a rename would leave behind.
 *
 * @module dsh-ops/package-manifest
 */
import fs from 'node:fs'
import path from 'node:path'
import { PACKAGE_ROOT } from './paths.js'

/** The manifest fields the runtime identifies itself by. */
export interface PackageIdentity {
  readonly name: string
  readonly version: string
}

/**
 * Read this package's own name and version.
 * @returns the identity declared by the installed package.json.
 * @throws Error when the manifest is unreadable or does not declare both fields.
 */
export function packageIdentity(): PackageIdentity {
  const file = path.join(PACKAGE_ROOT, 'package.json')
  const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid package manifest: ${file}`)
  const { name, version } = value as { name?: unknown; version?: unknown }
  if (typeof name !== 'string' || name === '' || typeof version !== 'string' || version === '') {
    throw new Error(`Invalid package manifest: ${file}`)
  }
  return { name, version }
}

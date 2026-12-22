import path from 'node:path'
import { ConfigError } from '../config-error.js'
import { FILE_TOOLS, PTC_TOOLS, PTC_RESIDENT_TOOLS } from '../capabilities/registry.js'
export { PTC_RESIDENT_TOOLS } from '../capabilities/registry.js'
import type { FileToolName, PtcToolName } from '../capabilities/registry.js'
import { migrateRawNames } from '../compat/alias.js'
export type ApiName = FileToolName | PtcToolName
export const PTC_LOADABLE_TOOLS: readonly ApiName[] = [...FILE_TOOLS, ...PTC_TOOLS].filter(tool => !PTC_RESIDENT_TOOLS.includes(tool))
/** The explicit first-round disclosure tier of a PTC row (#986/#979). */
export type DisclosurePolicy = 'on-demand' | 'full'
export interface PtcConfig { binaryPath?: string; required: boolean; allowedTools: ApiName[]; alwaysLoaded: ApiName[]; disclosurePolicy?: DisclosurePolicy; toolIndexFile?: string }
// parsePtcConfig always fills disclosurePolicy; a slice that omits the key keeps
// the legacy on-demand default. The builtin plan carries the parsed value since
// D3; the custom integration path passes the key through since D4 (#988).
/**
 * Validate the PTC surface of one row.
 * @param raw - the row's PTC keys.
 * @returns the parsed config with every default applied.
 * @throws ConfigError naming the offending key.
 */
export function parsePtcConfig(raw: unknown = {}): PtcConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigError('PTC config must be an object')
  const input = raw as Record<string, unknown>
  for (const key of Object.keys(input)) if (!['binaryPath', 'required', 'allowedTools', 'alwaysLoaded', 'disclosurePolicy', 'toolIndexFile'].includes(key)) throw new ConfigError('Unknown PTC config key: ' + key)
  if (input.binaryPath !== undefined && typeof input.binaryPath !== 'string') throw new ConfigError('binaryPath must be a string')
  if (input.toolIndexFile !== undefined && (typeof input.toolIndexFile !== 'string' || input.toolIndexFile.trim() !== input.toolIndexFile || !input.toolIndexFile)) throw new ConfigError('toolIndexFile must be a non-empty relative path under the DSH home')
  if (typeof input.toolIndexFile === 'string' && (path.isAbsolute(input.toolIndexFile) || path.win32.isAbsolute(input.toolIndexFile) || /^[A-Za-z]:/.test(input.toolIndexFile) || input.toolIndexFile.split(/[\\/]/).includes('..'))) throw new ConfigError('toolIndexFile must stay under the DSH home')
  if (input.required !== undefined && typeof input.required !== 'boolean') throw new ConfigError('required must be boolean')
  // The default 'on-demand' is the legacy path; 'full' is a distinct explicit
  // opt-in (#979 §4) — no upgrade, save or switch may pick it for the user.
  const policy = input.disclosurePolicy
  if (policy !== undefined && (typeof policy !== 'string' || (policy !== 'on-demand' && policy !== 'full'))) {
    throw new ConfigError('disclosurePolicy must be "on-demand" or "full"; got ' + (JSON.stringify(policy) ?? String(policy)) + ' (' + typeof policy + ')')
  }
  const names = (key: string, fallback: readonly ApiName[]): ApiName[] => {
    // Only an absent key takes the fallback. A present null is a YAML empty
    // value, and reading it as "unset" would silently widen allowedTools to the
    // whole pool; discovery's parser rejects the same input, so this one does too.
    const value = input[key] === undefined ? fallback : input[key]
    if (!Array.isArray(value)) throw new ConfigError(key + ' must be an array of raw API names; got ' + (value === null ? 'null' : typeof value))
    const migrated = migrateRawNames(value as string[])
    for (const name of migrated) if (typeof name !== 'string' || !PTC_LOADABLE_TOOLS.includes(name as ApiName)) throw new ConfigError(key + ' contains unsupported API: ' + String(name))
    return [...new Set(migrated as ApiName[])]
  }
  return { binaryPath: input.binaryPath, required: input.required ?? false,
    allowedTools: names('allowedTools', PTC_LOADABLE_TOOLS), alwaysLoaded: names('alwaysLoaded', []),
    disclosurePolicy: policy === 'full' ? 'full' : 'on-demand', toolIndexFile: typeof input.toolIndexFile === 'string' ? input.toolIndexFile : undefined }
}

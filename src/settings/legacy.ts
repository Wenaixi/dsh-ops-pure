/**
 * Retired-row guard for saved overrides of the pre-merge component rows.
 *
 * A profile written for the eight-row bundle keeps patch entries whose ids the
 * merged bundle no longer inserts. The Loader composes such an entry as its own
 * row (it carries a `name`), which would mount a second copy of a feature the
 * single row already manages. Each legacy component therefore checks the shipped
 * bundle once and, when the bundle is the merged one-row layout, states this and
 * does nothing.
 */
import { readFileSync } from 'node:fs'
import type { Context } from '../adapter/dsh/types.js'
import { packageIdentity } from '../package-manifest.js'

let merged: boolean | undefined
let mounting = false

/**
 * Whether one patch document inserts the merged row for `name`.
 *
 * The shipped YAML quotes the id and the name, and a scoped package name
 * carries punctuation a regex would read as syntax, so the name is matched
 * literally (metacharacters escaped) with optional single or double quotes.
 * Reading the name from the manifest instead of spelling it is what keeps this
 * guard alive across a rename.
 * @param patch - the cordis patch document.
 * @param name - the package name the merged row carries.
 * @returns true when an insert row names this package.
 */
export function mergedRowIn(patch: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const quoted = `['"]?${escaped}['"]?`
  return new RegExp(`- id:\\s*${quoted}\\s*\\n\\s+name:\\s*${quoted}`).test(patch)
}

/** Whether this package ships the merged single-row bundle. */
export function mergedBundle(): boolean {
  if (merged !== undefined) return merged
  try {
    const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
    merged = mergedRowIn(patch, packageIdentity().name)
  } catch { merged = false }
  return merged
}

/** Mark the window in which the merged row mounts its own features. */
export function beginMergedRow(): void { mounting = true }
/** Close that window. */
export function endMergedRow(): void { mounting = false }

/**
 * Refuse a retired legacy row, once per activation.
 * @param ctx - the legacy row's context.
 * @param name - the component the saved row names.
 * @returns true when this row must stay inert.
 */
export function retired(ctx: Context | null | undefined, name: string): boolean {
  // `DSH_OPS_LEGACY_ROWS=1` keeps a retired module usable for verification of the
  // pre-merge behaviour; nothing in a normal profile sets it.
  if (ctx === null || ctx === undefined || mounting || !mergedBundle() || process.env.DSH_OPS_LEGACY_ROWS === '1') return false
  ctx.logger?.warn?.(`dsh-ops: the saved "${name}" row is retired; the single dsh-ops row configures it. Remove that patch entry.`)
  return true
}

/** The preset this version no longer registers. */
const RETIRED_PRESET = 'ops-ptc'
/** The profile entry whose volatile `selectedDefault` names the default preset. */
const REGISTRY_NAMESPACE = 'agent-preset-registry'

/** The registry fields the retired-default migration reads. */
interface PresetRegistry {
  readonly config: { readonly default: string; readonly selectedDefault?: { get(): string | undefined } }
  readonly defaultId: string
}

/** The settings service slice the migration writes through. */
interface SettingsService { update(namespace: string, patch: Record<string, unknown>): Promise<unknown> }

/**
 * Restore the host default when a profile still names the removed ops-ptc preset.
 *
 * The preset is gone in this version, but an older profile may have saved it as
 * the default agent preset. Composing a new session against a preset that no
 * longer exists fails, so the host default is written back through the same
 * settings service the settings page uses. Only a saved value that still names
 * the removed preset is touched; any other selection is the operator's choice.
 * Best effort: a host without a usable settings service is told what to fix
 * instead of guessing.
 * @param root - the row context that owns the warning sink.
 */
export function retireOpsPtcDefault(root: Context): void {
  root.inject(['agentPresets'], ctx => {
    const registry = ctx.get('agentPresets') as PresetRegistry | undefined
    if (registry === undefined) return
    const selected = (): string | undefined => {
      try {
        const value = registry.defaultId
        return typeof value === 'string' && value !== '' ? value : undefined
      } catch { return undefined }
    }
    if (selected() !== RETIRED_PRESET) return
    let fallback: string | undefined
    try {
      const host = registry.config?.default
      if (typeof host === 'string' && host !== '' && host !== RETIRED_PRESET) fallback = host
    } catch { /* an unreadable config leaves no fallback to prove */ }
    if (fallback === undefined) {
      root.logger?.warn?.('dsh-ops: the profile still names the removed ops-ptc preset as its default; choose another default on the host settings page.')
      return
    }
    const settings = ctx.get('settings') as SettingsService | undefined
    if (typeof settings?.update !== 'function') {
      root.logger?.warn?.('dsh-ops: the host settings service is unavailable, so the removed ops-ptc default was not changed; choose another default on the host settings page.')
      return
    }
    void settings.update(REGISTRY_NAMESPACE, { selectedDefault: fallback }).then(
      () => root.logger?.warn?.(`dsh-ops: restored the default agent preset to ${fallback}, because the ops-ptc preset was removed.`),
      error => root.logger?.warn?.(`dsh-ops: cannot persist the default agent preset: ${error instanceof Error ? error.message : String(error)}; the profile still names the removed ops-ptc preset.`))
  })
}

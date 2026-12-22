/**
 * The one configuration surface of the single `dsh-ops` row.
 *
 * The maintainer's page is deliberately small: bundle-wide switches and mode
 * switches (including resident tools only for enhanced presets). Every other
 * accepted key stays YAML-only, so the page cannot grow into a second settings
 * application. Features keep their own
 * resolver for those keys; this module only owns what the page exposes.
 *
 * Gating, as specified: a mode's "hide official tools" and "dynamic tools" only
 * take effect while the matching bundle-wide switch is on. The mode switch keeps
 * the operator's intent and simply stops applying.
 */
import { ConfigError } from '../config.js'
import { resolveModeConfig, type ModeConfig } from '../presets/config.js'
import { MODE_IDS } from '../presets/types.js'
import { resolveDiscoveryConfig } from '../discovery/config.js'
import { resolveConfig, resolveResultCacheConfig, type DownloadGuardConfig, type ResultCacheConfig } from '../config.js'
import { resolvePanelConfig } from '../panel/collect.js'
import { resolveActivityConfig } from '../tui/activity.js'
import { resolveDiskConfig, type DiskConfig } from '../disk/ownership.js'
import { PRESET_SETTINGS } from './preset-schema.js'
import { customPresets, type CustomPreset } from './presets.js'
import { editable, settingsConfig, type Field } from './schema.js'

type DiscoveryConfig = ReturnType<typeof resolveDiscoveryConfig>
type PanelConfig = ReturnType<typeof resolvePanelConfig>
type ActivityConfig = ReturnType<typeof resolveActivityConfig>

/** Preset sections, in page order. */
export const MODES = MODE_IDS
export type ModeKey = typeof MODES[number]
/** Every section the row accepts. */
export const FEATURES = [...MODES, 'discovery', 'download-guard', 'resultCache', 'panel', 'tui', 'disk', 'other'] as const
export type Feature = typeof FEATURES[number]

/** Bundle-wide switches; resident publication is deliberately mode-local. */
export interface GlobalSwitches {
  readonly bash: boolean
  readonly hidePwsh: boolean
  readonly hideOfficialTools: boolean
  readonly dynamicTools: boolean
}

/** One section as the row runs it. */
export interface FeatureState<T = Record<string, unknown>> {
  readonly enabled: boolean
  readonly config: T
  /** The section's own keys, when the input still carried them. */
  readonly raw?: Record<string, unknown>
}

/** The resolved configuration of the single row. */
export interface MergedConfig {
  readonly presets: Readonly<Record<string, CustomPreset>>
  readonly global: GlobalSwitches
  readonly minimal: FeatureState<ModeConfig>
  readonly standard: FeatureState<ModeConfig>
  readonly ptc: FeatureState<ModeConfig>
  readonly 'ops-ptc': FeatureState<ModeConfig>
  readonly cordis: FeatureState<ModeConfig>
  readonly discovery: FeatureState<DiscoveryConfig>
  readonly 'download-guard': FeatureState<DownloadGuardConfig>
  readonly resultCache: FeatureState<ResultCacheConfig>
  readonly panel: FeatureState<PanelConfig>
  readonly tui: FeatureState<ActivityConfig>
  readonly disk: FeatureState<DiskConfig>
  readonly other: FeatureState<{ pwsh7Link: boolean }>
}

const ENABLED_BY_DEFAULT: Readonly<Record<Feature, boolean>> = Object.freeze({
  minimal: true, standard: true, ptc: true, 'ops-ptc': true, cordis: true, discovery: true,
  // The download guard is off until an operator names a downloader: mounting it
  // against an empty template would register a listener that can never act.
  'download-guard': false, resultCache: true, panel: false, tui: false, disk: true, other: false,
})

function object(name: string, value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`${name} must be an object`)
  return value as Record<string, unknown>
}

function split(name: Feature, value: unknown): { enabled: boolean; rest: Record<string, unknown> } {
  const raw = object(name, value)
  const enabled = raw.enabled ?? ENABLED_BY_DEFAULT[name]
  if (typeof enabled !== 'boolean') throw new ConfigError(`${name}.enabled must be boolean`)
  // A saved FeatureState re-enters as {enabled, config, raw}; only its raw slice is
  // authoritative, because hostConfig writes {enabled, ...raw}. The shape is never
  // inferred from {enabled, config} alone: that would let an unvalidated slice skip
  // every resolver below, and an invalid document would be accepted and persisted.
  const keys = Object.keys(raw)
  if (raw.raw !== undefined && keys.includes('config') && keys.every(key => key === 'enabled' || key === 'config' || key === 'raw')) {
    return { enabled, rest: object(`${name}.raw`, raw.raw) }
  }
  const { enabled: _ignored, ...rest } = raw
  return { enabled, rest }
}

function flag(container: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = container[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`${key} must be boolean`)
  return value
}

/**
 * Validate the whole row configuration.
 * @param raw - the Loader row's config.
 * @returns every section, enabled or not, with its own validated slice.
 * @throws ConfigError naming the section and key that failed.
 */
export function resolveMergedConfig(raw?: unknown): MergedConfig {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new ConfigError('config must be an object')
  }
  const input = { ...((raw ?? {}) as Record<string, unknown>) }
  // One-version upgrade path: the short-lived `lean-ptc` section is the same
  // directory mode. Move it to `ops-ptc` before unknown-section validation, so a
  // saved old row cannot bring down the whole merged row.
  if (Object.hasOwn(input, 'lean-ptc')) {
    const legacy = input['lean-ptc']
    delete input['lean-ptc']
    if (!Object.hasOwn(input, 'ops-ptc')) input['ops-ptc'] = legacy
  }
  for (const key of Object.keys(input)) {
    if (key !== 'global' && key !== 'presets' && !(FEATURES as readonly string[]).includes(key)) {
      throw new ConfigError(`unknown section ${JSON.stringify(key)}; accepted sections are global, ${FEATURES.join(', ')}`)
    }
  }
  const globalRaw = object('global', input.global)
  for (const key of Object.keys(globalRaw)) {
    // `forceDefaultOpsPtc` is a removed switch, not a typo: a profile saved while it
    // existed keeps loading instead of failing on an unknown key.
    if (key === 'forceDefaultOpsPtc') continue
    if (!['bash', 'hidePwsh', 'hideOfficialTools', 'dynamicTools'].includes(key)) throw new ConfigError(`unknown global key ${JSON.stringify(key)}`)
  }
  const presetsInput = Object.hasOwn(input, 'presets') ? object('presets', input.presets) : undefined
  // A preset re-entering from the resolved map is {options}; every options value must
  // be an object before it is spread, and a null or array must fail as one ConfigError
  // naming the preset instead of a TypeError or a silently-empty preset.
  if (presetsInput !== undefined) for (const [id, value] of Object.entries(presetsInput)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'options')) continue
    const options = (value as Record<string, unknown>).options
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new ConfigError(`presets.${id}.options must be an object`)
    }
  }
  const normalized = presetsInput !== undefined && Object.values(presetsInput).every(value =>
    value && typeof value === 'object' && Object.keys(value).length === 1 && Object.hasOwn(value, 'options'))
    ? Object.fromEntries(Object.entries(presetsInput).map(([id, value]) => {
      const options = (value as CustomPreset).options
      const { preset: _id, ...rest } = options
      return [id, rest]
    })) : input.presets
  return {
    presets: customPresets(normalized),
    global: {
      bash: flag(globalRaw, 'bash', true),
      hidePwsh: flag(globalRaw, 'hidePwsh', true),
      hideOfficialTools: flag(globalRaw, 'hideOfficialTools', true),
      dynamicTools: flag(globalRaw, 'dynamicTools', true),
    },
    minimal: modeState('minimal', input.minimal),
    standard: modeState('standard', input.standard),
    ptc: modeState('ptc', input.ptc),
    'ops-ptc': modeState('ops-ptc', input['ops-ptc']),
    cordis: modeState('cordis', input.cordis),
    discovery: discoveryState(input.discovery),
    'download-guard': downloadGuardState(input['download-guard']),
    resultCache: resultCacheState(input.resultCache),
    panel: panelState(input.panel),
    tui: tuiState(input.tui),
    disk: diskState(input.disk),
    other: otherState(input.other),
  }
}

function modeState(name: ModeKey, value: unknown): FeatureState<ModeConfig> {
  const { enabled, rest } = split(name, value)
  return { enabled, config: resolveModeConfig(rest, name), raw: rest }
}

function discoveryState(value: unknown): FeatureState<DiscoveryConfig> {
  const { enabled, rest } = split('discovery', value)
  return { enabled, config: resolveDiscoveryConfig(rest), raw: rest }
}

function downloadGuardState(value: unknown): FeatureState<DownloadGuardConfig> {
  const { enabled, rest } = split('download-guard', value)
  return { enabled, config: resolveConfig(rest).downloadGuard, raw: rest }
}

function resultCacheState(value: unknown): FeatureState<ResultCacheConfig> {
  const { enabled, rest } = split('resultCache', value)
  return { enabled, config: resolveResultCacheConfig(rest), raw: rest }
}

function panelState(value: unknown): FeatureState<PanelConfig> {
  const { enabled, rest } = split('panel', value)
  return { enabled, config: resolvePanelConfig(rest), raw: rest }
}

function diskState(value: unknown): FeatureState<DiskConfig> {
  const { enabled, rest } = split('disk', value)
  return { enabled, config: resolveDiskConfig(rest), raw: rest }
}

function otherState(value: unknown): FeatureState<{ pwsh7Link: boolean }> {
  const raw = object('other', value)
  // A saved FeatureState re-enters as {enabled, config, raw}; only the raw slice is
  // authoritative. A bare {config} is rejected below as an unknown key instead of
  // being trusted as an already-validated slice.
  if (raw.raw !== undefined && Object.hasOwn(raw, 'config') && Object.keys(raw).every(key => ['config', 'raw', 'enabled'].includes(key))) {
    return otherState(raw.raw)
  }
  // `enabled` may arrive from the validated shape; this section has no enable switch.
  for (const key of Object.keys(raw)) if (key !== 'pwsh7Link' && key !== 'enabled') throw new ConfigError(`unknown other key ${JSON.stringify(key)}`)
  // Absent keeps detection in charge; only a saved boolean counts as an explicit choice.
  const saved = raw.pwsh7Link
  return { enabled: false, config: { pwsh7Link: typeof saved === 'boolean' ? saved : false },
    raw: typeof saved === 'boolean' ? { pwsh7Link: saved } : {} }
}

function tuiState(value: unknown): FeatureState<ActivityConfig> {
  const { enabled, rest } = split('tui', value)
  return { enabled, config: resolveActivityConfig(rest), raw: rest }
}

/**
 * One mode's slice with the bundle gates applied.
 * @param state - the mode's own section.
 * @param global - the bundle-wide switches.
 * @returns keys safe to hand the component module.
 */
export function effectiveMode(state: FeatureState<ModeConfig>, global: GlobalSwitches, pwsh7Link = false): Record<string, unknown> {
  const raw = state.raw ?? {}
  return {
    ...raw,
    residentTools: state.config.residentTools,
    bash: flag(raw, 'bash', state.config.bash) && global.bash,
    // The companion plugin replaces pwsh 5.1 only while the host shell stays visible.
    hidePwsh: flag(raw, 'hidePwsh', state.config.hidePwsh) && global.hidePwsh && !pwsh7Link,
    hideOfficialTools: flag(raw, 'hideOfficialTools', true) && global.hideOfficialTools,
    dynamicTools: flag(raw, 'dynamicTools', true) && global.dynamicTools,
    // Sign-off item 2 (docs/design-decisions-20261119.md), taken conservatively
    // per #979 §4: the explicit full tier is its own opt-in and never overrides
    // the bundle switch. While the switch is off the effective slice says
    // on-demand, so the row keeps its legacy resident/alwaysLoaded surface; the
    // saved choice stays untouched in state.raw and re-applies when switched on.
    ...(raw.disclosurePolicy === 'full' && !global.dynamicTools ? { disclosurePolicy: 'on-demand' } : {}),
  }
}

/** Whether this mode's sessions receive the discovery entry. */
export function dynamicForMode(state: FeatureState<ModeConfig>, global: GlobalSwitches): boolean {
  return global.dynamicTools && flag(state.raw ?? {}, 'dynamicTools', true)
}

const boolean = (description: string): Field => editable('boolean', description)

const MODE_SWITCHES: Record<string, Field> = {
  hideOfficialTools: boolean('Hide the official file tools this mode replaces (bundle switch must be on).'),
  dynamicTools: boolean('Publish the discovery entry to this mode (bundle switch must be on).'),
}

function modeSection(mode: ModeKey): Field {
  if (mode === 'ops-ptc') return { type: 'object', dict: {
    enabled: boolean('Apply this mode to its sessions.'),
    dynamicTools: boolean('Publish the JSON tool directory to this mode (bundle switch must be on).'),
    // The wizard's write target. Editable here because the catalog wizard supplies the
    // shape a hand-written document has to match, and a path only a YAML edit can set
    // would leave the wizard writing a file the row never reads.
    toolIndexFile: editable('string', 'User catalog document, relative to the DSH home, appended to the bundled catalog.'),
    // The disclosure card writes this row too; volatile like the executor card's bashPath.
    disclosurePolicy: editable('string', 'Optional explicit first-round disclosure tier selected on the row page.'),
  } }
  return { type: 'object', dict: { enabled: boolean('Apply this mode to its sessions.'),
    ...(mode === 'minimal' ? {} : { residentTools: boolean('Publish baseline file tools independently of dynamic loading.') }),
    // The ptc row owns a disclosure tier; the key is volatile because the
    // row page's disclosure card writes it, exactly like the executor card
    // writes bashPath. Absent stays the on-demand default (#989).
    ...(mode === 'ptc'
      ? { disclosurePolicy: editable('string', 'Optional explicit first-round disclosure tier selected on the row page.') }
      : {}),
    bashPath: editable('string', 'Optional explicit Bash executable selected on the runtime page.'),
    bash: boolean('Publish Bash for authorized sessions.'),
    hidePwsh: boolean('Hide the official Windows shell; off leaves it visible to the model.'),
    ...MODE_SWITCHES } }
}

/**
 * The row's own keys, as the Loader hands them to apply.
 * @param value - a raw or already-validated row config.
 * @returns the config with every section's keys preserved.
 */
export function hostConfig(value: unknown): Record<string, unknown> {
  const merged = resolveMergedConfig(value)
  const out: Record<string, unknown> = { global: { ...merged.global } }
  if (Object.keys(merged.presets).length) out.presets = Object.fromEntries(Object.entries(merged.presets).map(([id, row]) => {
    const { preset: _identity, ...options } = row.options
    return [id, options]
  }))
  for (const feature of FEATURES) {
    const state = merged[feature]
    out[feature] = state.raw === undefined ? { enabled: state.enabled } : { enabled: state.enabled, ...state.raw }
  }
  return out
}

/** The host settings descriptor of the single row. */
export const Config = settingsConfig(hostConfig, {
  presets: PRESET_SETTINGS,
  global: { type: 'object', dict: {
    bash: boolean('Bundle switch: allow presets to publish Bash.'),
    hidePwsh: boolean('Bundle switch: allow presets to hide the official Windows shell.'),
    hideOfficialTools: boolean('Bundle switch: allow presets to hide the official file tools.'),
    dynamicTools: boolean('Bundle switch: allow presets to publish the discovery entry.'),
  } },
  minimal: modeSection('minimal'), standard: modeSection('standard'), ptc: modeSection('ptc'),
  'ops-ptc': modeSection('ops-ptc'), cordis: modeSection('cordis'),
  // Only the switch is editable; capture limits, PTC pools, routing text, worker
  // paths and the credential fence stay YAML-only by design.
  panel: { type: 'object', dict: { enabled: boolean('Capture OPS activity for developer diagnosis.') } },
  tui: { type: 'object', dict: { enabled: boolean('Link OPS into dsh-tui when both plugins are installed.') } },
  other: { type: 'object', dict: { pwsh7Link: boolean('With dsh-win-pwsh7, keep the host pwsh visible so the plugin can point it at pwsh 7.') } },
})

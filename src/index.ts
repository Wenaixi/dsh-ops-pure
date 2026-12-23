/** Single-row composition root. All presets consume the same assembly pipeline. */
import type { Context } from './adapter/dsh/types.js'
import { applyResolvedMode } from './presets/builtin.js'
import { resolveModeConfig } from './presets/config.js'
import { resolveMergedConfig, effectiveMode, dynamicForMode } from './settings/merged.js'
import { MODE_IDS } from './presets/types.js'
import { beginMergedRow, endMergedRow, retireOpsPtcDefault } from './settings/legacy.js'
import { mountIntegration, mountModeDiagnostics } from './integration/index.js'
import { gateConsumer } from './consumer/gates.js'
import { resolveIntegrationConfig } from './consumer/options.js'
import { mountRuntimeSettings } from './settings/runtime-host.js'
import { companionVersion } from './settings/companion.js'
import * as panelModule from './components/panel/index.js'
import * as tuiModule from './components/tui/index.js'
import * as downloadGuardModule from './components/download-guard/index.js'
import { configureResultCacheGc } from './kernel/result-cache-gc.js'
import { assertHostFloor } from './adapter/dsh/host-floor.js'
export { Config } from './settings/merged.js'
export { applyComponent } from './legacy/host.js'
export const name = '@wenaixi/dsh-ops-pure'

/**
 * Package-root entry: the single row the bundle inserts.
 *
 * Every feature the row enables is mounted from this one fiber with its own
 * validated slice. Disabling a feature and saving the row remounts the fiber, so
 * its effects are torn down exactly like the old per-row switches did. The TUI
 * link keeps its optional host service: an absent `tuiPanels` leaves that
 * desktop feature pending instead of blocking the tools.
 */

export async function apply(root: Context, rawConfig: unknown): Promise<void> {
  const config = resolveMergedConfig(rawConfig)
  // A profile saved while the ops-ptc mode existed keeps its section. The
  // resolver drops it so the row still loads; this is the one place it is
  // reported, once per apply, instead of failing on an unknown section.
  if (rawConfig !== null && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) {
    const retired = ['ops-ptc', 'lean-ptc'].filter(key => Object.hasOwn(rawConfig as Record<string, unknown>, key))
    if (retired.length > 0) root.logger.warn(`dsh-ops: the saved ${retired.map(key => `"${key}"`).join(' and ')} section belonged to the removed ops-ptc mode; it is ignored.`)
  }
  // Activation-time host support boundary (#701): an older host hears one named
  // diagnosis here instead of loading halfway and failing with TypeError scope
  // errors backstage and EXECUTOR_UNAVAILABLE in front. An unknown host version
  // cannot be proven below the floor, so it loads as before.
  await assertHostFloor(root)
  const host = root
  const mount = async (module: { apply(...args: unknown[]): unknown }, state: { enabled: boolean; raw?: Record<string, unknown>; config: unknown }, slice?: Record<string, unknown>): Promise<void> => {
    if (!state.enabled) return
    const payload = slice ?? state.raw ?? state.config
    if (state.raw === undefined && slice === undefined) {
      await host.plugin({ name: `dsh-ops/${moduleName(module)}`, apply: (ctx: Context) => { (module.apply as (ctx: Context, config: unknown) => void)(ctx, state.config) } })
      return
    }
    await host.plugin(module, payload)
  }
  // The retention sweep is process-wide (it scans the temp directory once per start-up and once
  // per shutdown), so its validated budget is installed here instead of inside each consumer.
  // configureResultCacheGc returns the restore for exactly this installation: the process-wide
  // slot goes back to the previous live activation's budget (or none), never to a stale count.
  const retention = config.resultCache
  if (retention.enabled) {
    // Install the budget inside the effect: a fiber that is already unloading
    // rejects the registration (INACTIVE_EFFECT), and a budget installed before it
    // would never be restored, leaving the process-wide slot configured forever.
    root.effect(() => configureResultCacheGc(retention.config), 'dsh-ops: result cache retention')
  }
  // A profile that still defaults to the removed preset would fail to compose
  // every new session; restore the host default instead of leaving it stranded.
  retireOpsPtcDefault(root)
  beginMergedRow()
  try {
    // The browser half mounts its `opsSettings` remote; the legacy shell row used
    // to provide that seam, so the merged row owns it now.
    await host.plugin({ name: 'dsh-ops/runtime-settings',
      apply: (ctx: Context) => mountRuntimeSettings(ctx, { config: () => rawConfig }) })
    for (const mode of MODE_IDS) {
      const state = config[mode]
      const effective = resolveModeConfig(effectiveMode(state, config.global, typeof config.other.raw?.pwsh7Link === 'boolean' ? config.other.raw.pwsh7Link : companionVersion({ sweep: false }) !== undefined), mode)
      await host.plugin({ name: `dsh-ops/consumer-${mode}`, async apply(ctx: Context) {
        applyResolvedMode(ctx, effective, mode, { enabled: state.enabled,
          discovery: { ...config.discovery.config, enabled: config.discovery.enabled },
          dynamic: dynamicForMode(state, config.global) })
        // Built-in modes answer ops_status too (#753): the named diagnosis used
        // to exist only behind an external preset row, and it is generic (visible
        // tools, worker resolution, missing host services) rather than tied to one
        // preset's disclosure surface.
        // It stays outside the preset `enabled` switch on purpose: it is the
        // read-only view that explains what the row did or did not publish, and
        // an operator who just turned the row off is exactly who needs it.
        await mountModeDiagnostics(ctx, mode)
      } })
    }
    for (const row of Object.values(config.presets)) {
      const options = row.options
      const resolved = resolveIntegrationConfig(options)
      const linked = typeof config.other.raw?.pwsh7Link === 'boolean' ? config.other.raw.pwsh7Link : companionVersion({ sweep: false }) !== undefined
      const effective = gateConsumer(resolved, config.global, linked)
      await host.plugin({ name: `dsh-ops/custom-${resolved.preset}`, apply(ctx: Context) { return mountIntegration(ctx, effective) } })
    }
    await mount(downloadGuardModule, config['download-guard'], { downloadGuard: config['download-guard'].config })
    await mount(panelModule, config.panel)
    await mount(tuiModule, config.tui)
  } finally { endMergedRow() }
}

/** The module's declared name, for the child plugin label. */
function moduleName(module: unknown): string {
  const value = (module as { name?: unknown }).name
  return typeof value === 'string' ? value : 'feature'
}

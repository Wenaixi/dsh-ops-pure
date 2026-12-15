/** One ranked candidate pool for built-in and externally provided Native capabilities. */
import { nativeCatalog } from './catalog.js'
import { publicToolName } from '../policy.js'
import { CAPABILITIES } from '../capabilities/registry.js'
import { migrateRawName } from '../compat/alias.js'
import type { DiscoverableName } from './config.js'
import type { Provider } from './providers.js'
import { ranked } from './ranking.js'

const OWNED_RAW_NAMES = new Set<string>(CAPABILITIES.map(entry => entry.rawName))

/** Normalize a `select:` target. A bare owned name (after legacy prefix/migration) maps to its public name; anything else stays verbatim so external names keep matching. */
function normalizeSelectTarget(target: string): string {
  const legacyStripped = target.startsWith('ops_') ? target.slice(4) : target
  const migrated = migrateRawName(legacyStripped)
  return OWNED_RAW_NAMES.has(migrated) ? publicToolName(migrated) : target
}

export function searchCapabilities(query: string, builtins: readonly DiscoverableName[], providers: readonly Provider[], maximum: number) {
  const candidates = nativeCatalog(builtins, providers)
  let normalized = query
  if (query.startsWith('select:')) {
    const target = query.slice(7).trim()
    normalized = `select:${normalizeSelectTarget(target)}`
  }
  const matches = ranked(normalized, candidates, row => row.name, row => row.provider ? `${row.task} ${row.search}` : row.search, maximum)
  return { builtins: matches.flatMap(row => row.builtin ? [row.builtin] : []), providers: matches.flatMap(row => row.provider ? [row.provider] : []) }
}

/**
 * A page-wide signal that the companion plugin list changed.
 *
 * The status card and the row configuration form are separate contributions on
 * the same detail page, and both read the host's plugin list once per mount. An
 * install performed from the card changes that list while the page is open, so
 * the form would keep deciding on a state it already knows is stale. The card
 * announces a change here; every subscriber re-reads the host instead of
 * trusting the snapshot it captured at boot.
 *
 * A plain module-level store keeps the two contributions independent: neither
 * imports the other, and a component that unmounts simply unsubscribes.
 */
let epoch = 0
const listeners = new Set<() => void>()

/** Subscribe to companion changes; the return value unsubscribes. */
export function subscribeCompanion(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The current change count, read through `useSyncExternalStore`. */
export function companionEpoch(): number { return epoch }

/** Announce that the companion plugin list changed (for example, after an install). */
export function companionChanged(): void {
  epoch += 1
  // Copy first: a listener may unsubscribe itself while being notified.
  for (const listener of [...listeners]) listener()
}

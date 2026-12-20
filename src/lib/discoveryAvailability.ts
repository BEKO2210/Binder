export type EmptyDiscoveryKind = 'filtered' | 'genuine' | 'wider' | 'photoPending' | 'photoBlocked';

/** What the screen knows about the viewer beyond the two counts. */
export type EmptyDiscoveryContext = {
  /** Whether the viewer's own first photo lets them into discovery at all. */
  visibility?: 'visible' | 'awaitingReview' | 'blocked' | 'noPhotos';
  /** Candidates with the viewer's own values but the widest distance. */
  widerCount?: number;
};

/**
 * Why the deck is empty, in the order that a person can act on it.
 *
 * The server only shows a deck to somebody whose own first photo is approved,
 * so a photo still in review empties the deck whatever the filters say — and
 * used to be explained as "you're caught up". After that, filters that are
 * narrower than standard; then a radius that is too small for the people who
 * exist; and only when none of that holds is the deck genuinely clear.
 *
 * Only server-confirmed availability may blame filters or the radius.
 */
export function classifyEmptyDiscovery(currentCount: number, standardCount: number, context: EmptyDiscoveryContext = {}): EmptyDiscoveryKind {
  if (context.visibility === 'awaitingReview') return 'photoPending';
  if (context.visibility === 'blocked' || context.visibility === 'noPhotos') return 'photoBlocked';
  if (currentCount > 0) return 'genuine';
  if (standardCount > 0) return 'filtered';
  if ((context.widerCount ?? 0) > 0) return 'wider';
  return 'genuine';
}

/**
 * Which filter values the emptiness of a deck must be judged by.
 *
 * Applying a filter set the state and called the reload in the same tick, so
 * the reload still read the previous values and counted with them. The count
 * came back greater than zero, the deck was empty, and the screen told the
 * person they were up to date — no mention of the filter they had just set and
 * no way back to it. Only after leaving the tab and returning did it say
 * "Filter schränken dein Deck ein".
 *
 * What was just applied wins over what is in state, which wins over what is
 * stored on the server.
 */
export function filterValuesToCountWith<T>(applied: T | undefined, inState: T | null): T | null {
  return applied ?? inState;
}

import type { SyncState } from '../../services/storage'

export type ReviewReason =
  | 'mass-removal'
  | 'ambiguous-removal'
  | 'stale-baseline'
  | 'rules-changed'
  | 'interrupted-write'
  | 'empty-desired'
  | 'unrestorable-items'
  | 'mixed-edits'
  | 'state-changed'

export interface SyncReview {
  token: string
  reason: ReviewReason
  missing: string[]
  inferableOriginalIds: string[]
  canAcceptRemovals: boolean
  canRepair: boolean
}

export function sameSequence(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((uri, index) => uri === right[index])
  )
}

export function occurrenceCounts(uris: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const uri of uris) counts.set(uri, (counts.get(uri) ?? 0) + 1)
  return counts
}

export function removalEvidence(
  baseline: SyncState,
  current: readonly string[],
  currentOutput: SyncState['mappings'],
  rulesVersion: number,
): { inferred: string[]; review?: Omit<SyncReview, 'token'> } {
  const expected = occurrenceCounts(baseline.mappings.map(({ uri }) => uri))
  const actual = occurrenceCounts(current)
  const currentPairs = new Set(
    currentOutput.map(({ originalId, uri }) => `${originalId}\0${uri}`),
  )
  const origins = new Map<string, Set<string>>()
  for (const { originalId, uri } of baseline.mappings) {
    const ids = origins.get(uri) ?? new Set<string>()
    ids.add(originalId)
    origins.set(uri, ids)
  }

  const missing: string[] = []
  const inferred: string[] = []
  let ambiguous = false
  for (const [uri, count] of expected) {
    const remaining = actual.get(uri) ?? 0
    if (remaining >= count) continue
    for (let i = remaining; i < count; i++) missing.push(uri)
    const ids = origins.get(uri)!
    if (![...ids].some((id) => currentPairs.has(`${id}\0${uri}`))) continue
    if (remaining || ids.size !== 1) {
      ambiguous = true
      continue
    }
    inferred.push(...ids)
  }

  const massRemoval =
    missing.length > 0 &&
    (!current.length ||
      (missing.length >= 10 && missing.length * 2 >= baseline.mappings.length))
  const rulesChanged = baseline.rulesVersion !== rulesVersion
  const orderedRemaining = baseline.mappings
    .filter(({ uri }) => (actual.get(uri) ?? 0) > 0)
    .map(({ uri }) => uri)
  const mixedEdits =
    inferred.length > 0 && !sameSequence(orderedRemaining, current)
  let reason: ReviewReason | undefined
  if ((rulesChanged || baseline.stale) && missing.length)
    reason = baseline.stale ? 'stale-baseline' : 'rules-changed'
  else if (ambiguous) reason = 'ambiguous-removal'
  else if (mixedEdits) reason = 'mixed-edits'
  else if (massRemoval) reason = 'mass-removal'
  if (reason) {
    const inferableOriginalIds =
      reason === 'mass-removal' ? [...new Set(inferred)] : []
    return {
      inferred: [],
      review: {
        reason,
        missing,
        inferableOriginalIds,
        canAcceptRemovals: inferableOriginalIds.length > 0,
        canRepair: true,
      },
    }
  }
  return { inferred: [...new Set(inferred)] }
}

import type { Spotify, Track } from '../../services/spotify'
import type { Substitution } from '../../services/storage'

export interface AlternativeReview {
  original: Track
  candidates: Track[]
}

const normalize = (value: string) =>
  value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
const title = (value: string) =>
  normalize(value).replace(
    /\s*(?:\((?:clean|explicit)\)|\[(?:clean|explicit)\]|[-–] (?:clean|explicit))$/,
    '',
  )
const versions = (value: string) =>
  [
    ...new Set(
      normalize(value).match(
        /\b(?:live|remix|acoustic|instrumental|karaoke|demo|radio edit|remaster(?:ed)?|re-recorded|sped up|slowed)\b/g,
      ),
    ),
  ]
    .sort()
    .join(',')

export const trackIdFromUri = (uri: string) =>
  /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri)?.[1]

function isEligible(
  original: Track,
  candidate: Track,
  excluded: ReadonlySet<string>,
): boolean {
  return (
    candidate.id !== original.id &&
    trackIdFromUri(candidate.uri) === candidate.id &&
    candidate.available &&
    candidate.explicit === false &&
    !excluded.has(candidate.id) &&
    Boolean(
      original.artists[0] && candidate.artists[0] && title(original.name),
    ) &&
    title(original.name) === title(candidate.name) &&
    normalize(original.artists[0]) === normalize(candidate.artists[0]) &&
    versions(original.album) === versions(candidate.album) &&
    original.durationMs > 0 &&
    candidate.durationMs > 0 &&
    Math.abs(original.durationMs - candidate.durationMs) <=
      Math.min(2000, original.durationMs * 0.02)
  )
}

export async function findAlternative(
  api: Spotify,
  original: Track,
  decisions: readonly Substitution[],
  excluded: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ selected?: Track; review?: AlternativeReview }> {
  const approved = decisions
    .filter((entry) => entry.decision === 'approved')
    .sort((a, b) => b.createdAt - a.createdAt)
  if (approved.length) {
    const newest = approved[0]
    if (
      !excluded.has(newest.candidateId) &&
      !approved.some(
        (entry) =>
          entry.candidateId !== newest.candidateId &&
          entry.createdAt === newest.createdAt,
      )
    ) {
      try {
        const candidate = await api.track(newest.candidateId, signal)
        if (
          candidate.id === newest.candidateId &&
          isEligible(original, candidate, excluded)
        )
          return { selected: candidate }
      } catch (error) {
        if (
          signal?.aborted ||
          !(error instanceof Error && 'status' in error && error.status === 404)
        )
          throw error
      }
    }
  }

  const eligibility = new Set(excluded)
  for (const entry of decisions) {
    if (entry.decision === 'rejected') eligibility.add(entry.candidateId)
  }
  const quoted = (value: string) => value.replace(/["\\]/g, ' ').trim()
  if (!original.name || !original.artists[0]) return {}
  const matches = await api.search(
    `track:"${quoted(original.name)}" artist:"${quoted(original.artists[0])}"`,
    signal,
  )
  const candidates = [
    ...new Map(
      matches
        .filter((candidate) => isEligible(original, candidate, eligibility))
        .map((candidate) => [candidate.id, candidate]),
    ).values(),
  ].sort((a, b) => a.id.localeCompare(b.id))
  if (!approved.length && candidates.length === 1)
    return { selected: candidates[0] }
  return candidates.length || approved.length
    ? { review: { original, candidates } }
    : {}
}

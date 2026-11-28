import { SpotifyError, type Spotify, type Track } from '../../services/spotify'
import type { InputRow } from './input'

export type MatchKind =
  'exact' | 'likely' | 'ambiguous' | 'unmatched' | 'error' | 'override'

export interface MatchRow {
  row: InputRow
  kind: MatchKind
  candidates: Track[]
  selected?: Track
  skipped?: boolean
  message?: string
}

function normalize(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

const versionWords =
  /\b(?:live|acoustic|remix|instrumental|karaoke|demo|remaster(?:ed)?|sped up|slowed)\b/g

function versions(value: string) {
  return [...new Set(normalize(value).match(versionWords) ?? [])]
    .sort()
    .join(',')
}

function baseTitle(value: string) {
  return normalize(
    value.replace(
      /\s*(?:[-–—]|\(|\[)\s*(?:[^()[\]]*\b(?:live|acoustic|remix|instrumental|karaoke|demo|remaster(?:ed)?|sped up|slowed)\b[^()[\]]*)[)\]]?$/i,
      '',
    ),
  )
}

export function rankMatches(
  row: InputRow,
  tracks: Track[],
  cleanOnly: boolean,
): MatchRow {
  const title = row.title ?? ''
  const normalizedTitle = normalize(title)
  const artist = normalize(row.artist ?? '')
  const album = normalize(row.album ?? '')
  const scored = [
    ...new Map(
      tracks
        .filter(
          (track) =>
            track.available && (!cleanOnly || track.explicit === false),
        )
        .map((track) => [track.id, track]),
    ).values(),
  ]
    .map((track) => {
      const sameTitle = normalize(track.name) === normalizedTitle
      const closeTitle = baseTitle(track.name) === baseTitle(title)
      const sameArtist =
        track.artists.some((name) => normalize(name) === artist) ||
        normalize(track.artists.join(' ')) === artist
      const sameAlbum = album !== '' && normalize(track.album) === album
      const sameVersion = versions(track.name) === versions(title)
      const score =
        (sameTitle ? 60 : closeTitle ? 44 : 0) +
        (sameArtist ? 35 : 0) +
        (sameAlbum ? 12 : 0) -
        (sameVersion ? 0 : 32)
      return {
        track,
        score,
        related: sameTitle || closeTitle,
        eligible: (sameTitle || closeTitle) && sameArtist && sameVersion,
        exact: sameTitle && sameArtist && sameVersion && (!album || sameAlbum),
      }
    })
    .sort(
      (left, right) =>
        right.score - left.score || (left.track.id < right.track.id ? -1 : 1),
    )
  const candidates = scored.map((result) => result.track)
  const best = scored[0]
  if (!best || !scored.some((result) => result.related))
    return { row, kind: 'unmatched', candidates }
  if (!best.eligible || (scored[1] && best.score - scored[1].score < 10)) {
    return { row, kind: 'ambiguous', candidates }
  }
  return {
    row,
    kind: best.exact ? 'exact' : 'likely',
    candidates,
    selected: best.track,
  }
}

export function spotifyMessage(error: unknown) {
  return error instanceof SpotifyError
    ? error.message
    : 'Spotify could not complete this request. Check your connection and try again.'
}

export async function resolveRow(
  row: InputRow,
  spotify: Spotify,
  cleanOnly: boolean,
  signal?: AbortSignal,
): Promise<MatchRow> {
  if (row.error)
    return { row, kind: 'error', candidates: [], message: row.error }
  try {
    if (row.id) {
      const track = await spotify.track(row.id, signal)
      if (!track.available || (cleanOnly && track.explicit !== false)) {
        return {
          row,
          kind: 'unmatched',
          candidates: [],
          message: 'Track is unavailable or excluded by the explicit filter.',
        }
      }
      return { row, kind: 'exact', candidates: [track], selected: track }
    }
    return rankMatches(
      row,
      await spotify.search(`${row.title} artist:${row.artist}`, signal),
      cleanOnly,
    )
  } catch (error) {
    if (error instanceof SpotifyError && error.status === 404) {
      return {
        row,
        kind: 'unmatched',
        candidates: [],
        message: 'Spotify could not find this track.',
      }
    }
    return {
      row,
      kind: 'error',
      candidates: [],
      message: spotifyMessage(error),
    }
  }
}

import { SpotifyError, type Spotify } from '../../services/spotify'
import type {
  AccountStorage,
  Activity,
  ManagedPlaylist,
  Operation,
} from '../../services/storage'
import { trackIdFromUri } from './alternatives'
import { occurrenceCounts, sameSequence } from './reconciliation'

export interface InspectionOccurrence {
  uri: string
  id?: string
  count: number
}

export interface SyncInspection {
  relationship: ManagedPlaylist
  pending?: Operation
  pendingConflict?: boolean
  activity?: Activity
  lastVerified?: { uris: string[]; snapshot: string }
  live?: {
    uris: string[]
    snapshot: string
    comparison?: {
      missing: InspectionOccurrence[]
      unexpected: InspectionOccurrence[]
      orderMatches: boolean
    }
    comparisonTarget?: 'pending-desired' | 'last-verified'
    matchesBefore?: boolean
    matchesAfter?: boolean
  }
  readError?: string
}

interface InspectionOptions {
  spotify?: Pick<Spotify, 'me' | 'readPlaylist'>
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
}

function differences(
  sequence: string[],
  other: string[],
): InspectionOccurrence[] {
  const counts = occurrenceCounts(other)
  const differences: InspectionOccurrence[] = []
  for (const [uri, count] of occurrenceCounts(sequence)) {
    const difference = count - (counts.get(uri) ?? 0)
    if (difference > 0) {
      differences.push({ uri, id: trackIdFromUri(uri), count: difference })
    }
  }
  return differences
}

function spotifyReadError(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return 'Destination inspection was cancelled.'
  switch (error instanceof SpotifyError ? error.status : undefined) {
    case 401:
      return 'Connect to Spotify again to inspect the destination.'
    case 403:
      return 'Spotify denied access to this destination. Verify its ownership and the app permissions.'
    case 404:
      return 'Spotify could not find this destination. Verify that the playlist still exists.'
    case 409:
      return 'The destination changed during inspection. Inspect again to see its latest contents.'
    case 429:
      return 'Spotify is rate limiting requests. Inspect again after the limit resets.'
    default:
      return 'The destination could not be read completely. Check your connection and inspect again.'
  }
}

export function inspectSync(
  storage: AccountStorage,
  relationshipId: string,
  { spotify, signal, onProgress }: InspectionOptions = {},
): Promise<SyncInspection> {
  return storage.withDestinationLock(relationshipId, async () => {
    const relationship = await storage.getManagedPlaylist(relationshipId)
    if (!relationship) throw new Error('This relationship no longer exists.')
    const { destinationId } = relationship
    const [operation, activities] = await Promise.all([
      storage.getOperation(destinationId),
      storage.listActivity(250),
    ])
    const activity = activities.find(
      (entry) =>
        entry.kind === 'sync' &&
        (entry.relationshipId
          ? entry.relationshipId === relationshipId
          : entry.destinationId === destinationId),
    )
    const pending =
      operation?.kind === 'sync' &&
      operation.destinationId === destinationId &&
      (operation.relationshipId === undefined ||
        operation.relationshipId === relationshipId)
        ? operation
        : undefined
    const baseline = operation
      ? undefined
      : await storage.getSyncState(relationshipId)
    const lastVerified =
      baseline && !baseline.stale
        ? {
            uris: baseline.mappings.map(({ uri }) => uri),
            snapshot: baseline.destinationSnapshot,
          }
        : undefined
    const inspection: SyncInspection = {
      relationship,
      pending,
      pendingConflict: Boolean(operation && !pending),
      activity,
      lastVerified,
    }
    if (!spotify) return inspection

    try {
      signal?.throwIfAborted()
      const account = await spotify.me(signal)
      if (account.id !== storage.accountId) {
        return {
          ...inspection,
          readError:
            'The connected Spotify account does not match this relationship.',
        }
      }
      const destination = await spotify.readPlaylist(
        destinationId,
        signal,
        onProgress,
      )
      signal?.throwIfAborted()
      const { id, ownerId, snapshotId } = destination.playlist
      if (destinationId !== id || ownerId !== (account.userId ?? account.id)) {
        return {
          ...inspection,
          readError:
            'The destination identity or ownership does not match this account.',
        }
      }
      if (!snapshotId) {
        return {
          ...inspection,
          readError: 'Spotify did not provide a verified destination version.',
        }
      }
      const uris = destination.items.map(
        ({ uri }) => uri ?? 'missing:playlist-item',
      )
      const target = pending?.desired ?? lastVerified?.uris
      return {
        ...inspection,
        live: {
          uris,
          snapshot: snapshotId,
          comparison:
            target === undefined
              ? undefined
              : {
                  missing: differences(target, uris),
                  unexpected: differences(uris, target),
                  orderMatches: sameSequence(target, uris),
                },
          comparisonTarget:
            target === undefined
              ? undefined
              : pending
                ? 'pending-desired'
                : 'last-verified',
          matchesBefore: pending && sameSequence(pending.before, uris),
          matchesAfter: pending && sameSequence(pending.after, uris),
        },
      }
    } catch (error) {
      return { ...inspection, readError: spotifyReadError(error, signal) }
    }
  })
}

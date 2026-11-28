import {
  LIKED_SONGS_ID,
  PLAYLIST_WRITE_LIMIT,
  type Account,
  type Playlist,
  type PlaylistRead,
  type Spotify,
} from '../../services/spotify'
import type {
  AccountStorage,
  Exclusion,
  ManagedPlaylist,
  SyncState,
} from '../../services/storage'
import {
  findAlternative,
  trackIdFromUri,
  type AlternativeReview,
} from './alternatives'
import {
  occurrenceCounts,
  removalEvidence,
  sameSequence,
  type ReviewReason,
  type SyncReview,
} from './reconciliation'

export type { AlternativeReview, ReviewReason, SyncReview }

export interface SyncRefreshOptions {
  signal?: AbortSignal
  recovery?: 'repair' | 'accept-removals'
  reviewToken?: string
  onProgress?: (message: string) => void
}

export interface SyncResult {
  relationshipId: string
  status:
    'success' | 'no-change' | 'partial' | 'failed' | 'cancelled' | 'review'
  message: string
  counts?: Record<string, number>
  review?: SyncReview
  alternatives?: AlternativeReview[]
}

const batchLimit = PLAYLIST_WRITE_LIMIT
const unavailableItem = 'missing:playlist-item'
const itemUris = (playlist: PlaylistRead) =>
  playlist.items.map((item) => item.uri ?? unavailableItem)

const reviewMessages: Record<ReviewReason, string> = {
  'state-changed':
    'The playlist changed since your review. Review the updated state before continuing.',
  'mixed-edits':
    'Tracks were removed and the destination has other changes. Review before restoring the expected tracks.',
  'mass-removal':
    'A large share of the destination was removed in Spotify. Review the removed tracks before continuing.',
  'ambiguous-removal':
    'A removed track shares an output with another source track or has duplicate occurrences. Review before restoring the expected tracks.',
  'stale-baseline':
    'This destination has no current verified baseline. Review the proposed repair before continuing.',
  'rules-changed':
    'Playlist rules changed since the last verified sync. Review the destination changes before continuing.',
  'interrupted-write':
    'The destination differs from the recorded write. Review before rebuilding it from the current source and rules.',
  'empty-desired':
    'The current source and rules would empty this destination. Confirm to continue.',
  'unrestorable-items':
    'The destination contains items that cannot be restored through Spotify. Confirm to replace them with the synced tracks.',
}

class SyncError extends Error {}

function errorMessage(error: unknown): string {
  if (error instanceof SyncError) return error.message
  const status =
    error instanceof Error && 'status' in error ? error.status : undefined
  switch (status) {
    case 401:
      return 'Spotify sign-in expired. Reconnect your account and try again.'
    case 403:
      return 'Spotify denied access. Check playlist ownership and the app permissions.'
    case 404:
      return 'Spotify could not find a playlist or track. Verify that it is still available.'
    case 409:
      return 'Spotify reported a playlist edit during refresh. Refresh again to inspect the latest contents.'
    case 429:
      return 'Spotify is rate limiting requests. Try again after the limit resets.'
    default:
      return 'Sync could not complete. Check Spotify availability and your connection, then refresh again.'
  }
}

function requireOwner(playlist: Playlist, id: string, account: Account): void {
  if (
    playlist.id !== id ||
    playlist.ownerId !== (account.userId ?? account.id)
  ) {
    throw new SyncError(
      'The playlist identity or ownership no longer matches this account.',
    )
  }
  if (!playlist.snapshotId)
    throw new SyncError(
      'Spotify did not provide a playlist version for verification.',
    )
}

function review(reason: ReviewReason): Omit<SyncReview, 'token'> {
  return {
    reason,
    missing: [],
    inferableOriginalIds: [],
    canAcceptRemovals: false,
    canRepair: true,
  }
}

export class SyncService {
  constructor(
    private readonly api: Spotify,
    private readonly storage: AccountStorage,
  ) {}

  private async account(signal?: AbortSignal): Promise<Account> {
    signal?.throwIfAborted()
    const account = await this.api.me(signal)
    if (account.id !== this.storage.accountId)
      throw new SyncError(
        "The connected Spotify account does not match this browser's settings.",
      )
    return account
  }

  private async readSource(
    id: string,
    account: Account,
    signal?: AbortSignal,
  ): Promise<PlaylistRead> {
    const source =
      id === LIKED_SONGS_ID
        ? await this.api.readLikedSongs(account, signal)
        : await this.api.readPlaylist(id, signal)
    requireOwner(source.playlist, id, account)
    return source
  }

  private async verifySource(
    source: Playlist,
    account: Account,
    signal?: AbortSignal,
  ): Promise<void> {
    const current =
      source.id === LIKED_SONGS_ID
        ? (await this.readSource(source.id, account, signal)).playlist
        : await this.api.playlist(source.id, signal)
    requireOwner(current, source.id, account)
    if (source.snapshotId !== current.snapshotId) {
      throw new SyncError(
        'The source changed during refresh. Refresh again using its latest contents.',
      )
    }
  }

  async create(
    sourceId: string,
    name?: string,
    signal?: AbortSignal,
  ): Promise<ManagedPlaylist> {
    return this.storage.withDestinationLock(sourceId, async () => {
      const account = await this.account(signal)
      const relationships = await this.storage.listManagedPlaylists()
      if (relationships.some((entry) => entry.destinationId === sourceId)) {
        throw new SyncError(
          'Select an owned source that is outside the managed destinations.',
        )
      }
      if (await this.storage.getOperation(sourceId))
        throw new SyncError(
          'Resolve the unfinished operation on this source before creating a relationship.',
        )
      const source = await this.readSource(sourceId, account, signal)
      const destinationName = name?.trim() || `${source.playlist.name} (Clean)`
      if (destinationName.length > 100)
        throw new SyncError(
          'Use 100 characters or fewer for the destination name.',
        )
      if (sourceId === LIKED_SONGS_ID)
        await this.verifySource(source.playlist, account, signal)
      signal?.throwIfAborted()
      let destination
      try {
        destination = await this.api.createPlaylist(destinationName, signal)
      } catch (error) {
        throw new SyncError(
          `${errorMessage(error)} Check your owned playlists for the new empty playlist before trying again.`,
        )
      }
      // Keep the successful create result even if cancellation arrives after Spotify returns it.
      requireOwner(destination, destination.id, account)
      if (
        destination.id === LIKED_SONGS_ID ||
        destination.id === sourceId ||
        relationships.some(
          (entry) =>
            entry.sourceId === destination.id ||
            entry.destinationId === destination.id,
        )
      ) {
        throw new SyncError(
          'Spotify returned a destination already in use. No relationship was saved.',
        )
      }
      const relationship: ManagedPlaylist = {
        id: destination.id,
        sourceId,
        destinationId: destination.id,
        sourceName: source.playlist.name,
        destinationName: destination.name || destinationName,
        alternativesEnabled: false,
        rulesVersion: 1,
        createdAt: Date.now(),
      }
      await this.storage.putManagedPlaylist(relationship)
      return relationship
    })
  }

  async exclude(
    id: string,
    trackId: string,
    kind: Exclusion['kind'] = 'original',
  ): Promise<void> {
    await this.change(id, async () => {
      if (!trackIdFromUri(`spotify:track:${trackId}`))
        throw new SyncError('Enter a valid Spotify track ID.')
      await this.storage.putExclusions(
        [
          {
            relationshipId: id,
            trackId,
            kind,
            provenance: 'manual',
            createdAt: Date.now(),
          },
        ],
        true,
      )
    })
  }

  async restore(
    id: string,
    trackId: string,
    kind: Exclusion['kind'] = 'original',
  ): Promise<void> {
    await this.change(id, async () =>
      this.storage.deleteExclusion(id, kind, trackId, true),
    )
  }

  async setAlternatives(id: string, enabled: boolean): Promise<void> {
    await this.change(id, async () => {
      await this.storage.updateManagedPlaylist(id, {
        alternativesEnabled: enabled,
      })
    })
  }

  async setSubstitution(
    id: string,
    originalId: string,
    candidateId: string,
    decision: 'approved' | 'rejected',
  ): Promise<void> {
    await this.change(id, async () => {
      if (
        originalId === candidateId ||
        ![originalId, candidateId].every((trackId) =>
          trackIdFromUri(`spotify:track:${trackId}`),
        )
      ) {
        throw new SyncError('Select two distinct Spotify track IDs.')
      }
      await this.storage.putSubstitution(
        {
          relationshipId: id,
          originalId,
          candidateId,
          decision,
          createdAt: Date.now(),
        },
        true,
      )
    })
  }

  async remove(id: string): Promise<void> {
    await this.change(id, async (relationship) => {
      if (await this.storage.getOperation(relationship.destinationId)) {
        throw new SyncError(
          'Resolve the unfinished sync before removing this relationship.',
        )
      }
      await this.storage.deleteManagedPlaylist(id)
    })
  }

  private async change(
    id: string,
    mutate: (relationship: ManagedPlaylist) => Promise<void>,
  ): Promise<void> {
    await this.storage.withDestinationLock(id, async () => {
      const relationship = await this.storage.getManagedPlaylist(id)
      if (!relationship)
        throw new SyncError('This relationship no longer exists.')
      await mutate(relationship)
    })
  }

  async refreshAll(options: SyncRefreshOptions = {}): Promise<SyncResult[]> {
    const results: SyncResult[] = []
    for (const relationship of await this.storage.listManagedPlaylists()) {
      if (options.signal?.aborted) break
      results.push(
        await this.refresh(relationship.id, {
          signal: options.signal,
          onProgress: options.onProgress,
        }),
      )
    }
    return results
  }

  async refresh(
    id: string,
    options: SyncRefreshOptions = {},
  ): Promise<SyncResult> {
    let destinationId: string | undefined
    let operationRecorded = false
    let result: SyncResult
    try {
      const beforeLock = await this.storage.getManagedPlaylist(id)
      if (!beforeLock)
        throw new SyncError('This relationship no longer exists.')
      destinationId = beforeLock.destinationId
      const lockedDestination = destinationId
      result = await this.storage.withDestinationLock(
        lockedDestination,
        async () => {
          const relationship = await this.storage.getManagedPlaylist(id)
          if (!relationship || relationship.destinationId !== lockedDestination)
            throw new SyncError('The relationship changed before refresh.')
          operationRecorded = Boolean(
            await this.storage.getOperation(lockedDestination),
          )
          return this.run(relationship, options, () => {
            operationRecorded = true
          })
        },
      )
    } catch (error) {
      const cancelled = options.signal?.aborted
      result = {
        relationshipId: id,
        status: cancelled
          ? 'cancelled'
          : operationRecorded
            ? 'partial'
            : 'failed',
        message: cancelled
          ? operationRecorded
            ? 'Refresh stopped. Spotify will be checked against the write journal at the next refresh.'
            : 'Refresh cancelled.'
          : errorMessage(error),
      }
    }
    await this.storage
      .addActivity({
        kind: 'sync',
        status: result.status,
        destinationId,
        relationshipId: id,
        counts: result.counts,
        message: result.message,
      })
      .catch(() => {
        /* A history error must not change the verified sync outcome. */
      })
    return result
  }

  private async run(
    relationship: ManagedPlaylist,
    {
      signal,
      recovery: requestedRecovery,
      reviewToken,
      onProgress,
    }: SyncRefreshOptions,
    record: () => void,
  ): Promise<SyncResult> {
    const { id, sourceId, destinationId } = relationship
    const librarySource = sourceId === LIKED_SONGS_ID
    const account = await this.account(signal)
    const relationships = await this.storage.listManagedPlaylists()
    if (
      destinationId === LIKED_SONGS_ID ||
      sourceId === destinationId ||
      relationships.some(
        (entry) =>
          entry.destinationId === sourceId ||
          entry.sourceId === destinationId ||
          (entry.id !== id && entry.destinationId === destinationId),
      )
    ) {
      throw new SyncError(
        'This relationship overlaps a managed source or destination. Update the relationships before refreshing.',
      )
    }
    if (await this.storage.getOperation(sourceId))
      throw new SyncError(
        'Resolve the unfinished operation on the source before refreshing.',
      )
    const pending = await this.storage.getOperation(destinationId)
    if (pending && (pending.kind !== 'sync' || pending.relationshipId !== id)) {
      throw new SyncError(
        'Resolve the other unfinished operation on this destination before refreshing.',
      )
    }

    onProgress?.(
      librarySource
        ? 'Reading Liked Songs and destination playlist'
        : 'Reading source and destination playlists',
    )
    const source = await this.readSource(sourceId, account, signal)
    const destination = await this.api.readPlaylist(destinationId, signal)
    requireOwner(destination.playlist, destinationId, account)
    const before = itemUris(destination)

    const baseline = await this.storage.getSyncState(id)
    const token = JSON.stringify([
      id,
      source.playlist.snapshotId,
      destination.playlist.snapshotId,
      relationship.rulesVersion,
      baseline?.sourceSnapshot,
      baseline?.destinationSnapshot,
      baseline?.stale,
      pending?.createdAt,
    ])
    const recovery = reviewToken === token ? requestedRecovery : undefined
    const blocked = (
      safety: Omit<SyncReview, 'token'>,
      alternatives?: AlternativeReview[],
    ): SyncResult => ({
      relationshipId: id,
      status: 'review',
      review: { ...safety, token },
      message: reviewMessages[safety.reason],
      alternatives,
    })
    const pendingMismatch = Boolean(
      pending &&
      ![pending.before, pending.after, pending.desired].some(
        (sequence) => sequence && sameSequence(sequence, before),
      ),
    )
    if (pendingMismatch && recovery !== 'repair')
      return blocked(review('interrupted-write'))

    const exclusions = await this.storage.listExclusions(id)
    const substitutions = relationship.alternativesEnabled
      ? await this.storage.listSubstitutions(id)
      : []
    const excludedOriginals = new Set(
      exclusions
        .filter((entry) => entry.kind === 'original')
        .map((entry) => entry.trackId),
    )
    const excludedCandidates = new Set(exclusions.map((entry) => entry.trackId))
    const alternatives: AlternativeReview[] = []
    const decisions = new Map<string, typeof substitutions>()
    for (const entry of substitutions) {
      const entries = decisions.get(entry.originalId) ?? []
      entries.push(entry)
      decisions.set(entry.originalId, entries)
    }
    const selected = new Map<string, string | undefined>()
    let mappings: SyncState['mappings'] = []
    let skipped = 0
    let excluded = 0
    let replaced = 0
    if (relationship.alternativesEnabled)
      onProgress?.('Checking clean alternatives')
    for (const item of source.items) {
      signal?.throwIfAborted()
      const track = item.track
      const originalId = trackIdFromUri(item.uri ?? '')
      if (
        !track ||
        !originalId ||
        !track.available ||
        track.explicit === null
      ) {
        skipped++
        continue
      }
      if (excludedOriginals.has(originalId)) {
        excluded++
        continue
      }
      if (!track.explicit) {
        mappings.push({ originalId, uri: item.uri! })
        continue
      }
      if (!relationship.alternativesEnabled) {
        excluded++
        continue
      }
      if (!selected.has(originalId)) {
        const alternative = await findAlternative(
          this.api,
          track,
          decisions.get(originalId) ?? [],
          excludedCandidates,
          signal,
        )
        selected.set(originalId, alternative.selected?.uri)
        if (alternative.review)
          alternatives.push({
            ...alternative.review,
            original: { ...alternative.review.original, id: originalId },
          })
      }
      const uri = selected.get(originalId)
      if (uri) {
        replaced++
        mappings.push({ originalId, uri })
      } else excluded++
    }

    let inferred: string[] = []
    let acceptedRemovals = false
    if (baseline && !pending) {
      const evidence = removalEvidence(
        baseline,
        before,
        mappings,
        relationship.rulesVersion,
      )
      if (evidence.review && recovery !== 'repair') {
        if (
          recovery !== 'accept-removals' ||
          !evidence.review.canAcceptRemovals
        )
          return blocked(evidence.review, alternatives)
        inferred = evidence.review.inferableOriginalIds
        acceptedRemovals = true
      } else if (!evidence.review && !requestedRecovery) {
        inferred = evidence.inferred
      }
    }
    const withoutInferred = new Set(inferred)
    mappings = mappings.filter(({ originalId, uri }) => {
      if (!withoutInferred.has(originalId)) return true
      excluded++
      if (trackIdFromUri(uri) !== originalId) replaced--
      return false
    })
    const desired = mappings.map(({ uri }) => uri)
    const unchanged = sameSequence(before, desired)
    if (!unchanged && recovery !== 'repair' && !acceptedRemovals) {
      if (baseline?.stale || (!baseline && !pending && before.length))
        return blocked(review('stale-baseline'), alternatives)
      if (before.some((uri) => !trackIdFromUri(uri)))
        return blocked(review('unrestorable-items'), alternatives)
      if (
        !desired.length &&
        !(baseline && baseline.rulesVersion !== relationship.rulesVersion)
      ) {
        return blocked(review('empty-desired'), alternatives)
      }
      if (requestedRecovery && !recovery)
        return blocked(review('state-changed'), alternatives)
    }

    let snapshot = destination.playlist.snapshotId
    const check = async ({ verifyLibrary = false } = {}) => {
      signal?.throwIfAborted()
      if (!librarySource || verifyLibrary)
        await this.verifySource(source.playlist, account, signal)
      const currentDestination = await this.api.playlist(destinationId, signal)
      requireOwner(currentDestination, destinationId, account)
      if (currentDestination.snapshotId !== snapshot)
        throw new SyncError(
          'The destination changed during refresh. Refresh again to inspect its latest contents.',
        )
    }
    // The saved-tracks API has no snapshot endpoint. Re-read the library at the
    // write boundary and after verification, and keep destination checks per batch.
    if (librarySource) onProgress?.('Checking that Liked Songs is unchanged')
    await check({ verifyLibrary: true })
    let rulesVersion = relationship.rulesVersion
    if (inferred.length) {
      await this.storage.putExclusions(
        inferred.map((trackId) => ({
          relationshipId: id,
          trackId,
          kind: 'original',
          provenance: 'inferred',
          createdAt: Date.now(),
        })),
        true,
      )
      const updated = await this.storage.getManagedPlaylist(id)
      if (!updated) throw new SyncError('This relationship no longer exists.')
      rulesVersion = updated.rulesVersion
    }

    let actual = before
    if (!unchanged) {
      onProgress?.('Updating destination playlist')
      const mutate = async (kind: 'replace' | 'append', batch: string[]) => {
        await check()
        const expected = kind === 'append' ? [...actual, ...batch] : batch
        await this.storage.putOperation({
          destinationId,
          kind: 'sync',
          relationshipId: id,
          before: actual,
          after: expected,
          desired,
        })
        record()
        signal?.throwIfAborted()
        try {
          snapshot = await this.api[kind](destinationId, batch, signal)
        } catch (error) {
          if (signal?.aborted) throw error
          const observed = await this.api.readPlaylist(destinationId, signal)
          requireOwner(observed.playlist, destinationId, account)
          if (!sameSequence(itemUris(observed), expected)) throw error
          snapshot = observed.playlist.snapshotId
        }
        actual = expected
      }

      let offset = before.length
      if (!sameSequence(before, desired.slice(0, before.length))) {
        const first = desired.slice(0, batchLimit)
        await mutate('replace', first)
        offset = first.length
      }
      for (; offset < desired.length; offset += batchLimit) {
        await mutate('append', desired.slice(offset, offset + batchLimit))
      }
      onProgress?.('Verifying destination track order')
      const verified = await this.api.readPlaylist(destinationId, signal)
      requireOwner(verified.playlist, destinationId, account)
      if (
        verified.playlist.snapshotId !== snapshot ||
        !sameSequence(itemUris(verified), desired)
      ) {
        throw new SyncError(
          'The destination does not match the expected track order. Refresh again to review the unfinished sync.',
        )
      }
      if (librarySource) onProgress?.('Verifying Liked Songs')
      await check({ verifyLibrary: true })
    }

    signal?.throwIfAborted()
    await this.storage.commitSyncState(
      {
        relationshipId: id,
        sourceSnapshot: source.playlist.snapshotId,
        destinationSnapshot: snapshot,
        mappings,
        rulesVersion,
        stale: false,
      },
      destinationId,
    )

    const oldCounts = occurrenceCounts(before)
    const newCounts = occurrenceCounts(desired)
    const difference = (
      left: Map<string, number>,
      right: Map<string, number>,
    ) =>
      [...left].reduce(
        (sum, [uri, count]) => sum + Math.max(0, count - (right.get(uri) ?? 0)),
        0,
      )
    return {
      relationshipId: id,
      status: unchanged ? 'no-change' : 'success',
      message: unchanged
        ? 'Destination is up to date.'
        : 'Destination synced and verified.',
      counts: {
        added: difference(newCounts, oldCounts),
        removed: difference(oldCounts, newCounts),
        excluded,
        replaced,
        skipped,
        inferred: inferred.length,
        tracks: desired.length,
      },
      alternatives,
    }
  }
}

import {
  LIKED_SONGS_ID,
  PLAYLIST_WRITE_LIMIT,
  SpotifyError,
  waitForSpotifyRateLimit,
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

import {
  syncStageLabels,
  type SyncReportCause,
  type SyncRunReport,
} from './report'

export type { AlternativeReview, ReviewReason, SyncReview }

export type SyncProgress = (
  message: string,
  completed?: number,
  total?: number,
) => void

export interface ManagedSong {
  relationshipId: string
  sourceId: string
  snapshotId: string
  position: number
  trackId?: string
  name: string
  artist: string
  album: string
  excluded: boolean
  exclusion?: Pick<Exclusion, 'trackId' | 'kind'>
}

export interface SyncRefreshOptions {
  signal?: AbortSignal
  recovery?: 'repair' | 'accept-removals'
  reviewToken?: string
  onProgress?: SyncProgress
}

export interface SyncResult {
  relationshipId: string
  status:
    'success' | 'no-change' | 'partial' | 'failed' | 'cancelled' | 'review'
  message: string
  counts?: Record<string, number>
  review?: SyncReview
  alternatives?: AlternativeReview[]
  report?: SyncRunReport
}

function pageProgress(onProgress: SyncProgress | undefined, message: string) {
  if (!onProgress) return undefined
  onProgress(message)
  return (completed: number, total: number) =>
    onProgress(message, completed, total)
}

function waitForPlaylistVisibility(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }, 500)
    function cancel() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', cancel, { once: true })
  })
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
  if (error instanceof SpotifyError && error.reason === 'QUOTA_EXCEEDED')
    return 'The Spotify developer account’s API quota is exhausted. Try again later.'
  switch (status) {
    case 400:
      return 'Spotify rejected the request. Check the playlist or track details.'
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
      if (typeof status === 'number' && status >= 200 && status < 300)
        return 'Spotify returned a response that could not be used to verify the data.'
      if (typeof status === 'number' && status >= 500 && status <= 599)
        return 'Spotify reported a server error. Try again when the service recovers.'
      return 'Sync could not complete. Check Spotify availability and your connection, then refresh again.'
  }
}

function describeIssue(
  error: unknown,
  unconfirmedWrite = false,
): SyncReportCause {
  if (!(error instanceof SpotifyError)) {
    return {
      message: unconfirmedWrite
        ? 'Spotify did not confirm the write.'
        : errorMessage(error),
    }
  }
  const { status, reason, retryAfterSeconds } = error
  const issue: SyncReportCause = {
    message:
      unconfirmedWrite &&
      (status === undefined || (status >= 200 && status < 300))
        ? 'Spotify did not confirm the write.'
        : errorMessage(error),
  }
  if (
    status !== undefined &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
  )
    issue.status = status
  if (reason === 'RATE_LIMITED' || reason === 'QUOTA_EXCEEDED')
    issue.reason = reason
  if (
    retryAfterSeconds !== undefined &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds >= 0
  )
    issue.retryAfterSeconds = retryAfterSeconds
  return issue
}

function activityCounts(
  report: SyncRunReport,
  counts?: Record<string, number>,
) {
  const aggregate: Record<string, number> = {
    ...counts,
    batchesAttempted: report.batches.attempted,
    batchesAcknowledged: report.batches.acknowledged,
    batchesReconciled: report.batches.reconciled,
  }
  if (report.batches.total !== undefined)
    aggregate.batchesPlanned = report.batches.total
  if (report.batches.rateLimitResponses)
    aggregate.writeRateLimits = report.batches.rateLimitResponses
  if (report.sourceTotal !== undefined)
    aggregate.sourceTotal = report.sourceTotal
  if (report.expectedCount !== undefined)
    aggregate.expectedTracks = report.expectedCount
  if (report.destination) {
    aggregate.observedTracks = report.destination.count
    if (report.destination.verified)
      aggregate.verifiedTracks = report.destination.count
  }
  return aggregate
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
    onPage?: (completed: number, total: number) => void,
  ): Promise<PlaylistRead> {
    const source =
      id === LIKED_SONGS_ID
        ? await this.api.readLikedSongs(account, signal, onPage)
        : await this.api.readPlaylist(id, signal, onPage)
    requireOwner(source.playlist, id, account)
    return source
  }

  private async verifySource(
    source: Playlist,
    account: Account,
    signal?: AbortSignal,
    onPage?: (completed: number, total: number) => void,
  ): Promise<void> {
    const current =
      source.id === LIKED_SONGS_ID
        ? (await this.readSource(source.id, account, signal, onPage)).playlist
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
    onProgress?: SyncProgress,
  ): Promise<ManagedPlaylist> {
    onProgress?.('Checking account and source')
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
      const source = await this.readSource(
        sourceId,
        account,
        signal,
        pageProgress(
          onProgress,
          sourceId === LIKED_SONGS_ID
            ? 'Reading Liked Songs'
            : 'Reading source playlist',
        ),
      )
      const destinationName = name?.trim() || `${source.playlist.name} (Clean)`
      if (destinationName.length > 100)
        throw new SyncError(
          'Use 100 characters or fewer for the destination name.',
        )
      if (sourceId === LIKED_SONGS_ID)
        await this.verifySource(
          source.playlist,
          account,
          signal,
          pageProgress(onProgress, 'Checking that Liked Songs is unchanged'),
        )
      signal?.throwIfAborted()
      onProgress?.('Creating the clean copy')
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
      return this.saveRelationship(source.playlist, {
        ...destination,
        name: destination.name || destinationName,
      })
    })
  }

  async linkExisting(
    sourceId: string,
    destinationId: string,
    signal?: AbortSignal,
  ): Promise<ManagedPlaylist> {
    const playlistId = /^[A-Za-z0-9]+$/
    if (
      sourceId === destinationId ||
      !playlistId.test(destinationId) ||
      (sourceId !== LIKED_SONGS_ID && !playlistId.test(sourceId))
    ) {
      throw new SyncError(
        'Select a valid source and a different Spotify playlist as the destination.',
      )
    }

    return this.storage.withDestinationLock(destinationId, async () => {
      const account = await this.account(signal)
      const relationships = await this.storage.listManagedPlaylists()
      if (relationships.some((entry) => entry.destinationId === sourceId)) {
        throw new SyncError(
          'Select a source that is outside the managed destinations.',
        )
      }
      if (
        relationships.some(
          (entry) =>
            entry.destinationId === destinationId ||
            entry.sourceId === destinationId,
        )
      ) {
        throw new SyncError(
          'This playlist is already a managed source or destination.',
        )
      }
      if (
        (await this.storage.getOperation(sourceId)) ||
        (await this.storage.getOperation(destinationId))
      ) {
        throw new SyncError(
          'Resolve unfinished operations on the selected playlists before linking.',
        )
      }

      // Liked Songs belongs to the authenticated account and has no playlist metadata endpoint.
      let source = { id: LIKED_SONGS_ID, name: 'Liked Songs' }
      if (sourceId !== LIKED_SONGS_ID) {
        const playlist = await this.api.playlist(sourceId, signal)
        requireOwner(playlist, sourceId, account)
        source = playlist
      }
      const destination = await this.api.playlist(destinationId, signal)
      requireOwner(destination, destinationId, account)
      signal?.throwIfAborted()

      return this.saveRelationship(source, destination)
    })
  }

  private async saveRelationship(
    source: Pick<Playlist, 'id' | 'name'>,
    destination: Pick<Playlist, 'id' | 'name'>,
  ): Promise<ManagedPlaylist> {
    const relationship: ManagedPlaylist = {
      id: destination.id,
      sourceId: source.id,
      destinationId: destination.id,
      sourceName: source.name,
      destinationName: destination.name,
      alternativesEnabled: false,
      rulesVersion: 1,
      createdAt: Date.now(),
    }
    await this.storage.putManagedPlaylist(relationship)
    return relationship
  }

  async listManagedSongs(
    id: string,
    signal?: AbortSignal,
  ): Promise<ManagedSong[]> {
    const relationship = await this.storage.getManagedPlaylist(id)
    if (!relationship) throw new SyncError('This relationship no longer exists.')
    const account = await this.account(signal)
    const { destinationId, sourceId } = relationship
    const read = await this.api.readPlaylist(destinationId, signal)
    requireOwner(read.playlist, destinationId, account)
    const { snapshotId } = read.playlist
    const originals = await this.verifiedOriginals(relationship, snapshotId)
    const exclusions = await this.storage.listExclusions(id)
    const excludedIds = new Set(
      exclusions
        .filter(({ kind }) => kind === 'original')
        .map(({ trackId }) => trackId),
    )
    signal?.throwIfAborted()

    return read.items.map(({ uri, track }, index) => {
      const trackId = trackIdFromUri(uri ?? '')
      // The exact displayed ID is the fallback when its source mapping is
      // missing or shared. Original-ID exclusions also block that ID as a candidate.
      const originalId = trackId ? originals.get(trackId) ?? trackId : undefined
      return {
        relationshipId: id,
        sourceId,
        snapshotId,
        position: index + 1,
        trackId,
        name: track?.name ?? 'Unavailable item',
        artist: track?.artists.join(', ') ?? '',
        album: track?.album ?? '',
        excluded: originalId !== undefined && excludedIds.has(originalId),
        exclusion: originalId
          ? { trackId: originalId, kind: 'original' }
          : undefined,
      }
    })
  }

  private async verifiedOriginals(
    relationship: ManagedPlaylist,
    snapshotId: string,
  ): Promise<Map<string, string | null>> {
    const originals = new Map<string, string | null>()
    const baseline = await this.storage.getSyncState(relationship.id)
    if (
      !baseline ||
      baseline.stale ||
      baseline.destinationSnapshot !== snapshotId ||
      (await this.storage.getOperation(relationship.destinationId))
    ) return originals
    for (const { uri, originalId } of baseline.mappings) {
      const output = trackIdFromUri(uri)
      if (!output) continue
      const previous = originals.get(output)
      originals.set(
        output,
        previous === undefined || previous === originalId ? originalId : null,
      )
    }
    return originals
  }

  async excludeManagedSong(
    id: string,
    song: ManagedSong,
    { signal, onProgress }: SyncRefreshOptions = {},
  ): Promise<SyncResult> {
    const trackId = song.trackId
    const uri = `spotify:track:${trackId ?? ''}`
    if (!trackId || !trackIdFromUri(uri)) {
      throw new SyncError('Select an available song from this clean copy.')
    }
    await this.change(id, async (relationship) => {
      if (
        song.relationshipId !== id ||
        song.sourceId !== relationship.sourceId ||
        !song.exclusion
      ) {
        throw new SyncError('Select an available song from this clean copy.')
      }

      const account = await this.account(signal)
      const destination = await this.api.playlist(
        relationship.destinationId,
        signal,
      )
      requireOwner(destination, relationship.destinationId, account)
      const originals = await this.verifiedOriginals(
        relationship,
        destination.snapshotId,
      )
      const originalId = originals.get(trackId) ?? trackId
      if (
        destination.snapshotId !== song.snapshotId ||
        song.exclusion.kind !== 'original' ||
        originalId !== song.exclusion.trackId
      ) {
        throw new SyncError(
          'The clean copy changed. Reload its songs and select the song again.',
        )
      }
      signal?.throwIfAborted()
      await this.saveExclusion(id, originalId, 'original')
    })
    return this.refreshWithSelectedRemoval(id, { signal, onProgress }, uri)
  }

  async restoreManagedSong(
    id: string,
    trackId: string,
    kind: Exclusion['kind'],
    { signal, onProgress }: SyncRefreshOptions = {},
  ): Promise<SyncResult> {
    await this.restore(id, trackId, kind, signal)
    return this.refresh(id, { signal, onProgress })
  }

  private async saveExclusion(
    id: string,
    trackId: string,
    kind: Exclusion['kind'],
  ): Promise<void> {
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
  }

  async exclude(
    id: string,
    trackId: string,
    kind: Exclusion['kind'] = 'original',
  ): Promise<void> {
    await this.change(id, () => this.saveExclusion(id, trackId, kind))
  }

  async restore(
    id: string,
    trackId: string,
    kind: Exclusion['kind'] = 'original',
    signal?: AbortSignal,
  ): Promise<void> {
    await this.change(id, async () => {
      signal?.throwIfAborted()
      await this.storage.deleteExclusion(id, kind, trackId, true)
    })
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
    return this.refreshWithSelectedRemoval(id, options)
  }

  private async refreshWithSelectedRemoval(
    id: string,
    options: SyncRefreshOptions,
    selectedRemovalUri?: string,
  ): Promise<SyncResult> {
    let destinationId: string | undefined
    let operationRecorded = false
    let result: SyncResult
    const report: SyncRunReport = {
      stage: 'guarding',
      batches: { attempted: 0, acknowledged: 0, reconciled: 0 },
      rows: [],
    }
    try {
      options.signal?.throwIfAborted()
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
          return this.run(
            relationship,
            options,
            report,
            () => {
              operationRecorded = true
            },
            selectedRemovalUri,
          )
        },
      )
    } catch (error) {
      const cancelled = options.signal?.aborted
      if (!cancelled) {
        report.issue ??=
          report.stage === 'saving' && !(error instanceof SyncError)
            ? {
                message:
                  'The destination was verified, but this browser could not save the sync state. Refresh again to recover.',
              }
            : describeIssue(error)
      }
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
          : (report.issue?.message ?? errorMessage(error)),
      }
    }
    const cause = report.issue
    const writeStatus =
      cause?.status === undefined ? '' : ` (HTTP ${cause.status})`
    const reconciliation = cause?.reconciliation
    const readStatus =
      reconciliation?.status === undefined
        ? ''
        : ` (HTTP ${reconciliation.status})`
    const activityMessage =
      report.stage === 'complete'
        ? result.message
        : `${syncStageLabels[report.stage]}. ${result.message}${writeStatus}${
            reconciliation
              ? ` Follow-up read: ${reconciliation.message}${readStatus}`
              : ''
          }`
    await this.storage
      .addActivity({
        kind: 'sync',
        status: result.status,
        destinationId,
        relationshipId: id,
        counts: activityCounts(report, result.counts),
        message: activityMessage,
      })
      .catch(() => {
        /* A history error must not change the verified sync outcome. */
      })
    return { ...result, report }
  }

  private async run(
    relationship: ManagedPlaylist,
    {
      signal,
      recovery: requestedRecovery,
      reviewToken,
      onProgress,
    }: SyncRefreshOptions,
    report: SyncRunReport,
    record: () => void,
    selectedRemovalUri?: string,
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
    if (
      pending &&
      (pending.kind !== 'sync' ||
        pending.destinationId !== destinationId ||
        (pending.relationshipId !== undefined && pending.relationshipId !== id))
    ) {
      throw new SyncError(
        'Resolve the other unfinished operation on this destination before refreshing.',
      )
    }

    report.stage = 'reading-source'
    const source = await this.readSource(
      sourceId,
      account,
      signal,
      pageProgress(
        onProgress,
        librarySource ? 'Reading Liked Songs' : 'Reading source playlist',
      ),
    )
    report.sourceTotal = source.items.length
    report.rows = source.items.map(({ track, uri }, index) => ({
      position: index + 1,
      disposition: 'unprocessed',
      name: track?.name,
      artist: track?.artists.join(', '),
      trackId: trackIdFromUri(uri ?? ''),
    }))
    report.stage = 'reading-destination'
    const destination = await this.api.readPlaylist(
      destinationId,
      signal,
      pageProgress(onProgress, 'Reading destination playlist'),
    )
    requireOwner(destination.playlist, destinationId, account)
    const before = itemUris(destination)
    report.destination = {
      count: before.length,
      freshness: 'initial',
      verified: false,
    }

    report.stage = 'planning'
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
    const selected = new Map<string, { uri?: string; needsReview: boolean }>()
    let mappings: SyncState['mappings'] = []
    let skipped = 0
    let excluded = 0
    let replaced = 0
    if (relationship.alternativesEnabled)
      onProgress?.('Checking clean alternatives')
    for (const [index, item] of source.items.entries()) {
      signal?.throwIfAborted()
      const row = report.rows[index]
      const track = item.track
      const originalId = row.trackId
      if (!track || !originalId) {
        skipped++
        row.disposition = 'skipped-non-track'
        continue
      }
      if (!track.available) {
        skipped++
        row.disposition = 'skipped-unavailable'
        continue
      }
      if (track.explicit === null) {
        skipped++
        row.disposition = 'skipped-missing-explicit'
        continue
      }
      if (excludedOriginals.has(originalId)) {
        row.disposition = 'excluded-original'
        excluded++
        continue
      }
      if (!track.explicit) {
        row.disposition = 'included'
        row.outputId = originalId
        mappings.push({ originalId, uri: item.uri! })
        continue
      }
      if (!relationship.alternativesEnabled) {
        row.disposition = 'excluded-explicit'
        excluded++
        continue
      }
      if (!selected.has(originalId)) {
        onProgress?.(
          'Checking source tracks for clean alternatives',
          index,
          source.items.length,
        )
        const alternative = await findAlternative(
          this.api,
          track,
          decisions.get(originalId) ?? [],
          excludedCandidates,
          signal,
        )
        selected.set(originalId, {
          uri: alternative.selected?.uri,
          needsReview: Boolean(alternative.review),
        })
        if (alternative.review)
          alternatives.push({
            ...alternative.review,
            original: { ...alternative.review.original, id: originalId },
          })
      }
      const { uri, needsReview } = selected.get(originalId)!
      if (uri) {
        row.disposition = 'substituted'
        row.outputId = trackIdFromUri(uri)
        replaced++
        mappings.push({ originalId, uri })
      } else {
        row.disposition = needsReview
          ? 'alternative-review'
          : 'no-clean-alternative'
        excluded++
      }
    }
    report.expectedCount = mappings.length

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
    for (const row of report.rows) {
      if (row.trackId && withoutInferred.has(row.trackId) && row.outputId) {
        row.disposition = 'excluded-inferred'
        delete row.outputId
      }
    }
    const desired = mappings.map(({ uri }) => uri)
    report.expectedCount = desired.length
    const replaces = !sameSequence(before, desired.slice(0, before.length))
    const remove = this.api.remove?.bind(this.api)
    const singleRemoval =
      remove &&
      selectedRemovalUri &&
      desired.length < before.length &&
      sameSequence(before.filter((uri) => uri !== selectedRemovalUri), desired)
        ? (snapshotId: string) =>
            remove(destinationId, selectedRemovalUri, snapshotId, signal)
        : undefined
    report.batches.total = singleRemoval
      ? 1
      : replaces
        ? Math.max(1, Math.ceil(desired.length / batchLimit))
        : Math.ceil((desired.length - before.length) / batchLimit)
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
    let acknowledged:
      { token: string; before: string[]; after: string[] } | undefined

    const checkSource = async (libraryMessage?: string) => {
      signal?.throwIfAborted()
      if (!librarySource || libraryMessage)
        await this.verifySource(
          source.playlist,
          account,
          signal,
          librarySource && libraryMessage
            ? pageProgress(onProgress, libraryMessage)
            : undefined,
        )
    }

    const requireDestinationSnapshot = (current: Playlist) => {
      requireOwner(current, destinationId, account)
      if (current.snapshotId === snapshot) return
      if (report.destination) {
        report.destination.verified = false
        report.destination.mayBeStale = true
      }
      throw new SyncError(
        'The destination changed during refresh. Refresh again to inspect its latest contents.',
      )
    }

    const check = async (libraryMessage?: string) => {
      await checkSource(libraryMessage)
      requireDestinationSnapshot(await this.api.playlist(destinationId, signal))
    }

    const verifyOrdered = async (
      expected: string[],
      freshness: 'reconciliation' | 'final',
      previous?: string[],
    ) => {
      const message =
        freshness === 'final'
          ? 'Verifying destination track order'
          : 'Checking the previous destination batch'
      for (let attempt = 0; ; attempt++) {
        let observed: PlaylistRead | undefined
        try {
          observed = await this.api.readPlaylist(
            destinationId,
            signal,
            pageProgress(onProgress, message),
          )
        } catch (error) {
          if (
            attempt > 0 ||
            !previous ||
            !(error instanceof SpotifyError) ||
            error.status !== 409
          )
            throw error
        }
        if (observed) {
          requireOwner(observed.playlist, destinationId, account)
          const uris = itemUris(observed)
          report.destination = {
            count: uris.length,
            freshness,
            verified: false,
          }
          if (sameSequence(uris, expected)) return observed.playlist.snapshotId
          if (attempt > 0 || !previous || !sameSequence(uris, previous)) {
            throw new SyncError(
              `Spotify returned ${uris.length} destination items while verifying ${expected.length} expected items in order. Refresh again to review the unfinished sync.`,
            )
          }
        }
        onProgress?.('Waiting for Spotify to show the previous batch')
        await waitForPlaylistVisibility(signal)
      }
    }

    const checkBeforeNextBatch = async () => {
      if (!acknowledged) {
        await check()
        return
      }
      report.stage = 'verifying-batch'
      await checkSource()
      const current = await this.api.playlist(destinationId, signal)
      requireOwner(current, destinationId, account)
      // A write response can carry a different snapshot token from playlist reads.
      // Use a stable ordered read if metadata does not confirm a new version.
      const { token, before: previous, after: expected } = acknowledged
      snapshot =
        current.snapshotId === token && token !== snapshot
          ? current.snapshotId
          : await verifyOrdered(expected, 'reconciliation', previous)
      acknowledged = undefined
    }
    // The saved-tracks API has no snapshot endpoint. Re-read the library at the
    // write boundary and after verification, and keep destination checks per batch.
    report.stage = 'preflight'
    if (!librarySource)
      onProgress?.('Checking that the source and destination are unchanged')
    await check('Checking that Liked Songs is unchanged')
    if (unchanged) report.destination.verified = true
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
      const mutate = async (
        message: string,
        expected: string[],
        perform: (snapshotId: string) => Promise<string>,
        completed = 0,
      ) => {
        await checkBeforeNextBatch()
        report.stage = 'writing'
        report.batches.current =
          report.batches.acknowledged + report.batches.reconciled + 1
        onProgress?.(message, completed, desired.length)
        await this.storage.putOperation({
          destinationId,
          kind: 'sync',
          relationshipId: id,
          before: actual,
          after: expected,
          desired,
        })
        record()
        let replayed = false
        for (;;) {
          signal?.throwIfAborted()
          report.stage = 'writing'
          report.batches.attempted++
          const mayBeStaleBeforeAttempt = report.destination?.mayBeStale
          if (report.destination) report.destination.mayBeStale = true
          try {
            const token = await perform(snapshot)
            acknowledged = { token, before: actual, after: expected }
            report.batches.acknowledged++
            break
          } catch (error) {
            if (signal?.aborted) throw error
            report.stage = 'reconciling'
            const cause = describeIssue(error, true)
            const rateLimited =
              error instanceof SpotifyError && error.status === 429
            if (rateLimited) {
              report.issue = cause
              if (error.rateLimitSource === 'response') {
                report.batches.rateLimitResponses =
                  (report.batches.rateLimitResponses ?? 0) + 1
              }
              if (error.rateLimitSource === 'cooldown') {
                report.batches.attempted--
                if (report.destination)
                  report.destination.mayBeStale = mayBeStaleBeforeAttempt
              }
              const delay = error.retryAfterSeconds
              if (
                replayed ||
                error.rateLimitSource === undefined ||
                error.reason !== 'RATE_LIMITED' ||
                (delay !== undefined &&
                  (!Number.isFinite(delay) || delay < 0 || delay > 60))
              ) {
                throw error
              }
              onProgress?.(
                delay === undefined
                  ? 'Spotify is rate limiting writes. No retry time was provided. Waiting 30 seconds before checking the destination'
                  : `Spotify is rate limiting writes. Waiting ${delay} seconds before checking the destination`,
              )
              if (!(await waitForSpotifyRateLimit(error, signal))) throw error
            }
            try {
              const observed = await this.api.readPlaylist(
                destinationId,
                signal,
                pageProgress(
                  onProgress,
                  'Checking whether Spotify applied the last batch',
                ),
              )
              requireOwner(observed.playlist, destinationId, account)
              report.destination = {
                count: observed.items.length,
                freshness: 'reconciliation',
                verified: false,
              }
              const observedUris = itemUris(observed)
              if (sameSequence(observedUris, expected)) {
                report.batches.reconciled++
                snapshot = observed.playlist.snapshotId
                if (rateLimited)
                  await check('Checking Liked Songs after the rate limit')
                delete report.issue
                break
              }
              if (
                !rateLimited ||
                observed.playlist.snapshotId !== snapshot ||
                !sameSequence(observedUris, actual)
              ) {
                throw new SyncError(
                  'The follow-up read did not match the expected result of this batch.',
                )
              }
              await check('Checking Liked Songs before trying the batch again')
            } catch (readError) {
              report.issue = {
                ...cause,
                reconciliation: signal?.aborted
                  ? { message: 'The follow-up check was cancelled.' }
                  : describeIssue(readError),
              }
              throw error
            }
            replayed = true
            delete report.issue
            onProgress?.(
              'Trying the same batch again',
              completed,
              desired.length,
            )
          }
        }
        actual = expected
        onProgress?.('Updating the clean copy', actual.length, desired.length)
      }

      if (singleRemoval) {
        await mutate(
          'Removing the selected song from the clean copy',
          desired,
          singleRemoval,
        )
      } else {
        let offset = before.length
        if (replaces) {
          const first = desired.slice(0, batchLimit)
          await mutate(
            'Replacing the contents of the clean copy',
            first,
            () => this.api.replace(destinationId, first, signal),
          )
          offset = first.length
        }
        for (; offset < desired.length; offset += batchLimit) {
          const batch = desired.slice(offset, offset + batchLimit)
          await mutate(
            `Adding tracks ${actual.length + 1}–${actual.length + batch.length} of ${desired.length} to the clean copy`,
            [...actual, ...batch],
            () => this.api.append(destinationId, batch, signal),
            actual.length,
          )
        }
      }
      delete report.batches.current
      report.stage = 'verifying-destination'
      snapshot = await verifyOrdered(desired, 'final', acknowledged?.before)
      acknowledged = undefined
      if (report.destination) report.destination.verified = true
      report.stage = 'verifying-source'
      if (!librarySource)
        onProgress?.('Checking for source or destination changes')
      await check('Verifying Liked Songs')
    }

    signal?.throwIfAborted()
    report.stage = 'saving'
    onProgress?.('Saving verified sync results')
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
    report.stage = 'complete'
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

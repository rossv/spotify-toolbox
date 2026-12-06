import { liveQuery } from 'dexie'
import {
  OperationProgress,
  type ProgressUpdate,
} from '../../components/OperationProgress'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  LIKED_SONGS_ID,
  type Spotify,
  type Playlist,
  type Track,
} from '../../services/spotify'
import { accountStorage } from '../../services/storage'
import type {
  ManagedPlaylist,
  Exclusion,
  Substitution,
} from '../../services/storage'
import { SyncService } from './index'
import type { ManagedSong, SyncResult } from './index'
import { SongBrowser } from './SongBrowser'
import { inspectSync, type SyncInspection } from './inspection'
import { RunDiagnostics, InspectionDetails } from './Diagnostics'

type Props = {
  spotify: Spotify | null
  accountId: string | null
  onProgressChange: (progress: ProgressUpdate | null) => void
  onConnect: () => void
  initialResult?: SyncResult
  onResult?: (result: SyncResult) => void
  hasLibraryReadScope: boolean
}

function message(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Something went wrong. Please try again.'
}

function relationshipFromHash(): string {
  try {
    return decodeURIComponent(
      location.hash.split('?')[0].replace(/^#\/sync\/?/, ''),
    )
  } catch {
    return ''
  }
}

function trackId(value: string): string {
  const trimmed = value.trim()
  const match = trimmed.match(
    /^(?:spotify:track:|https?:\/\/open\.spotify\.com\/track\/)?([A-Za-z0-9]{22})(?:[?].*)?$/,
  )
  return match?.[1] ?? ''
}

function trackLabel(track: Track) {
  return `${track.name} — ${track.artists.join(', ')}${track.album ? ` · ${track.album}` : ''}`
}

export function Sync({
  spotify,
  accountId,
  onConnect,
  onProgressChange,
  initialResult,
  onResult,
  hasLibraryReadScope,
}: Props) {
  const storage = useMemo(
    () => (accountId ? accountStorage(accountId) : null),
    [accountId],
  )
  const service = useMemo(
    () => (spotify && storage ? new SyncService(spotify, storage) : null),
    [spotify, storage],
  )
  const [relationships, setRelationships] = useState<ManagedPlaylist[]>([])
  const [sources, setSources] = useState<Playlist[]>([])
  const [counts, setCounts] = useState<Record<string, number | null>>({})
  const [listLoading, setListLoading] = useState(true)
  const countEpoch = useRef(0)
  const listEpoch = useRef(0)
  const [sourceId, setSourceId] = useState('')
  const [name, setName] = useState('')
  const [destinationMode, setDestinationMode] = useState<'new' | 'existing'>(
    'new',
  )
  const [destinationId, setDestinationId] = useState('')
  const [setupMessage, setSetupMessage] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [exclusions, setExclusions] = useState<Exclusion[]>([])
  const [detailsOwner, setDetailsOwner] = useState('')
  const activeSelected = useRef(selectedId)
  const detailGeneration = useRef(0)
  useEffect(() => {
    activeSelected.current = selectedId
    detailGeneration.current++
  }, [selectedId])
  const [songList, setSongList] = useState<{
    relationshipId: string
    songs: ManagedSong[]
  } | null>(null)
  const [songLabels, setSongLabels] = useState<Record<string, string>>({})
  const [songError, setSongError] = useState('')
  useEffect(() => {
    setSongError('')
  }, [selectedId])
  const detailsRef = useRef<HTMLDivElement>(null)
  const [substitutions, setSubstitutions] = useState<Substitution[]>([])
  const [excludeValue, setExcludeValue] = useState('')
  const [excludeKind, setExcludeKind] = useState<'original' | 'candidate'>(
    'original',
  )
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<ProgressUpdate | null>(null)
  useEffect(() => {
    onProgressChange(progress)
  }, [progress, onProgressChange])
  const [error, setError] = useState('')
  const [results, setResults] = useState<Record<string, SyncResult>>(() =>
    initialResult ? { [initialResult.relationshipId]: initialResult } : {},
  )
  const [inspections, setInspections] = useState<
    Record<string, SyncInspection>
  >({})
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set())
  useEffect(() => {
    if (!storage) return
    const subscription = liveQuery(() =>
      storage.pendingDestinationIds(),
    ).subscribe({
      next: (ids) => setPendingIds(new Set(ids)),
      error: () =>
        setError('Could not load pending write records from this browser.'),
    })
    return () => subscription.unsubscribe()
  }, [storage])
  const controller = useRef<AbortController | null>(null)
  const cancelableRef = useRef(false)
  const [canCancel, setCanCancel] = useState(false)
  useEffect(
    () => () => {
      if (cancelableRef.current) controller.current?.abort()
    },
    [],
  )

  useEffect(() => {
    if (!accountId) return
    const key = `spotify-toolbox:sync-draft:${accountId}`
    const raw = sessionStorage.getItem(key)
    if (!raw) return
    sessionStorage.removeItem(key)
    try {
      const draft: unknown = JSON.parse(raw)
      if (
        draft &&
        typeof draft === 'object' &&
        'name' in draft &&
        typeof draft.name === 'string'
      ) {
        setSourceId(LIKED_SONGS_ID)
        setName(draft.name.slice(0, 100))
        if ('destinationMode' in draft && draft.destinationMode === 'existing')
          setDestinationMode('existing')
        if ('destinationId' in draft && typeof draft.destinationId === 'string')
          setDestinationId(draft.destinationId)
      }
    } catch {
      /* Ignore invalid or outdated drafts. */
    }
  }, [accountId])

  function enableLikedSongs() {
    if (accountId && sourceId === LIKED_SONGS_ID) {
      sessionStorage.setItem(
        `spotify-toolbox:sync-draft:${accountId}`,
        JSON.stringify({ name, destinationMode, destinationId }),
      )
    }
    onConnect()
  }

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!storage || !spotify) return
      const request = ++listEpoch.current
      const startCountEpoch = countEpoch.current
      setListLoading(true)
      const managed = await storage.listManagedPlaylists()
      setRelationships(managed)
      const hashId = relationshipFromHash()
      setSelectedId((current) =>
        managed.some((item) => item.id === hashId)
          ? hashId
          : managed.some((item) => item.id === current)
            ? current
            : (managed[0]?.id ?? ''),
      )
      try {
        const playlists = await spotify.ownedPlaylists(signal)
        if (request !== listEpoch.current || signal?.aborted) return
        if (startCountEpoch === countEpoch.current)
          setCounts((previous) => {
            const next = { ...previous }
            for (const playlist of playlists) {
              if (playlist.total !== undefined)
                next[playlist.id] = playlist.total
              else delete next[playlist.id]
            }
            return next
          })
        setSources(
          playlists.filter(
            (item) =>
              !managed.some(
                (relationship) => relationship.destinationId === item.id,
              ),
          ),
        )
      } catch (err) {
        if (request !== listEpoch.current || signal?.aborted) return
        setSources([])
        setError(
          `Could not load source playlists: ${message(err)}. Saved relationships are still available for inspection.`,
        )
      } finally {
        if (request === listEpoch.current) setListLoading(false)
      }
    },
    [storage, spotify],
  )

  useEffect(() => {
    setRelationships([])
    setSources([])
    setSelectedId('')
    setError('')
    const controller = new AbortController()
    if (storage && spotify)
      void load(controller.signal).catch((err) => {
        if (!controller.signal.aborted) setError(message(err))
      })
    return () => controller.abort()
  }, [load, storage, spotify])

  const loadDetails = useCallback(async () => {
    if (activeSelected.current !== selectedId) return
    const generation = ++detailGeneration.current
    if (!storage || !selectedId) {
      setExclusions([])
      setSubstitutions([])
      return
    }
    const [excluded, mappings] = await Promise.all([
      storage.listExclusions(selectedId),
      storage.listSubstitutions(selectedId),
    ])
    if (
      generation !== detailGeneration.current ||
      activeSelected.current !== selectedId
    )
      return
    setExclusions(excluded)
    setSubstitutions(mappings)
    setDetailsOwner(selectedId)
  }, [storage, selectedId])
  useEffect(() => {
    void loadDetails().catch((err) => setError(message(err)))
  }, [loadDetails])

  useEffect(() => {
    const selectFromHash = () => {
      const id = relationshipFromHash()
      if (relationships.some((item) => item.id === id)) setSelectedId(id)
    }
    window.addEventListener('hashchange', selectFromHash)
    return () => window.removeEventListener('hashchange', selectFromHash)
  }, [relationships])

  const selected = relationships.find((item) => item.id === selectedId)
  const result = selectedId ? results[selectedId] : undefined
  const deepLinkFocused = useRef('')
  const openSongsRef = useRef<(id: string) => void>(() => {})
  useEffect(() => {
    openSongsRef.current = (id) => {
      void action((signal) => browseSongs(id, signal), true, id)
    }
  })
  useEffect(() => {
    const id = relationshipFromHash()
    if (!id || id !== selectedId || !selected || deepLinkFocused.current === id)
      return
    deepLinkFocused.current = id
    detailsRef.current?.focus({ preventScroll: true })
    detailsRef.current?.scrollIntoView({ block: 'start' })
    if (!location.hash.endsWith('?result')) openSongsRef.current(id)
  }, [selected, selectedId])

  const eligibleDestinations = sources.filter(
    (playlist) =>
      playlist.id !== sourceId &&
      !pendingIds.has(playlist.id) &&
      !relationships.some(
        (relationship) =>
          relationship.sourceId === playlist.id ||
          relationship.destinationId === playlist.id,
      ),
  )
  const selectedDestinationId = eligibleDestinations.some(
    (item) => item.id === destinationId,
  )
    ? destinationId
    : ''
  const setupDisabled =
    busy || !sourceId || (sourceId === LIKED_SONGS_ID && !hasLibraryReadScope)
  useEffect(() => {
    if (!spotify || !accountId || busy || listLoading) return
    const ids = new Set(
      [
        sourceId,
        selectedDestinationId,
        selected?.sourceId,
        selected?.destinationId,
      ].filter((id): id is string => Boolean(id)),
    )
    if (hasLibraryReadScope) ids.add(LIKED_SONGS_ID)
    const missing = [...ids].filter(
      (id) => !(id in counts) && (id !== LIKED_SONGS_ID || hasLibraryReadScope),
    )
    if (!missing.length) return
    const controller = new AbortController()
    const started = countEpoch.current
    void Promise.all(
      missing.map(async (id) => {
        try {
          return [
            id,
            id === LIKED_SONGS_ID
              ? await spotify.likedSongsCount(controller.signal)
              : await spotify.playlistCount(id, controller.signal),
          ] as const
        } catch {
          return [id, null] as const
        }
      }),
    ).then((results) => {
      if (!controller.signal.aborted && started === countEpoch.current)
        setCounts((previous) => ({
          ...previous,
          ...Object.fromEntries(results),
        }))
    })
    return () => controller.abort()
  }, [
    spotify,
    accountId,
    busy,
    listLoading,
    sourceId,
    selectedDestinationId,
    selected?.sourceId,
    selected?.destinationId,
    hasLibraryReadScope,
    counts,
  ])

  const countLabel = (id: string) =>
    typeof counts[id] === 'number'
      ? `${counts[id].toLocaleString()} ${counts[id] === 1 ? 'track' : 'tracks'}`
      : 'count unavailable'
  const destinationNameCounts = new Map<string, number>()
  for (const item of eligibleDestinations)
    destinationNameCounts.set(
      item.name,
      (destinationNameCounts.get(item.name) ?? 0) + 1,
    )

  async function action(
    fn: (signal: AbortSignal) => Promise<void>,
    cancelable = false,
    errorRelationship?: string,
  ) {
    if (controller.current) return
    const current = new AbortController()
    controller.current = current
    cancelableRef.current = cancelable
    setCanCancel(cancelable)
    setBusy(true)
    setError('')
    setProgress({ message: 'Working…' })
    try {
      await fn(current.signal)
    } catch (err) {
      if (!current.signal.aborted) {
        if (errorRelationship && activeSelected.current === errorRelationship)
          setSongError(message(err))
        else if (!errorRelationship) setError(message(err))
      }
    } finally {
      controller.current = null
      cancelableRef.current = false
      setCanCancel(false)
      setBusy(false)
      setProgress(null)
    }
  }
  async function recordResult(id: string, next: SyncResult) {
    setResults((previous) => ({ ...previous, [id]: next }))
    const relationship =
      relationships.find((item) => item.id === id) ??
      (await storage?.getManagedPlaylist(id))
    if (relationship)
      setCounts((previous) => ({
        ...previous,
        ...(next.report?.sourceTotal !== undefined
          ? { [relationship.sourceId]: next.report.sourceTotal }
          : {}),
        [relationship.destinationId]:
          next.report?.destination && !next.report.destination.mayBeStale
            ? next.report.destination.count
            : null,
      }))
    onResult?.(next)
  }
  async function browseSongs(id: string, signal: AbortSignal) {
    if (!service) return
    setSongError('')
    setProgress({ message: 'Loading songs in the clean playlist…' })
    const songs = await service.listManagedSongs(id, signal)
    if (!signal.aborted) setSongList({ relationshipId: id, songs })
  }
  async function finishSongChange(
    id: string,
    result: SyncResult,
    signal: AbortSignal,
  ) {
    await recordResult(id, result)
    // Keep the search field and rows mounted while Spotify rereads the copy.
    try {
      if (!signal.aborted) await browseSongs(id, signal)
      if (signal.aborted) setSongList(null)
    } catch (error) {
      setSongList(null)
      throw error
    }
  }
  async function excludeSong(
    id: string,
    song: ManagedSong,
    signal: AbortSignal,
  ) {
    if (
      !service ||
      !song.exclusion ||
      (song.sourceId === LIKED_SONGS_ID && !hasLibraryReadScope)
    )
      return
    setSongError('')
    setProgress({
      message: 'Saving exclusion and refreshing the clean playlist…',
    })
    try {
      const next = await service.excludeManagedSong(id, song, {
        signal,
        onProgress: (message, completed, total) => {
          if (!signal.aborted) setProgress({ message, completed, total })
        },
      })
      setSongLabels((previous) => ({
        ...previous,
        [`${id}:${song.exclusion!.kind}:${song.exclusion!.trackId}`]: `${song.name} — ${song.artist}`,
      }))
      await finishSongChange(
        id,
        {
          ...next,
          message: `Exclusion saved for “${song.name}”. ${next.message}`,
        },
        signal,
      )
    } finally {
      await loadDetails()
    }
  }
  async function restoreSong(
    id: string,
    entry: Exclusion,
    signal: AbortSignal,
  ) {
    if (
      !service ||
      detailsOwner !== id ||
      (selected?.sourceId === LIKED_SONGS_ID && !hasLibraryReadScope)
    )
      return
    setSongError('')
    setProgress({
      message: 'Restoring song and refreshing the clean playlist…',
    })
    try {
      const next = await service.restoreManagedSong(
        id,
        entry.trackId,
        entry.kind,
        {
          signal,
          onProgress: (message, completed, total) => {
            if (!signal.aborted) setProgress({ message, completed, total })
          },
        },
      )
      await finishSongChange(
        id,
        {
          ...next,
          message: `Exclusion removed. ${next.message}`,
        },
        signal,
      )
    } finally {
      await loadDetails()
    }
  }
  async function refresh(
    id: string,
    recovery?: 'repair' | 'accept-removals',
    reviewToken?: string,
    signal?: AbortSignal,
    context?: string,
  ) {
    if (!service) return
    countEpoch.current++
    setInspections((previous) => {
      const next = { ...previous }
      delete next[id]
      return next
    })
    if (
      !hasLibraryReadScope &&
      relationships.find((item) => item.id === id)?.sourceId === LIKED_SONGS_ID
    ) {
      setResults((previous) => ({
        ...previous,
        [id]: {
          relationshipId: id,
          status: 'failed',
          message: 'Enable Liked Songs access before refreshing this playlist.',
        },
      }))
      return
    }
    const next = await service.refresh(id, {
      recovery,
      reviewToken,
      signal,
      onProgress: (message, completed, total) => {
        if (!signal?.aborted)
          setProgress({
            message: context ? `${context}: ${message}` : message,
            completed,
            total,
          })
      },
    })
    setSongList(null)
    await recordResult(id, next)
    await loadDetails()
  }
  async function inspect(id: string, signal: AbortSignal) {
    if (!storage || !spotify) return
    countEpoch.current++
    setSelectedId(id)
    setProgress({ message: 'Reading destination and recovery record…' })
    const details = await inspectSync(storage, id, {
      spotify,
      signal,
      onProgress: (completed, total) => {
        if (!signal.aborted)
          setProgress({ message: 'Reading destination', completed, total })
      },
    })
    setInspections((previous) => ({ ...previous, [id]: details }))
    const observed = details.live?.uris.length ?? null
    setCounts((previous) => ({
      ...previous,
      [details.relationship.destinationId]: observed,
    }))
  }
  async function create() {
    if (
      !service ||
      !sourceId ||
      (sourceId === LIKED_SONGS_ID && !hasLibraryReadScope)
    )
      return
    await action(async (signal) => {
      setProgress({
        message:
          sourceId === LIKED_SONGS_ID
            ? 'Reading Liked Songs before creating your private copy…'
            : 'Creating private destination…',
      })
      const relationship = await service.create(
        sourceId,
        name.trim() || undefined,
        signal,
        (message, completed, total) => {
          if (!signal.aborted) setProgress({ message, completed, total })
        },
      )
      setProgress({ message: 'Loading playlists…' })
      await load()
      setSelectedId(relationship.id)
      setSourceId('')
      setName('')
      cancelableRef.current = true
      setCanCancel(true)
      await refresh(relationship.id, undefined, undefined, signal)
    })
  }

  async function linkExisting() {
    if (!service || setupDisabled || !selectedDestinationId) return
    await action(async (signal) => {
      setProgress({ message: 'Checking source and destination ownership…' })
      const relationship = await service.linkExisting(
        sourceId,
        destinationId,
        signal,
      )
      await load()
      setSelectedId(relationship.id)
      setSourceId('')
      setDestinationId('')
      setSetupMessage(
        'Playlist linked. Select Refresh on this copy when you are ready to review and sync it.',
      )
    })
  }

  if (!spotify || !accountId)
    return (
      <section className="stack">
        <div className="page-heading">
          <p className="eyebrow">Clean Playlist Sync</p>
          <h1>Keep a cleaner copy</h1>
          <p>Connect Spotify to manage clean playlist copies.</p>
        </div>
        <button className="button button--primary" onClick={onConnect}>
          Connect Spotify
        </button>
      </section>
    )

  return (
    <section className="stack">
      <div className="page-heading">
        <p className="eyebrow">Your tools / Clean Playlist Sync</p>
        <h1>Clean Playlist Sync</h1>
        <p>
          Create or link a clean copy of Liked Songs or one of your playlists.
          Each manual refresh updates the copy.
        </p>
      </div>
      {error && (
        <p className="status" role="alert">
          {error}
        </p>
      )}
      {listLoading && !busy && (
        <OperationProgress progress={{ message: 'Loading playlists…' }} />
      )}
      {busy && (
        <OperationProgress progress={progress ?? { message: 'Working…' }}>
          {canCancel && (
            <button
              className="button button--secondary"
              onClick={() => {
                controller.current?.abort()
                setCanCancel(false)
                setProgress({ message: 'Stopping safely…' })
              }}
            >
              Cancel operation
            </button>
          )}
        </OperationProgress>
      )}
      <div className="panel stack">
        <div>
          <h2>Set up a clean copy</h2>
          <p className="muted">
            Explicit tracks are excluded by default. Spotify’s metadata cannot
            guarantee that audio is profanity-free.
          </p>
        </div>
        <label className="form-field">
          Source
          <select
            value={sourceId}
            onChange={(event) => {
              setSourceId(event.target.value)
              setDestinationId('')
              setSetupMessage('')
            }}
            disabled={busy}
          >
            <option value="">Choose a source</option>
            <option value={LIKED_SONGS_ID}>
              Liked Songs ·{' '}
              {hasLibraryReadScope
                ? countLabel(LIKED_SONGS_ID)
                : 'permission needed'}
            </option>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name} · {countLabel(source.id)}
              </option>
            ))}
          </select>
        </label>
        {sourceId === LIKED_SONGS_ID && !hasLibraryReadScope && (
          <div className="status">
            <p>
              Allow Spotify access to your saved tracks to create and refresh a
              copy of Liked Songs.
            </p>
            <button
              className="button button--secondary"
              disabled={busy}
              onClick={enableLikedSongs}
            >
              Enable Liked Songs
            </button>
          </div>
        )}
        <label className="form-field">
          Destination setup
          <select
            value={destinationMode}
            disabled={busy}
            onChange={(event) => {
              setDestinationMode(event.target.value as 'new' | 'existing')
              setDestinationId('')
              setSetupMessage('')
            }}
          >
            <option value="new">Create a new playlist</option>
            <option value="existing">Use an existing playlist</option>
          </select>
        </label>
        {destinationMode === 'new' ? (
          <>
            <label className="form-field">
              Destination name <span className="muted">(optional)</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={
                  sourceId === LIKED_SONGS_ID
                    ? 'Liked Songs (Clean)'
                    : sources.find((source) => source.id === sourceId)
                      ? `${sources.find((source) => source.id === sourceId)?.name} (Clean)`
                      : 'Source name (Clean)'
                }
                disabled={busy}
              />
            </label>
            <div>
              <button
                className="button button--primary"
                disabled={setupDisabled}
                onClick={() => void create()}
              >
                Create and refresh
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="muted">
              Linking keeps the playlist’s current tracks. To bring over your
              exclusions and clean alternatives, restore a backup from your
              other computer in Settings.
            </p>
            <label className="form-field">
              Existing destination playlist
              <select
                value={selectedDestinationId}
                disabled={busy || !sourceId || !eligibleDestinations.length}
                onChange={(event) => setDestinationId(event.target.value)}
              >
                <option value="">Choose a destination</option>
                {eligibleDestinations.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                    {(destinationNameCounts.get(item.name) ?? 0) > 1
                      ? ` · ${item.id}`
                      : ''}{' '}
                    · {countLabel(item.id)}
                  </option>
                ))}
              </select>
            </label>
            {sourceId && !eligibleDestinations.length && (
              <p className="muted">
                No eligible owned destination playlists are available. Choose a
                different source or create a new playlist.
              </p>
            )}
            <div>
              <button
                className="button button--primary"
                disabled={setupDisabled || !selectedDestinationId}
                onClick={() => void linkExisting()}
              >
                Link existing playlist
              </button>
            </div>
          </>
        )}
        {setupMessage && (
          <p className="status" role="status">
            {setupMessage}
          </p>
        )}
      </div>
      <div className="panel stack">
        <div className="page-heading">
          <h2>Managed playlists</h2>
          <p>
            Source counts include every entry before filtering. Destination
            counts show the entries in the clean copy.
          </p>
        </div>
        {relationships.length === 0 ? (
          <p className="muted">
            No managed playlists yet. Create or link a clean copy above.
          </p>
        ) : (
          <>
            <div>
              <button
                className="button button--secondary"
                disabled={busy}
                onClick={() =>
                  void action(async (signal) => {
                    for (const [index, item] of relationships.entries()) {
                      if (signal.aborted) break
                      const context = `Playlist ${index + 1} of ${relationships.length} (${item.destinationName})`
                      setProgress({ message: `${context}: starting refresh` })
                      try {
                        await refresh(
                          item.id,
                          undefined,
                          undefined,
                          signal,
                          context,
                        )
                      } catch (err) {
                        setResults((previous) => ({
                          ...previous,
                          [item.id]: {
                            relationshipId: item.id,
                            status: 'failed',
                            message: message(err),
                          },
                        }))
                      }
                    }
                  }, true)
                }
              >
                Refresh all
              </button>
            </div>
            <div className="table-wrap">
              <table className="managed-playlists-table" role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th role="columnheader">Destination</th>
                    <th role="columnheader">Source</th>
                    <th role="columnheader">Status</th>
                    <th role="columnheader">Actions</th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {relationships.map((item) => (
                    <tr key={item.id} role="row">
                      <td role="cell" data-label="Destination">
                        <a
                          href={`https://open.spotify.com/playlist/${encodeURIComponent(item.destinationId)}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {item.destinationName}
                        </a>{' '}
                        <span className="muted">
                          · {countLabel(item.destinationId)}
                        </span>
                      </td>
                      <td role="cell" data-label="Source">
                        <a
                          href={
                            item.sourceId === LIKED_SONGS_ID
                              ? 'https://open.spotify.com/collection/tracks'
                              : `https://open.spotify.com/playlist/${encodeURIComponent(item.sourceId)}`
                          }
                          target="_blank"
                          rel="noreferrer"
                        >
                          {item.sourceName}
                        </a>{' '}
                        <span className="muted">
                          ·{' '}
                          {item.sourceId === LIKED_SONGS_ID &&
                          !hasLibraryReadScope
                            ? 'permission needed'
                            : countLabel(item.sourceId)}
                        </span>
                      </td>
                      <td role="cell" data-label="Status">
                        {item.sourceId === LIKED_SONGS_ID &&
                        !hasLibraryReadScope
                          ? 'Permission needed'
                          : (results[item.id]?.status ??
                            (pendingIds.has(item.destinationId)
                              ? 'Pending verification'
                              : 'Ready'))}
                      </td>
                      <td role="cell" data-label="Actions">
                        <button
                          className="button button--secondary"
                          disabled={busy}
                          onClick={() => {
                            setSelectedId(item.id)
                            setSongError('')
                            void action(
                              (signal) => browseSongs(item.id, signal),
                              true,
                              item.id,
                            )
                            requestAnimationFrame(() => {
                              detailsRef.current?.focus({ preventScroll: true })
                              detailsRef.current?.scrollIntoView({
                                behavior: 'smooth',
                                block: 'start',
                              })
                            })
                          }}
                        >
                          Manage
                        </button>{' '}
                        <button
                          className="button button--secondary"
                          disabled={busy}
                          onClick={() =>
                            void action(
                              (signal) => inspect(item.id, signal),
                              true,
                            )
                          }
                        >
                          Inspect destination
                        </button>{' '}
                        <button
                          className="button button--secondary"
                          disabled={
                            busy ||
                            (item.sourceId === LIKED_SONGS_ID &&
                              !hasLibraryReadScope)
                          }
                          onClick={() =>
                            void action((signal) => {
                              setSelectedId(item.id)
                              return refresh(
                                item.id,
                                undefined,
                                undefined,
                                signal,
                              )
                            }, true)
                          }
                        >
                          Refresh
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      {selected && (
        <div className="panel stack" ref={detailsRef} tabIndex={-1}>
          <div>
            <p className="eyebrow">Managing playlist</p>
            <h2>{selected.destinationName}</h2>
            <p className="muted">Source: {selected.sourceName}</p>
          </div>
          {selected.sourceId === LIKED_SONGS_ID && !hasLibraryReadScope && (
            <div className="status">
              <p>
                Reconnect to allow access to Liked Songs before refreshing this
                copy.
              </p>
              <button
                className="button button--secondary"
                disabled={busy}
                onClick={enableLikedSongs}
              >
                Enable Liked Songs
              </button>
            </div>
          )}
          {result && (
            <div className="status" role="status">
              <strong>{result.status}</strong>: {result.message}
              {result.counts && (
                <p>
                  {Object.entries(result.counts)
                    .map(([key, value]) => `${key}: ${value}`)
                    .join(' · ')}
                </p>
              )}
            </div>
          )}
          <SongBrowser
            key={selected.id}
            songs={
              songList?.relationshipId === selected.id ? songList.songs : null
            }
            busy={busy}
            canEdit={
              selected.sourceId !== LIKED_SONGS_ID || hasLibraryReadScope
            }
            error={songError}
            onLoad={() =>
              void action(
                (signal) => browseSongs(selected.id, signal),
                true,
                selected.id,
              )
            }
            onExclude={(song) =>
              void action(
                (signal) => excludeSong(selected.id, song, signal),
                true,
                selected.id,
              )
            }
          />
          <div className="stack">
            <h3>Track exclusions</h3>
            <p className="muted">
              An exclusion applies to every occurrence. Paste a Spotify track
              link, URI, or ID. Restoring an exclusion immediately refreshes the
              copy.
            </p>
            <label className="form-field">
              Track link or ID
              <input
                value={excludeValue}
                onChange={(event) => setExcludeValue(event.target.value)}
                placeholder="Spotify track link or ID"
                disabled={busy}
              />
            </label>
            <label className="form-field">
              Exclude as
              <select
                value={excludeKind}
                onChange={(event) =>
                  setExcludeKind(event.target.value as 'original' | 'candidate')
                }
                disabled={busy}
              >
                <option value="original">Original source track</option>
                <option value="candidate">Alternative track</option>
              </select>
            </label>
            <div>
              <button
                className="button button--secondary"
                disabled={
                  busy ||
                  !trackId(excludeValue) ||
                  (selected.sourceId === LIKED_SONGS_ID && !hasLibraryReadScope)
                }
                onClick={() =>
                  void action(async () => {
                    await service?.exclude(
                      selected.id,
                      trackId(excludeValue),
                      excludeKind,
                    )
                    setExcludeValue('')
                    await loadDetails()
                  })
                }
              >
                Add exclusion
              </button>
            </div>
            {detailsOwner !== selected.id ? (
              <p className="muted">Loading exclusions…</p>
            ) : exclusions.length ? (
              <ul>
                {exclusions.map((entry) => (
                  <li key={`${entry.kind}:${entry.trackId}`}>
                    {songLabels[
                      `${selected.id}:${entry.kind}:${entry.trackId}`
                    ] ? (
                      <>
                        {
                          songLabels[
                            `${selected.id}:${entry.kind}:${entry.trackId}`
                          ]
                        }{' '}
                        ·{' '}
                      </>
                    ) : null}
                    <code>{entry.trackId}</code> · {entry.kind} ·{' '}
                    {entry.provenance}{' '}
                    <button
                      className="button button--secondary"
                      disabled={
                        busy ||
                        detailsOwner !== selected.id ||
                        (selected.sourceId === LIKED_SONGS_ID &&
                          !hasLibraryReadScope)
                      }
                      onClick={() =>
                        void action(
                          (signal) => restoreSong(selected.id, entry, signal),
                          true,
                          selected.id,
                        )
                      }
                    >
                      Restore and refresh
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">No custom exclusions.</p>
            )}
          </div>
          <label>
            <input
              type="checkbox"
              checked={selected.alternativesEnabled}
              disabled={busy}
              onChange={(event) => {
                const enabled = event.target.checked
                void action(async () => {
                  await service?.setAlternatives(selected.id, enabled)
                  await load()
                })
              }}
            />{' '}
            Search for clean alternatives to explicit tracks
          </label>
          <p className="muted">
            Alternatives are optional and checked conservatively. Review
            uncertain matches below. Changes apply on the next refresh.
          </p>
          {(result?.status === 'partial' ||
            result?.status === 'review' ||
            result?.status === 'failed') && (
            <button
              className="button button--secondary"
              disabled={busy}
              onClick={() =>
                void action((signal) => inspect(selected.id, signal), true)
              }
            >
              Inspect destination
            </button>
          )}
          {inspections[selected.id] && (
            <InspectionDetails
              key={selected.id}
              inspection={inspections[selected.id]}
            />
          )}
          {result?.report && (
            <RunDiagnostics
              key={`${selected.id}:${result.report.stage}:${result.report.rows.length}:${result.report.batches.attempted}`}
              report={result.report}
              status={result.status}
              reviewReason={result.review?.reason}
            />
          )}
          {result?.review && (
            <div className="panel stack" role="alert">
              <h3>Review required</h3>
              <p>
                {result.review.reason.replaceAll('-', ' ')}. The destination was
                not automatically repaired. Review the playlist before choosing
                how to proceed. Repair may replace destination content to match
                the current source and rules. Accepting removals saves eligible
                tracks as exclusions.
              </p>
              {result.review.missing.length > 0 && (
                <div>
                  <p>
                    {result.review.missing.length} expected track occurrence(s)
                    are missing:
                  </p>
                  <ul>
                    {result.review.missing.map((uri, index) => (
                      <li key={`${uri}:${index}`}>
                        <code>{uri}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                {result.review.canRepair && (
                  <button
                    className="button button--secondary"
                    disabled={
                      busy ||
                      (selected.sourceId === LIKED_SONGS_ID &&
                        !hasLibraryReadScope)
                    }
                    onClick={() =>
                      void action(
                        (signal) =>
                          refresh(
                            selected.id,
                            'repair',
                            result.review?.token,
                            signal,
                          ),
                        true,
                      )
                    }
                  >
                    Continue with repair
                  </button>
                )}{' '}
                {result.review.canAcceptRemovals && (
                  <button
                    className="button button--secondary"
                    disabled={
                      busy ||
                      (selected.sourceId === LIKED_SONGS_ID &&
                        !hasLibraryReadScope)
                    }
                    onClick={() =>
                      void action(
                        (signal) =>
                          refresh(
                            selected.id,
                            'accept-removals',
                            result.review?.token,
                            signal,
                          ),
                        true,
                      )
                    }
                  >
                    Accept eligible removals as exclusions
                  </button>
                )}
              </div>
            </div>
          )}
          {!!result?.alternatives?.length && (
            <div className="stack">
              <h3>Alternative matches to review</h3>
              {result.alternatives.map((review) => (
                <div className="panel stack" key={review.original.id}>
                  <strong>
                    <a
                      href={`https://open.spotify.com/track/${encodeURIComponent(review.original.id)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {trackLabel(review.original)}
                    </a>
                  </strong>
                  {review.candidates.length ? (
                    review.candidates.map((candidate) => (
                      <div key={candidate.id}>
                        <a
                          href={`https://open.spotify.com/track/${encodeURIComponent(candidate.id)}`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {trackLabel(candidate)}
                        </a>{' '}
                        <button
                          className="button button--secondary"
                          disabled={busy}
                          onClick={() =>
                            void action(async () => {
                              await service?.setSubstitution(
                                selected.id,
                                review.original.id,
                                candidate.id,
                                'approved',
                              )
                              setResults((previous) => ({
                                ...previous,
                                [selected.id]: {
                                  ...previous[selected.id],
                                  alternatives: previous[
                                    selected.id
                                  ]?.alternatives?.filter(
                                    (item) =>
                                      item.original.id !== review.original.id,
                                  ),
                                },
                              }))
                              await loadDetails()
                            })
                          }
                        >
                          Approve
                        </button>{' '}
                        <button
                          className="button button--secondary"
                          disabled={busy}
                          onClick={() =>
                            void action(async () => {
                              await service?.setSubstitution(
                                selected.id,
                                review.original.id,
                                candidate.id,
                                'rejected',
                              )
                              setResults((previous) => ({
                                ...previous,
                                [selected.id]: {
                                  ...previous[selected.id],
                                  alternatives: previous[
                                    selected.id
                                  ]?.alternatives?.map((item) =>
                                    item.original.id === review.original.id
                                      ? {
                                          ...item,
                                          candidates: item.candidates.filter(
                                            (track) =>
                                              track.id !== candidate.id,
                                          ),
                                        }
                                      : item,
                                  ),
                                },
                              }))
                              await loadDetails()
                            })
                          }
                        >
                          Reject
                        </button>
                      </div>
                    ))
                  ) : (
                    <p className="muted">No suitable alternative found.</p>
                  )}
                </div>
              ))}
            </div>
          )}
          {detailsOwner === selected.id && substitutions.length > 0 && (
            <div>
              <h3>Saved alternative decisions</h3>
              <ul>
                {substitutions.map((entry) => (
                  <li key={`${entry.originalId}:${entry.candidateId}`}>
                    <code>{entry.originalId}</code> →{' '}
                    <code>{entry.candidateId}</code> · {entry.decision}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

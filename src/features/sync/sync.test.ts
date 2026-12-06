import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LIKED_SONGS_ID,
  SpotifyError,
  type Playlist,
  type PlaylistRead,
  type Spotify,
  type Track,
} from '../../services/spotify'
import { AccountStorage, ToolboxDatabase } from '../../services/storage'
import { SyncService, type SyncProgress } from './index'

const sourceId = 'S'.repeat(22)
const destinationId = 'D'.repeat(22)
const account = { id: 'account', userId: 'owner', name: 'Test Account' }

function track(n: number, overrides: Partial<Track> = {}): Track {
  const id = n.toString().padStart(22, '0')
  return {
    id,
    uri: 'spotify:track:' + id,
    name: 'Song ' + n,
    artists: ['Artist'],
    album: 'Album',
    durationMs: 190_000,
    explicit: false,
    available: true,
    ...overrides,
  }
}

function mockSpotify() {
  let version = 0
  const playlists = new Map<string, PlaylistRead>()
  const catalog = new Map<string, Track>()
  const write = (
    id: string,
    tracks: readonly (Track | null)[],
    ownerId = account.userId,
  ) => {
    const snapshotId = 'snapshot' + ++version
    for (const item of tracks) if (item) catalog.set(item.uri, item)
    playlists.set(id, {
      playlist: {
        id,
        name:
          id === LIKED_SONGS_ID
            ? 'Liked Songs'
            : id === sourceId
              ? 'Source'
              : 'Destination',
        ownerId,
        snapshotId,
      },
      items: tracks.map((item) => ({ uri: item?.uri ?? null, track: item })),
    })
    return snapshotId
  }
  const read = (id: string): PlaylistRead => {
    const playlist = playlists.get(id)
    if (!playlist) throw new Error('Unknown playlist')
    return structuredClone(playlist)
  }
  const change = (id: string, uris: readonly string[], append: boolean) => {
    if (id !== destinationId) throw new Error('Unsafe write target')
    if (uris.length > 100) throw new Error('Batch exceeds limit')
    const tracks = uris.map((uri) => catalog.get(uri) ?? null)
    if (tracks.some((item) => !item)) throw new Error('Missing track')
    return write(id, [
      ...(append ? read(id).items.map(({ track }) => track) : []),
      ...tracks,
    ])
  }
  const readWithProgress = (id: string, onPage?: (completed: number, total: number) => void) => {
    const result = read(id)
    const total = result.items.length
    if (total > 50) onPage?.(50, total)
    onPage?.(total, total)
    return result
  }
  const api = {
    me: vi.fn(async () => account),
    likedSongsCount: async () => 0,
    playlistCount: async () => 0,
    ownedPlaylists: vi.fn(async () =>
      [...playlists.values()].map(({ playlist }) => playlist),
    ),
    playlist: vi.fn(async (id: string) => read(id).playlist),
    readPlaylist: vi.fn<Spotify['readPlaylist']>(async (id, _signal, onPage) =>
      readWithProgress(id, onPage),
    ),
    readLikedSongs: vi.fn<Spotify['readLikedSongs']>(async (_account, _signal, onPage) =>
      readWithProgress(LIKED_SONGS_ID, onPage),
    ),
    createPlaylist: vi.fn(async (name: string): Promise<Playlist> => {
      write(destinationId, [])
      const result = playlists.get(destinationId)!.playlist
      result.name = name
      return { ...result }
    }),
    append: vi.fn(async (id: string, uris: readonly string[]) =>
      change(id, uris, true),
    ),
    replace: vi.fn(async (id: string, uris: readonly string[]) =>
      change(id, uris, false),
    ),
    remove: vi.fn(async (id: string, uri: string, snapshot: string) => {
      if (id !== destinationId) throw new Error('Unsafe write target')
      const current = read(id)
      if (snapshot !== current.playlist.snapshotId) throw new Error('Stale write snapshot')
      return write(id, current.items.filter((item) => item.uri !== uri).map((item) => item.track))
    }),
    search: vi.fn(async (): Promise<Track[]> => []),
    track: vi.fn(async (id: string): Promise<Track> => {
      const result = catalog.get('spotify:track:' + id)
      if (!result) throw new Error('Unknown track')
      return result
    }),
  } satisfies Spotify
  return {
    api,
    read,
    write,
    register: (...tracks: Track[]) =>
      tracks.forEach((item) => catalog.set(item.uri, item)),
    destination: () => read(destinationId).items.map(({ uri }) => uri),
  }
}

describe('clean playlist sync', () => {
  let database: ToolboxDatabase
  let storage: AccountStorage
  let mock: ReturnType<typeof mockSpotify>
  let service: SyncService
  const a = track(1),
    b = track(2),
    c = track(3)
  const explicit = track(4, { explicit: true })
  const create = async (tracks: (Track | null)[], ownerId?: string) => {
    mock.write(sourceId, tracks, ownerId)
    const relationship = await service.create(sourceId)
    expect(relationship.destinationId).toBe(destinationId)
    return relationship
  }
  const refresh = () => service.refresh(destinationId)

  beforeEach(() => {
    database = new ToolboxDatabase('sync-test-' + crypto.randomUUID())
    storage = new AccountStorage(account.id, database)
    mock = mockSpotify()
    service = new SyncService(mock.api, storage)
  })

  afterEach(async () => {
    await database.delete()
  })

  it('links an existing owned playlist locally and reviews differences on first refresh', async () => {
    mock.write(sourceId, [a, b])
    mock.write(destinationId, [b])

    const linked = await service.linkExisting(sourceId, destinationId)
    expect(linked).toMatchObject({
      id: destinationId,
      sourceId,
      destinationId,
      sourceName: 'Source',
      destinationName: 'Destination',
      alternativesEnabled: false,
      rulesVersion: 1,
    })
    expect(await storage.getManagedPlaylist(destinationId)).toEqual(linked)
    expect(await storage.getSyncState(destinationId)).toBeUndefined()
    expect(await refresh()).toMatchObject({
      status: 'review',
      review: { reason: 'stale-baseline', canAcceptRemovals: false },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(mock.api.createPlaylist).not.toHaveBeenCalled()
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('links Liked Songs and establishes a verified baseline on a matching refresh', async () => {
    mock.write(LIKED_SONGS_ID, [a, explicit, b])
    mock.write(destinationId, [a, b])

    await expect(
      service.linkExisting(LIKED_SONGS_ID, destinationId),
    ).resolves.toMatchObject({
      sourceId: LIKED_SONGS_ID,
      sourceName: 'Liked Songs',
      destinationId,
    })
    expect(await refresh()).toMatchObject({ status: 'no-change' })
    expect((await storage.getSyncState(destinationId))?.mappings).toEqual([
      { originalId: a.id, uri: a.uri },
      { originalId: b.id, uri: b.uri },
    ])
    expect(mock.api.createPlaylist).not.toHaveBeenCalled()
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('rejects linking malformed, non-owned, and same-playlist selections', async () => {
    mock.write(sourceId, [a], 'someone-else')
    mock.write(destinationId, [b])
    await expect(service.linkExisting(sourceId, destinationId)).rejects.toThrow(
      'ownership',
    )
    mock.write(sourceId, [a])
    mock.write(destinationId, [b], 'someone-else')
    await expect(service.linkExisting(sourceId, destinationId)).rejects.toThrow(
      'ownership',
    )
    await expect(service.linkExisting(sourceId, sourceId)).rejects.toThrow(
      'different Spotify playlist',
    )
    await expect(
      service.linkExisting(sourceId, LIKED_SONGS_ID),
    ).rejects.toThrow('different Spotify playlist')
    await expect(
      service.linkExisting('../invalid', destinationId),
    ).rejects.toThrow('valid source')
    expect(await storage.listManagedPlaylists()).toEqual([])
  })

  it('rejects linking under the wrong account or with a pending operation on either playlist', async () => {
    mock.write(sourceId, [a])
    mock.write(destinationId, [b])
    mock.api.me.mockResolvedValueOnce({ ...account, id: 'different-account' })
    await expect(service.linkExisting(sourceId, destinationId)).rejects.toThrow(
      'connected Spotify account',
    )
    for (const playlistId of [sourceId, destinationId]) {
      await storage.putOperation({
        kind: 'import',
        destinationId: playlistId,
        before: [],
        after: [a.uri],
      })
      await expect(
        service.linkExisting(sourceId, destinationId),
      ).rejects.toThrow('unfinished operations')
      await storage.clearOperation(playlistId)
    }
    expect(await storage.listManagedPlaylists()).toEqual([])
  })

  it('serializes linking and rejects overlaps from a concurrent registration', async () => {
    const otherId = 'O'.repeat(22)
    mock.write(sourceId, [a])
    mock.write(destinationId, [b])
    mock.write(otherId, [])
    const results = await Promise.allSettled([
      service.linkExisting(sourceId, destinationId),
      service.linkExisting(otherId, destinationId),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ])
    const [saved] = await storage.listManagedPlaylists()
    expect(saved.destinationId).toBe(destinationId)
    await expect(service.linkExisting(destinationId, otherId)).rejects.toThrow(
      'outside the managed destinations',
    )
    await expect(
      service.linkExisting(LIKED_SONGS_ID, saved.sourceId),
    ).rejects.toThrow('already a managed source')
    expect(await storage.listManagedPlaylists()).toEqual([saved])
  })

  it('creates a named destination, preserves order and duplicate occurrences, skips unsupported items, and avoids no-op writes', async () => {
    const relationship = await create([
      b,
      explicit,
      a,
      b,
      null,
      track(5, { explicit: null }),
      track(6, { available: false }),
    ])
    expect(relationship.destinationName).toBe('Source (Clean)')
    expect(await refresh()).toMatchObject({
      status: 'success',
      counts: { tracks: 3, skipped: 3, excluded: 1 },
      report: {
        stage: 'complete',
        sourceTotal: 7,
        expectedCount: 3,
        destination: { count: 3, freshness: 'final', verified: true },
        batches: { total: 1, attempted: 1, acknowledged: 1, reconciled: 0 },
        rows: [
          {
            position: 1,
            trackId: b.id,
            outputId: b.id,
            disposition: 'included',
            name: b.name,
            artist: 'Artist',
          },
          {
            position: 2,
            trackId: explicit.id,
            disposition: 'excluded-explicit',
          },
          { position: 3, trackId: a.id, disposition: 'included' },
          { position: 4, trackId: b.id, disposition: 'included' },
          { position: 5, disposition: 'skipped-non-track' },
          { position: 6, disposition: 'skipped-missing-explicit' },
          { position: 7, disposition: 'skipped-unavailable' },
        ],
      },
    })
    expect(mock.destination()).toEqual([b.uri, a.uri, b.uri])
    expect(mock.api.append).toHaveBeenCalledExactlyOnceWith(
      destinationId,
      [b.uri, a.uri, b.uri],
      undefined,
    )
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(await refresh()).toMatchObject({
      status: 'no-change',
      report: {
        destination: { count: 3, freshness: 'initial', verified: true },
        batches: { total: 0, attempted: 0, acknowledged: 0, reconciled: 0 },
      },
    })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destinationId)).toBeUndefined()
    expect((await storage.getSyncState(destinationId))?.mappings).toEqual([
      { originalId: b.id, uri: b.uri },
      { originalId: a.id, uri: a.uri },
      { originalId: b.id, uri: b.uri },
    ])
  })

  it('creates and refreshes a Liked Songs source using only its read endpoint', async () => {
    mock.write(LIKED_SONGS_ID, [b, explicit, a, b, null])
    const relationship = await service.create(LIKED_SONGS_ID)
    expect(relationship).toMatchObject({
      sourceId: LIKED_SONGS_ID,
      sourceName: 'Liked Songs',
      destinationName: 'Liked Songs (Clean)',
    })
    expect(mock.api.readLikedSongs).toHaveBeenCalledTimes(2)
    mock.api.readLikedSongs.mockClear()
    expect(await refresh()).toMatchObject({
      status: 'success',
      counts: { excluded: 1, skipped: 1 },
    })
    expect(mock.destination()).toEqual([b.uri, a.uri, b.uri])
    expect(mock.api.readLikedSongs).toHaveBeenCalledTimes(3)
    expect(
      mock.api.playlist.mock.calls.every(([id]) => id === destinationId),
    ).toBe(true)
    expect(
      mock.api.readPlaylist.mock.calls.every(([id]) => id === destinationId),
    ).toBe(true)
    mock.api.readLikedSongs.mockClear()
    expect((await refresh()).status).toBe('no-change')
    expect(mock.api.readLikedSongs).toHaveBeenCalledTimes(2)
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('reports both Liked Songs reads before creating a destination', async () => {
    const songs = Array.from({ length: 52 }, (_, index) => track(index + 1))
    const progress = vi.fn<SyncProgress>()
    mock.write(LIKED_SONGS_ID, songs)
    await service.create(LIKED_SONGS_ID, undefined, undefined, progress)
    expect(progress.mock.calls).toEqual([
      ['Checking account and source'],
      ['Reading Liked Songs'],
      ['Reading Liked Songs', 50, 52],
      ['Reading Liked Songs', 52, 52],
      ['Checking that Liked Songs is unchanged'],
      ['Checking that Liked Songs is unchanged', 50, 52],
      ['Checking that Liked Songs is unchanged', 52, 52],
      ['Creating the clean copy'],
    ])
    expect(mock.api.readLikedSongs).toHaveBeenCalledTimes(2)
    expect(mock.api.createPlaylist).toHaveBeenCalledTimes(1)
  })

  it('does not create a destination for an incomplete, drifting, or cancelled library read', async () => {
    mock.write(LIKED_SONGS_ID, [a])
    mock.api.readLikedSongs.mockRejectedValueOnce(
      new Error('Second page failed'),
    )
    await expect(service.create(LIKED_SONGS_ID)).rejects.toThrow(
      'Second page failed',
    )
    mock.api.readLikedSongs.mockImplementationOnce(async () => {
      const initial = mock.read(LIKED_SONGS_ID)
      mock.write(LIKED_SONGS_ID, [a, b])
      return initial
    })
    await expect(service.create(LIKED_SONGS_ID)).rejects.toThrow(
      'source changed',
    )
    const controller = new AbortController()
    mock.api.readLikedSongs
      .mockImplementationOnce(async () => mock.read(LIKED_SONGS_ID))
      .mockImplementationOnce(async () => {
        controller.abort()
        return mock.read(LIKED_SONGS_ID)
      })
    await expect(
      service.create(LIKED_SONGS_ID, undefined, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(mock.api.createPlaylist).not.toHaveBeenCalled()
  })

  it('blocks item writes on incomplete or changing Liked Songs before the first batch', async () => {
    mock.write(LIKED_SONGS_ID, [a, b])
    await service.create(LIKED_SONGS_ID)
    mock.api.readLikedSongs.mockRejectedValueOnce(
      new Error('Second page failed'),
    )
    expect((await refresh()).status).toBe('failed')
    mock.api.readLikedSongs.mockImplementationOnce(async () => {
      const initial = mock.read(LIKED_SONGS_ID)
      mock.write(LIKED_SONGS_ID, [a])
      return initial
    })
    expect(await refresh()).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('source changed'),
    })
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(await storage.getOperation(destinationId)).toBeUndefined()
  })

  it('checks a multi-batch library without re-reading it per batch and retains recovery on drift', async () => {
    const songs = Array.from({ length: 330 }, (_, index) => track(index + 1))
    mock.write(LIKED_SONGS_ID, songs)
    await service.create(LIKED_SONGS_ID)
    mock.api.readLikedSongs.mockClear()
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const snapshot = await append(id, uris)
      mock.write(LIKED_SONGS_ID, [...songs, track(331)])
      return snapshot
    })
    expect((await refresh()).status).toBe('partial')
    expect(mock.api.readLikedSongs).toHaveBeenCalledTimes(3)
    expect(mock.api.append.mock.calls.map(([, batch]) => batch.length)).toEqual(
      [100, 100, 100, 30],
    )
    expect(await storage.getOperation(destinationId)).toBeDefined()
    expect(await storage.getSyncState(destinationId)).toBeUndefined()
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect((await refresh()).status).toBe('success')
    expect(mock.destination()).toEqual(
      [...songs, track(331)].map(({ uri }) => uri),
    )
    expect(await storage.getOperation(destinationId)).toBeUndefined()
  })

  it('keeps a verified manual removal through a partial Liked Songs write', async () => {
    const d = track(5)
    mock.write(LIKED_SONGS_ID, [a, b, c])
    await service.create(LIKED_SONGS_ID)
    await refresh()
    mock.write(destinationId, [a, c])
    mock.write(LIKED_SONGS_ID, [a, b, c, d])
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const snapshot = await append(id, uris)
      mock.write(LIKED_SONGS_ID, [a, c, d])
      return snapshot
    })
    expect((await refresh()).status).toBe('partial')
    expect(await storage.listExclusions(destinationId)).toMatchObject([
      { trackId: b.id, provenance: 'inferred' },
    ])
    mock.write(LIKED_SONGS_ID, [a, b, c, d])
    expect((await refresh()).status).toBe('no-change')
    expect(mock.destination()).toEqual([a.uri, c.uri, d.uri])
  })

  it('defends against a Liked Songs destination returned by playlist creation', async () => {
    mock.write(sourceId, [a])
    mock.write(LIKED_SONGS_ID, [a])
    mock.api.createPlaylist.mockResolvedValueOnce(
      mock.read(LIKED_SONGS_ID).playlist,
    )
    await expect(service.create(sourceId)).rejects.toThrow(
      'destination already in use',
    )
    expect(await storage.listManagedPlaylists()).toEqual([])
  })

  it('writes nothing if source retrieval fails or ownership changes', async () => {
    await create([a, b])
    mock.api.readPlaylist.mockRejectedValueOnce(new Error('Second page failed'))
    expect((await refresh()).status).toBe('failed')
    mock.write(sourceId, [a, b], 'another-owner')
    expect((await refresh()).status).toBe('failed')
    mock.write(sourceId, [a, b])
    mock.write(destinationId, [], 'another-owner')
    expect((await refresh()).status).toBe('failed')
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('applies source reorder/add/remove and removes independent destination additions', async () => {
    await create([a, b, b])
    await refresh()
    mock.write(destinationId, [a, b, b, c])
    mock.write(sourceId, [b, c, b])
    expect((await refresh()).status).toBe('success')
    expect(mock.destination()).toEqual([b.uri, c.uri, b.uri])
    expect(await storage.listExclusions(destinationId)).toEqual([])
  })

  it('persists destination removals as original exclusions across source changes and supports restore', async () => {
    await create([a, b, a, c])
    await refresh()
    mock.write(destinationId, [b, c])
    expect(await refresh()).toMatchObject({
      status: 'no-change',
      counts: { inferred: 1 },
    })
    expect(await storage.listExclusions(destinationId)).toMatchObject([
      { trackId: a.id, provenance: 'inferred' },
    ])
    mock.write(sourceId, [b, c])
    expect((await refresh()).status).toBe('no-change')
    mock.write(sourceId, [a, b, c])
    expect((await refresh()).status).toBe('no-change')
    await service.restore(destinationId, a.id)
    expect((await refresh()).status).toBe('success')
    expect(mock.destination()).toEqual([a.uri, b.uri, c.uri])
  })

  it('retains explicit in-app exclusions and avoids inferring tracks removed on both sides', async () => {
    await create([a, b, c])
    await refresh()
    await service.exclude(destinationId, b.id)
    await refresh()
    mock.write(sourceId, [b, c])
    mock.write(destinationId, [c])
    expect((await refresh()).status).toBe('no-change')
    expect(await storage.listExclusions(destinationId)).toMatchObject([
      { trackId: b.id, provenance: 'manual' },
    ])
    mock.write(sourceId, [a, b, c])
    await refresh()
    expect(mock.destination()).toEqual([a.uri, c.uri])
  })

  it('reviews partial duplicates and binds repair to the reviewed Spotify state', async () => {
    await create([a, a, b])
    await refresh()
    mock.write(destinationId, [a, b])
    const first = await refresh()
    expect(first).toMatchObject({
      status: 'review',
      review: { reason: 'ambiguous-removal', canAcceptRemovals: false },
    })
    mock.write(destinationId, [b])
    const changed = await service.refresh(destinationId, {
      recovery: 'repair',
      reviewToken: first.review?.token,
    })
    expect(changed).toMatchObject({
      status: 'review',
      review: { reason: 'state-changed' },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: changed.review?.token,
        })
      ).status,
    ).toBe('success')
    expect(mock.destination()).toEqual([a.uri, a.uri, b.uri])
  })

  it('requires review for mixed removals with additions or reorders', async () => {
    await create([a, b, c])
    await refresh()
    mock.write(destinationId, [b, c, track(12)])
    const first = await refresh()
    expect(first).toMatchObject({
      status: 'review',
      review: { reason: 'mixed-edits' },
    })
    mock.write(destinationId, [c, b])
    const second = await service.refresh(destinationId, {
      recovery: 'repair',
      reviewToken: first.review?.token,
    })
    expect(second).toMatchObject({
      status: 'review',
      review: { reason: 'mixed-edits' },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: second.review?.token,
        })
      ).status,
    ).toBe('success')
    expect(mock.destination()).toEqual([a.uri, b.uri, c.uri])
  })

  it('requires confirmation before accepting mass removals', async () => {
    const songs = Array.from({ length: 20 }, (_, index) => track(index + 1))
    await create(songs)
    await refresh()
    mock.write(destinationId, songs.slice(10))
    const result = await refresh()
    expect(result).toMatchObject({
      status: 'review',
      review: { reason: 'mass-removal', canAcceptRemovals: true },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(
      await service.refresh(destinationId, {
        recovery: 'accept-removals',
        reviewToken: result.review?.token,
      }),
    ).toMatchObject({ status: 'no-change', counts: { inferred: 10 } })
    expect(await storage.listExclusions(destinationId)).toHaveLength(10)
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('reviews unexpected empty destinations and empty desired sequences', async () => {
    await create([a, b])
    await refresh()
    mock.write(destinationId, [])
    const emptyDestination = await refresh()
    expect(emptyDestination).toMatchObject({
      status: 'review',
      review: { reason: 'mass-removal' },
    })
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: emptyDestination.review?.token,
        })
      ).status,
    ).toBe('success')
    mock.write(sourceId, [])
    const emptySource = await refresh()
    expect(emptySource).toMatchObject({
      status: 'review',
      review: { reason: 'empty-desired' },
    })
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: emptySource.review?.token,
        })
      ).status,
    ).toBe('success')
    expect(mock.destination()).toEqual([])
  })

  it('reviews a changed non-empty destination when no baseline exists', async () => {
    await create([a, b])
    mock.write(destinationId, [b])
    expect(await refresh()).toMatchObject({
      status: 'review',
      review: { reason: 'stale-baseline' },
    })
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('prevents inference from stale backup or changed rules', async () => {
    await create([a, b])
    await refresh()
    const backup = (await storage.getSyncState(destinationId))!
    await storage.commitSyncState({ ...backup, stale: true }, destinationId)
    mock.write(destinationId, [b])
    const stale = await refresh()
    expect(stale).toMatchObject({
      status: 'review',
      review: { reason: 'stale-baseline', canAcceptRemovals: false },
    })
    await service.refresh(destinationId, {
      recovery: 'repair',
      reviewToken: stale.review?.token,
    })
    await service.setAlternatives(destinationId, true)
    mock.write(destinationId, [b])
    expect(await refresh()).toMatchObject({
      status: 'review',
      review: { reason: 'rules-changed', canAcceptRemovals: false },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
  })

  it('resumes a 1,180-track refresh from the recorded 200-track destination', async () => {
    const songs = Array.from({ length: 1180 }, (_, index) => track(index + 1))
    const desired = songs.map(({ uri }) => uri)
    mock.write(LIKED_SONGS_ID, songs)
    await service.create(LIKED_SONGS_ID)
    mock.write(destinationId, songs.slice(0, 200))
    await storage.putOperation({
      kind: 'sync',
      relationshipId: destinationId,
      destinationId,
      before: desired.slice(0, 100),
      after: desired.slice(0, 200),
      desired,
    })

    const progress = vi.fn<SyncProgress>()
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      expect(progress.mock.lastCall).toEqual([
        'Adding tracks 201–300 of 1180 to the clean copy', 200, 1180,
      ])
      expect(progress).not.toHaveBeenCalledWith('Updating the clean copy', 300, 1180)
      return append(id, uris)
    })
    expect(await service.refresh(destinationId, { onProgress: progress })).toMatchObject({
      status: 'success',
      counts: { added: 980, removed: 0, inferred: 0 },
      report: {
        sourceTotal: 1180,
        expectedCount: 1180,
        batches: { total: 10, attempted: 10, acknowledged: 10 },
        destination: { count: 1180, freshness: 'final', verified: true },
      },
    })
    expect(progress).toHaveBeenCalledWith('Reading Liked Songs', 50, 1180)
    expect(progress).toHaveBeenCalledWith('Reading destination playlist', 50, 200)
    expect(progress).toHaveBeenCalledWith('Checking that Liked Songs is unchanged', 50, 1180)
    expect(progress).toHaveBeenCalledWith('Updating the clean copy', 300, 1180)
    expect(progress).toHaveBeenCalledWith('Verifying destination track order', 50, 1180)
    expect(progress).toHaveBeenCalledWith('Verifying Liked Songs', 50, 1180)
    const writes = mock.api.append.mock.calls
    expect(writes.every(([id]) => id === destinationId)).toBe(true)
    expect(writes.map(([, batch]) => batch.length)).toEqual([
      100, 100, 100, 100, 100, 100, 100, 100, 100, 80,
    ])
    expect(writes.flatMap(([, batch]) => batch)).toEqual(desired.slice(200))
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(mock.destination()).toEqual(desired)
    expect(await storage.getOperation(destinationId)).toBeUndefined()
    const verified = await storage.getSyncState(destinationId)
    expect(verified?.mappings.map(({ uri }) => uri)).toEqual(desired)
  })

  it('does not blindly retry an unapplied batch and resumes without duplicating verified tracks', async () => {
    const songs = Array.from({ length: 135 }, (_, index) => track(index + 1))
    await create(songs)
    const append = mock.api.append.getMockImplementation()!
    mock.api.append
      .mockImplementationOnce(append)
      .mockRejectedValueOnce(new Error('Connection lost'))
    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: {
        stage: 'reconciling',
        sourceTotal: 135,
        expectedCount: 135,
        destination: {
          count: 100,
          freshness: 'reconciliation',
          verified: false,
        },
        batches: {
          current: 2,
          total: 2,
          attempted: 2,
          acknowledged: 1,
          reconciled: 0,
        },
        issue: {
          message: 'Spotify did not confirm the write.',
          reconciliation: { message: expect.stringContaining('did not match') },
        },
      },
    })
    expect(mock.api.append.mock.calls.map(([, batch]) => batch.length)).toEqual(
      [100, 35],
    )
    expect(mock.destination()).toEqual(
      songs.slice(0, 100).map(({ uri }) => uri),
    )
    expect(await storage.getSyncState(destinationId)).toBeUndefined()
    expect(await storage.getOperation(destinationId)).toMatchObject({
      kind: 'sync',
      relationshipId: destinationId,
    })
    expect((await refresh()).status).toBe('success')
    expect(mock.api.append.mock.calls.map(([, batch]) => batch.length)).toEqual(
      [100, 35, 35],
    )
    expect(mock.destination()).toEqual(songs.map(({ uri }) => uri))
    expect(await storage.getOperation(destinationId)).toBeUndefined()
  })

  it('reconciles and safely replays a throttled batch without changing its logical position', async () => {
    const songs = Array.from({ length: 220 }, (_, index) => track(index + 1))
    await create(songs)
    const originalAppend = mock.api.append.getMockImplementation()!
    const throttle = new SpotifyError('Slow down', 429, 'RATE_LIMITED', 0, 'response')
    mock.api.append
      .mockImplementationOnce(originalAppend)
      .mockRejectedValueOnce(throttle)
      .mockImplementationOnce(originalAppend)
      .mockRejectedValueOnce(throttle)
      .mockRejectedValueOnce(throttle)

    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: {
        batches: { total: 3, current: 3, attempted: 5, acknowledged: 2, reconciled: 0 },
        issue: { status: 429 },
      },
    })
    const payloads = mock.api.append.mock.calls.map(([, uris]) => uris)
    expect(payloads.map((payload) => payload.length)).toEqual([100, 100, 100, 20, 20])
    expect(payloads[1]).toEqual(payloads[2])
    expect(payloads[3]).toEqual(payloads[4])
    expect(mock.destination()).toEqual(songs.slice(0, 200).map(({ uri }) => uri))
    expect(await storage.getOperation(destinationId)).toBeDefined()
    expect((await refresh()).status).toBe('success')
    expect(mock.destination()).toEqual(songs.map(({ uri }) => uri))
  })

  it('does not replay a throttled response if the destination already matches the batch result', async () => {
    await create([a, b])
    const originalAppend = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      await originalAppend(id, uris)
      throw new SpotifyError('Slow down', 429, 'RATE_LIMITED', 0, 'response')
    })

    expect(await refresh()).toMatchObject({
      status: 'success',
      report: { batches: { total: 1, attempted: 1, acknowledged: 0, reconciled: 1 } },
    })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(mock.destination()).toEqual([a.uri, b.uri])
  })

  it('does not replay a throttled replace if the previous contents match under a changed snapshot', async () => {
    await create([a, b])
    await refresh()
    mock.write(sourceId, [b, a])
    mock.api.replace.mockImplementationOnce(async () => {
      mock.write(destinationId, [a, b])
      throw new SpotifyError('Slow down', 429, 'RATE_LIMITED', 0, 'response')
    })

    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: { batches: { attempted: 1, acknowledged: 0 }, issue: { status: 429 } },
    })
    expect(mock.api.replace).toHaveBeenCalledTimes(1)
    expect(mock.destination()).toEqual([a.uri, b.uri])
  })

  it('replays a throttled replacement only after verifying its unchanged starting state', async () => {
    await create([a, b])
    await refresh()
    mock.write(sourceId, [b, a])
    mock.api.replace.mockRejectedValueOnce(
      new SpotifyError('Slow down', 429, 'RATE_LIMITED', 0, 'response'),
    )

    expect(await refresh()).toMatchObject({
      status: 'success',
      report: { batches: { total: 1, attempted: 2, acknowledged: 1 } },
    })
    expect(mock.api.replace.mock.calls.map(([, uris]) => uris)).toEqual([
      [b.uri, a.uri],
      [b.uri, a.uri],
    ])
    expect(mock.destination()).toEqual([b.uri, a.uri])
  })

  it('rechecks Liked Songs after a delayed write and stops on source drift', async () => {
    mock.write(LIKED_SONGS_ID, [a, b])
    await service.create(LIKED_SONGS_ID)
    mock.api.append.mockImplementationOnce(async () => {
      mock.write(LIKED_SONGS_ID, [b, a])
      throw new SpotifyError('Slow down', 429, 'RATE_LIMITED', 0, 'response')
    })

    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: { issue: { status: 429, reconciliation: { message: expect.stringContaining('source changed') } } },
    })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destinationId)).toBeDefined()
  })

  it('stops on quota exhaustion or a delay outside the automatic recovery budget', async () => {
    await create([a])
    for (const error of [
      new SpotifyError('Quota exhausted', 429, 'QUOTA_EXCEEDED', 0, 'response'),
      new SpotifyError('Long delay', 429, 'RATE_LIMITED', 61, 'response'),
      new SpotifyError('Invalid delay', 429, 'RATE_LIMITED', -1, 'response'),
    ]) {
      mock.api.append.mockClear()
      mock.api.readPlaylist.mockClear()
      mock.api.append.mockRejectedValueOnce(error)
      expect(await refresh()).toMatchObject({ status: 'partial', report: { issue: { status: 429 } } })
      expect(mock.api.append).toHaveBeenCalledTimes(1)
      expect(mock.api.readPlaylist).toHaveBeenCalledTimes(2)
    }
  })

  it('allows cancelling the fallback rate-limit wait without replaying the write', async () => {
    await create([a])
    const controller = new AbortController()
    mock.api.append.mockRejectedValueOnce(new SpotifyError('Slow down', 429, 'RATE_LIMITED', undefined, 'response'))

    const result = await service.refresh(destinationId, {
      signal: controller.signal,
      onProgress(message) {
        if (message === 'Spotify is rate limiting writes. No retry time was provided. Waiting 30 seconds before checking the destination') {
          setTimeout(() => controller.abort(), 0)
        }
      },
    })
    expect(result).toMatchObject({ status: 'cancelled', report: { issue: { status: 429 } } })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destinationId)).toBeDefined()
  })

  it('keeps the original write error separate from a failed reconciliation and logs aggregates only', async () => {
    const secret = 'Bearer do-not-log-this'
    const songs = Array.from({ length: 101 }, (_, index) => track(index + 1))
    await create(songs)
    const append = mock.api.append.getMockImplementation()!
    mock.api.append
      .mockImplementationOnce(append)
      .mockImplementationOnce(async () => {
        mock.api.readPlaylist.mockRejectedValueOnce(
          new SpotifyError(secret, 503),
        )
        throw new SpotifyError(secret, 429, 'RATE_LIMITED', 0, 'response')
      })
    const result = await refresh()
    expect(result).toMatchObject({
      status: 'partial',
      report: {
        stage: 'reconciling',
        destination: {
          count: 0,
          freshness: 'initial',
          verified: false,
          mayBeStale: true,
        },
        issue: {
          status: 429,
          reason: 'RATE_LIMITED',
          retryAfterSeconds: 0,
          reconciliation: { status: 503 },
        },
        batches: { total: 2, attempted: 2, acknowledged: 1, reconciled: 0 },
      },
    })
    expect(JSON.stringify(result)).not.toContain(secret)
    const activity = await storage.listActivity()
    expect(activity[0]).toMatchObject({
      counts: {
        sourceTotal: 101,
        expectedTracks: 101,
        observedTracks: 0,
        batchesPlanned: 2,
        batchesAttempted: 2,
        batchesAcknowledged: 1,
        batchesReconciled: 0,
      },
      message: expect.stringMatching(/HTTP 429.*HTTP 503/),
    })
    expect(activity[0].counts).not.toHaveProperty('verifiedTracks')
    expect(JSON.stringify(activity)).not.toContain(secret)
    expect(JSON.stringify(activity)).not.toContain(songs[0].name)
    expect(JSON.stringify(activity)).not.toContain(songs[0].id)
  })

  it('reports early failure and retains undecided occurrences when planning is interrupted', async () => {
    const missing = await refresh()
    expect(missing).toMatchObject({
      status: 'failed',
      report: { stage: 'guarding', rows: [] },
    })
    expect(missing.report?.destination).toBeUndefined()
    expect(missing.report?.sourceTotal).toBeUndefined()
    await create([a, explicit, b])
    await service.setAlternatives(destinationId, true)
    mock.api.search.mockRejectedValueOnce(
      new SpotifyError('Sensitive request details', 429, 'QUOTA_EXCEEDED'),
    )
    const interrupted = await refresh()
    expect(interrupted).toMatchObject({
      status: 'failed',
      report: {
        stage: 'planning',
        sourceTotal: 3,
        issue: {
          status: 429,
          reason: 'QUOTA_EXCEEDED',
          message: expect.stringContaining('quota is exhausted'),
        },
        rows: [
          { position: 1, disposition: 'included' },
          { position: 2, disposition: 'unprocessed' },
          { position: 3, disposition: 'unprocessed' },
        ],
      },
    })
    expect(interrupted.report?.expectedCount).toBeUndefined()
    expect(mock.api.append).not.toHaveBeenCalled()
  })

  it('distinguishes unusable successful read responses from unconfirmed writes', async () => {
    await create([a])
    mock.api.readPlaylist.mockRejectedValueOnce(
      new SpotifyError('Raw read body', 200),
    )
    expect(await refresh()).toMatchObject({
      status: 'failed',
      report: {
        stage: 'reading-source',
        issue: {
          status: 200,
          message: expect.stringContaining('verify the data'),
        },
      },
    })
    mock.api.append.mockImplementationOnce(async () => {
      mock.api.readPlaylist.mockRejectedValueOnce(
        new SpotifyError('Raw reconciliation body', 200),
      )
      throw new SpotifyError('Raw write body', 201)
    })
    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: {
        issue: {
          status: 201,
          message: 'Spotify did not confirm the write.',
          reconciliation: {
            status: 200,
            message: expect.stringContaining('verify the data'),
          },
        },
      },
    })
  })

  it('reports a local save failure after separately verifying the destination', async () => {
    await create([a])
    vi.spyOn(storage, 'commitSyncState').mockRejectedValueOnce(
      new Error('Database error with arbitrary contents'),
    )
    expect(await refresh()).toMatchObject({
      status: 'partial',
      message: expect.stringContaining('this browser could not save'),
      report: {
        stage: 'saving',
        destination: { count: 1, freshness: 'final', verified: true },
      },
    })
    expect(await storage.getOperation(destinationId)).toBeDefined()
  })

  it('reconciles an applied write with a lost response without replaying it', async () => {
    await create([a])
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      await append(id, uris)
      throw new Error('Response lost')
    })
    expect(await refresh()).toMatchObject({
      status: 'success',
      report: {
        batches: { total: 1, attempted: 1, acknowledged: 0, reconciled: 1 },
        destination: { count: 1, freshness: 'final', verified: true },
      },
    })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(mock.destination()).toEqual([a.uri])
  })

  it('continues through different write and read snapshot tokens and commits the read token', async () => {
    const songs = Array.from({ length: 205 }, (_, index) => track(index + 1))
    await create(songs)
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementation(async (id, uris) => {
      const snapshot = await append(id, uris)
      return 'write-token-' + snapshot
    })
    const progress = vi.fn<SyncProgress>()

    expect(await service.refresh(destinationId, { onProgress: progress })).toMatchObject({
      status: 'success',
      report: { destination: { count: 205, freshness: 'final', verified: true } },
    })
    expect(mock.api.append.mock.calls.map(([, batch]) => batch.length)).toEqual([100, 100, 5])
    expect(progress).toHaveBeenCalledWith('Checking the previous destination batch')
    expect(mock.destination()).toEqual(songs.map(({ uri }) => uri))
    expect((await storage.getSyncState(destinationId))?.destinationSnapshot)
      .toBe(mock.read(destinationId).playlist.snapshotId)
  })

  it('rereads the previous destination once when the acknowledged batch is still becoming visible', async () => {
    const songs = Array.from({ length: 101 }, (_, index) => track(index + 1))
    await create(songs)
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const previous = mock.read(id)
      const newToken = await append(id, uris)
      mock.api.readPlaylist.mockResolvedValueOnce(previous)
      return 'write-token-' + newToken
    })

    expect((await refresh()).status).toBe('success')
    expect(mock.api.append.mock.calls.map(([, batch]) => batch.length)).toEqual([100, 1])
  })

  it('rereads a drifting final read once without resending an acknowledged write', async () => {
    await create([a, b])
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const newToken = await append(id, uris)
      mock.api.readPlaylist.mockRejectedValueOnce(new SpotifyError('Changed while reading', 409))
      return 'write-token-' + newToken
    })

    expect((await refresh()).status).toBe('success')
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(mock.destination()).toEqual([a.uri, b.uri])
  })

  it('cancels a visibility wait without resending the acknowledged write', async () => {
    await create([a, b])
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const previous = mock.read(id)
      const ack = await append(id, uris)
      mock.api.readPlaylist.mockResolvedValueOnce(previous)
      return ack
    })
    const controller = new AbortController()

    expect(await service.refresh(destinationId, {
      signal: controller.signal,
      onProgress(message) {
        if (message === 'Waiting for Spotify to show the previous batch')
          setTimeout(() => controller.abort(), 0)
      },
    })).toMatchObject({ status: 'cancelled', report: { stage: 'verifying-destination' } })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destinationId)).toBeDefined()
  })

  it('stops before the next batch when a stable read shows a genuine reordered destination', async () => {
    const songs = Array.from({ length: 101 }, (_, index) => track(index + 1))
    await create(songs)
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const ack = await append(id, uris)
      mock.write(id, songs.slice(0, 100).reverse())
      return ack
    })

    expect(await refresh()).toMatchObject({
      status: 'partial',
      message: expect.stringContaining('100 destination items'),
      report: { stage: 'verifying-batch', destination: { count: 100, verified: false } },
    })
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destinationId)).toBeDefined()
  })

  it('keeps the last verified baseline if the destination changes before final verification', async () => {
    await create([a])
    await refresh()
    const previous = await storage.getSyncState(destinationId)
    mock.write(sourceId, [a, b])
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      const snapshot = await append(id, uris)
      mock.write(id, [a, c])
      return snapshot
    })
    expect(await refresh()).toMatchObject({
      status: 'partial',
      report: {
        stage: 'verifying-destination',
        destination: { count: 2, freshness: 'final', verified: false },
      },
    })
    expect(await storage.getSyncState(destinationId)).toEqual(previous)
    expect(await storage.getOperation(destinationId)).toBeDefined()
    expect(await refresh()).toMatchObject({
      review: { reason: 'interrupted-write' },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
  })

  it('checks a cancelled write on the next refresh before considering exclusions', async () => {
    await create([a, b])
    const controller = new AbortController()
    const append = mock.api.append.getMockImplementation()!
    mock.api.append.mockImplementationOnce(async (id, uris) => {
      await append(id, uris)
      controller.abort()
      throw controller.signal.reason
    })
    expect(
      await service.refresh(destinationId, { signal: controller.signal }),
    ).toMatchObject({
      status: 'cancelled',
      report: {
        stage: 'writing',
        destination: {
          count: 0,
          freshness: 'initial',
          verified: false,
          mayBeStale: true,
        },
        batches: { attempted: 1, acknowledged: 0 },
      },
    })
    expect(await storage.getOperation(destinationId)).toBeDefined()
    expect(await storage.getSyncState(destinationId)).toBeUndefined()
    expect((await refresh()).status).toBe('no-change')
    expect(mock.api.append).toHaveBeenCalledTimes(1)
    expect(await storage.listExclusions(destinationId)).toEqual([])
  })

  it('requires review for external edits during a pending operation', async () => {
    await create([a, b])
    await refresh()
    await storage.putOperation({
      kind: 'sync',
      relationshipId: destinationId,
      destinationId,
      before: [a.uri, b.uri],
      after: [a.uri, b.uri, c.uri],
    })
    mock.write(destinationId, [a])
    const result = await refresh()
    expect(result).toMatchObject({
      status: 'review',
      review: { reason: 'interrupted-write' },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: result.review?.token,
        })
      ).status,
    ).toBe('success')
    expect(mock.destination()).toEqual([a.uri, b.uri])
  })

  it('halts before writes if snapshots changed and guards source/destination overlap', async () => {
    await create([a, b])
    mock.api.playlist.mockImplementationOnce(async (id) => {
      mock.write(sourceId, [b])
      return mock.read(id).playlist
    })
    expect((await refresh()).status).toBe('failed')
    expect(mock.api.append).not.toHaveBeenCalled()
    await expect(service.create(destinationId)).rejects.toThrow(
      /outside the managed destinations/,
    )
    expect(mock.api.createPlaylist).toHaveBeenCalledTimes(1)
  })

  it('serializes parallel syncs for the same account', async () => {
    await create([a, b])
    const second = new SyncService(
      mock.api,
      new AccountStorage(account.id, database),
    )
    const results = await Promise.all([
      refresh(),
      second.refresh(destinationId),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual([
      'no-change',
      'success',
    ])
    expect(mock.api.append).toHaveBeenCalledTimes(1)
  })

  it('lists actual destination songs in order and excludes and restores every duplicate occurrence', async () => {
    await create([a, b, a])
    await refresh()
    mock.api.readPlaylist.mockClear()
    const songs = await service.listManagedSongs(destinationId)
    expect(mock.api.readPlaylist.mock.calls.map(([id]) => id)).toEqual([destinationId])
    expect(songs.map(({ position, name, artist, album, trackId }) => ({ position, name, artist, album, trackId })))
      .toEqual([
        { position: 1, name: a.name, artist: 'Artist', album: 'Album', trackId: a.id },
        { position: 2, name: b.name, artist: 'Artist', album: 'Album', trackId: b.id },
        { position: 3, name: a.name, artist: 'Artist', album: 'Album', trackId: a.id },
      ])

    expect((await service.excludeManagedSong(destinationId, songs[2])).status).toBe('success')
    expect(mock.destination()).toEqual([b.uri])
    expect(await storage.listExclusions(destinationId)).toMatchObject([
      { trackId: a.id, kind: 'original', provenance: 'manual' },
    ])
    expect((await service.restoreManagedSong(destinationId, a.id, 'original')).status).toBe('success')
    expect(mock.destination()).toEqual([a.uri, b.uri, a.uri])
  })

  it('excludes all selected duplicate occurrences from a large clean copy with one journaled removal', async () => {
    const tracks = Array.from({ length: 1180 }, (_, index) => track(index + 1))
    tracks[500] = tracks[0]
    mock.write(sourceId, tracks)
    mock.write(destinationId, tracks)
    await service.linkExisting(sourceId, destinationId)
    expect((await refresh()).status).toBe('no-change')
    const [song] = await service.listManagedSongs(destinationId)
    const snapshot = mock.read(destinationId).playlist.snapshotId
    const before = tracks.map(({ uri }) => uri)
    const desired = before.filter((uri) => uri !== tracks[0].uri)
    const remove = mock.api.remove.getMockImplementation()!
    mock.api.remove.mockImplementationOnce(async (id, uri, version) => {
      expect(await storage.getOperation(destinationId)).toMatchObject({ before, after: desired, desired })
      return remove(id, uri, version)
    })

    expect(await service.excludeManagedSong(destinationId, song)).toMatchObject({
      status: 'success',
      counts: { added: 0, removed: 2 },
      report: { batches: { total: 1, attempted: 1, acknowledged: 1 } },
    })
    expect(mock.api.remove).toHaveBeenCalledExactlyOnceWith(destinationId, tracks[0].uri, snapshot, undefined)
    expect(mock.api.append).not.toHaveBeenCalled()
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(mock.destination()).toEqual(desired)
    expect(await storage.getOperation(destinationId)).toBeUndefined()
  })

  it('falls back to the normal plan when another ordered change is required', async () => {
    await create([a, b, c])
    await refresh()
    const [song] = await service.listManagedSongs(destinationId)
    mock.write(sourceId, [a, c, b])

    expect((await service.excludeManagedSong(destinationId, song)).status).toBe('success')
    expect(mock.api.remove).not.toHaveBeenCalled()
    expect(mock.api.replace).toHaveBeenCalledExactlyOnceWith(destinationId, [c.uri, b.uri], undefined)
    expect(mock.destination()).toEqual([c.uri, b.uri])
  })

  it('reconciles an applied targeted removal without replaying it on an ambiguous response', async () => {
    await create([a, b])
    await refresh()
    const [song] = await service.listManagedSongs(destinationId)
    const remove = mock.api.remove.getMockImplementation()!
    mock.api.remove.mockImplementationOnce(async (id, uri, snapshot) => {
      await remove(id, uri, snapshot)
      throw new Error('Response lost')
    })

    expect(await service.excludeManagedSong(destinationId, song)).toMatchObject({
      status: 'success',
      report: { batches: { total: 1, attempted: 1, reconciled: 1 } },
    })
    expect(mock.api.remove).toHaveBeenCalledTimes(1)
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(mock.destination()).toEqual([b.uri])
  })

  it('keeps the journal and exclusion without replaying an unconfirmed unapplied removal', async () => {
    await create([a, b])
    await refresh()
    const [song] = await service.listManagedSongs(destinationId)
    mock.api.remove.mockRejectedValueOnce(new Error('Response lost'))

    expect((await service.excludeManagedSong(destinationId, song)).status).toBe('partial')
    expect(mock.api.remove).toHaveBeenCalledTimes(1)
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect(mock.destination()).toEqual([a.uri, b.uri])
    expect(await storage.listExclusions(destinationId)).toMatchObject([{ trackId: a.id }])
    expect(await storage.getOperation(destinationId)).toMatchObject({ before: [a.uri, b.uri], after: [b.uri] })
  })

  it('keeps the exclusion when source verification fails during immediate application', async () => {
    await create([a, b])
    await refresh()
    const [song] = await service.listManagedSongs(destinationId)
    mock.api.readPlaylist.mockRejectedValueOnce(new Error('Source is unavailable'))

    expect((await service.excludeManagedSong(destinationId, song)).status).toBe('failed')
    expect(await storage.listExclusions(destinationId)).toMatchObject([{ trackId: a.id }])
    expect(mock.destination()).toEqual([a.uri, b.uri])
    expect(mock.api.replace).not.toHaveBeenCalled()
    expect((await refresh()).status).toBe('success')
    expect(mock.destination()).toEqual([b.uri])
  })

  it('maps a displayed clean substitute to its verified source track', async () => {
    await create([explicit, a])
    const clean = track(72, { name: explicit.name, artists: explicit.artists })
    mock.register(clean)
    mock.api.search.mockResolvedValue([clean])
    await service.setAlternatives(destinationId, true)
    expect((await refresh()).status).toBe('success')
    const [song] = await service.listManagedSongs(destinationId)
    expect(song).toMatchObject({ trackId: clean.id, exclusion: { trackId: explicit.id, kind: 'original' } })

    expect((await service.excludeManagedSong(destinationId, song)).status).toBe('success')
    expect(mock.destination()).toEqual([a.uri])
    expect(await storage.listExclusions(destinationId)).toMatchObject([{ trackId: explicit.id }])
  })

  it('blocks a shared displayed ID as both a direct song and a clean substitute', async () => {
    const clean = track(72, { name: explicit.name, artists: explicit.artists })
    await create([explicit, clean, b])
    mock.api.search.mockResolvedValue([clean])
    await service.setAlternatives(destinationId, true)
    await refresh()
    expect(mock.destination()).toEqual([clean.uri, clean.uri, b.uri])
    const [song] = await service.listManagedSongs(destinationId)
    expect(song.exclusion).toEqual({ trackId: clean.id, kind: 'original' })

    expect((await service.excludeManagedSong(destinationId, song)).status).toBe('success')
    expect(mock.destination()).toEqual([b.uri])
    expect(await storage.listExclusions(destinationId)).toMatchObject([{ trackId: clean.id }])
    expect((await service.restoreManagedSong(destinationId, clean.id, 'original')).status).toBe('success')
    expect(mock.destination()).toEqual([clean.uri, clean.uri, b.uri])
  })

  it('retains a selected output exclusion and requests review when its source mapping is unverified', async () => {
    const clean = track(72, { name: explicit.name, artists: explicit.artists })
    mock.write(sourceId, [explicit, b])
    mock.write(destinationId, [clean, b])
    mock.api.search.mockResolvedValue([clean])
    await service.linkExisting(sourceId, destinationId)
    await service.setAlternatives(destinationId, true)
    const [song] = await service.listManagedSongs(destinationId)
    expect(song.exclusion).toEqual({ trackId: clean.id, kind: 'original' })

    const result = await service.excludeManagedSong(destinationId, song)
    expect(result).toMatchObject({ status: 'review', review: { reason: 'stale-baseline' } })
    expect(await storage.listExclusions(destinationId)).toMatchObject([{ trackId: clean.id }])
    expect(mock.destination()).toEqual([clean.uri, b.uri])
    expect(await service.refresh(destinationId, { recovery: 'repair', reviewToken: result.review?.token }))
      .toMatchObject({ status: 'success' })
    expect(mock.destination()).toEqual([b.uri])
  })

  it('uses the canonical playlist URI for relinked tracks and rejects a stale song selection', async () => {
    const relinked = { ...a, id: track(72).id, name: 'Relinked recording' }
    await create([relinked, b])
    await refresh()
    const [song] = await service.listManagedSongs(destinationId)
    expect(song).toMatchObject({ name: relinked.name, trackId: a.id, exclusion: { trackId: a.id } })

    mock.write(destinationId, [b, relinked])
    await expect(service.excludeManagedSong(destinationId, song)).rejects.toThrow('Reload its songs')
    expect(await storage.listExclusions(destinationId)).toEqual([])
    expect(mock.api.replace).not.toHaveBeenCalled()
  })

  it('selects only a unique validated clean alternative and maps its removal to the original', async () => {
    const clean = track(7, { name: explicit.name })
    const unrelated = track(8, {
      name: explicit.name,
      artists: ['Other Artist'],
    })
    const remix = track(9, { name: explicit.name + ' (Remix)' })
    const stillExplicit = track(10, { name: explicit.name, explicit: true })
    const differentDuration = track(11, {
      name: explicit.name,
      durationMs: 260_000,
    })
    mock.register(clean, unrelated, remix, stillExplicit, differentDuration)
    mock.api.search.mockResolvedValue([
      unrelated,
      remix,
      stillExplicit,
      differentDuration,
      clean,
    ])
    await create([a, explicit, b])
    await service.setAlternatives(destinationId, true)
    expect(await refresh()).toMatchObject({
      status: 'success',
      counts: { replaced: 1 },
    })
    expect(mock.destination()).toEqual([a.uri, clean.uri, b.uri])
    mock.write(destinationId, [a, b])
    expect(await refresh()).toMatchObject({
      status: 'no-change',
      counts: { inferred: 1 },
    })
    expect(await storage.listExclusions(destinationId)).toMatchObject([
      { trackId: explicit.id, kind: 'original' },
    ])
  })

  it('reviews ambiguous matches, honors approval/rejection, and revalidates approved candidates', async () => {
    const clean = track(7, { name: explicit.name })
    const otherClean = track(8, { name: explicit.name })
    mock.register(clean, otherClean)
    mock.api.search.mockResolvedValue([clean, otherClean])
    await create([a, explicit, b])
    await service.setAlternatives(destinationId, true)
    expect(await refresh()).toMatchObject({
      alternatives: [
        { original: { id: explicit.id }, candidates: [clean, otherClean] },
      ],
    })
    expect(mock.destination()).toEqual([a.uri, b.uri])
    await service.setSubstitution(
      destinationId,
      explicit.id,
      otherClean.id,
      'rejected',
    )
    await service.setSubstitution(
      destinationId,
      explicit.id,
      clean.id,
      'approved',
    )
    await refresh()
    expect(mock.destination()).toEqual([a.uri, clean.uri, b.uri])
    const invalid = { ...clean, explicit: true }
    mock.register(invalid)
    mock.api.search.mockResolvedValue([invalid, otherClean])
    expect(await refresh()).toMatchObject({
      status: 'success',
      alternatives: [{ candidates: [] }],
    })
    expect(mock.destination()).toEqual([a.uri, b.uri])
  })

  it('gives candidate exclusions precedence and never infers a shared substitution mapping', async () => {
    const explicit2 = track(12, {
      ...explicit,
      id: track(12).id,
      uri: track(12).uri,
    })
    const clean = track(7, { name: explicit.name })
    mock.register(clean)
    mock.api.search.mockResolvedValue([clean])
    await create([a, explicit, explicit2, b])
    await service.setAlternatives(destinationId, true)
    await refresh()
    expect(mock.destination()).toEqual([a.uri, clean.uri, clean.uri, b.uri])
    mock.write(destinationId, [a, b])
    expect(await refresh()).toMatchObject({
      status: 'review',
      review: { reason: 'ambiguous-removal' },
    })
    expect(await storage.listExclusions(destinationId)).toEqual([])
    await service.exclude(destinationId, clean.id, 'candidate')
    const rules = await refresh()
    expect(rules).toMatchObject({
      status: 'review',
      review: { reason: 'rules-changed' },
    })
    expect(
      (
        await service.refresh(destinationId, {
          recovery: 'repair',
          reviewToken: rules.review?.token,
        })
      ).status,
    ).toBe('no-change')
  })
})

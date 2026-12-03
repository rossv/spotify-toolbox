import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseInput,
  readInput,
  trackId,
} from '../../src/features/importer/input'
import {
  rankMatches,
  type MatchRow,
} from '../../src/features/importer/matching'
import {
  runImport,
  verifyPreviousImport,
} from '../../src/features/importer/writer'
import {
  SpotifyError,
  type Spotify,
  type Track,
} from '../../src/services/spotify'
import { AccountStorage, ToolboxDatabase } from '../../src/services/storage'

const id = '0123456789ABCDEFGHIJKL'

function track(
  id: string,
  name = 'Dreams',
  artist = 'Fleetwood Mac',
  album = 'Rumours',
): Track {
  return {
    id,
    uri: 'spotify:track:' + id,
    name,
    artists: [artist],
    album,
    durationMs: 200_000,
    explicit: false,
    available: true,
  }
}

function match(id: string, number: number): MatchRow {
  const selected = track(id)
  return {
    row: { number, id, input: id },
    kind: 'exact',
    candidates: [selected],
    selected,
  }
}

describe('playlist importer input and ranking', () => {
  it('parses legacy numbered and standalone lines with stable row numbers', () => {
    const parsed = readInput(
      '1. Here Comes the Sun - The Beatles\r\n\r\nDreams - Fleetwood Mac\r\nBad row\r\n' +
        id,
    )
    expect(parseInput(parsed)).toMatchObject([
      { number: 1, title: 'Here Comes the Sun', artist: 'The Beatles' },
      { number: 3, title: 'Dreams', artist: 'Fleetwood Mac' },
      { number: 4, error: expect.any(String) },
      { number: 5, id },
    ])
  })

  it('handles a BOM, quoted commas, escaped quotes and manual CSV mappings', () => {
    const parsed = readInput(
      '\uFEFFPerformer,Song Title,Release\r\n"Artist, Jr.","Say ""hello""","Record, Vol. 2"\r\n,Oops,Missing',
    )
    const rows = parseInput(parsed, { artist: 0, title: 1, album: 2, id: -1 })
    expect(rows).toMatchObject([
      {
        number: 2,
        artist: 'Artist, Jr.',
        title: 'Say "hello"',
        album: 'Record, Vol. 2',
      },
      { number: 3, error: expect.any(String) },
    ])
    const recognized = readInput(
      'Track,Artist,Album\nDreams,Fleetwood Mac,Rumours',
    )
    expect(recognized.structured).toBe(true)
    expect(parseInput(recognized, recognized.defaultColumns)[0]).toMatchObject({
      title: 'Dreams',
      artist: 'Fleetwood Mac',
      album: 'Rumours',
    })
  })

  it('validates Spotify track links and blocks lookalike origins', () => {
    expect(trackId('https://open.spotify.com/track/' + id + '?si=123')).toBe(id)
    expect(trackId('spotify:track:' + id)).toBe(id)
    expect(
      trackId('https://open.spotify.com.example/track/' + id),
    ).toBeUndefined()
    expect(trackId('https://open.spotify.com/playlist/' + id)).toBeUndefined()
  })

  it('ranks the requested studio recording, considers album, and leaves ties for review', () => {
    const row = {
      number: 1,
      input: 'Dreams - Fleetwood Mac',
      title: 'Dreams',
      artist: 'Fleetwood Mac',
    }
    const studio = track('studio')
    const live = track('live', 'Dreams - Live')
    const wrongArtist = track('wrong', 'Dreams', 'Another Artist')
    expect(rankMatches(row, [live, wrongArtist, studio], false)).toMatchObject({
      kind: 'exact',
      selected: studio,
    })
    expect(
      rankMatches(
        row,
        [
          studio,
          track('compilation', 'Dreams', 'Fleetwood Mac', 'Greatest Hits'),
        ],
        false,
      ),
    ).toMatchObject({ kind: 'ambiguous' })
    expect(
      rankMatches(
        { ...row, album: 'Rumours' },
        [
          studio,
          track('compilation', 'Dreams', 'Fleetwood Mac', 'Greatest Hits'),
        ],
        false,
      ).selected,
    ).toBe(studio)
    expect(rankMatches(row, [{ ...studio, explicit: true }], true).kind).toBe(
      'unmatched',
    )
    expect(rankMatches(row, [live], false).selected).toBeUndefined()
  })
})

describe('journaled importer', () => {
  let storage: AccountStorage
  let actual: string[]
  let spotify: Spotify
  let snapshot: number
  const account = { id: 'stable', userId: 'owner', name: 'Mock account' }
  const destination = { id: 'playlist' }

  beforeEach(() => {
    const db = new ToolboxDatabase('importer-test-' + crypto.randomUUID())
    storage = new AccountStorage(account.id, db)
    actual = []
    snapshot = 0
    const playlist = () => ({
      ...destination,
      name: 'Playlist',
      ownerId: 'owner',
      snapshotId: String(snapshot),
    })
    spotify = {
      me: vi.fn(async () => account),
      likedSongsCount: async () => 0,
      playlistCount: async () => 0,
      ownedPlaylists: vi.fn(),
      readLikedSongs: vi.fn(),
      playlist: vi.fn(async () => playlist()),
      readPlaylist: vi.fn(async () => ({
        playlist: playlist(),
        items: actual.map((uri) => ({ uri, track: null })),
      })),
      search: vi.fn(),
      track: vi.fn(),
      createPlaylist: vi.fn(async () => playlist()),
      append: vi.fn(async (_id, uris) => {
        actual.push(...uris)
        return String(++snapshot)
      }),
      replace: vi.fn(),
    }
  })

  function run(matches: MatchRow[], skipDuplicates = true, onProgress = vi.fn()) {
    return runImport({
      spotify,
      storage,
      destination,
      matches,
      skipDuplicates,
      cancelled: () => false,
      onProgress,
    })
  }

  it('skips existing and repeated IDs, preserves order, and batches at the Spotify limit', async () => {
    actual.push(track('existing').uri)
    const matches = [
      match('existing', 1),
      ...Array.from({ length: 101 }, (_, index) =>
        match('new' + index, index + 2),
      ),
      match('new4', 103),
    ]
    const onProgress = vi.fn()
    const result = await run(matches, true, onProgress)
    expect(onProgress.mock.calls.map(([update]) => update)).toEqual([
      { message: 'Reading the destination playlist…' },
      { message: 'Checking the destination before the next batch…', completed: 0, total: 101 },
      { message: 'Adding a batch of tracks…', completed: 0, total: 101 },
      { message: 'Verifying the batch in Spotify…', completed: 0, total: 101 },
      { message: 'Batch verified.', completed: 100, total: 101 },
      { message: 'Checking the destination before the next batch…', completed: 100, total: 101 },
      { message: 'Adding a batch of tracks…', completed: 100, total: 101 },
      { message: 'Verifying the batch in Spotify…', completed: 100, total: 101 },
      { message: 'Batch verified.', completed: 101, total: 101 },
    ])
    expect(result.status).toBe('success')
    expect(
      result.rows
        .filter((row) => row.status === 'skipped')
        .map((row) => row.number),
    ).toEqual([1, 103])
    expect(
      vi.mocked(spotify.append).mock.calls.map(([, batch]) => batch.length),
    ).toEqual([100, 1])
    expect(actual).toEqual(matches.slice(0, -1).map((row) => row.selected?.uri))
    expect(await storage.getOperation(destination.id)).toBeUndefined()
  })

  it('performs no writes when every selection is a duplicate', async () => {
    actual.push(track('existing').uri)
    const result = await run([match('existing', 1)])
    expect(result.status).toBe('no-change')
    expect(spotify.append).not.toHaveBeenCalled()
  })

  it('reconciles a lost write response when Spotify already applied the batch', async () => {
    vi.mocked(spotify.append).mockImplementationOnce(async (_id, uris) => {
      actual.push(...uris)
      snapshot++
      throw new SpotifyError('Connection lost.')
    })
    const result = await run([match('new', 1)])
    expect(result.rows[0].status).toBe('imported')
    expect(spotify.append).toHaveBeenCalledTimes(1)
    expect(await storage.getOperation(destination.id)).toBeUndefined()
  })

  it('preserves verified batches and requires explicit verification before writing again', async () => {
    vi.mocked(spotify.append)
      .mockImplementationOnce(async (_id, uris) => {
        actual.push(...uris)
        return String(++snapshot)
      })
      .mockRejectedValueOnce(new SpotifyError('Rate limited.', 429))
    const matches = Array.from({ length: 101 }, (_, index) =>
      match('new' + index, index + 1),
    )
    const result = await run(matches)
    expect(result.status).toBe('partial')
    expect(result.needsRecovery).toBe(true)
    expect(result.rows.filter((row) => row.status === 'imported')).toHaveLength(
      100,
    )
    expect(await storage.getOperation(destination.id)).toMatchObject({
      kind: 'import',
    })
    const blocked = await run(matches)
    expect(blocked.needsRecovery).toBe(true)
    expect(spotify.append).toHaveBeenCalledTimes(2)
    expect(
      (await verifyPreviousImport(spotify, storage, destination.id)).message,
    ).toContain('did not apply')
    expect(spotify.append).toHaveBeenCalledTimes(2)
    const retry = await run(matches)
    expect(retry.rows.filter((row) => row.status === 'imported')).toHaveLength(
      1,
    )
    expect(actual).toHaveLength(101)
  })

  it('requires reviewing a conflicting snapshot and detects changes after review', async () => {
    await storage.putOperation({
      destinationId: destination.id,
      kind: 'import',
      before: [],
      after: [track('expected').uri],
    })
    actual.push(track('external').uri)
    snapshot++
    const conflict = await verifyPreviousImport(
      spotify,
      storage,
      destination.id,
    )
    expect(conflict.conflictSnapshot).toBe('1')
    actual.push(track('another').uri)
    snapshot++
    const changed = await verifyPreviousImport(
      spotify,
      storage,
      destination.id,
      conflict.conflictSnapshot,
    )
    expect(changed.conflictSnapshot).toBe('2')
    expect(await storage.getOperation(destination.id)).toBeDefined()
    const accepted = await verifyPreviousImport(
      spotify,
      storage,
      destination.id,
      changed.conflictSnapshot,
    )
    expect(accepted.conflictSnapshot).toBeUndefined()
    expect(await storage.getOperation(destination.id)).toBeUndefined()
    expect(spotify.append).not.toHaveBeenCalled()
  })

  it('does not append after cancellation while creating a playlist', async () => {
    let cancelled = false
    vi.mocked(spotify.createPlaylist).mockImplementationOnce(async () => {
      cancelled = true
      return {
        id: 'newplaylist',
        name: 'New',
        ownerId: 'owner',
        snapshotId: '0',
      }
    })
    const result = await runImport({
      spotify,
      storage,
      destination: { name: 'New' },
      matches: [match('track', 1)],
      skipDuplicates: true,
      cancelled: () => cancelled,
      onProgress: vi.fn(),
    })
    expect(result).toMatchObject({
      status: 'cancelled',
      destinationId: 'newplaylist',
    })
    expect(spotify.append).not.toHaveBeenCalled()
  })

  it('blocks incomplete reads, other owners and managed source playlists', async () => {
    vi.mocked(spotify.readPlaylist).mockRejectedValueOnce(
      new SpotifyError('Incomplete read.'),
    )
    expect((await run([match('new', 1)])).status).toBe('failed')
    vi.mocked(spotify.readPlaylist).mockResolvedValueOnce({
      playlist: {
        ...destination,
        name: 'Someone else',
        ownerId: 'other',
        snapshotId: '0',
      },
      items: [],
    })
    expect((await run([match('new', 1)])).message).toContain('owned')
    vi.spyOn(storage, 'listManagedPlaylists').mockImplementationOnce(
      async () => [
        {
          id: 'managed',
          sourceId: destination.id,
          sourceName: 'Source',
          destinationId: 'managed',
          destinationName: 'Managed',
          alternativesEnabled: false,
          rulesVersion: 1,
          createdAt: 0,
        },
      ],
    )
    expect((await run([match('new', 1)])).message).toContain(
      'Clean Playlist Sync',
    )
    expect(spotify.append).not.toHaveBeenCalled()
  })
})

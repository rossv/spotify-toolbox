import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncService } from '../../src/features/sync'
import { type PlaylistRead, type Spotify } from '../../src/services/spotify'
import {
  AccountStorage,
  ToolboxDatabase,
  type Operation,
} from '../../src/services/storage'

const sourceId = 'source'
const destinationId = 'destination'
const firstId = '1111111111111111111111'
const secondId = '2222222222222222222222'
const first = 'spotify:track:' + firstId
const second = 'spotify:track:' + secondId

const legacy: Operation = {
  destinationId,
  kind: 'sync',
  before: [],
  after: [first],
}

function fakeSpotify(actual = [first]) {
  let sequence = actual
  let version = 1
  function playlist(id: string) {
    return {
      id,
      name: id,
      ownerId: 'owner',
      snapshotId: id === destinationId ? String(version) : 'source-version',
    }
  }
  function readPlaylist(id: string): PlaylistRead {
    const uris = id === destinationId ? sequence : [first, second]
    return {
      playlist: playlist(id),
      items: uris.map((uri) => ({
        uri,
        track: {
          uri,
          id: uri.slice('spotify:track:'.length),
          name: 'Clean track',
          artists: [],
          album: '',
          durationMs: 0,
          explicit: false,
          available: true,
        },
      })),
    }
  }
  function unavailable(): never {
    throw new Error('Unexpected Spotify call')
  }
  return {
    me: async () => ({ id: 'account', userId: 'owner', name: 'Owner' }),
    playlist: async (id: string) => playlist(id),
    readPlaylist: vi.fn(async (id: string) => readPlaylist(id)),
    append: vi.fn(async (id: string, uris: readonly string[]) => {
      expect(id).toBe(destinationId)
      sequence = [...sequence, ...uris]
      return String(++version)
    }),
    replace: vi.fn(unavailable),
    ownedPlaylists: unavailable,
    likedSongsCount: unavailable,
    playlistCount: unavailable,
    readLikedSongs: unavailable,
    search: unavailable,
    track: unavailable,
    createPlaylist: unavailable,
  } satisfies Spotify
}

let database: ToolboxDatabase
let storage: AccountStorage

beforeEach(async () => {
  database = new ToolboxDatabase('sync-legacy-recovery-test')
  storage = new AccountStorage('account', database)
  await storage.putManagedPlaylist({
    id: destinationId,
    sourceId,
    destinationId,
    sourceName: sourceId,
    destinationName: destinationId,
    alternativesEnabled: false,
    rulesVersion: 1,
    createdAt: 1,
  })
})

afterEach(async () => {
  await database.delete()
})

describe('legacy sync recovery', () => {
  it('continues a matching legacy batch without replaying tracks or replacing the destination', async () => {
    await storage.putOperation(legacy)
    const api = fakeSpotify()
    const result = await new SyncService(api, storage).refresh(destinationId)
    expect(result.status).toBe('success')
    expect(api.append).toHaveBeenCalledExactlyOnceWith(
      destinationId,
      [second],
      undefined,
    )
    expect(api.replace).not.toHaveBeenCalled()
    expect(await storage.getOperation(destinationId)).toBeUndefined()
    expect((await storage.getSyncState(destinationId))?.mappings).toEqual([
      { originalId: firstId, uri: first },
      { originalId: secondId, uri: second },
    ])
  })

  it('keeps a legacy journal pending for review if its before and after states are obsolete', async () => {
    await storage.putOperation(legacy)
    const api = fakeSpotify([second])
    const result = await new SyncService(api, storage).refresh(destinationId)
    expect(result).toMatchObject({
      status: 'review',
      review: { reason: 'interrupted-write' },
    })
    expect(api.append).not.toHaveBeenCalled()
    expect(api.replace).not.toHaveBeenCalled()
    expect(await storage.getOperation(destinationId)).toMatchObject(legacy)
  })

  it.each([
    [
      'an explicit relationship mismatch',
      { ...legacy, relationshipId: 'other' },
    ],
    ['an importer journal', { ...legacy, kind: 'import' as const }],
  ])(
    'blocks %s before reading or changing playlists',
    async (_label, journal) => {
      await storage.putOperation(journal)
      const api = fakeSpotify()
      const result = await new SyncService(api, storage).refresh(destinationId)
      expect(result.message).toMatch(/other unfinished operation/)
      expect(api.readPlaylist).not.toHaveBeenCalled()
      expect(api.append).not.toHaveBeenCalled()
      expect(api.replace).not.toHaveBeenCalled()
      expect(await storage.getOperation(destinationId)).toMatchObject(journal)
    },
  )
})

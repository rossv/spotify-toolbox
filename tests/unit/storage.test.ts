import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIKED_SONGS_ID } from '../../src/services/spotify'
import {
  AccountStorage,
  ToolboxDatabase,
  type ManagedPlaylist,
  type SyncState,
} from '../../src/services/storage'

const relationship: ManagedPlaylist = {
  id: 'destination',
  sourceId: 'source',
  destinationId: 'destination',
  sourceName: 'Source',
  destinationName: 'Destination',
  alternativesEnabled: false,
  rulesVersion: 1,
  createdAt: 1,
}

const baseline: SyncState = {
  relationshipId: 'destination',
  sourceSnapshot: 'source-snapshot',
  destinationSnapshot: 'destination-snapshot',
  rulesVersion: 1,
  stale: false,
  mappings: [{ originalId: 'track', uri: 'spotify:track:track' }],
}

const operation = {
  destinationId: 'destination',
  kind: 'sync' as const,
  before: [],
  after: ['spotify:track:track'],
}
const exclusion = {
  relationshipId: 'destination',
  kind: 'original' as const,
  trackId: 'track',
  provenance: 'manual' as const,
  createdAt: 2,
}

let database: ToolboxDatabase
let account: AccountStorage
let other: AccountStorage

beforeEach(() => {
  database = new ToolboxDatabase('spotify-toolbox-test')
  account = new AccountStorage('account-a', database)
  other = new AccountStorage('account-b', database)
})

afterEach(async () => {
  await database.delete()
})

describe('account storage', () => {
  it('isolates relationships, exclusions, journals and activity, and resets only one account', async () => {
    await account.putManagedPlaylist(relationship)
    await other.putManagedPlaylist(relationship)
    await account.putExclusions([exclusion])
    await account.putOperation(operation)
    await account.addActivity({
      kind: 'sync',
      status: 'partial',
      message: 'Authorization: Bearer secret',
    })
    await other.addActivity({ kind: 'import', status: 'success' })
    expect(await other.listExclusions(relationship.id)).toEqual([])
    expect(await other.getOperation(relationship.destinationId)).toBeUndefined()
    expect(await account.listActivity()).toEqual([
      expect.objectContaining({ status: 'partial' }),
    ])
    expect(JSON.stringify(await account.listActivity())).not.toContain('secret')

    await expect(account.reset()).rejects.toThrow(
      'Recover pending playlist operations',
    )
    expect(await account.getOperation(relationship.destinationId)).toEqual(
      expect.objectContaining(operation),
    )
    expect(await account.listManagedPlaylists()).toEqual([relationship])
    await account.clearOperation(relationship.destinationId)
    await account.reset()
    expect(await account.listManagedPlaylists()).toEqual([])
    expect(
      await account.getOperation(relationship.destinationId),
    ).toBeUndefined()
    expect(await account.listActivity()).toEqual([])
    expect(await other.listManagedPlaylists()).toEqual([relationship])
    expect(await other.listActivity()).toEqual([
      expect.objectContaining({ status: 'success' }),
    ])
  })

  it('shares the lock across independent objects and serializes work across destination IDs', async () => {
    const secondInstance = new AccountStorage(account.accountId, database)
    const order: string[] = []
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = account.withDestinationLock('first', async () => {
      order.push('first started')
      await barrier
      order.push('first completed')
    })
    const second = secondInstance.withDestinationLock('second', async () => {
      order.push('second started')
    })
    await other.withDestinationLock('first', async () => {
      order.push('other started')
    })
    release()
    await Promise.all([first, second])
    expect(order).toEqual([
      'first started',
      'other started',
      'first completed',
      'second started',
    ])
  })

  it('keeps journals on invalid commit and clears them atomically with a verified baseline', async () => {
    await account.putManagedPlaylist(relationship)
    await account.putOperation(operation)
    await expect(
      account.putOperation({ ...operation, kind: 'import' }),
    ).rejects.toThrow('waiting for recovery')
    await expect(
      account.commitSyncState(
        { ...baseline, rulesVersion: 9 },
        relationship.destinationId,
      ),
    ).rejects.toThrow('changed')
    expect(await account.getOperation(relationship.destinationId)).toEqual(
      expect.objectContaining(operation),
    )
    expect(await account.getSyncState(relationship.id)).toBeUndefined()
    await account.commitSyncState(baseline, relationship.destinationId)
    expect(
      await account.getOperation(relationship.destinationId),
    ).toBeUndefined()
    expect(await account.getSyncState(relationship.id)).toEqual(baseline)
    await account.putExclusions([exclusion], true)
    expect(await account.getManagedPlaylist(relationship.id)).toEqual({
      ...relationship,
      rulesVersion: 2,
    })
    expect(await account.listExclusions(relationship.id)).toEqual([exclusion])
  })
})

describe('backup and restore', () => {
  it('round-trips Liked Songs as the account’s source and verifies all real playlists', async () => {
    const likedSongs = {
      ...relationship,
      id: 'likedDestination',
      sourceId: LIKED_SONGS_ID,
      destinationId: 'likedDestination',
    }
    await account.putManagedPlaylist(relationship)
    await account.putManagedPlaylist(likedSongs)
    const backup = JSON.parse(JSON.stringify(await account.exportBackup()))
    await account.reset()
    const verified = new Set<string>()
    await account.restoreBackup(backup, 'replace', async (id) => {
      verified.add(id)
      return true
    })
    expect(verified).toEqual(
      new Set(['source', 'destination', 'likedDestination']),
    )
    expect(await account.getManagedPlaylist(likedSongs.id)).toEqual(likedSongs)
    await expect(
      other.restoreBackup(backup, 'replace', async () => true),
    ).rejects.toThrow('different Spotify account')
  })

  it('rejects the Liked Songs ID as a destination or track identity', async () => {
    await expect(
      account.putManagedPlaylist({
        ...relationship,
        id: LIKED_SONGS_ID,
        destinationId: LIKED_SONGS_ID,
      }),
    ).rejects.toThrow('real playlist destination')
    await expect(
      account.putOperation({ ...operation, destinationId: LIKED_SONGS_ID }),
    ).rejects.toThrow('only be used as a source')
    await account.putManagedPlaylist(relationship)
    await expect(
      account.putExclusions([{ ...exclusion, trackId: LIKED_SONGS_ID }]),
    ).rejects.toThrow('Choose a Spotify track')
    const backup = await account.exportBackup()
    await expect(
      account.restoreBackup(
        {
          ...backup,
          exclusions: [{ ...exclusion, trackId: LIKED_SONGS_ID }],
        },
        'merge',
        async () => true,
      ),
    ).rejects.toThrow('invalid Spotify ID')
  })

  it('round-trips configuration with a stale baseline and excludes journals and activity', async () => {
    await account.putManagedPlaylist(relationship)
    await account.commitSyncState(baseline, relationship.destinationId)
    await account.putExclusions([exclusion])
    await account.putOperation(operation)
    await account.addActivity({ kind: 'sync', status: 'partial' })

    const encoded = JSON.stringify(await account.exportBackup())
    expect(encoded).not.toContain('operations')
    expect(encoded).not.toContain('activity')
    const verified = new Set<string>()
    await account.clearOperation(relationship.destinationId)
    await account.reset()
    await account.restoreBackup(JSON.parse(encoded), 'replace', async (id) => {
      verified.add(id)
      return true
    })
    expect(verified).toEqual(new Set(['source', 'destination']))
    expect(await account.getManagedPlaylist(relationship.id)).toEqual(
      relationship,
    )
    expect(await account.listExclusions(relationship.id)).toEqual([exclusion])
    expect(await account.getSyncState(relationship.id)).toEqual({
      ...baseline,
      stale: true,
    })
  })

  it('leaves configuration intact when verification or schema checks fail', async () => {
    await account.putManagedPlaylist(relationship)
    const backup = await account.exportBackup()
    await expect(
      other.restoreBackup(backup, 'replace', async () => true),
    ).rejects.toThrow('different Spotify account')
    await expect(
      account.restoreBackup(backup, 'replace', async () => false),
    ).rejects.toThrow('verified as owned')
    await expect(
      account.restoreBackup(
        {
          ...backup,
          exclusions: [{ ...exclusion, relationshipId: 'unknown' }],
        },
        'replace',
        async () => true,
      ),
    ).rejects.toThrow('unlinked')
    expect(await account.listManagedPlaylists()).toEqual([relationship])
  })

  it('refuses a merge which would turn a managed destination into a source', async () => {
    await account.putManagedPlaylist(relationship)
    const backup = await account.exportBackup()
    const conflicting = {
      ...relationship,
      sourceId: 'destination',
      id: 'other',
      destinationId: 'other',
    }
    await expect(
      account.restoreBackup(
        { ...backup, relationships: [conflicting] },
        'merge',
        async () => true,
      ),
    ).rejects.toThrow('cannot also be a source')
    expect(await account.listManagedPlaylists()).toEqual([relationship])
  })

  it('merges missing exclusions, preserves local decisions and invalidates the affected local baseline', async () => {
    await account.putManagedPlaylist(relationship)
    await account.putExclusions([exclusion])
    await account.commitSyncState(baseline, relationship.destinationId)
    const backup = await account.exportBackup()
    await account.restoreBackup(
      {
        ...backup,
        relationships: [{ ...relationship, alternativesEnabled: true }],
        exclusions: [
          { ...exclusion, provenance: 'inferred' },
          { ...exclusion, trackId: 'another' },
        ],
      },
      'merge',
      async () => true,
    )
    expect(await account.getManagedPlaylist(relationship.id)).toEqual(
      relationship,
    )
    expect(await account.listExclusions(relationship.id)).toEqual(
      expect.arrayContaining([exclusion, { ...exclusion, trackId: 'another' }]),
    )
    expect(await account.getSyncState(relationship.id)).toEqual({
      ...baseline,
      stale: true,
    })
  })
})

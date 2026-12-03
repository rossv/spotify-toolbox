import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SpotifyError } from '../../src/services/spotify'
import {
  AccountStorage,
  ToolboxDatabase,
  type Operation,
} from '../../src/services/storage'
import { inspectSync } from '../../src/features/sync/inspection'

const destinationId = 'destination'
const first = 'spotify:track:1111111111111111111111'
const second = 'spotify:track:2222222222222222222222'
const extra = 'spotify:episode:3333333333333333333333'
const actual = [second, first, extra, extra]
const operation: Operation = {
  destinationId,
  relationshipId: destinationId,
  kind: 'sync',
  before: [second],
  after: [first, second],
  desired: [first, first, first, second],
  createdAt: 2,
}

function spotify(
  items: Array<string | null> = actual,
  ownerId = 'spotify-user',
) {
  return {
    me: vi.fn(async () => ({
      id: 'account',
      userId: 'spotify-user',
      name: 'Account',
    })),
    readPlaylist: vi.fn(async () => ({
      playlist: {
        id: destinationId,
        name: 'Destination',
        ownerId,
        snapshotId: 'verified-snapshot',
      },
      items: items.map((uri) => ({ uri, track: null })),
    })),
  }
}

let database: ToolboxDatabase
let storage: AccountStorage

beforeEach(async () => {
  database = new ToolboxDatabase('sync-inspection-test')
  storage = new AccountStorage('account', database)
  await storage.putManagedPlaylist({
    id: destinationId,
    sourceId: 'source',
    destinationId,
    sourceName: 'Source',
    destinationName: 'Destination',
    alternativesEnabled: false,
    rulesVersion: 1,
    createdAt: 1,
  })
})

afterEach(async () => {
  await database.delete()
})

describe('partial sync inspection', () => {
  it('uses persisted history and the journal, including legacy activity scoped only to the destination', async () => {
    await storage.putOperation(operation)
    await storage.addActivity({
      kind: 'sync',
      status: 'partial',
      destinationId,
      message: 'The last batch was unconfirmed.',
    })
    await storage.addActivity({
      kind: 'sync',
      status: 'success',
      destinationId: 'elsewhere',
    })

    const reloaded = new AccountStorage(storage.accountId, database)
    const inspection = await inspectSync(reloaded, destinationId)
    expect(inspection.pending).toEqual(operation)
    expect(inspection.activity?.status).toBe('partial')
    expect(inspection.live).toBeUndefined()
    expect(await reloaded.getOperation(destinationId)).toEqual(operation)
  })

  it('checks the journal after a concurrent locked operation settles', async () => {
    let releaseWrite!: () => void
    const holdWrite = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    const writer = storage.withDestinationLock(destinationId, async () => {
      await holdWrite
      await storage.putOperation(operation)
    })
    const inspection = inspectSync(storage, destinationId)
    releaseWrite()
    await writer
    expect((await inspection).pending).toEqual(operation)
  })

  it('compares observed occurrences and order against the final desired sequence', async () => {
    await storage.putOperation(operation)
    const liveApi = spotify()
    const onProgress = vi.fn()
    const result = await inspectSync(storage, destinationId, {
      spotify: liveApi,
      onProgress,
    })
    expect(liveApi.readPlaylist).toHaveBeenCalledWith(destinationId, undefined, onProgress)
    expect(result.live).toEqual({
      uris: actual,
      snapshot: 'verified-snapshot',
      comparison: {
        missing: [{ uri: first, id: '1111111111111111111111', count: 2 }],
        unexpected: [{ uri: extra, count: 2 }],
        orderMatches: false,
      },
      comparisonTarget: 'pending-desired',
      matchesBefore: false,
      matchesAfter: false,
    })
    expect(await storage.getOperation(destinationId)).toEqual(operation)
  })

  it('knows when occurrence counts match but order does not', async () => {
    await storage.putOperation({
      ...operation,
      desired: [first, second, first],
    })
    const inspection = await inspectSync(storage, destinationId, {
      spotify: spotify([first, first, second]),
    })
    expect(inspection.live?.comparison).toEqual({
      missing: [],
      unexpected: [],
      orderMatches: false,
    })
  })

  it('uses legacy batch sequences without guessing a final target from the baseline', async () => {
    await storage.commitSyncState(
      {
        relationshipId: destinationId,
        sourceSnapshot: 'old',
        destinationSnapshot: 'old',
        rulesVersion: 1,
        stale: false,
        mappings: [{ originalId: 'previous', uri: first }],
      },
      destinationId,
    )
    const journal = {
      kind: 'sync' as const,
      destinationId,
      before: [second],
      after: [second, 'missing:playlist-item'],
    }
    await storage.putOperation(journal)
    const inspection = await inspectSync(storage, destinationId, {
      spotify: spotify([second, null]),
    })
    expect(inspection.pending).toMatchObject(journal)
    expect(inspection.live?.matchesAfter).toBe(true)
    expect(inspection.live?.comparison).toBeUndefined()
  })

  it('labels a comparison against the last verified sync and suppresses stale or unrelated journals', async () => {
    const baseline = {
      relationshipId: destinationId,
      sourceSnapshot: 'old',
      destinationSnapshot: 'old',
      rulesVersion: 1,
      stale: false,
      mappings: [{ originalId: 'previous', uri: first }],
    }
    const options = { spotify: spotify([first]) }
    await storage.commitSyncState(baseline, destinationId)
    const verified = await inspectSync(storage, destinationId, options)
    expect(verified.lastVerified).toEqual({ uris: [first], snapshot: 'old' })
    expect(verified.live?.comparisonTarget).toBe('last-verified')
    expect(verified.live?.comparison?.orderMatches).toBe(true)

    await storage.commitSyncState({ ...baseline, stale: true }, destinationId)
    const stale = await inspectSync(storage, destinationId, options)
    expect(stale.lastVerified).toBeUndefined()
    expect(stale.live?.comparison).toBeUndefined()

    await storage.commitSyncState(baseline, destinationId)
    for (const journal of [
      { ...operation, kind: 'import' as const },
      { ...operation, relationshipId: 'unrelated' },
    ]) {
      await storage.putOperation(journal)
      const result = await inspectSync(storage, destinationId, options)
      expect(result.pendingConflict).toBe(true)
      expect(result.pending).toBeUndefined()
      expect(result.lastVerified).toBeUndefined()
      expect(result.live?.comparison).toBeUndefined()
      await storage.clearOperation(destinationId)
    }
  })

  it('preserves pending data when live verification fails and never exposes unverified items', async () => {
    await storage.putOperation(operation)
    const badOwner = await inspectSync(storage, destinationId, {
      spotify: spotify(actual, 'another-owner'),
    })
    expect(badOwner.readError).toContain('ownership')
    expect(badOwner.live).toBeUndefined()
    expect(badOwner.pending).toEqual(operation)

    const unreadable = spotify()
    unreadable.readPlaylist.mockRejectedValueOnce(
      new SpotifyError('untrusted response details', 429),
    )
    const failedRead = await inspectSync(storage, destinationId, {
      spotify: unreadable,
    })
    expect(failedRead.readError).toMatch(/rate limiting/)
    expect(failedRead.readError).not.toContain('untrusted response details')
    expect(failedRead.pending).toEqual(operation)

    const badAccount = spotify()
    badAccount.me.mockResolvedValueOnce({
      id: 'different',
      userId: 'spotify-user',
      name: 'Other',
    })
    expect(
      (await inspectSync(storage, destinationId, { spotify: badAccount }))
        .readError,
    ).toContain('account does not match')
    expect(badAccount.readPlaylist).not.toHaveBeenCalled()
    expect(await storage.getOperation(destinationId)).toEqual(operation)
  })
})

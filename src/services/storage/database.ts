import Dexie, { type Table } from 'dexie'
import { LIKED_SONGS_ID } from '../spotify'
import { type Backup, validateBackup, validateRelationships } from './backup'
import type {
  Activity,
  ActivityInput,
  Exclusion,
  ManagedPlaylist,
  Operation,
  Substitution,
  SyncState,
} from './types'

type Scoped<T> = T & { accountId: string }
type ScopedKey = [string, string]
type ExclusionKey = [string, string, Exclusion['kind'], string]
type SubstitutionKey = [string, string, string, string]
type ManagedPlaylistPatch = Partial<
  Pick<
    ManagedPlaylist,
    'alternativesEnabled' | 'sourceName' | 'destinationName'
  >
>

const ACTIVITY_RETENTION = 250
const inProcessLocks = new Map<string, Promise<unknown>>()

export class ToolboxDatabase extends Dexie {
  managedPlaylists!: Table<Scoped<ManagedPlaylist>, ScopedKey>
  exclusions!: Table<Scoped<Exclusion>, ExclusionKey>
  substitutions!: Table<Scoped<Substitution>, SubstitutionKey>
  syncState!: Table<Scoped<SyncState>, ScopedKey>
  operations!: Table<Scoped<Operation>, ScopedKey>
  activity!: Table<Scoped<Activity>, number>

  constructor(name = 'spotify-toolbox') {
    super(name)
    this.version(1).stores({
      managedPlaylists: '[accountId+id], accountId',
      exclusions:
        '[accountId+relationshipId+kind+trackId], [accountId+relationshipId], accountId',
      substitutions:
        '[accountId+relationshipId+originalId+candidateId], [accountId+relationshipId], accountId',
      syncState: '[accountId+relationshipId], accountId',
      operations: '[accountId+destinationId], accountId',
      activity: '++id, [accountId+createdAt], accountId',
    })
  }
}

function unscoped<T>(entry: Scoped<T>): T {
  const data: T & { accountId?: string } = { ...entry }
  delete data.accountId
  return data
}

function sanitizeMessage(message: string): string {
  return message
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>]+/gi, '[redacted]')
    .replace(
      /((?:["']?\b(?:access[_-]?token|refresh[_-]?token|authorization|client[_-]?secret|code[_-]?verifier|code)\b["']?)\s*[:=]\s*)(?:["'][^"']*["']|[^\s,;&}]+)/gi,
      '$1[redacted]',
    )
    .replace(/\s+/g, ' ')
    .slice(0, 500)
}

export class AccountStorage {
  constructor(
    readonly accountId: string,
    private readonly db: ToolboxDatabase,
  ) {
    if (accountId.trim() === '')
      throw new Error('A Spotify account is required for local storage.')
  }

  private scoped<T>(entry: T): Scoped<T> {
    return { ...entry, accountId: this.accountId }
  }

  private key(id: string): ScopedKey {
    return [this.accountId, id]
  }

  private accountTables() {
    return [
      this.db.managedPlaylists,
      this.db.exclusions,
      this.db.substitutions,
      this.db.syncState,
      this.db.operations,
      this.db.activity,
    ]
  }

  // Source/destination assignments, imports, syncs, and restores all share the account lock.
  // Serializing the account protects newly created source/destination relationships across tabs.
  private async withAccountLock<T>(task: () => Promise<T>): Promise<T> {
    const name = JSON.stringify([
      'spotify-toolbox',
      this.db.name,
      this.accountId,
    ])
    const locks = globalThis.navigator?.locks
    if (locks) return locks.request(name, () => task())
    const preceding = inProcessLocks.get(name) ?? Promise.resolve()
    const running = preceding.then(task, task)
    inProcessLocks.set(name, running)
    try {
      return await running
    } finally {
      if (inProcessLocks.get(name) === running) inProcessLocks.delete(name)
    }
  }

  withDestinationLock<T>(
    destinationId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    if (!destinationId)
      return Promise.reject(
        new Error('A playlist ID is required to start an operation.'),
      )
    return this.withAccountLock(task)
  }

  async getManagedPlaylist(id: string): Promise<ManagedPlaylist | undefined> {
    const entry = await this.db.managedPlaylists.get(this.key(id))
    return entry && unscoped(entry)
  }

  async listManagedPlaylists(): Promise<ManagedPlaylist[]> {
    const entries = await this.db.managedPlaylists
      .where('accountId')
      .equals(this.accountId)
      .toArray()
    return entries.map(unscoped).sort((a, b) => b.createdAt - a.createdAt)
  }

  async putManagedPlaylist(entry: ManagedPlaylist): Promise<void> {
    await this.db.transaction('rw', this.db.managedPlaylists, async () => {
      const previous = await this.getManagedPlaylist(entry.id)
      if (previous && previous.sourceId !== entry.sourceId) {
        throw new Error(
          'The destination already has a different managed source.',
        )
      }
      const other = (await this.listManagedPlaylists()).filter(
        (item) => item.id !== entry.id,
      )
      validateRelationships([...other, entry])
      await this.db.managedPlaylists.put(this.scoped(entry))
    })
  }

  async updateManagedPlaylist(
    id: string,
    patch: ManagedPlaylistPatch,
  ): Promise<void> {
    await this.db.transaction('rw', this.db.managedPlaylists, async () => {
      const entry = await this.requireRelationship(id)
      const alternativesEnabled =
        patch.alternativesEnabled ?? entry.alternativesEnabled
      await this.db.managedPlaylists.update(this.key(id), {
        sourceName: patch.sourceName ?? entry.sourceName,
        destinationName: patch.destinationName ?? entry.destinationName,
        alternativesEnabled,
        rulesVersion:
          entry.rulesVersion +
          Number(alternativesEnabled !== entry.alternativesEnabled),
      })
    })
  }

  async deleteManagedPlaylist(id: string): Promise<void> {
    await this.db.transaction('rw', this.accountTables(), async () => {
      if (await this.getOperation(id))
        throw new Error(
          'Recover the pending playlist operation before removing management.',
        )
      await this.db.managedPlaylists.delete(this.key(id))
      await this.db.exclusions
        .where('[accountId+relationshipId]')
        .equals(this.key(id))
        .delete()
      await this.db.substitutions
        .where('[accountId+relationshipId]')
        .equals(this.key(id))
        .delete()
      await this.db.syncState.delete(this.key(id))
    })
  }

  private async requireRelationship(id: string): Promise<ManagedPlaylist> {
    const relationship = await this.getManagedPlaylist(id)
    if (!relationship) throw new Error('The managed playlist no longer exists.')
    return relationship
  }

  private async bumpRules(id: string): Promise<void> {
    const relationship = await this.requireRelationship(id)
    await this.db.managedPlaylists.update(this.key(id), {
      rulesVersion: relationship.rulesVersion + 1,
    })
  }

  async listExclusions(relationshipId: string): Promise<Exclusion[]> {
    const items = await this.db.exclusions
      .where('[accountId+relationshipId]')
      .equals(this.key(relationshipId))
      .toArray()
    return items.map(unscoped)
  }

  async putExclusions(entries: Exclusion[], bumpRules = false): Promise<void> {
    if (entries.some(({ trackId }) => trackId === LIKED_SONGS_ID)) {
      throw new Error('Choose a Spotify track for the exclusion.')
    }
    await this.db.transaction(
      'rw',
      this.db.exclusions,
      this.db.managedPlaylists,
      async () => {
        const ids = new Set(entries.map((entry) => entry.relationshipId))
        for (const id of ids) {
          if (bumpRules) await this.bumpRules(id)
          else await this.requireRelationship(id)
        }
        await this.db.exclusions.bulkPut(
          entries.map((entry) => this.scoped(entry)),
        )
      },
    )
  }

  async deleteExclusion(
    relationshipId: string,
    kind: Exclusion['kind'],
    trackId: string,
    bumpRules = false,
  ): Promise<void> {
    await this.db.transaction(
      'rw',
      this.db.exclusions,
      this.db.managedPlaylists,
      async () => {
        if (bumpRules) await this.bumpRules(relationshipId)
        await this.db.exclusions.delete([
          ...this.key(relationshipId),
          kind,
          trackId,
        ])
      },
    )
  }

  async listSubstitutions(relationshipId: string): Promise<Substitution[]> {
    const items = await this.db.substitutions
      .where('[accountId+relationshipId]')
      .equals(this.key(relationshipId))
      .toArray()
    return items.map(unscoped)
  }

  async putSubstitution(entry: Substitution, bumpRules = false): Promise<void> {
    if ([entry.originalId, entry.candidateId].includes(LIKED_SONGS_ID)) {
      throw new Error('Choose Spotify tracks for the substitution.')
    }
    await this.db.transaction(
      'rw',
      this.db.substitutions,
      this.db.managedPlaylists,
      async () => {
        if (bumpRules) await this.bumpRules(entry.relationshipId)
        else await this.requireRelationship(entry.relationshipId)
        await this.db.substitutions.put(this.scoped(entry))
      },
    )
  }

  async deleteSubstitution(
    relationshipId: string,
    originalId: string,
    candidateId: string,
    bumpRules = false,
  ): Promise<void> {
    await this.db.transaction(
      'rw',
      this.db.substitutions,
      this.db.managedPlaylists,
      async () => {
        if (bumpRules) await this.bumpRules(relationshipId)
        await this.db.substitutions.delete([
          ...this.key(relationshipId),
          originalId,
          candidateId,
        ])
      },
    )
  }

  async getSyncState(relationshipId: string): Promise<SyncState | undefined> {
    const entry = await this.db.syncState.get(this.key(relationshipId))
    return entry && unscoped(entry)
  }

  async commitSyncState(
    state: SyncState,
    destinationId: string,
  ): Promise<void> {
    await this.db.transaction(
      'rw',
      this.db.syncState,
      this.db.operations,
      this.db.managedPlaylists,
      async () => {
        const relationship = await this.requireRelationship(
          state.relationshipId,
        )
        if (
          destinationId !== relationship.destinationId ||
          state.rulesVersion !== relationship.rulesVersion
        ) {
          throw new Error(
            'The managed playlist changed during refresh. Review the playlist before refreshing again.',
          )
        }
        const operation = await this.getOperation(destinationId)
        if (operation && operation.kind !== 'sync')
          throw new Error('An import is still pending for this playlist.')
        await this.db.syncState.put(this.scoped(state))
        await this.db.operations.delete(this.key(destinationId))
      },
    )
  }

  async pendingDestinationIds(): Promise<string[]> {
    const keys = await this.db.operations
      .where('accountId')
      .equals(this.accountId)
      .primaryKeys()
    return keys.map(([, destinationId]) => destinationId)
  }

  async getOperation(destinationId: string): Promise<Operation | undefined> {
    const entry = await this.db.operations.get(this.key(destinationId))
    return entry && unscoped(entry)
  }

  async putOperation(operation: Operation): Promise<void> {
    if (operation.destinationId === LIKED_SONGS_ID) {
      throw new Error('Liked Songs can only be used as a source.')
    }
    await this.db.transaction('rw', this.db.operations, async () => {
      const previous = await this.getOperation(operation.destinationId)
      if (previous && previous.kind !== operation.kind) {
        throw new Error(
          'A different playlist operation is waiting for recovery.',
        )
      }
      await this.db.operations.put(
        this.scoped({
          ...operation,
          createdAt: operation.createdAt ?? Date.now(),
        }),
      )
    })
  }

  async clearOperation(destinationId: string): Promise<void> {
    await this.db.operations.delete(this.key(destinationId))
  }

  async addActivity(entry: ActivityInput): Promise<void> {
    const { kind, status, destinationId, relationshipId, counts, message } =
      entry
    const safeCounts =
      counts &&
      Object.fromEntries(
        Object.entries(counts).filter(
          ([name, value]) =>
            /^[a-z][a-zA-Z]{0,31}$/.test(name) &&
            Number.isSafeInteger(value) &&
            value >= 0,
        ),
      )
    const activity = {
      kind,
      status,
      destinationId,
      relationshipId,
      counts: safeCounts,
      message: message === undefined ? undefined : sanitizeMessage(message),
      createdAt: Date.now(),
    }
    await this.db.transaction('rw', this.db.activity, async () => {
      await this.db.activity.add(this.scoped(activity) as Scoped<Activity>)
      const expired = await this.activityNewestFirst()
        .offset(ACTIVITY_RETENTION)
        .primaryKeys()
      await this.db.activity.bulkDelete(expired)
    })
  }

  private activityNewestFirst() {
    return this.db.activity
      .where('[accountId+createdAt]')
      .between(
        [this.accountId, Dexie.minKey],
        [this.accountId, Dexie.maxKey],
        true,
        true,
      )
      .reverse()
  }

  async listActivity(limit = 100): Promise<Activity[]> {
    const entries = await this.activityNewestFirst().limit(limit).toArray()
    return entries.map(unscoped)
  }

  async clearActivity(): Promise<void> {
    await this.db.activity.where('accountId').equals(this.accountId).delete()
  }

  exportBackup(): Promise<Backup> {
    return this.db.transaction('r', this.accountTables(), async () => {
      const [relationships, exclusions, substitutions, syncStates] =
        await Promise.all([
          this.listManagedPlaylists(),
          this.db.exclusions
            .where('accountId')
            .equals(this.accountId)
            .toArray(),
          this.db.substitutions
            .where('accountId')
            .equals(this.accountId)
            .toArray(),
          this.db.syncState.where('accountId').equals(this.accountId).toArray(),
        ])
      const data: Backup = {
        version: 1,
        accountId: this.accountId,
        exportedAt: Date.now(),
        relationships,
        exclusions: exclusions.map(unscoped),
        substitutions: substitutions.map(unscoped),
        syncStates: syncStates.map(unscoped),
      }
      return validateBackup(data, this.accountId)
    })
  }

  async restoreBackup(
    input: unknown,
    mode: 'merge' | 'replace',
    verifyOwnership: (playlistId: string) => Promise<boolean>,
  ): Promise<void> {
    const backup = validateBackup(input, this.accountId)
    if (mode !== 'merge' && mode !== 'replace')
      throw new Error('Choose a valid backup restore mode.')
    await this.withAccountLock(async () => {
      if (
        await this.db.operations
          .where('accountId')
          .equals(this.accountId)
          .count()
      ) {
        throw new Error(
          'Recover pending playlist operations before restoring a backup.',
        )
      }
      const playlistIds = new Set(
        backup.relationships.flatMap((entry) => [
          entry.sourceId,
          entry.destinationId,
        ]),
      )
      for (const id of playlistIds) {
        if (id === LIKED_SONGS_ID) continue
        if (!(await verifyOwnership(id)))
          throw new Error(
            'A playlist in the backup could not be verified as owned.',
          )
      }
      await this.db.transaction('rw', this.accountTables(), async () => {
        if (
          await this.db.operations
            .where('accountId')
            .equals(this.accountId)
            .count()
        ) {
          throw new Error(
            'Recover pending playlist operations before restoring a backup.',
          )
        }
        const existing =
          mode === 'merge' ? await this.listManagedPlaylists() : []
        const existingById = new Map(existing.map((entry) => [entry.id, entry]))
        for (const incoming of backup.relationships) {
          const local = existingById.get(incoming.id)
          if (local && local.sourceId !== incoming.sourceId) {
            throw new Error(
              'The backup conflicts with a locally managed playlist destination.',
            )
          }
        }
        const added = backup.relationships.filter(
          (entry) => !existingById.has(entry.id),
        )
        validateRelationships([...existing, ...added])
        if (mode === 'replace') await this.clearConfiguration()
        await this.db.managedPlaylists.bulkPut(
          added.map((entry) => this.scoped(entry)),
        )
        for (const entry of backup.exclusions) {
          const local = await this.db.exclusions.get([
            ...this.key(entry.relationshipId),
            entry.kind,
            entry.trackId,
          ])
          if (!local) await this.db.exclusions.put(this.scoped(entry))
        }
        for (const entry of backup.substitutions) {
          const local = await this.db.substitutions.get([
            ...this.key(entry.relationshipId),
            entry.originalId,
            entry.candidateId,
          ])
          if (!local) await this.db.substitutions.put(this.scoped(entry))
        }
        const backupStates = new Map(
          backup.syncStates.map((state) => [state.relationshipId, state]),
        )
        for (const entry of backup.relationships) {
          const state =
            (await this.getSyncState(entry.id)) ?? backupStates.get(entry.id)
          if (state)
            await this.db.syncState.put(this.scoped({ ...state, stale: true }))
        }
      })
    })
  }

  private async clearConfiguration(): Promise<void> {
    await this.db.managedPlaylists
      .where('accountId')
      .equals(this.accountId)
      .delete()
    await this.db.exclusions.where('accountId').equals(this.accountId).delete()
    await this.db.substitutions
      .where('accountId')
      .equals(this.accountId)
      .delete()
    await this.db.syncState.where('accountId').equals(this.accountId).delete()
  }

  reset(): Promise<void> {
    return this.withAccountLock(() =>
      this.db.transaction('rw', this.accountTables(), async () => {
        if (
          await this.db.operations
            .where('accountId')
            .equals(this.accountId)
            .count()
        ) {
          throw new Error(
            'Recover pending playlist operations before clearing local account data.',
          )
        }
        await this.clearConfiguration()
        await this.clearActivity()
      }),
    )
  }
}

let database: ToolboxDatabase | undefined

export function accountStorage(accountId: string): AccountStorage {
  database ??= new ToolboxDatabase()
  return new AccountStorage(accountId, database)
}

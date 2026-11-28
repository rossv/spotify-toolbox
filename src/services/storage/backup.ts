import { LIKED_SONGS_ID } from '../spotify'
import type {
  Exclusion,
  ManagedPlaylist,
  Substitution,
  SyncState,
} from './types'

const spotifyIdPattern = /^[a-zA-Z0-9]+$/

export interface Backup {
  version: 1
  accountId: string
  exportedAt: number
  relationships: ManagedPlaylist[]
  exclusions: Exclusion[]
  substitutions: Substitution[]
  syncStates: SyncState[]
}

type DataObject = Record<string, unknown>

function record(value: unknown): DataObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Backup contains an invalid record.')
  }
  return value as DataObject
}

function string(value: unknown, allowEmpty = false): string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.length === 0) ||
    value.length > 2048
  ) {
    throw new Error('Backup contains invalid text.')
  }
  return value
}

function identifier(value: unknown): string {
  const id = string(value)
  if (!spotifyIdPattern.test(id))
    throw new Error('Backup contains an invalid Spotify ID.')
  return id
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Backup contains an invalid number.')
  }
  return value
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean')
    throw new Error('Backup contains an invalid flag.')
  return value
}

function list<T>(value: unknown, parse: (value: unknown) => T): T[] {
  if (!Array.isArray(value))
    throw new Error('Backup is missing a required list.')
  return value.map(parse)
}

function relationship(value: unknown): ManagedPlaylist {
  const entry = record(value)
  const destinationId = identifier(entry.destinationId)
  if (identifier(entry.id) !== destinationId)
    throw new Error('Backup contains an invalid relationship ID.')
  return {
    id: destinationId,
    sourceId:
      entry.sourceId === LIKED_SONGS_ID
        ? LIKED_SONGS_ID
        : identifier(entry.sourceId),
    destinationId,
    sourceName: string(entry.sourceName, true),
    destinationName: string(entry.destinationName, true),
    alternativesEnabled: boolean(entry.alternativesEnabled),
    rulesVersion: integer(entry.rulesVersion),
    createdAt: integer(entry.createdAt),
  }
}

function exclusion(value: unknown): Exclusion {
  const entry = record(value)
  const { kind, provenance } = entry
  if (
    (kind !== 'original' && kind !== 'candidate') ||
    (provenance !== 'manual' && provenance !== 'inferred')
  ) {
    throw new Error('Backup contains an invalid exclusion.')
  }
  return {
    relationshipId: identifier(entry.relationshipId),
    trackId: identifier(entry.trackId),
    kind,
    provenance,
    createdAt: integer(entry.createdAt),
  }
}

function substitution(value: unknown): Substitution {
  const entry = record(value)
  const { decision } = entry
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new Error('Backup contains an invalid substitution.')
  }
  return {
    relationshipId: identifier(entry.relationshipId),
    originalId: identifier(entry.originalId),
    candidateId: identifier(entry.candidateId),
    decision,
    createdAt: integer(entry.createdAt),
  }
}

function syncState(value: unknown): SyncState {
  const entry = record(value)
  return {
    relationshipId: identifier(entry.relationshipId),
    sourceSnapshot: string(entry.sourceSnapshot),
    destinationSnapshot: string(entry.destinationSnapshot),
    rulesVersion: integer(entry.rulesVersion),
    stale: boolean(entry.stale),
    mappings: list(entry.mappings, (value) => {
      const mapping = record(value)
      const uri = string(mapping.uri)
      if (!/^spotify:track:[a-zA-Z0-9]+$/.test(uri))
        throw new Error('Backup contains an invalid track URI.')
      return { originalId: identifier(mapping.originalId), uri }
    }),
  }
}

export function validateRelationships(relationships: ManagedPlaylist[]): void {
  if (
    relationships.some(
      ({ sourceId, destinationId }) =>
        !spotifyIdPattern.test(destinationId) ||
        (sourceId !== LIKED_SONGS_ID && !spotifyIdPattern.test(sourceId)),
    )
  ) {
    throw new Error(
      'A managed relationship must use a valid Spotify source and a real playlist destination.',
    )
  }
  const destinations = new Set(
    relationships.map((entry) => entry.destinationId),
  )
  if (destinations.size !== relationships.length) {
    throw new Error('More than one relationship uses the same destination.')
  }
  if (
    relationships.some(
      (entry) =>
        entry.id !== entry.destinationId || destinations.has(entry.sourceId),
    )
  ) {
    throw new Error('A managed destination cannot also be a source.')
  }
}

function validateChildren<T extends { relationshipId: string }>(
  relationships: Set<string>,
  entries: T[],
  key: (entry: T) => string[],
): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    const composite = JSON.stringify([entry.relationshipId, ...key(entry)])
    if (!relationships.has(entry.relationshipId) || seen.has(composite)) {
      throw new Error(
        'Backup contains a duplicate or unlinked configuration record.',
      )
    }
    seen.add(composite)
  }
}

export function validateBackup(value: unknown, accountId: string): Backup {
  const data = record(value)
  if (data.version !== 1) throw new Error('This backup version is unsupported.')
  if (data.accountId !== accountId)
    throw new Error('This backup belongs to a different Spotify account.')
  const backup: Backup = {
    version: 1,
    accountId,
    exportedAt: integer(data.exportedAt),
    relationships: list(data.relationships, relationship),
    exclusions: list(data.exclusions, exclusion),
    substitutions: list(data.substitutions, substitution),
    syncStates: list(data.syncStates, syncState),
  }
  validateRelationships(backup.relationships)
  const ids = new Set(backup.relationships.map((entry) => entry.id))
  validateChildren(ids, backup.exclusions, (entry) => [
    entry.kind,
    entry.trackId,
  ])
  validateChildren(ids, backup.substitutions, (entry) => [
    entry.originalId,
    entry.candidateId,
  ])
  validateChildren(ids, backup.syncStates, () => [])
  return backup
}

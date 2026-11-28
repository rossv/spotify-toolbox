export interface ManagedPlaylist {
  id: string
  sourceId: string
  destinationId: string
  sourceName: string
  destinationName: string
  alternativesEnabled: boolean
  rulesVersion: number
  createdAt: number
}

export interface Exclusion {
  relationshipId: string
  trackId: string
  kind: 'original' | 'candidate'
  provenance: 'manual' | 'inferred'
  createdAt: number
}

export interface Substitution {
  relationshipId: string
  originalId: string
  candidateId: string
  decision: 'approved' | 'rejected'
  createdAt: number
}

export interface SyncState {
  relationshipId: string
  sourceSnapshot: string
  destinationSnapshot: string
  rulesVersion: number
  mappings: { originalId: string; uri: string }[]
  stale: boolean
}

export interface Operation {
  destinationId: string
  kind: 'import' | 'sync'
  before: string[]
  after: string[]
  desired?: string[]
  relationshipId?: string
  createdAt?: number
}

export interface ActivityInput {
  kind: 'import' | 'sync'
  status:
    'success' | 'no-change' | 'partial' | 'failed' | 'cancelled' | 'review'
  destinationId?: string
  relationshipId?: string
  counts?: Readonly<Record<string, number>>
  message?: string
}

export interface Activity extends ActivityInput {
  id: number
  createdAt: number
}

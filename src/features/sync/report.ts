export const syncStageLabels = {
  guarding: 'Checking account and relationship',
  'reading-source': 'Reading source',
  'reading-destination': 'Reading destination',
  planning: 'Planning track changes',
  preflight: 'Checking source and destination before writing',
  writing: 'Writing destination batch',
  reconciling: 'Checking an uncertain write',
  'verifying-batch': 'Verifying the previous destination batch',
  'verifying-destination': 'Verifying destination order',
  'verifying-source': 'Checking for source changes after writing',
  saving: 'Saving verified sync state',
  complete: 'Refresh complete',
} as const

export const syncDispositionLabels = {
  unprocessed: 'Awaiting a decision',
  included: 'Included',
  'excluded-original': 'Excluded by playlist rules',
  'excluded-explicit': 'Explicit track excluded',
  'excluded-inferred': 'Excluded after removal from destination',
  'skipped-non-track': 'Skipped unsupported playlist item',
  'skipped-unavailable': 'Skipped unavailable track',
  'skipped-missing-explicit': 'Skipped missing explicit metadata',
  substituted: 'Clean alternative selected',
  'no-clean-alternative': 'No eligible clean alternative',
  'alternative-review': 'Clean alternative needs review',
} as const

export type SyncStage = keyof typeof syncStageLabels
export type SyncDisposition = keyof typeof syncDispositionLabels

export interface SyncReportRow {
  position: number
  disposition: SyncDisposition
  name?: string
  artist?: string
  trackId?: string
  outputId?: string
}

export interface SyncReportCause {
  message: string
  status?: number
  reason?: 'RATE_LIMITED' | 'QUOTA_EXCEEDED'
  retryAfterSeconds?: number
}

export interface SyncRunReport {
  stage: SyncStage
  sourceTotal?: number
  expectedCount?: number
  destination?: {
    count: number
    freshness: 'initial' | 'reconciliation' | 'final'
    verified: boolean
    mayBeStale?: boolean
  }
  batches: {
    total?: number
    attempted: number
    acknowledged: number
    reconciled: number
    rateLimitResponses?: number
    current?: number
  }
  rows: SyncReportRow[]
  issue?: SyncReportCause & { reconciliation?: SyncReportCause }
}

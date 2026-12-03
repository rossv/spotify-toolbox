import { describe, expect, it } from 'vitest'
import { formatRunSummary } from './Diagnostics'
import type { SyncRunReport } from './report'

describe('formatRunSummary', () => {
  it('includes operational details without including track data', () => {
    const report: SyncRunReport = {
      stage: 'writing',
      sourceTotal: 100,
      expectedCount: 90,
      destination: {
        count: 42,
        freshness: 'reconciliation',
        verified: false,
        mayBeStale: true,
      },
      batches: {
        current: 2,
        attempted: 2,
        acknowledged: 1,
        reconciled: 0,
        total: 3,
      },
      issue: {
        message:
          'Spotify is rate limiting requests. Try again after the limit resets.',
        status: 429,
        retryAfterSeconds: 60,
        reconciliation: { message: 'The follow-up check was cancelled.' },
      },
      rows: [
        {
          position: 1,
          disposition: 'included',
          name: 'private song',
          artist: 'private artist',
          trackId: 'private-track-id',
        },
      ],
    }
    const summary = formatRunSummary(report, 'partial')
    expect(summary).toContain('Status: partial')
    expect(summary).toContain('HTTP 429')
    expect(summary).toContain('Retry-After: 60 seconds')
    expect(summary).toContain(
      'Follow-up check: The follow-up check was cancelled.',
    )
    expect(summary).toContain('42 (reconciliation, not verified, may be stale)')
    expect(summary).not.toContain('private song')
    expect(summary).not.toContain('private artist')
    expect(summary).not.toContain('private-track-id')
  })
})

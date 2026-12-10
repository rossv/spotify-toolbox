import { useMemo, useState } from 'react'
import Papa from 'papaparse'
import type { SyncRunReport, SyncReportRow, SyncReportCause } from './report'
import type { ReviewReason, SyncResult } from './index'
import { BUILD_ID } from '../../lib/buildInfo'
import { syncStageLabels, syncDispositionLabels } from './report'
import type { SyncInspection } from './inspection'

const pageSize = 100

function downloadCsv(
  filename: string,
  fields: string[],
  rows: Record<string, string | number>[],
) {
  const csv = Papa.unparse(
    {
      fields,
      data: rows.map((row) => fields.map((field) => row[field] ?? '')),
    },
    { escapeFormulae: true },
  )
  const url = URL.createObjectURL(
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function trackLink(id?: string) {
  return id && /^[A-Za-z0-9]{22}$/.test(id)
    ? `https://open.spotify.com/track/${id}`
    : undefined
}

function downloadRows(rows: SyncReportRow[]) {
  downloadCsv(
    'sync-track-decisions.csv',
    [
      'position',
      'decision',
      'track',
      'artist',
      'sourceTrackId',
      'outputTrackId',
    ],
    rows.map((row) => ({
      position: row.position,
      decision: syncDispositionLabels[row.disposition],
      track: row.name ?? '',
      artist: row.artist ?? '',
      sourceTrackId: row.trackId ?? '',
      outputTrackId: row.outputId ?? '',
    })),
  )
}

function summarizeCause(label: string, cause: SyncReportCause): string {
  const details = [cause.message]
  if (cause.status !== undefined) details.push(`HTTP ${cause.status}`)
  if (cause.reason) details.push(cause.reason.replaceAll('_', ' '))
  if (cause.retryAfterSeconds !== undefined)
    details.push(`Retry-After: ${cause.retryAfterSeconds} seconds`)
  return `${label}: ${details.join(' · ')}`
}

export function formatRunSummary(
  report: SyncRunReport,
  status: SyncResult['status'],
  reviewReason?: ReviewReason,
): string {
  const observed = report.destination
    ? `${report.destination.count} (${report.destination.freshness}, ${report.destination.verified ? 'verified' : 'not verified'}${report.destination.mayBeStale ? ', may be stale' : ''})`
    : 'unknown'
  const lines = [
    `Playlist Toolbox build: ${BUILD_ID}`,
    `Status: ${status}`,
    `Stage: ${syncStageLabels[report.stage]}`,
    `Source items: ${report.sourceTotal ?? 'unknown'}`,
    `Planned output: ${report.expectedCount ?? 'unknown'}`,
    `Destination observed: ${observed}`,
    `Batches: ${report.batches.attempted} attempted, ${report.batches.acknowledged} acknowledged, ${report.batches.reconciled} reconciled, ${report.batches.total ?? 'unknown'} planned`,
  ]
  if (reviewReason) lines.push(`Review reason: ${reviewReason}`)
  if (report.batches.current !== undefined)
    lines.push(`Current batch: ${report.batches.current}`)
  if (report.batches.rateLimitResponses !== undefined)
    lines.push(
      `Write rate-limit responses: ${report.batches.rateLimitResponses}`,
    )
  if (report.issue) {
    lines.push(summarizeCause('Error', report.issue))
    if (report.issue.reconciliation)
      lines.push(summarizeCause('Follow-up check', report.issue.reconciliation))
  }
  return lines.join('\n')
}

export function RunDiagnostics({
  report,
  status,
  reviewReason,
}: {
  report: SyncRunReport
  status: SyncResult['status']
  reviewReason?: ReviewReason
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'blocked'>(
    'idle',
  )
  const summary = formatRunSummary(report, status, reviewReason)
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(0)
  const options = useMemo(
    () => [...new Set(report.rows.map((row) => row.disposition))],
    [report.rows],
  )
  const counts = useMemo(
    () =>
      report.rows.reduce<Record<string, number>>((acc, row) => {
        acc[row.disposition] = (acc[row.disposition] ?? 0) + 1
        return acc
      }, {}),
    [report.rows],
  )
  const rows = useMemo(
    () =>
      filter === 'all'
        ? report.rows
        : report.rows.filter((row) => row.disposition === filter),
    [report.rows, filter],
  )
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const currentPage = Math.min(page, pages - 1)
  return (
    <section className="stack" aria-label="Sync run diagnostics">
      <h3>Run details</h3>
      <div>
        <button
          className="button button--secondary"
          onClick={() =>
            void (async () => {
              try {
                await navigator.clipboard.writeText(summary)
                setCopyState('copied')
              } catch {
                setCopyState('blocked')
              }
            })()
          }
        >
          Copy run summary
        </button>
      </div>
      {copyState === 'copied' && <p role="status">Run summary copied.</p>}
      {copyState === 'blocked' && (
        <div className="stack">
          <p role="status">
            Clipboard access was blocked. Select and copy the summary below.
          </p>
          <label className="form-field">
            Run summary
            <textarea
              readOnly
              value={summary}
              rows={10}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </div>
      )}
      <p>
        Stage: <strong>{syncStageLabels[report.stage]}</strong>
      </p>
      {report.issue && (
        <div className="status" role="alert">
          <p>
            {report.issue.message}
            {report.issue.reason &&
              ` · ${report.issue.reason.replaceAll('_', ' ')}`}
            {report.issue.retryAfterSeconds !== undefined &&
              ` · retry after ${report.issue.retryAfterSeconds} seconds`}
            {report.issue.status !== undefined &&
              ` (HTTP ${report.issue.status})`}
          </p>
          {report.issue.reconciliation && (
            <p>
              Follow-up check: {report.issue.reconciliation.message}
              {report.issue.reconciliation.reason &&
                ` · ${report.issue.reconciliation.reason.replaceAll('_', ' ')}`}
              {report.issue.reconciliation.retryAfterSeconds !== undefined &&
                ` · retry after ${report.issue.reconciliation.retryAfterSeconds} seconds`}
              {report.issue.reconciliation.status !== undefined &&
                ` (HTTP ${report.issue.reconciliation.status})`}
            </p>
          )}
        </div>
      )}
      <p>
        Source items: {report.sourceTotal ?? 'Unknown'} · Planned output:{' '}
        {report.expectedCount ?? 'Unknown'} · Destination observed:{' '}
        {report.destination
          ? `${report.destination.count} (${report.destination.freshness}, ${report.destination.verified ? 'verified' : 'not verified'}${report.destination.mayBeStale ? ', may be stale after a later write' : ''})`
          : 'Unknown'}
      </p>
      <p>
        Batches: {report.batches.acknowledged} acknowledged of{' '}
        {report.batches.total ?? 'unknown'} planned · {report.batches.attempted}{' '}
        attempted · {report.batches.reconciled} confirmed by follow-up read
        {report.batches.current !== undefined &&
          ` · current ${report.batches.current}`}
      </p>
      <p className="muted">
        {report.batches.rateLimitResponses ? (
          <>
            Spotify returned HTTP 429 on{' '}
            {report.batches.rateLimitResponses.toLocaleString()} write{' '}
            {report.batches.rateLimitResponses === 1 ? 'request' : 'requests'}
            .{' '}
          </>
        ) : null}
        Track decisions describe the plan for each source occurrence; they do
        not by themselves confirm a Spotify write.
      </p>
      <div>
        <button
          className="button button--secondary"
          onClick={() => downloadRows(report.rows)}
          disabled={!report.rows.length}
        >
          Download track decisions CSV
        </button>
      </div>
      {report.rows.length > 0 && (
        <details>
          <summary>Track decisions ({report.rows.length} occurrences)</summary>
          <label className="form-field">
            Filter track decisions
            <select
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value)
                setPage(0)
              }}
            >
              <option value="all">All decisions</option>
              {options.map((value) => (
                <option key={value} value={value}>
                  {syncDispositionLabels[value]} ({counts[value]})
                </option>
              ))}
            </select>
          </label>
          <p>
            Showing {rows.length ? currentPage * pageSize + 1 : 0}–
            {Math.min((currentPage + 1) * pageSize, rows.length)} of{' '}
            {rows.length} occurrences
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Position</th>
                  <th scope="col">Track</th>
                  <th scope="col">Artist</th>
                  <th scope="col">Decision</th>
                  <th scope="col">Output ID</th>
                </tr>
              </thead>
              <tbody>
                {rows
                  .slice(currentPage * pageSize, (currentPage + 1) * pageSize)
                  .map((row, index) => (
                    <tr key={`${row.position}:${index}`}>
                      <td>{row.position}</td>
                      <td>
                        {trackLink(row.trackId) ? (
                          <a
                            href={trackLink(row.trackId)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {row.name ?? row.trackId}
                          </a>
                        ) : (
                          (row.name ?? row.trackId ?? 'Unavailable')
                        )}
                      </td>
                      <td>{row.artist ?? 'Unknown'}</td>
                      <td>{syncDispositionLabels[row.disposition]}</td>
                      <td>
                        {trackLink(row.outputId) ? (
                          <a
                            href={trackLink(row.outputId)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {row.outputId}
                          </a>
                        ) : (
                          (row.outputId ?? '—')
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <div>
            <button
              className="button button--secondary"
              disabled={currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              Previous
            </button>{' '}
            <span>
              Page {currentPage + 1} of {pages}
            </span>{' '}
            <button
              className="button button--secondary"
              disabled={currentPage + 1 >= pages}
              onClick={() => setPage(currentPage + 1)}
            >
              Next
            </button>
          </div>
        </details>
      )}
    </section>
  )
}

function Occurrences({
  label,
  entries,
}: {
  label: string
  entries: { uri: string; count: number }[]
}) {
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(entries.length / pageSize))
  const current = Math.min(page, pages - 1)
  return (
    <div>
      <h4>
        {label}: {entries.reduce((sum, entry) => sum + entry.count, 0)}{' '}
        occurrence(s)
      </h4>
      {entries.length > 0 && (
        <>
          <ul>
            {entries
              .slice(current * pageSize, (current + 1) * pageSize)
              .map((entry) => (
                <li key={entry.uri}>
                  {entry.uri.startsWith('spotify:track:') ? (
                    <a
                      href={`https://open.spotify.com/track/${encodeURIComponent(entry.uri.slice('spotify:track:'.length))}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {entry.uri}
                    </a>
                  ) : (
                    <code>{entry.uri}</code>
                  )}{' '}
                  × {entry.count}
                </li>
              ))}
          </ul>
          {pages > 1 && (
            <div>
              <button
                className="button button--secondary"
                disabled={current === 0}
                onClick={() => setPage(current - 1)}
              >
                Previous
              </button>{' '}
              Page {current + 1} of {pages}{' '}
              <button
                className="button button--secondary"
                disabled={current + 1 >= pages}
                onClick={() => setPage(current + 1)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function downloadInspection(inspection: SyncInspection) {
  const rows: {
    sequence: string
    position: number | ''
    uri: string
    count: number
    trackLink: string
  }[] = []
  const link = (uri: string) =>
    /^spotify:track:[A-Za-z0-9]{22}$/.test(uri)
      ? `https://open.spotify.com/track/${uri.slice('spotify:track:'.length)}`
      : ''
  const add = (sequence: string, uris?: string[]) =>
    uris?.forEach((uri, index) =>
      rows.push({
        sequence,
        position: index + 1,
        uri,
        count: 1,
        trackLink: link(uri),
      }),
    )
  for (const entry of inspection.live?.comparison?.missing ?? [])
    rows.push({
      sequence: 'Missing from live destination',
      position: '',
      uri: entry.uri,
      count: entry.count,
      trackLink: link(entry.uri),
    })
  for (const entry of inspection.live?.comparison?.unexpected ?? [])
    rows.push({
      sequence: 'Unexpected in live destination',
      position: '',
      uri: entry.uri,
      count: entry.count,
      trackLink: link(entry.uri),
    })
  add('Before pending batch', inspection.pending?.before)
  add('After pending batch', inspection.pending?.after)
  add('Planned destination', inspection.pending?.desired)
  add('Last verified destination', inspection.lastVerified?.uris)
  add('Live destination', inspection.live?.uris)
  downloadCsv(
    'sync-destination-inspection.csv',
    ['sequence', 'position', 'uri', 'count', 'trackLink'],
    rows,
  )
}

export function InspectionDetails({
  inspection,
}: {
  inspection: SyncInspection
}) {
  const { pending, live, readError, activity } = inspection
  const planned = pending?.desired
  const canResume =
    pending?.destinationId === inspection.relationship.destinationId &&
    (pending.relationshipId === undefined ||
      pending.relationshipId === inspection.relationship.id) &&
    planned &&
    live &&
    (live.matchesBefore || live.matchesAfter) &&
    live.uris.length < planned.length &&
    live.uris.every((uri, index) => uri === planned[index])
  return (
    <section className="stack" aria-label="Destination inspection">
      <h3>Destination inspection</h3>
      <p className="muted">
        This check only reads Spotify and the local recovery record; it does not
        change the playlist.
      </p>
      {readError && (
        <p role="alert">Live destination could not be read: {readError}</p>
      )}
      {live ? (
        <p>Live destination: {live.uris.length} items at inspection time.</p>
      ) : (
        <p>Live destination: unknown.</p>
      )}
      <div>
        <button
          className="button button--secondary"
          disabled={!pending && !live && !inspection.lastVerified}
          onClick={() => downloadInspection(inspection)}
        >
          Download inspection CSV
        </button>
      </div>
      {inspection.pendingConflict && (
        <p role="alert">
          A different operation has a pending write record for this destination.
          Resolve it in its own tool.
        </p>
      )}
      {pending ? (
        <div>
          <h4>Pending {pending.kind} operation</h4>
          <p>
            Before batch: {pending.before.length} items
            {live?.matchesBefore !== undefined
              ? ` · ${live.matchesBefore ? 'matches' : 'does not match'} live destination`
              : ''}
            . After batch: {pending.after.length} items
            {live?.matchesAfter !== undefined
              ? ` · ${live.matchesAfter ? 'matches' : 'does not match'} live destination`
              : ''}
            .
          </p>
          <p>
            Full planned destination:{' '}
            {pending.desired
              ? `${pending.desired.length} items`
              : 'unavailable in this recovery record'}
            .
          </p>
          {canResume && (
            <p>
              {live.uris.length} of {planned.length} planned tracks were present
              in order at inspection time. Select <strong>Refresh</strong> on
              this existing copy to recheck the source and destination and
              resume if they still match.
            </p>
          )}
        </div>
      ) : (
        <p>No pending local write record.</p>
      )}
      {live?.comparison ? (
        <>
          <p>
            Compared with{' '}
            {live.comparisonTarget === 'last-verified'
              ? 'the last verified destination'
              : 'the recorded planned destination'}
            :{' '}
            {live.comparison.orderMatches
              ? 'exact order matches'
              : 'order or contents differ'}
            .
          </p>
          <Occurrences
            label="Missing from live destination"
            entries={live.comparison.missing}
          />
          <Occurrences
            label="Unexpected in live destination"
            entries={live.comparison.unexpected}
          />
        </>
      ) : (
        <p>
          A planned-versus-live comparison is unavailable
          {pending && !pending.desired
            ? ' because this older recovery record does not contain the full plan'
            : ''}
          .
        </p>
      )}
      {activity && (
        <p>
          Latest activity: {activity.status}
          {activity.message ? ` — ${activity.message}` : ''}
        </p>
      )}
    </section>
  )
}

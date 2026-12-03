import { Activity as ActivityIcon } from 'lucide-react'
import type { Activity, ManagedPlaylist } from '../../services/storage'
import { Button } from '../../components/ui/button'

const countLabels: Record<string, string> = {
  sourceTotal: 'Source tracks',
  expectedTracks: 'Expected clean tracks',
  observedTracks: 'Last destination read',
  verifiedTracks: 'Verified destination tracks',
  batchesPlanned: 'Batches planned',
  batchesAttempted: 'Batches attempted',
  batchesAcknowledged: 'Batches acknowledged',
  batchesReconciled: 'Batches confirmed by reading back',
  writeRateLimits: 'Write requests with HTTP 429',
  tracks: 'Clean tracks',
  added: 'Added',
  removed: 'Removed',
  excluded: 'Excluded',
  replaced: 'Clean alternatives used',
  skipped: 'Skipped',
  inferred: 'Exclusions detected',
  imported: 'Imported',
  unmatched: 'Unmatched',
  errors: 'Errors',
}

export function ActivityPage({
  items,
  managed,
  connected,
  onConnect,
}: {
  items: Activity[]
  managed: ManagedPlaylist[]
  connected: boolean
  onConnect: () => void
}) {
  const relationships = new Map(managed.map((record) => [record.id, record]))
  return (
    <section className="stack">
      <header className="page-heading">
        <h1>Activity</h1>
        <p>
          Review recent imports and clean playlist refreshes on this device.
        </p>
      </header>
      {items.length ? (
        <ol className="history-list">
          {items.map((item) => {
            const relationship =
              item.kind === 'sync' && item.relationshipId
                ? relationships.get(item.relationshipId)
                : undefined
            return (
              <li className="panel history-entry" key={item.id}>
                <div>
                  <strong>
                    {item.kind === 'sync'
                      ? 'Clean playlist sync'
                      : 'Playlist import'}
                  </strong>
                  <span className="status-label">
                    {item.status.replaceAll('-', ' ')}
                  </span>
                </div>
                <time dateTime={new Date(item.createdAt).toISOString()}>
                  {new Date(item.createdAt).toLocaleString()}
                </time>
                {relationship && (
                  <p className="history-playlist">
                    {relationship.destinationName}
                  </p>
                )}
                {item.message && <p>{item.message}</p>}
                {item.kind === 'sync' &&
                  item.status === 'partial' &&
                  relationship &&
                  !item.counts && (
                    <p>
                      This run has no recorded track counts. Open the managed
                      playlist and select <strong>Inspect destination</strong>{' '}
                      to compare it with the saved recovery record.
                    </p>
                  )}
                {item.counts && Object.keys(item.counts).length > 0 && (
                  <details
                    className="history-counts"
                    open={item.status === 'partial'}
                  >
                    <summary>Run counts</summary>
                    <dl>
                      {Object.entries(item.counts)
                        .filter(
                          ([key]) =>
                            key !== 'tracks' ||
                            item.counts?.expectedTracks === undefined,
                        )
                        .map(([key, value]) => (
                          <div key={key}>
                            <dt>{countLabels[key] ?? key}</dt>
                            <dd>{value.toLocaleString()}</dd>
                          </div>
                        ))}
                    </dl>
                  </details>
                )}
                {relationship && (
                  <a
                    className="button button--secondary"
                    href={'#/sync/' + encodeURIComponent(relationship.id)}
                  >
                    Open managed playlist
                  </a>
                )}
              </li>
            )
          })}
        </ol>
      ) : (
        <div className="panel empty-state">
          <ActivityIcon aria-hidden="true" />
          <h2>No activity yet</h2>
          <p>
            {connected
              ? 'Your first import or refresh will appear here.'
              : 'Connect your account to see its activity on this device.'}
          </p>
          {!connected && <Button onClick={onConnect}>Connect Spotify</Button>}
        </div>
      )}
    </section>
  )
}

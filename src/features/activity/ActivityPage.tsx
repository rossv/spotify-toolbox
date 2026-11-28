import { Activity as ActivityIcon } from 'lucide-react'
import type { Activity } from '../../services/storage'
import { Button } from '../../components/ui/button'

export function ActivityPage({
  items,
  connected,
  onConnect,
}: {
  items: Activity[]
  connected: boolean
  onConnect: () => void
}) {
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
          {items.map((item) => (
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
              {item.message && <p>{item.message}</p>}
              {item.counts && (
                <p>
                  {Object.entries(item.counts)
                    .map(([label, value]) => value + ' ' + label)
                    .join(' · ')}
                </p>
              )}
            </li>
          ))}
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

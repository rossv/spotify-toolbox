import { utilities } from '../../app/utilities'

type DashboardProps = {
  accountName: string | null
  onConnect: () => void
  managed: { id: string; name: string }[]
  onRefresh: (id: string) => void
  refreshing: boolean
}

export function Dashboard({
  accountName,
  onConnect,
  managed,
  onRefresh,
  refreshing,
}: DashboardProps) {
  return (
    <div className="dashboard">
      <div className="dashboard-intro">
        <div>
          <p className="eyebrow">
            <span className="eyebrow-dot" /> PLAYLIST TOOLBOX
          </p>
          <h1>
            Your music,
            <br />
            <em>more you.</em>
          </h1>
          <p className="intro-copy">
            Import a list of tracks or create a clean copy of a playlist and
            refresh it when you choose.
          </p>
          <div className="intro-actions">
            <a className="button button--primary" href="#/importer">
              Import a track list
            </a>
            {!accountName && (
              <button className="text-button" onClick={onConnect}>
                Connect your Spotify
              </button>
            )}
          </div>
        </div>
        <div
          className="hero-art"
          aria-label="Illustration of a record and its sleeve"
        >
          <div className="art-grid" />
          <div className="art-index">
            SIDE A <span>33⅓ RPM</span>
          </div>
          <div className="record">
            <div className="record-label">
              <span>
                THE
                <br />
                LISTENING
                <br />
                DESK
              </span>
              <i />
            </div>
          </div>
        </div>
      </div>
      <section className="tools-section">
        <div className="section-heading">
          <div>
            <h2>Playlist tools.</h2>
          </div>
          <p>Choose a tool to get started.</p>
        </div>
        <div className="tool-grid">
          {utilities.map((item) => (
            <a href={item.href} className="tool-card" key={item.href}>
              <div className="tool-top">
                <span className="tool-icon">
                  <item.icon aria-hidden="true" />
                </span>
              </div>
              <div>
                <h3>{item.label}</h3>
                <p>{item.description}</p>
              </div>
            </a>
          ))}
        </div>
      </section>
      <section className="managed-section">
        <div className="section-heading">
          <div>
            <p className="eyebrow">YOUR LIBRARY</p>
            <h2>Managed playlists.</h2>
          </div>
          <a className="section-link" href="#/sync">
            View all playlists
          </a>
        </div>
        {managed.length ? (
          <div className="managed-list">
            {managed.map((item) => (
              <div className="managed-row" key={item.id}>
                <span className="playlist-thumb">♫</span>
                <div>
                  <a
                    className="managed-playlist-link"
                    href={`#/sync/${encodeURIComponent(item.id)}`}
                  >
                    <strong>{item.name}</strong>
                    <span>Manage songs</span>
                  </a>
                </div>
                <button
                  className="button button--secondary"
                  onClick={() => onRefresh(item.id)}
                  disabled={refreshing}
                >
                  Refresh
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-managed">
            <div className="empty-icon">♫</div>
            <div>
              <strong>No managed playlists yet.</strong>
              <p>
                Your managed playlists will appear here once you set up a sync.
              </p>
            </div>
            <a href="#/sync">Set up a sync</a>
          </div>
        )}
      </section>
    </div>
  )
}

import type { ReactNode } from 'react'
import { Activity, Grid2X2, Settings } from 'lucide-react'
import { utilities } from '../app/utilities'

type ShellProps = {
  route: string
  accountName: string | null
  onConnect: () => void
  children: ReactNode
}

const links = [
  { href: '#/', label: 'Overview', icon: Grid2X2 },
  ...utilities.map((item) => ({ ...item, icon: item.icon })),
  { href: '#/activity', label: 'Activity', icon: Activity },
  { href: '#/settings', label: 'Settings', icon: Settings },
]

export function Shell({ route, accountName, onConnect, children }: ShellProps) {
  const active = (href: string) =>
    href === '#/'
      ? route === '/' || route === ''
      : route.startsWith(href.slice(1))
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#/" aria-label="Playlist Toolbox home">
          <span className="brand-mark">
            <span />
          </span>
          <span>
            PLAYLIST
            <br />
            <strong>TOOLBOX</strong>
          </span>
        </a>
        <div className="nav-label">YOUR WORKSPACE</div>
        <nav className="side-nav" aria-label="Main navigation">
          {links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              className={active(link.href) ? 'nav-link is-active' : 'nav-link'}
              aria-current={active(link.href) ? 'page' : undefined}
            >
              <link.icon aria-hidden="true" strokeWidth={1.6} />
              <span>{link.label}</span>
            </a>
          ))}
        </nav>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="topbar-breadcrumb">
            <span>YOUR WORKSPACE</span>
            <span className="crumb-slash">/</span>
            <strong>
              {links.find((link) => active(link.href))?.label ??
                (route === '/privacy' ? 'Privacy' : 'Workspace')}
            </strong>
          </div>
          <div className="account-area">
            <span
              className={
                accountName ? 'connection-dot connected' : 'connection-dot'
              }
            />
            {accountName ? (
              <span className="account-name">{accountName}</span>
            ) : (
              <>
                <span className="account-name">Not connected</span>
                <button className="top-connect" onClick={onConnect}>
                  Connect Spotify
                </button>
              </>
            )}
          </div>
        </header>
        <main className="main-content">{children}</main>
        <footer className="app-footer">
          <a href="https://open.spotify.com/">
            <img src={`${import.meta.env.BASE_URL}icons/spotify.svg`} alt="" />{' '}
            Music data from Spotify
          </a>
          <a href="#/privacy">Privacy</a>
        </footer>
      </div>
      <nav className="mobile-nav" aria-label="Mobile navigation">
        {links.map((link) => (
          <a
            key={link.href}
            href={link.href}
            className={active(link.href) ? 'is-active' : ''}
            aria-label={link.label}
            aria-current={active(link.href) ? 'page' : undefined}
          >
            <link.icon aria-hidden="true" strokeWidth={1.6} />
            <span>
              {link.label === 'Playlist importer'
                ? 'Import'
                : link.label === 'Clean playlist sync'
                  ? 'Sync'
                  : link.label}
            </span>
          </a>
        ))}
      </nav>
    </div>
  )
}

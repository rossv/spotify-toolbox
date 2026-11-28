import { useEffect, useMemo, useState } from 'react'
import { liveQuery } from 'dexie'
import { Shell } from '../components/Shell'
import { Dashboard } from '../features/dashboard/Dashboard'
import {
  clearImporterDraft,
  hasImporterDraft,
} from '../features/importer/draft'
import { Importer } from '../features/importer/Importer'
import { Sync } from '../features/sync/Sync'
import { Privacy } from '../features/settings/Privacy'
import { SyncService, type SyncResult } from '../features/sync'
import { Settings } from '../features/settings/Settings'
import { ActivityPage } from '../features/activity/ActivityPage'
import {
  LIKED_SONGS_ID,
  SpotifyAuth,
  SpotifyService,
  type Account,
} from '../services/spotify'
import {
  accountStorage,
  type Activity,
  type ManagedPlaylist,
} from '../services/storage'

const clientKey = 'spotify-toolbox:client-id'
const routeKey = 'spotify-toolbox:return-route'
const getRoute = () => window.location.hash.slice(1).split('?')[0] || '/'
const readable = (error: unknown) =>
  error instanceof Error ? error.message : 'The operation could not finish.'

function useLibrary(accountId?: string) {
  const [data, setData] = useState<{
    accountId: string
    managed: ManagedPlaylist[]
    activity: Activity[]
  } | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    setError('')
    if (!accountId) return
    const store = accountStorage(accountId)
    const sub = liveQuery(async () => ({
      accountId,
      managed: await store.listManagedPlaylists(),
      activity: await store.listActivity(),
    })).subscribe({
      next: setData,
      error: () =>
        setError(
          'Local storage is unavailable. Allow site storage to manage playlists.',
        ),
    })
    return () => sub.unsubscribe()
  }, [accountId])
  return { data: data?.accountId === accountId ? data : null, error }
}

export function App() {
  const [clientId, setClientId] = useState(
    () =>
      localStorage.getItem(clientKey) ??
      import.meta.env.VITE_SPOTIFY_CLIENT_ID ??
      '',
  )
  const auth = useMemo(() => new SpotifyAuth(clientId), [clientId])
  const api = useMemo(() => new SpotifyService(auth), [auth])
  const [account, setAccount] = useState<Account | null>(null)
  const [ready, setReady] = useState(false)
  const [route, setRoute] = useState(getRoute)
  const [dashboardReview, setDashboardReview] = useState<{
    accountId: string
    result: SyncResult
  } | null>(null)
  const [notice, setNotice] = useState('')
  const { data, error } = useLibrary(account?.id)
  useEffect(() => {
    const update = () => {
      setRoute(getRoute())
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  useEffect(() => {
    let active = true
    async function start() {
      try {
        let returning = false
        try {
          returning = await auth.completeCallback()
        } catch (error) {
          // A declined permission upgrade can leave the previous session usable.
          returning = true
          if (active) setNotice(readable(error))
        }
        if (returning && active) {
          const next = sessionStorage.getItem(routeKey)
          sessionStorage.removeItem(routeKey)
          if (
            next &&
            /^\/(?:importer|sync(?:\/[a-zA-Z0-9]+)?|activity|settings)?$/.test(
              next,
            )
          )
            window.location.hash = '#' + next
        }
        if (auth.hasSession()) {
          const profile = await api.me()
          if (active) setAccount(profile)
        }
      } catch (error) {
        if (active) setNotice(readable(error))
      } finally {
        if (active) setReady(true)
      }
    }
    void start()
    return () => {
      active = false
    }
  }, [auth, api])
  function connect() {
    if (!clientId) {
      setNotice('Add your public Spotify Client ID in Settings to connect.')
      window.location.hash = '#/settings'
      return
    }
    sessionStorage.setItem(
      routeKey,
      route === '/settings' && hasImporterDraft() ? '/importer' : route,
    )
    void auth.beginLogin().catch((err) => setNotice(readable(err)))
  }
  function disconnect(clearDraft = true) {
    if (clearDraft) clearImporterDraft()
    auth.logout()
    sessionStorage.removeItem(routeKey)
    setAccount(null)
    setDashboardReview(null)
    setNotice('Disconnected from Spotify.')
  }
  function saveClient(value: string) {
    if (value !== clientId) {
      disconnect(false)
      localStorage.setItem(clientKey, value)
      setClientId(value)
      setReady(false)
      setNotice('Public Client ID saved. You can now connect Spotify.')
    }
  }
  async function refresh(id: string) {
    if (!account) return
    setNotice('Checking playlist…')
    try {
      const store = accountStorage(account.id)
      const relationship = await store.getManagedPlaylist(id)
      if (
        relationship?.sourceId === LIKED_SONGS_ID &&
        !auth.hasLibraryReadScope()
      ) {
        setNotice('Enable Liked Songs to refresh this clean copy.')
        window.location.hash = '#/sync/' + encodeURIComponent(id)
        return
      }
      const result = await new SyncService(api, store).refresh(id)
      setNotice(result.message)
      if (result.review || result.alternatives?.length) {
        setDashboardReview({ accountId: account.id, result })
        window.location.hash = '#/sync/' + encodeURIComponent(id)
      }
    } catch (err) {
      setNotice(readable(err))
    }
  }
  const feature = {
    spotify: account ? api : null,
    accountId: account?.id ?? null,
    onConnect: connect,
  }
  return (
    <Shell
      route={route}
      accountName={account?.name ?? null}
      onConnect={connect}
    >
      {notice && (
        <div className="status app-notice" role="status">
          {notice}
          <button
            aria-label="Dismiss notification"
            onClick={() => setNotice('')}
          >
            Dismiss
          </button>
        </div>
      )}
      {error && (
        <p className="status" role="alert">
          {error}
        </p>
      )}
      {!ready ? (
        <p role="status">Opening your workspace…</p>
      ) : route === '/' ? (
        <Dashboard
          accountName={account?.name ?? null}
          onConnect={connect}
          managed={(data?.managed ?? [])
            .slice()
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 5)
            .map((r) => ({ id: r.id, name: r.destinationName }))}
          onRefresh={(id) => void refresh(id)}
        />
      ) : route === '/settings' ? (
        <Settings
          key={clientId + (account?.id ?? '')}
          clientId={clientId}
          account={account}
          spotify={feature.spotify}
          onSave={saveClient}
          onConnect={connect}
          onLogout={disconnect}
        />
      ) : route === '/privacy' ? (
        <Privacy />
      ) : route === '/activity' ? (
        <ActivityPage
          items={data?.activity ?? []}
          connected={!!account}
          onConnect={connect}
        />
      ) : route === '/importer' ? (
        <Importer key={account?.id ?? 'guest'} {...feature} />
      ) : /^\/sync(?:\/[^/]+)?$/.test(route) ? (
        <Sync
          key={account?.id ?? 'guest'}
          {...feature}
          hasLibraryReadScope={!!account && auth.hasLibraryReadScope()}
          initialResult={
            dashboardReview &&
            dashboardReview.accountId === account?.id &&
            route ===
              '/sync/' +
                encodeURIComponent(dashboardReview.result.relationshipId)
              ? dashboardReview.result
              : undefined
          }
        />
      ) : (
        <section className="page-heading">
          <h1>Page unavailable</h1>
          <a className="button button--secondary" href="#/">
            Return to overview
          </a>
        </section>
      )}
    </Shell>
  )
}

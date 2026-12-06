import { useEffect, useMemo, useRef, useState } from 'react'
import { liveQuery } from 'dexie'
import { Shell } from '../components/Shell'
import {
  OperationProgress,
  type ProgressUpdate,
} from '../components/OperationProgress'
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
  const [latestSync, setLatestSync] = useState<{
    accountId: string
    result: SyncResult
  } | null>(null)
  const [notice, setNotice] = useState('')
  const [refreshProgress, setRefreshProgress] = useState<ProgressUpdate | null>(
    null,
  )
  const [syncProgress, setSyncProgress] = useState<ProgressUpdate | null>(null)
  const onSyncPage = /^\/sync(?:\/[^/]+)?$/.test(route)
  const dashboardRefresh = useRef<AbortController | null>(null)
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
    let resumeSession = false
    async function openSession() {
      if (!active || !auth.hasSession()) return
      if (!navigator.onLine) {
        resumeSession = true
        return
      }
      resumeSession = false
      try {
        const profile = await api.me()
        if (active && auth.hasSession()) setAccount(profile)
      } catch (error) {
        if (!navigator.onLine) resumeSession = true
        else if (active) setNotice(readable(error))
      }
    }
    function reconnect() {
      if (resumeSession) void openSession()
    }
    window.addEventListener('online', reconnect)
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
        await openSession()
      } catch (error) {
        if (active) setNotice(readable(error))
      } finally {
        if (active) setReady(true)
      }
    }
    void start()
    return () => {
      active = false
      window.removeEventListener('online', reconnect)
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
    setSyncProgress(null)
    dashboardRefresh.current?.abort()
    dashboardRefresh.current = null
    setRefreshProgress(null)
    if (clearDraft) clearImporterDraft()
    auth.logout()
    sessionStorage.removeItem(routeKey)
    setAccount(null)
    setLatestSync(null)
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
    if (!account || dashboardRefresh.current) return
    const controller = new AbortController()
    dashboardRefresh.current = controller
    setNotice('')
    setRefreshProgress({ message: 'Checking playlist…' })
    try {
      const store = accountStorage(account.id)
      const relationship = await store.getManagedPlaylist(id)
      if (controller.signal.aborted) return
      if (
        relationship?.sourceId === LIKED_SONGS_ID &&
        !auth.hasLibraryReadScope()
      ) {
        setNotice('Enable Liked Songs to refresh this clean copy.')
        window.location.hash = '#/sync/' + encodeURIComponent(id)
        return
      }
      const result = await new SyncService(api, store).refresh(id, {
        signal: controller.signal,
        onProgress: (message, completed, total) => {
          if (!controller.signal.aborted)
            setRefreshProgress({ message, completed, total })
        },
      })
      if (controller.signal.aborted) return
      setLatestSync({ accountId: account.id, result })
      setNotice('')
      window.location.hash = '#/sync/' + encodeURIComponent(id) + '?result'
    } catch (err) {
      if (!controller.signal.aborted) setNotice(readable(err))
    } finally {
      if (dashboardRefresh.current === controller) {
        dashboardRefresh.current = null
        setRefreshProgress(null)
      }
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
      {refreshProgress && <OperationProgress progress={refreshProgress} />}
      {!onSyncPage && syncProgress && (
        <OperationProgress progress={syncProgress}>
          <a href="#/sync">Return to Clean Playlist Sync</a>
        </OperationProgress>
      )}
      {!ready ? (
        <OperationProgress progress={{ message: 'Opening your workspace…' }} />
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
          refreshing={Boolean(refreshProgress || syncProgress)}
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
          managed={data?.managed ?? []}
          connected={!!account}
          onConnect={connect}
        />
      ) : route === '/importer' ? (
        <Importer key={account?.id ?? 'guest'} {...feature} />
      ) : onSyncPage ? null : (
        <section className="page-heading">
          <h1>Page unavailable</h1>
          <a className="button button--secondary" href="#/">
            Return to overview
          </a>
        </section>
      )}
      {ready && (onSyncPage || syncProgress) && (
        <div hidden={!onSyncPage}>
          <Sync
            key={account?.id ?? 'guest'}
            {...feature}
            onProgressChange={setSyncProgress}
            hasLibraryReadScope={!!account && auth.hasLibraryReadScope()}
            onResult={(result) => {
              if (account) setLatestSync({ accountId: account.id, result })
            }}
            initialResult={
              latestSync && latestSync.accountId === account?.id
                ? latestSync.result
                : undefined
            }
          />
        </div>
      )}
    </Shell>
  )
}

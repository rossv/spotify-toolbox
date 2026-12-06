import { useEffect, useState } from 'react'

export function PwaStatus() {
  const [offline, setOffline] = useState(!navigator.onLine)
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null)

  useEffect(() => {
    const updateNetwork = () => setOffline(!navigator.onLine)
    window.addEventListener('online', updateNetwork)
    window.addEventListener('offline', updateNetwork)
    let disposed = false
    let registration: ServiceWorkerRegistration | undefined
    let installing: ServiceWorker | null = null
    const updateState = () => {
      if (
        !disposed &&
        registration?.waiting &&
        navigator.serviceWorker.controller
      )
        setWaiting(registration.waiting)
    }
    const updateFound = () => {
      installing?.removeEventListener('statechange', updateState)
      installing = registration?.installing ?? null
      installing?.addEventListener('statechange', updateState)
    }
    if (import.meta.env.PROD && 'serviceWorker' in navigator) {
      void navigator.serviceWorker
        .register(`${import.meta.env.BASE_URL}sw.js`)
        .then((value) => {
          if (disposed) return
          registration = value
          updateState()
          registration.addEventListener('updatefound', updateFound)
          updateFound()
        })
        .catch(() => {
          /* The app works without a service worker. */
        })
    }
    return () => {
      disposed = true
      window.removeEventListener('online', updateNetwork)
      window.removeEventListener('offline', updateNetwork)
      registration?.removeEventListener('updatefound', updateFound)
      installing?.removeEventListener('statechange', updateState)
    }
  }, [])

  function update() {
    if (!waiting) return
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      () => window.location.reload(),
      { once: true },
    )
    waiting.postMessage({ type: 'SKIP_WAITING' })
  }

  if (!offline && !waiting) return null
  return (
    <aside className="pwa-notice" aria-label="App status">
      {offline && (
        <p role="status">
          You’re offline. Spotify features need an internet connection.
        </p>
      )}
      {waiting && (
        <div>
          <p>
            A new version is ready. Finish any current operation before
            updating.
          </p>
          <button className="button button--secondary" onClick={update}>
            Update app
          </button>
        </div>
      )}
    </aside>
  )
}

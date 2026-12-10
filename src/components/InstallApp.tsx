import { useState, useSyncExternalStore } from 'react'

type InstallPrompt = Event & { prompt(): Promise<void> }
let pendingPrompt: InstallPrompt | null = null
const listeners = new Set<() => void>()
const changed = () => listeners.forEach((listener) => listener())
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  pendingPrompt = event as InstallPrompt
  changed()
})
window.addEventListener('appinstalled', () => {
  pendingPrompt = null
  changed()
})
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
const getPrompt = () => pendingPrompt

export function InstallApp() {
  const prompt = useSyncExternalStore(subscribe, getPrompt)
  const [message, setMessage] = useState('')
  const installed =
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  async function install() {
    if (!prompt) return
    pendingPrompt = null
    changed()
    try {
      await prompt.prompt()
    } catch {
      setMessage(
        'The install prompt could not open. Use your browser’s menu to install the app.',
      )
    }
  }
  return (
    <section className="panel settings-section">
      <h2>Install app</h2>
      {installed ? (
        <p>Playlist Toolbox is installed on this device.</p>
      ) : (
        <>
          <p>
            Add Playlist Toolbox to your home screen for quicker access. Spotify
            features still need an internet connection.
          </p>
          {prompt && (
            <button
              className="button button--secondary"
              onClick={() => void install()}
            >
              Install Playlist Toolbox
            </button>
          )}
          {message && <p role="status">{message}</p>}
          <p>
            On iPhone or iPad, open this page in Safari, tap Share, then Add to
            Home Screen. On Android, use your browser’s menu and choose Install
            app or Add to Home screen.
          </p>
        </>
      )}
    </section>
  )
}

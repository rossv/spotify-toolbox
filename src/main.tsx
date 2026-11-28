import { createRoot } from 'react-dom/client'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource/dm-serif-text/latin-400.css'
import '@fontsource/dm-serif-text/latin-400-italic.css'
import { App } from './app/App'
import './styles.css'
import './app/workspace.css'

createRoot(document.getElementById('root')!).render(<App />)
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register(import.meta.env.BASE_URL + 'sw.js')
      .catch(() => {
        // The online workspace also runs when service workers are unavailable.
      })
  })
}

import { createRoot } from 'react-dom/client'
import '@fontsource-variable/dm-sans/index.css'
import '@fontsource/dm-serif-text/latin-400.css'
import '@fontsource/dm-serif-text/latin-400-italic.css'
import { App } from './app/App'
import { PwaStatus } from './components/PwaStatus'
import './styles.css'
import './app/workspace.css'

createRoot(document.getElementById('root')!).render(
  <>
    <App />
    <PwaStatus />
  </>,
)

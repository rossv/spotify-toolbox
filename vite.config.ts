import { defineConfig, type Plugin } from 'vite'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

function offlineShell(): Plugin {
  return {
    name: 'offline-shell',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = [
        ...Object.keys(bundle),
        'manifest.webmanifest',
        'icons/icon-192.png',
        'icons/icon-512.png',
        'icons/spotify.svg',
      ].sort()
      const digest = createHash('sha256')
        .update(readFileSync('index.html'))
        .update(readFileSync('build/sw-template.js'))
      for (const file of files) {
        digest.update(file)
        const item = bundle[file]
        if (item) digest.update(item.type === 'chunk' ? item.code : item.source)
        else digest.update(readFileSync(`public/${file}`))
      }
      const template = readFileSync('build/sw-template.js', 'utf8')
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: template
          .replace('__VERSION__', digest.digest('hex').slice(0, 16))
          .replace(
            '/* __PRECACHE__ */ []',
            JSON.stringify([...files, 'index.html']),
          ),
      })
    },
  }
}

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/spotify-toolbox/' : '/',
  plugins: [react(), tailwindcss(), offlineShell()],
  server: { port: 5173, strictPort: true },
}))

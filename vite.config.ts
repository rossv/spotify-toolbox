import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/spotify-toolbox/' : '/',
  plugins: [react(), tailwindcss()],
  server: { port: 5173, strictPort: true },
}))

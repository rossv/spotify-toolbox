import { defineConfig, devices } from '@playwright/test'

export default defineConfig({
  testDir: './tests/e2e',
  use: {
    baseURL: 'http://127.0.0.1:4173/spotify-toolbox/',
    launchOptions: process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {},
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'], defaultBrowserType: 'chromium' },
    },
  ],
  webServer: {
    command:
      'npm run preview -- --base /spotify-toolbox/ --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173/spotify-toolbox/',
    reuseExistingServer: !process.env.CI,
  },
})

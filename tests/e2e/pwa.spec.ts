import { expect, test, type Page } from '@playwright/test'

async function waitForWorker(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration()
        return registration?.active?.state
      }),
    )
    .toBe('activated')
  if (
    !(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
  ) {
    await page.reload()
  }
  await expect
    .poll(() =>
      page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
    )
    .toBe(true)
}

async function cacheUrls(page: Page) {
  return page.evaluate(async () => {
    const names = await caches.keys()
    const entries = await Promise.all(
      names.map(async (name) => (await caches.open(name)).keys()),
    )
    return entries.flat().map(({ url }) => url)
  })
}

test('is installable at the Pages subpath and launches the shell offline', async ({
  page,
  context,
  baseURL,
}) => {
  await context.addInitScript(() => {
    const clientId = 'a'.repeat(32)
    if (location.pathname !== '/spotify-toolbox/') return
    localStorage.setItem('spotify-toolbox:client-id', clientId)
    sessionStorage.setItem(
      `spotify-toolbox:${location.pathname}:${clientId}:refresh`,
      'mock-refresh-token',
    )
  })
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
  }
  await context.route('https://accounts.spotify.com/api/token', (route) =>
    route.fulfill({
      headers,
      json: { access_token: 'mock-access-token', expires_in: 3600 },
    }),
  )
  await context.route('https://api.spotify.com/v1/**', (route) => {
    if (route.request().method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers })
    const { pathname } = new URL(route.request().url())
    return route.fulfill({
      headers,
      json:
        pathname === '/v1/me'
          ? { id: 'fixture-user', display_name: 'Fixture listener' }
          : { items: [], offset: 0, total: 0, next: null },
    })
  })
  await page.goto('./')
  await waitForWorker(page)
  const appUrl = new URL('./', baseURL)
  const manifestUrl = new URL('manifest.webmanifest', appUrl)
  const details = await page.evaluate(async () => {
    const link = document.querySelector<HTMLLinkElement>(
      'link[rel="manifest"]',
    )!
    const registration = await navigator.serviceWorker.getRegistration()
    const response = await fetch(link.href)
    const manifest = await response.json()
    const icons = await Promise.all(
      manifest.icons.map(async (icon: { src: string; sizes: string }) => {
        const url = new URL(icon.src, response.url)
        const image = new Image()
        image.src = url.href
        await image.decode()
        return {
          url: url.href,
          declared: icon.sizes,
          decoded: `${image.naturalWidth}x${image.naturalHeight}`,
        }
      }),
    )
    return {
      manifest: response.url,
      startUrl: new URL(manifest.start_url, response.url).href,
      scope: new URL(manifest.scope, response.url).href,
      display: manifest.display,
      workerUrl: registration?.active?.scriptURL,
      workerScope: registration?.scope,
      icons,
    }
  })
  expect(details.manifest).toBe(manifestUrl.href)
  expect(details.scope).toBe(appUrl.href)
  expect(details.startUrl).toBe(appUrl.href)
  expect(details.workerScope).toBe(appUrl.href)
  expect(details.workerUrl).toBe(new URL('sw.js', appUrl).href)
  expect(details.display).toBe('standalone')
  expect(details.icons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ declared: '192x192', decoded: '192x192' }),
      expect.objectContaining({ declared: '512x512', decoded: '512x512' }),
    ]),
  )
  for (const { url, declared, decoded } of details.icons) {
    expect(new URL(url).href.startsWith(appUrl.href)).toBe(true)
    expect(decoded).toBe(declared)
  }
  const cdp = await context.newCDPSession(page)
  try {
    const { installabilityErrors } = await cdp.send(
      'Page.getInstallabilityErrors',
    )
    // Playwright creates isolated browser contexts, which cannot show the native install prompt.
    expect(
      installabilityErrors.filter(({ errorId }) => errorId !== 'in-incognito'),
    ).toEqual([])
  } finally {
    await cdp.detach()
  }

  await context.setOffline(true)
  // A fresh page exercises a cold shell launch, rather than an in-memory view.
  const installedWindow = await context.newPage()
  const failures: string[] = []
  installedWindow.on('requestfailed', (request) =>
    failures.push(`${request.url()} ${request.failure()?.errorText}`),
  )
  installedWindow.on('pageerror', (error) => failures.push(error.message))
  const navigation = await installedWindow.goto(details.startUrl)
  expect(navigation?.fromServiceWorker()).toBe(true)
  await expect(installedWindow.getByRole('main'))
    .toBeVisible()
    .catch((error: unknown) => {
      throw new Error(`Offline shell failed: ${failures.join(', ')}`, {
        cause: error,
      })
    })
  await expect(installedWindow.getByText(/you’re offline/i)).toBeVisible()
  await context.setOffline(false)
  await expect(installedWindow.getByText(/you’re offline/i)).toBeHidden()
  await expect(
    installedWindow.getByText('Fixture listener', { exact: true }).first(),
  ).toBeAttached()
})

test('keeps Spotify responses and OAuth callback URLs out of the app cache', async ({
  page,
  context,
  baseURL,
}) => {
  await page.goto('./')
  await waitForWorker(page)
  const mockApi = 'https://api.spotify.com/v1/me'
  const mockToken = 'https://accounts.spotify.com/api/token'
  const testToken = 'sensitive-fixture-token'
  await context.route(mockApi, (route) =>
    route.fulfill({
      json: { display_name: 'Fixture listener' },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }),
  )
  await context.route(mockToken, (route) =>
    route.fulfill({
      json: { access_token: testToken },
      headers: { 'Access-Control-Allow-Origin': '*' },
    }),
  )
  const online = await page.evaluate(
    async ({ mockApi, mockToken }) => {
      const profile = await (await fetch(mockApi)).json()
      const token = await (await fetch(mockToken, { method: 'POST' })).json()
      return [profile.display_name, token.access_token]
    },
    { mockApi, mockToken },
  )
  expect(online).toEqual(['Fixture listener', testToken])

  const callback = new URL(
    './?code=sensitive-fixture-code&state=invalid-state',
    baseURL,
  )
  const response = await page.goto(callback.href)
  expect(response?.fromServiceWorker()).toBe(false)
  const urls = await cacheUrls(page)
  expect(urls.length).toBeGreaterThan(0)
  for (const url of urls.map((entry) => new URL(entry))) {
    expect(url.origin).toBe(callback.origin)
    expect(url.pathname.startsWith(callback.pathname)).toBe(true)
    expect(url.search).toBe('')
  }

  await context.unroute(mockApi)
  await context.unroute(mockToken)
  await context.setOffline(true)
  await expect(
    page.evaluate(async (url) => {
      try {
        await fetch(url, { cache: 'no-store' })
        return true
      } catch {
        return false
      }
    }, mockApi),
  ).resolves.toBe(false)
  await expect(page.goto(callback.href)).rejects.toThrow()
})

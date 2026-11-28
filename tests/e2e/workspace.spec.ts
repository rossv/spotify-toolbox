import { expect, test } from '@playwright/test'

// Exercise first-time manual setup even when the release embeds a public default ID.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    if (
      location.hostname === '127.0.0.1' &&
      localStorage.getItem('spotify-toolbox:client-id') === null
    ) {
      localStorage.setItem('spotify-toolbox:client-id', '')
    }
  })
})

test('dashboard, importer and account setup work at the Pages path', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.name))
  await page.goto('./')
  await page.getByRole('link', { name: 'Import a track list' }).click()
  await page.getByLabel('Paste tracks').fill('Track,Artist\nYellow,Coldplay')
  await expect(
    page.getByRole('group', { name: 'Map CSV columns' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Connect Spotify to analyze' }).click()
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible()
  await page
    .getByLabel('Public Client ID')
    .fill('0123456789abcdef0123456789abcdef')
  await page.getByRole('button', { name: 'Save Client ID' }).click()
  await expect(
    page
      .getByRole('main')
      .getByRole('button', { name: 'Connect Spotify', exact: true }),
  ).toBeEnabled()
  await page.reload()
  await expect(page.getByLabel('Public Client ID')).toHaveValue(
    '0123456789abcdef0123456789abcdef',
  )
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true)
  expect(pageErrors).toEqual([])
})

test('rejects an unsolicited callback and cleans the URL before navigation', async ({
  page,
}) => {
  let requested = false
  await page.route('https://accounts.spotify.com/**', (route) => {
    requested = true
    return route.abort()
  })
  await page.goto('./?code=test-invalid&state=unrecognized#/activity')
  await expect(page.getByText(/expired or could not be verified/)).toBeVisible()
  await expect(page).toHaveURL(/\/spotify-toolbox\/#\/activity$/)
  expect(requested).toBe(false)
})

test('privacy and installation metadata are accessible without an account', async ({
  page,
  request,
}) => {
  await page.goto('./#/privacy')
  await expect(
    page.getByRole('heading', { name: 'Privacy', exact: true }),
  ).toBeVisible()
  await page.getByRole('link', { name: 'Open Settings' }).focus()
  await page.keyboard.press('Enter')
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible()
  const manifest = await (await request.get('./manifest.webmanifest')).json()
  for (const icon of manifest.icons)
    expect((await request.get('./' + icon.src)).ok()).toBe(true)
})

test('resumes a staged list through first-time setup and a mocked PKCE callback', async ({
  page,
  baseURL,
}) => {
  const clientId = '0123456789abcdef0123456789abcdef'
  let state = ''
  let redirect = ''
  let challenge = ''
  let verifier = ''
  await page.route(
    'https://accounts.spotify.com/authorize?**',
    async (route) => {
      const params = new URL(route.request().url()).searchParams
      expect(params.get('client_id')).toBe(clientId)
      expect(params.get('code_challenge_method')).toBe('S256')
      state = params.get('state') ?? ''
      challenge = params.get('code_challenge') ?? ''
      redirect = params.get('redirect_uri') ?? ''
      await route.fulfill({
        contentType: 'text/html',
        body: '<html lang="en"><title>Mock Spotify authorization</title></html>',
      })
    },
  )
  await page.route('https://accounts.spotify.com/api/token', async (route) => {
    const data = new URLSearchParams(route.request().postData() ?? '')
    expect(data.get('code')).toBe('test-code')
    expect(data.get('redirect_uri')).toBe(baseURL)
    verifier = data.get('code_verifier') ?? ''
    await route.fulfill({
      json: {
        access_token: 'fixture',
        refresh_token: 'fixture-refresh',
        expires_in: 3600,
      },
    })
  })
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    await route.fulfill({
      json:
        new URL(route.request().url()).pathname === '/v1/me'
          ? { id: 'fixture-user', display_name: 'Fixture listener' }
          : { items: [], total: 0, offset: 0, next: null },
    })
  })
  await page.goto('./#/importer')
  const list = '1. Yellow - Coldplay'
  await page.getByLabel('Paste tracks').fill(list)
  await page.getByRole('button', { name: 'Connect Spotify to analyze' }).click()
  await page.getByLabel('Public Client ID').fill(clientId)
  await page.getByRole('button', { name: 'Save Client ID' }).click()
  await page
    .getByRole('main')
    .getByRole('button', { name: 'Connect Spotify', exact: true })
    .click()
  await page.waitForURL('https://accounts.spotify.com/authorize?**')
  expect(redirect).toBe(baseURL)
  expect(state.length).toBeGreaterThanOrEqual(32)
  await page.goto(
    redirect + '?code=test-code&state=' + encodeURIComponent(state),
  )
  await expect(page).toHaveURL(/#\/importer$/)
  await expect(page.getByLabel('Paste tracks')).toHaveValue(list)
  await expect(
    page.getByRole('button', { name: 'Analyze tracks' }),
  ).toBeEnabled()
  const { createHash } = await import('node:crypto')
  expect(createHash('sha256').update(verifier).digest('base64url')).toBe(
    challenge,
  )
})

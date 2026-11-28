import { expect, test, type Page } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

const clientId = 'a'.repeat(32)
const trackId = 'A'.repeat(22)
const track = {
  id: trackId,
  uri: `spotify:track:${trackId}`,
  type: 'track',
  name: 'Yellow',
  artists: [{ name: 'Coldplay' }],
  album: { name: 'Parachutes' },
  duration_ms: 260000,
  explicit: false,
  is_local: false,
}
type MockPlaylist = {
  id: string
  name: string
  owner: { id: string }
  snapshot_id: string
  items: (typeof track)[]
}

async function mockSpotify(page: Page) {
  const playlists: MockPlaylist[] = [
    {
      id: 'source',
      name: 'Road trip',
      owner: { id: 'user' },
      snapshot_id: 's1',
      items: [track],
    },
    {
      id: 'importdest',
      name: 'Import destination',
      owner: { id: 'user' },
      snapshot_id: 'i1',
      items: [],
    },
  ]
  const writes: { id: string; method: string; uris: string[] }[] = []
  await page.addInitScript(
    ({ id }) => {
      localStorage.setItem('spotify-toolbox:client-id', id)
      sessionStorage.setItem(
        `spotify-toolbox:${location.pathname}:${id}:refresh`,
        'mock-refresh-token',
      )
    },
    { id: clientId },
  )
  await page.route('https://accounts.spotify.com/api/token', (route) =>
    route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { access_token: 'mock-access-token', expires_in: 3600 },
    }),
  )
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const path = url.pathname
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const json = (body: unknown) => route.fulfill({ headers, json: body })
    if (path === '/v1/me')
      return json({ id: 'user', display_name: 'Test listener' })
    if (path === '/v1/me/playlists' && method === 'GET')
      return json({
        items: playlists,
        offset: 0,
        total: playlists.length,
        next: null,
      })
    if (path === '/v1/me/playlists' && method === 'POST') {
      const body = request.postDataJSON() as { name: string; public: boolean }
      expect(body.public).toBe(false)
      const created = {
        id: 'cleancopy',
        name: body.name,
        owner: { id: 'user' },
        snapshot_id: 'c1',
        items: [],
      }
      playlists.push(created)
      return json(created)
    }
    if (path === '/v1/search') return json({ tracks: { items: [track] } })
    if (path === `/v1/tracks/${trackId}`) return json(track)
    const match = path.match(/^\/v1\/playlists\/([^/]+)(\/items)?$/)
    if (match) {
      const playlist = playlists.find((item) => item.id === match[1])
      if (!playlist) return route.fulfill({ status: 404, json: {} })
      if (!match[2]) return json(playlist)
      if (method === 'GET')
        return json({
          items: playlist.items.map((item) => ({ item })),
          offset: 0,
          total: playlist.items.length,
          next: null,
        })
      const { uris } = request.postDataJSON() as { uris: string[] }
      writes.push({ id: playlist.id, method, uris })
      const next = uris.map((uri) => {
        if (uri !== track.uri) throw new Error(`Unexpected mock URI: ${uri}`)
        return track
      })
      playlist.items = method === 'PUT' ? next : [...playlist.items, ...next]
      playlist.snapshot_id = `${playlist.snapshot_id}x`
      return json({ snapshot_id: playlist.snapshot_id })
    }
    return route.fulfill({
      status: 404,
      json: { error: 'Unexpected mock request' },
    })
  })
  return { writes, playlists }
}

test('imports a reviewed track into an owned playlist', async ({ page }) => {
  const { writes } = await mockSpotify(page)
  await page.goto('#/importer')
  await page.getByLabel('Paste tracks').fill('1. Yellow - Coldplay')
  await page.getByRole('button', { name: 'Analyze tracks' }).click()
  await expect(
    page.getByRole('heading', { name: 'Review matches' }),
  ).toBeVisible()
  await expect(page.getByText('1 of 1 selected for import')).toBeVisible()
  await page.getByRole('combobox', { name: 'Playlist', exact: true }).selectOption('importdest')
  await page.getByRole('button', { name: 'Import 1 track' }).click()
  await expect(
    page.getByRole('heading', { name: 'Import results' }),
  ).toBeVisible()
  await expect(
    page.getByText('1 imported · 0 skipped · 0 unmatched · 0 errors'),
  ).toBeVisible()
  expect(writes).toEqual([
    { id: 'importdest', method: 'POST', uris: [track.uri] },
  ])
})

test('creates a clean copy and refreshes unchanged without writing', async ({
  page,
}) => {
  const { writes, playlists } = await mockSpotify(page)
  await page.goto('#/sync')
  await page.getByLabel('Source playlist').selectOption('source')
  await page.getByRole('button', { name: 'Create and refresh' }).click()
  await expect(page.getByText('Destination synced and verified.')).toBeVisible()
  expect(playlists.find((item) => item.id === 'cleancopy')?.items).toEqual([
    track,
  ])
  expect(writes).toEqual([
    { id: 'cleancopy', method: 'POST', uris: [track.uri] },
  ])
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByText('Destination is up to date.')).toBeVisible()
  expect(writes).toHaveLength(1)
  await page.getByLabel('Track link or ID').fill(trackId)
  await page.getByRole('button', { name: 'Add exclusion' }).click()
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible()
  await page.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByText('No custom exclusions.')).toBeVisible()
})

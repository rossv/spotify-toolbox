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

async function mockSpotify(
  page: Page,
  options: {
    denyUpgrade?: boolean
    existingScope?: boolean
    omitPlaylistTotals?: boolean
    sourceItems?: MockPlaylist['items']
  } = {},
) {
  const playlists: MockPlaylist[] = [
    {
      id: 'source',
      name: 'Road trip',
      owner: { id: 'user' },
      snapshot_id: 's1',
      items: options.sourceItems ?? [track],
    },
    {
      id: 'importdest',
      name: 'Import destination',
      owner: { id: 'user' },
      snapshot_id: 'i1',
      items: [],
    },
  ]
  const fixtureTracks = new Map(
    [track, ...(options.sourceItems ?? [])].map((item) => [item.id, item]),
  )
  let createdCount = 0
  const writes: { id: string; method: string; uris: string[] }[] = []
  const savedRequests: string[] = []
  await page.addInitScript(
    ({ id, existingScope }) => {
      if (location.hostname !== '127.0.0.1' || sessionStorage.getItem('fixture-seeded')) return
      sessionStorage.setItem('fixture-seeded', 'true')
      localStorage.setItem('spotify-toolbox:client-id', id)
      if (existingScope)
        sessionStorage.setItem(
          `spotify-toolbox:${location.pathname}:${id}:scopes`,
          'user-library-read',
        )
      sessionStorage.setItem(
        `spotify-toolbox:${location.pathname}:${id}:refresh`,
        'mock-refresh-token',
      )
    },
    { id: clientId, existingScope: !!options.existingScope },
  )
  const authorizationScopes: string[] = []
  await page.route('https://accounts.spotify.com/authorize**', (route) => {
    const url = new URL(route.request().url())
    authorizationScopes.push(url.searchParams.get('scope') ?? '')
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    if (options.denyUpgrade) callback.searchParams.set('error', 'access_denied')
    else callback.searchParams.set('code', 'mock-code')
    callback.searchParams.set('state', url.searchParams.get('state')!)
    return route.fulfill({
      status: 302,
      headers: { location: callback.toString() },
    })
  })
  await page.route('https://accounts.spotify.com/api/token', (route) => {
    const body = new URLSearchParams(route.request().postData() ?? '')
    return route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: {
        access_token: 'mock-access-token',
        expires_in: 3600,
        ...(body.get('grant_type') === 'authorization_code'
          ? {
              refresh_token: 'mock-refresh-token',
              scope:
                'playlist-read-private playlist-modify-private playlist-modify-public user-library-read',
            }
          : {}),
      },
    })
  })
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const path = url.pathname
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const json = (body: unknown) => route.fulfill({ headers, json: body })
    if (path === '/v1/me')
      return json({ id: 'user', display_name: 'Test listener' })
    if (path === '/v1/me/playlists' && method === 'GET')
      return json({
        items: playlists.map((playlist) => ({
          ...playlist,
          items: options.omitPlaylistTotals
            ? undefined
            : { total: playlist.items.length },
        })),
        offset: 0,
        total: playlists.length,
        next: null,
      })
    if (path === '/v1/me/playlists' && method === 'POST') {
      const body = request.postDataJSON() as { name: string; public: boolean }
      expect(body.public).toBe(false)
      const created = {
        id: ++createdCount === 1 ? 'cleancopy' : 'cleancopy' + createdCount,
        name: body.name,
        owner: { id: 'user' },
        snapshot_id: 'c1',
        items: [],
      }
      playlists.push(created)
      return json(created)
    }
    if (path === '/v1/me/tracks') {
      savedRequests.push(method)
      if (method !== 'GET') return route.fulfill({ status: 405, headers })
      return json({
        items: [{ added_at: '2025-01-01T00:00:00Z', track }],
        offset: 0,
        total: 1,
        next: null,
      })
    }
    if (path === '/v1/search') return json({ tracks: { items: [track] } })
    if (path.startsWith('/v1/tracks/')) {
      const requested = fixtureTracks.get(path.split('/').at(-1) ?? '')
      if (requested) return json(requested)
    }
    const match = path.match(/^\/v1\/playlists\/([^/]+)(\/items)?$/)
    if (match) {
      const playlist = playlists.find((item) => item.id === match[1])
      if (!playlist) return route.fulfill({ status: 404, json: {} })
      if (!match[2]) return json(playlist)
      if (method === 'GET' && url.searchParams.get('fields') === 'total')
        return json({ total: playlist.items.length })
      if (method === 'GET') {
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const next = new URL(url)
        next.searchParams.set('offset', String(offset + limit))
        return json({
          items: playlist.items
            .slice(offset, offset + limit)
            .map((item) => ({ item })),
          offset,
          total: playlist.items.length,
          next: offset + limit < playlist.items.length ? next.href : null,
        })
      }
      if (method === 'DELETE') {
        const body = request.postDataJSON() as {
          items: { uri: string }[]
          snapshot_id: string
        }
        expect(body.snapshot_id).toBe(playlist.snapshot_id)
        const uris = body.items.map(({ uri }) => uri)
        writes.push({ id: playlist.id, method, uris })
        playlist.items = playlist.items.filter((item) => !uris.includes(item.uri))
        playlist.snapshot_id = `${playlist.snapshot_id}x`
        return json({ snapshot_id: playlist.snapshot_id })
      }
      const { uris } = request.postDataJSON() as { uris: string[] }
      writes.push({ id: playlist.id, method, uris })
      const next = uris.map((uri) => {
        const matchingTrack = fixtureTracks.get(uri.replace(/^spotify:track:/, ''))
        if (matchingTrack?.uri !== uri) throw new Error(`Unexpected mock URI: ${uri}`)
        return matchingTrack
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
  return { writes, playlists, savedRequests, authorizationScopes }
}

test('shows indeterminate progress until Spotify returns the playlist list', async ({
  page,
}) => {
  await mockSpotify(page)
  let releaseList!: () => void
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  await page.route('**/v1/me/playlists?**', async (route) => {
    await listGate
    await route.fallback()
  })
  await page.goto('#/sync')
  const progress = page.getByRole('progressbar', { name: /Loading playlists/ })
  try {
    await expect(progress).toBeVisible()
    await expect(progress).not.toHaveAttribute('value', /.+/)
  } finally {
    releaseList()
  }
  await expect(progress).toHaveCount(0)
})

test('imports a reviewed track into an owned playlist', async ({ page }) => {
  const { writes } = await mockSpotify(page)
  let releaseSearch!: () => void
  const searchGate = new Promise<void>((resolve) => {
    releaseSearch = resolve
  })
  await page.route('**/v1/search?**', async (route) => {
    await searchGate
    await route.fallback()
  })
  await page.goto('#/importer')
  await page.getByLabel('Paste tracks').fill('1. Yellow - Coldplay')
  await page.getByRole('button', { name: 'Analyze tracks' }).click()
  try {
    const progress = page.getByRole('progressbar', {
      name: /Analyzing track list/,
    })
    await expect(progress).toBeVisible()
    await expect(progress).toHaveAttribute('value', '0')
    await expect(progress).toHaveAttribute('max', '1')
  } finally {
    releaseSearch()
  }
  await expect(
    page.getByRole('heading', { name: 'Review matches' }),
  ).toBeVisible()
  await expect(page.getByText('1 of 1 selected for import')).toBeVisible()
  await page
    .getByRole('combobox', { name: 'Playlist', exact: true })
    .selectOption('importdest')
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

test('shows counts for selected playlists and Liked Songs when list totals are absent', async ({
  page,
}) => {
  const { playlists, writes } = await mockSpotify(page, {
    existingScope: true,
    omitPlaylistTotals: true,
  })
  playlists[0].items = Array.from({ length: 1180 }, () => track)
  playlists[1].items = Array.from({ length: 200 }, () => track)
  const playlistReads: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.pathname.endsWith('/items'))
      playlistReads.push(url.pathname)
  })
  await page.goto('#/sync')
  const source = page.getByRole('combobox', { name: 'Source', exact: true })
  await source.selectOption('library:liked-songs')
  await expect(source.locator('option:checked')).toHaveText(
    /Liked Songs.*1 track\b/,
  )
  expect(playlistReads).toEqual([])
  await source.selectOption('source')
  await expect(source.locator('option:checked')).toHaveText(
    /Road trip.*1,?180 tracks/,
  )
  await page
    .getByRole('combobox', { name: 'Destination setup' })
    .selectOption('existing')
  const target = page.getByRole('combobox', {
    name: 'Existing destination playlist',
  })
  await target.selectOption('importdest')
  await expect(target.locator('option:checked')).toHaveText(
    /Import destination.*200 tracks/,
  )
  expect(new Set(playlistReads)).toEqual(
    new Set(['/v1/playlists/source/items', '/v1/playlists/importdest/items']),
  )
  expect(writes).toEqual([])
})

test('creates a clean copy and refreshes unchanged without writing', async ({
  page,
}) => {
  const { writes, playlists } = await mockSpotify(page)
  await page.goto('#/sync')
  const source = page.getByRole('combobox', { name: 'Source', exact: true })
  await expect(source.locator('option[value="source"]')).toHaveText(
    /Road trip.*1 track\b/,
  )
  await expect(source.locator('option[value="importdest"]')).toHaveText(
    /Import destination.*0 tracks\b/,
  )
  await page
    .getByRole('combobox', { name: 'Source', exact: true })
    .selectOption('source')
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
  const managedRow = page
    .getByRole('row')
    .filter({ hasText: 'Road trip (Clean)' })
  await expect(managedRow.getByRole('cell').nth(0)).toContainText('1 track')
  await expect(managedRow.getByRole('cell').nth(1)).toContainText('1 track')
  await page.getByLabel('Track link or ID').fill(trackId)
  await page.getByRole('button', { name: 'Add exclusion' }).click()
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible()
  await page.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByText('No custom exclusions.')).toBeVisible()
})

test('links an existing clean copy on a fresh browser and reviews the first change', async ({
  page,
}) => {
  const { writes, playlists, savedRequests } = await mockSpotify(page)
  const otherTrack = {
    ...track,
    id: 'B'.repeat(22),
    uri: `spotify:track:${'B'.repeat(22)}`,
  }
  const existing = playlists[1]
  existing.id = 'D'.repeat(22)
  existing.name = 'Liked Songs (Clean)'
  existing.items = [otherTrack]
  await page.goto('#/sync')
  const source = page.getByRole('combobox', { name: 'Source', exact: true })
  await source.selectOption('source')
  const setup = page.getByRole('combobox', { name: 'Destination setup' })
  await setup.selectOption({ label: 'Use an existing playlist' })
  const destination = page.getByRole('combobox', {
    name: 'Existing destination playlist',
  })
  const linkButton = page.getByRole('button', {
    name: 'Link existing playlist',
  })
  await expect(linkButton).toBeDisabled()
  await expect(destination.locator('option[value="source"]')).toHaveCount(0)
  await source.selectOption('library:liked-songs')
  await destination.selectOption(existing.id)
  await page.getByRole('button', { name: 'Enable Liked Songs' }).click()
  await expect(destination).toHaveValue(existing.id)
  await linkButton.click()
  const row = page.getByRole('row').filter({ hasText: existing.name })
  await expect(row.getByRole('link', { name: existing.name })).toHaveAttribute(
    'href',
    `https://open.spotify.com/playlist/${existing.id}`,
  )
  await page.reload()
  await row.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(
    page.getByRole('heading', { name: 'Review required' }),
  ).toBeVisible()
  expect(playlists).toHaveLength(2)
  expect(writes).toEqual([])
  expect(existing.items).toEqual([otherTrack])
  await page.getByRole('button', { name: 'Continue with repair' }).click()
  await expect(page.getByText('Destination synced and verified.')).toBeVisible()
  expect(writes).toEqual([
    { id: existing.id, method: 'PUT', uris: [track.uri] },
  ])
  expect(existing.items).toEqual([track])
  expect(savedRequests.every((method) => method === 'GET')).toBe(true)
})

test('upgrades a legacy session and syncs Liked Songs without modifying the library', async ({
  page,
}) => {
  const { writes, playlists, savedRequests, authorizationScopes } =
    await mockSpotify(page)
  await page.goto('#/sync')
  await page
    .getByRole('combobox', { name: 'Source', exact: true })
    .selectOption('library:liked-songs')
  await expect(
    page.getByRole('button', { name: 'Create and refresh' }),
  ).toBeDisabled()
  await page.getByLabel(/Destination name/).fill('My liked clean copy')
  await page.getByRole('button', { name: 'Enable Liked Songs' }).click()
  await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveValue(
    'library:liked-songs',
  )
  await expect(page.getByLabel(/Destination name/)).toHaveValue(
    'My liked clean copy',
  )
  await expect(
    page.getByRole('button', { name: 'Create and refresh' }),
  ).toBeEnabled()
  expect(authorizationScopes).toHaveLength(1)
  expect(authorizationScopes[0].split(' ')).toContain('user-library-read')
  await page.getByRole('button', { name: 'Create and refresh' }).click()
  await expect(page.getByText('Destination synced and verified.')).toBeVisible()
  expect(playlists.find((item) => item.id === 'cleancopy')?.name).toBe(
    'My liked clean copy',
  )
  expect(playlists.find((item) => item.id === 'cleancopy')?.items).toEqual([
    track,
  ])
  expect(writes).toEqual([
    { id: 'cleancopy', method: 'POST', uris: [track.uri] },
  ])
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByText('Destination is up to date.')).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(savedRequests.length).toBeGreaterThan(0)
  expect(savedRequests.every((method) => method === 'GET')).toBe(true)
})

test('keeps the existing session usable when Liked Songs access is declined', async ({
  page,
}) => {
  const { writes, savedRequests } = await mockSpotify(page, {
    denyUpgrade: true,
  })
  await page.goto('#/sync')
  await page
    .getByRole('combobox', { name: 'Source', exact: true })
    .selectOption('library:liked-songs')
  await page.getByRole('button', { name: 'Enable Liked Songs' }).click()
  await expect(page.getByRole('combobox', { name: 'Source', exact: true })).toHaveValue(
    'library:liked-songs',
  )
  await expect(
    page.getByRole('button', { name: 'Create and refresh' }),
  ).toBeDisabled()
  await page.getByRole('combobox', { name: 'Source', exact: true }).selectOption('source')
  await page.getByRole('button', { name: 'Create and refresh' }).click()
  await expect(page.getByText('Destination synced and verified.')).toBeVisible()
  expect(writes).toEqual([
    { id: 'cleancopy', method: 'POST', uris: [track.uri] },
  ])
  expect(savedRequests).toEqual([])
})

test('preserves an existing library grant when a token refresh omits scope', async ({
  page,
}) => {
  await mockSpotify(page, { existingScope: true })
  await page.goto('#/sync')
  await page
    .getByRole('combobox', { name: 'Source', exact: true })
    .selectOption('library:liked-songs')
  await expect(
    page.getByRole('button', { name: 'Create and refresh' }),
  ).toBeEnabled()
  await expect(
    page.getByRole('button', { name: 'Enable Liked Songs' }),
  ).toHaveCount(0)
})

test('browses a clean copy and persists duplicate exclusions across navigation and reload', async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 720 })
  const otherTrackId = 'B'.repeat(22)
  const otherTrack = {
    ...track,
    id: otherTrackId,
    uri: 'spotify:track:' + otherTrackId,
    name: 'Blue in Green',
    artists: [{ name: 'Miles Davis' }],
    album: { name: 'Kind of Blue' },
  }
  const fillers = Array.from({ length: 78 }, (_, index) => {
    const id = String(index + 1).padStart(22, '0')
    return {
      ...track,
      id,
      uri: 'spotify:track:' + id,
      name: 'Fixture song ' + (index + 1),
      artists: [{ name: 'Fixture musician' }],
    }
  })
  const sourceItems = [track, ...fillers, otherTrack, track]
  const { writes, playlists } = await mockSpotify(page, { sourceItems })

  const playlistTracks = (id: string) =>
    playlists.find((item) => item.id === id)?.items.map(({ uri }) => uri)
  const sourceOrder = sourceItems.map(({ uri }) => uri)
  const filteredOrder = sourceItems
    .filter(({ id }) => id !== track.id)
    .map(({ uri }) => uri)
  const managed = (name: string) =>
    page.getByRole('row').filter({
      has: page.getByRole('link', { name, exact: true }),
    })
  const navigation = page.getByRole('navigation', {
    name: isMobile ? 'Mobile navigation' : 'Main navigation',
  })

  await page.goto('./')
  await navigation
    .getByRole('link', { name: 'Clean playlist sync', exact: true })
    .click()
  expect(writes).toHaveLength(0)
  for (const [name, id] of [
    ['Road trip clean A', 'cleancopy'],
    ['Road trip clean B', 'cleancopy2'],
  ]) {
    await page
      .getByRole('combobox', { name: 'Source', exact: true })
      .selectOption('source')
    await page.getByRole('textbox', { name: /Destination name/ }).fill(name)
    await page.getByRole('button', { name: 'Create and refresh' }).click()
    await expect(managed(name)).toBeVisible()
    await expect.poll(() => playlistTracks(id)).toEqual(sourceOrder)
    await expect(
      managed(name).getByRole('button', { name: 'Manage', exact: true }),
    ).toBeEnabled()
  }

  const firstCopy = managed('Road trip clean A')
  await firstCopy.getByRole('button', { name: 'Manage', exact: true }).click()
  const songs = page.getByRole('region', { name: 'Songs in clean playlist' })
  const songSearch = songs.getByLabel('Search songs')
  await expect(songSearch).toBeVisible()
  const exclude = songs.getByRole('button', { name: 'Exclude', exact: true })
  await expect(exclude).toHaveCount(50)
  await expect(songs.getByText('Blue in Green', { exact: true })).toHaveCount(0)
  const pages = songs.getByRole('navigation', { name: 'Song pages' })
  await pages.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(exclude).toHaveCount(31)
  await expect(songs.getByText('Blue in Green', { exact: true })).toBeVisible()
  await pages.getByRole('button', { name: 'Previous', exact: true }).click()
  await expect(exclude).toHaveCount(50)
  for (const query of ['Blue in Green', 'Miles Davis']) {
    await songSearch.fill(query)
    await expect(songs.getByText('Blue in Green', { exact: true })).toBeVisible()
    await expect(exclude).toHaveCount(1)
  }
  await songSearch.fill('Coldplay')
  await expect(exclude).toHaveCount(2)
  await expect(songs.getByText('Blue in Green', { exact: true })).toHaveCount(0)
  expect(writes).toHaveLength(2)
  if (isMobile) {
    const fitsViewport = await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    )
    expect(fitsViewport).toBe(true)
  }
  await exclude.first().click()
  await expect.poll(() => playlistTracks('cleancopy')).toEqual(filteredOrder)
  expect(playlistTracks('source')).toEqual(sourceOrder)
  expect(playlistTracks('cleancopy2')).toEqual(sourceOrder)
  expect(writes.slice(2)).toEqual([
    { id: 'cleancopy', method: 'DELETE', uris: [track.uri] },
  ])

  await navigation.getByRole('link', { name: 'Overview', exact: true }).click()
  await page
    .getByRole('link', { name: /Road trip clean A.*Manage songs/ })
    .click()
  await expect(page).toHaveURL(/#\/sync\/cleancopy$/)
  await page.reload()
  await expect(songSearch).toBeVisible()
  const restore = page.getByRole('button', {
    name: 'Restore and refresh',
    exact: true,
  })
  await expect(restore).toBeVisible()
  await songs.getByRole('button', { name: 'Reload songs', exact: true }).click()
  await songSearch.fill('Coldplay')
  await expect(songs.getByText('No songs match this search.')).toBeVisible()
  await firstCopy.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(firstCopy.getByRole('cell', { name: /no-change$/ })).toBeVisible()
  expect(writes).toHaveLength(3)

  await restore.click()
  await expect.poll(() => playlistTracks('cleancopy')).toEqual(sourceOrder)
  expect(playlistTracks('source')).toEqual(sourceOrder)
  expect(playlistTracks('cleancopy2')).toEqual(sourceOrder)
  expect(writes.slice(3)).toEqual([
    { id: 'cleancopy', method: 'PUT', uris: sourceOrder },
  ])
})

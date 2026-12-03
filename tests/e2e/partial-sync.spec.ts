import { expect, test, type Page } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

const clientId = 'a'.repeat(32)
const tracks = Array.from({ length: 103 }, (_, index) => {
  const id = String(index + 1).padStart(22, '0')
  return {
    id,
    uri: `spotify:track:${id}`,
    type: 'track',
    name: `Song ${index + 1}`,
    artists: [{ name: 'Test artist' }],
    album: { name: 'Test album' },
    duration_ms: 200000,
    explicit: index === 101,
    is_local: false,
  }
})

async function mockPartialSync(
  page: Page,
  interruption:
    | 'server-error'
    | 'rate-limit'
    | 'previous-snapshot'
    | 'persistent-snapshot-mismatch' = 'server-error',
) {
  const source = {
    id: 'source',
    name: 'Long source',
    owner: { id: 'user' },
    snapshot_id: 's1',
  }
  const destination = {
    id: 'clean',
    name: 'Long source (Clean)',
    owner: { id: 'user' },
    snapshot_id: 'd1',
  }
  const playlists = [source]
  const sourceTracks =
    interruption === 'persistent-snapshot-mismatch'
      ? Array.from({ length: 1180 }, (_, index) => tracks[index % 100])
      : tracks
  const destinationItems: typeof tracks = []
  const writes: { id: string; uris: string[] }[] = []
  let denyPlaylistList = false
  let returnedPreviousSnapshot = false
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
      json: { access_token: 'mock-access', expires_in: 3600 },
    }),
  )
  await page.route('https://api.spotify.com/v1/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    const headers = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
    }
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers })
    const json = (body: unknown) => route.fulfill({ headers, json: body })
    const path = url.pathname
    if (path === '/v1/me')
      return json({ id: 'user', display_name: 'Test listener' })
    if (path === '/v1/me/playlists' && method === 'GET' && denyPlaylistList)
      return route.fulfill({
        status: 403,
        headers,
        json: { error: { status: 403 } },
      })
    if (path === '/v1/me/playlists' && method === 'GET')
      return json({
        items: playlists,
        offset: 0,
        total: playlists.length,
        next: null,
      })
    if (path === '/v1/me/playlists' && method === 'POST') {
      expect(request.postDataJSON()).toMatchObject({
        name: destination.name,
        public: false,
      })
      playlists.push(destination)
      return json(destination)
    }
    const match = path.match(/^\/v1\/playlists\/(source|clean)(\/items)?$/)
    if (match) {
      const id = match[1]
      if (!match[2]) {
        if (
          interruption === 'previous-snapshot' &&
          id === 'clean' &&
          writes.length === 1 &&
          !returnedPreviousSnapshot
        ) {
          returnedPreviousSnapshot = true
          return json({ ...destination, snapshot_id: 'd1' })
        }
        return json(id === 'source' ? source : destination)
      }
      if (method !== 'GET') {
        expect(id).toBe('clean')
        const uris = (request.postDataJSON() as { uris: string[] }).uris
        writes.push({ id, uris })
        if (writes.length === 2 && interruption === 'rate-limit')
          return route.fulfill({
            status: 429,
            headers: {
              ...headers,
              'retry-after': '1',
              'access-control-expose-headers': 'retry-after',
            },
            json: { error: { status: 429 } },
          })
        if (writes.length === 2 && interruption === 'server-error')
          return route.fulfill({
            status: 503,
            headers,
            json: { error: { status: 503 } },
          })
        destinationItems.push(
          ...uris.map((uri) => tracks.find((track) => track.uri === uri)!),
        )
        destination.snapshot_id = `d${writes.length + 1}`
        return json({
          snapshot_id:
            interruption === 'persistent-snapshot-mismatch'
              ? `ack-${writes.length}`
              : destination.snapshot_id,
        })
      }
      // One unsupported source occurrence is also reported; 102 remain after filtering.
      const items =
        id === 'source'
          ? [...sourceTracks.map((item) => ({ item })), { item: null }]
          : destinationItems.map((item) => ({ item }))
      const offset = Number(url.searchParams.get('offset') ?? 0)
      const batch = items.slice(offset, offset + 50)
      const next =
        offset + batch.length < items.length
          ? `${url.origin}${path}?limit=50&offset=${offset + batch.length}`
          : null
      return json({ items: batch, offset, total: items.length, next })
    }
    return route.fulfill({ status: 404, headers, json: {} })
  })
  return {
    writes,
    sourceTracks,
    destinationItems,
    blockSourcePicker: () => {
      denyPlaylistList = true
    },
  }
}

for (const interruption of [
  'rate-limit',
  'previous-snapshot',
  'persistent-snapshot-mismatch',
] as const) {
  test(`finishes a multi-batch clean copy after ${interruption} at the 100-track boundary`, async ({
    page,
  }) => {
    const { writes, destinationItems, sourceTracks } = await mockPartialSync(
      page,
      interruption,
    )
    await page.goto('#/sync')
    await page
      .getByRole('combobox', { name: 'Source', exact: true })
      .selectOption('source')
    await page.getByRole('button', { name: 'Create and refresh' }).click()
    await expect(
      page.getByText('Destination synced and verified.'),
    ).toBeVisible({ timeout: 25_000 })
    if (interruption === 'rate-limit') {
      await expect(
        page.getByText(/Spotify returned HTTP 429 on 1 write request/),
      ).toBeVisible()
    }
    const expected = sourceTracks.filter((track) => !track.explicit)
    if (interruption === 'rate-limit') {
      expect(writes.map(({ uris }) => uris.length)).toEqual([100, 2, 2])
    } else {
      expect(writes.flatMap(({ uris }) => uris)).toEqual(
        expected.map(({ uri }) => uri),
      )
    }
    expect(destinationItems).toEqual(expected)
  })
}

test('inspects a partial sync after reload and resumes the same playlist on Refresh', async ({
  page,
}) => {
  const { writes, destinationItems, blockSourcePicker } =
    await mockPartialSync(page)
  let releaseBatch!: () => void
  const batchGate = new Promise<void>((resolve) => {
    releaseBatch = resolve
  })
  await page.route('**/playlists/clean/items', async (route) => {
    if (route.request().method() === 'POST' && writes.length === 1)
      await batchGate
    await route.fallback()
  })
  await page.goto('#/sync')
  await page
    .getByRole('combobox', { name: 'Source', exact: true })
    .selectOption('source')
  await page.getByRole('button', { name: 'Create and refresh' }).click()
  try {
    const progress = page.getByRole('progressbar', {
      name: /Adding tracks 101–102/,
    })
    await expect(progress).toBeVisible()
    await expect(progress).toHaveAttribute('value', '100')
    await expect(progress).toHaveAttribute('max', '102')
    await page.evaluate(() => {
      window.location.hash = '#/activity'
    })
    await expect(
      page.getByRole('heading', { name: 'Activity', exact: true }),
    ).toBeVisible()
    await expect(progress).toHaveAttribute('value', '100')
    await page
      .getByRole('link', { name: 'Return to Clean Playlist Sync' })
      .click()
    await expect(
      page.getByRole('heading', { name: 'Clean Playlist Sync', exact: true }),
    ).toBeVisible()
  } finally {
    releaseBatch()
  }
  await expect.poll(() => writes.length).toBe(2)
  expect(writes.map((item) => item.uris.length)).toEqual([100, 2])
  expect(destinationItems).toHaveLength(100)
  const diagnostics = page.getByRole('region', { name: 'Sync run diagnostics' })
  await expect(
    diagnostics.getByText('Checking an uncertain write'),
  ).toBeVisible()
  await expect(diagnostics.getByText(/HTTP 503/)).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    })
  })
  await diagnostics.getByRole('button', { name: 'Copy run summary' }).click()
  const summary = diagnostics.getByRole('textbox', { name: 'Run summary' })
  await expect(summary).toHaveValue(/Status: partial/)
  await expect(summary).toHaveValue(/HTTP 503/)
  await expect(summary).not.toHaveValue(
    /spotify:track:|Test artist|Long source/,
  )
  await expect(page.getByRole('progressbar')).toHaveCount(0)
  const row = page.getByRole('row').filter({ hasText: 'Long source (Clean)' })
  await expect(row.getByRole('cell').nth(0)).toContainText('100 tracks')
  await expect(row.getByRole('cell').nth(1)).toContainText('104 tracks')
  await expect(
    diagnostics.getByText(
      /Source items: 104 · Planned output: 102 · Destination observed: 100/,
    ),
  ).toBeVisible()
  await expect(
    diagnostics.getByText(/1 acknowledged of 2 planned · 2 attempted/),
  ).toBeVisible()
  await diagnostics
    .getByText('Track decisions (104 occurrences)', { exact: true })
    .click()
  await diagnostics
    .getByRole('combobox', { name: 'Filter track decisions' })
    .selectOption('excluded-explicit')
  await expect(diagnostics.getByText('Song 102', { exact: true })).toBeVisible()
  await diagnostics
    .getByRole('combobox', { name: 'Filter track decisions' })
    .selectOption('skipped-non-track')
  await expect(
    diagnostics
      .getByText('Skipped unsupported playlist item', { exact: true })
      .last(),
  ).toBeVisible()
  blockSourcePicker()
  await page.goto('#/activity')
  await page.reload()
  const entry = page
    .getByRole('listitem')
    .filter({ hasText: 'Long source (Clean)' })
    .first()
  await expect(entry.getByText(/HTTP 503/)).toBeVisible()
  await entry.getByRole('link', { name: 'Open managed playlist' }).click()
  await expect(
    page.getByRole('cell', { name: 'Pending verification' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Inspect destination' }).click()
  const inspection = page.getByRole('region', {
    name: 'Destination inspection',
  })
  await expect(
    inspection.getByText('Live destination: 100 items at inspection time.'),
  ).toBeVisible()
  await expect(
    inspection.getByText(/Full planned destination: 102 items/),
  ).toBeVisible()
  await expect(
    inspection.getByText(/100 of 102 planned tracks were present in order/),
  ).toBeVisible()
  await expect(
    inspection.getByRole('heading', {
      name: 'Missing from live destination: 2 occurrence(s)',
    }),
  ).toBeVisible()
  await expect(
    inspection.getByText(`spotify:track:${tracks[100].id}`),
  ).toBeVisible()
  await expect(
    inspection.getByText(`spotify:track:${tracks[102].id}`),
  ).toBeVisible()
  const downloadPromise = page.waitForEvent('download')
  await inspection
    .getByRole('button', { name: 'Download inspection CSV' })
    .click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/\.csv$/)
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk))
  const csv = Buffer.concat(chunks).toString()
  expect(csv).toContain('Missing from live destination')
  expect(csv).toContain(tracks[102].uri)
  expect(writes).toHaveLength(2)
  expect(destinationItems).toHaveLength(100)

  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByText('Destination synced and verified.')).toBeVisible()
  await expect(row.getByRole('cell').nth(0)).toContainText('102 tracks')
  expect(writes).toHaveLength(3)
  expect(writes[2].uris).toEqual([tracks[100].uri, tracks[102].uri])
  expect(destinationItems).toEqual(tracks.filter((track) => !track.explicit))
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LIKED_SONGS_ID,
  SpotifyAuth,
  SpotifyError,
  waitForSpotifyRateLimit,
  SpotifyService,
} from '../../src/services/spotify'
import { SpotifyClient } from '../../src/services/spotify/client'

function harness() {
  const credentials = {
    accessToken: vi.fn(async (rejected?: string) =>
      rejected ? 'fresh' : 'initial',
    ),
    logout: vi.fn(),
  }
  const request = vi.fn<typeof fetch>()
  const wait = vi.fn(async (_ms: number) => {
    void _ms
  })
  return {
    credentials,
    request,
    wait,
    api: new SpotifyService(
      credentials,
      new SpotifyClient(credentials, request, wait),
    ),
  }
}

const playlist = {
  id: 'list',
  name: 'Test playlist',
  owner: { id: 'owner' },
  snapshot_id: 'snapshot',
}
const track = {
  id: 'track',
  uri: 'spotify:track:track',
  type: 'track',
  name: 'Test track',
  explicit: false,
  artists: [{ name: 'Test artist' }],
  album: { name: 'Test album' },
  duration_ms: 5000,
}

describe('Spotify API', () => {
  it('keeps duplicates, episodes, and missing items across a complete, stable read', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json(playlist))
      .mockResolvedValueOnce(
        Response.json({
          offset: 0,
          total: 4,
          items: [{ item: track }, { item: track }],
          next: 'https://api.spotify.com/v1/playlists/list/items?offset=2&limit=50',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          offset: 2,
          total: 4,
          items: [
            { item: { type: 'episode', uri: 'spotify:episode:episode' } },
            { item: null },
          ],
          next: null,
        }),
      )
      .mockResolvedValueOnce(Response.json(playlist))
    const onPage = vi.fn()
    const result = await api.readPlaylist('list', undefined, onPage)
    expect(onPage.mock.calls).toEqual([[2, 4], [4, 4]])
    expect(result.playlist.snapshotId).toBe('snapshot')
    expect(result.items.map((item) => [item.uri, item.track?.id])).toEqual([
      ['spotify:track:track', 'track'],
      ['spotify:track:track', 'track'],
      ['spotify:episode:episode', undefined],
      [null, undefined],
    ])
  })

  it('uses playlist user IDs to distinguish owned playlists from followed ones', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(
        Response.json({ id: 'owner', account_id: 'stable' }),
      )
      .mockResolvedValueOnce(
        Response.json({
          offset: 0,
          total: 2,
          items: [
            playlist,
            { ...playlist, id: 'followed', owner: { id: 'stable' } },
          ],
          next: null,
        }),
      )
    await expect(api.ownedPlaylists()).resolves.toMatchObject([
      { id: 'list', ownerId: 'owner' },
    ])
  })

  it('reads current and legacy owned playlist totals without guessing missing counts', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json({ id: 'owner' }))
      .mockResolvedValueOnce(
        Response.json({
          offset: 0,
          total: 4,
          next: null,
          items: [
            { ...playlist, items: { total: 0 }, tracks: { total: 10 } },
            { ...playlist, id: 'legacy', tracks: { total: 55 } },
            {
              ...playlist,
              id: 'fallback',
              items: { total: -1 },
              tracks: { total: 125 },
            },
            {
              ...playlist,
              id: 'unknown',
              items: { total: '99' },
              tracks: { total: 2.5 },
            },
          ],
        }),
      )
    const owned = await api.ownedPlaylists()
    expect(owned.map(({ total }) => total)).toEqual([0, 55, 125, undefined])
  })

  it('uses one lightweight page for each count and rejects an invalid total', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(
        Response.json({ total: 876, next: 'unused', items: [{ track }] }),
      )
      .mockResolvedValueOnce(Response.json({ total: 0 }))
      .mockResolvedValueOnce(Response.json({ total: '4' }))
    await expect(api.likedSongsCount()).resolves.toBe(876)
    await expect(api.playlistCount('list')).resolves.toBe(0)
    await expect(api.likedSongsCount()).rejects.toThrow('valid item count')
    expect(request).toHaveBeenCalledTimes(3)
    const likedUrl = new URL(String(request.mock.calls[0][0]))
    expect(likedUrl.pathname).toBe('/v1/me/tracks')
    expect(likedUrl.searchParams.get('limit')).toBe('1')
    const playlistUrl = new URL(String(request.mock.calls[1][0]))
    expect(playlistUrl.pathname).toBe('/v1/playlists/list/items')
    expect(playlistUrl.searchParams.get('limit')).toBe('1')
    expect(playlistUrl.searchParams.get('fields')).toBe('total')
    expect(
      request.mock.calls.every(([, options]) => options?.method === 'GET'),
    ).toBe(true)
  })

  it('rejects a changed snapshot and incomplete pagination', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json(playlist))
      .mockResolvedValueOnce(
        Response.json({ offset: 0, total: 0, items: [], next: null }),
      )
      .mockResolvedValueOnce(
        Response.json({ ...playlist, snapshot_id: 'changed' }),
      )
      .mockResolvedValueOnce(Response.json(playlist))
      .mockResolvedValueOnce(
        Response.json({
          offset: 0,
          total: 2,
          items: [{ item: track }],
          next: null,
        }),
      )
    await expect(api.readPlaylist('list')).rejects.toMatchObject({
      status: 409,
    })
    await expect(api.readPlaylist('list')).rejects.toThrow(
      'incomplete or inconsistent',
    )
  })

  it('refuses pagination redirects to other origins', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json(playlist))
      .mockResolvedValueOnce(
        Response.json({
          offset: 0,
          total: 2,
          items: [{ item: track }],
          next: 'https://other.invalid/v1/playlists/list/items?offset=1',
        }),
      )
    const onPage = vi.fn()
    await expect(api.readPlaylist('list', undefined, onPage)).rejects.toThrow(
      'incomplete or inconsistent',
    )
    expect(onPage).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('refreshes a rejected access token on reads and honors a short Retry-After', async () => {
    const { request, wait, api, credentials } = harness()
    request
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { 'Retry-After': '2' } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: 'owner',
          account_id: 'account',
          display_name: 'Test profile',
        }),
      )
    await expect(api.me()).resolves.toEqual({
      id: 'account',
      userId: 'owner',
      name: 'Test profile',
    })
    expect(credentials.accessToken).toHaveBeenCalledWith('initial')
    expect(wait).toHaveBeenCalledTimes(1)
    expect(wait.mock.calls[0]?.[0]).toBeGreaterThan(0)
  })

  it.each([undefined, '1.5', '-1'])(
    'uses a fallback for a GET with an unusable retry header (%s)',
    async (value) => {
      const { request, wait, api } = harness()
      request
        .mockResolvedValueOnce(
          new Response(null, {
            status: 429,
            headers: value === undefined ? {} : { 'Retry-After': value },
          }),
        )
        .mockResolvedValueOnce(Response.json({ id: 'owner' }))
      await expect(api.me()).resolves.toMatchObject({ id: 'owner' })
      expect(wait.mock.calls[0][0]).toBeGreaterThanOrEqual(29_000)
      expect(wait.mock.calls[0][0]).toBeLessThanOrEqual(30_000)
    },
  )

  it('limits each GET to 60 seconds of temporary throttling waits', async () => {
    const { request, wait, api } = harness()
    for (let i = 0; i < 2; i++) {
      request.mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { 'Retry-After': '40' },
        }),
      )
    }
    await expect(api.me()).rejects.toMatchObject({
      reason: 'RATE_LIMITED',
      rateLimitSource: 'response',
      retryAfterSeconds: 40,
    })
    expect(wait).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('surfaces quota exhaustion immediately', async () => {
    const { request, api } = harness()
    request.mockResolvedValueOnce(
      Response.json({ error: { reason: 'QUOTA_EXCEEDED' } }, { status: 429 }),
    )
    await expect(api.me()).rejects.toMatchObject({
      message:
        'The Spotify developer account’s API quota is exhausted. Try again later.',
      reason: 'QUOTA_EXCEEDED',
      status: 429,
      retryAfterSeconds: undefined,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('returns known rate-limit details and never replays the rejected write', async () => {
    const { request, api } = harness()
    request.mockResolvedValueOnce(
      Response.json(
        { error: { message: 'untrusted response text' } },
        { status: 429, headers: { 'Retry-After': '90' } },
      ),
    )
    for (let i = 0; i < 2; i++) {
      await expect(api.append('list', [track.uri])).rejects.toMatchObject({
        status: 429,
        reason: 'RATE_LIMITED',
        retryAfterSeconds: 90,
        message:
          'Spotify is rate limiting requests. Retry in about 90 seconds.',
      })
    }
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('preserves the HTTP status when a successful response cannot confirm the write', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json({}, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({ snapshot_id: 'added' }, { status: 201 }),
      )
    await expect(api.replace('list', [track.uri])).rejects.toMatchObject({
      status: 200,
    })
    await expect(api.append('list', [track.uri])).rejects.toMatchObject({
      status: 204,
    })
    await expect(api.append('list', [track.uri])).resolves.toBe('added')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('removes one track URI from a playlist against its observed snapshot', async () => {
    const { request, api } = harness()
    request.mockResolvedValueOnce(Response.json({ snapshot_id: 'new' }))
    await expect(api.remove('list', track.uri, 'previous')).resolves.toBe('new')
    const [url, options] = request.mock.calls[0]
    expect(String(url)).toBe('https://api.spotify.com/v1/playlists/list/items')
    expect(options).toMatchObject({ method: 'DELETE', headers: { 'Content-Type': 'application/json' } })
    expect(JSON.parse(String(options?.body))).toEqual({ items: [{ uri: track.uri }], snapshot_id: 'previous' })
  })

  it('validates a targeted removal and does not replay an unconfirmed response', async () => {
    const { request, api } = harness()
    await expect(api.remove('list', 'spotify:episode:episode', 'previous')).rejects.toThrow('valid Spotify track URI')
    await expect(api.remove('list', track.uri, '')).rejects.toThrow('playlist version')
    await expect(api.remove(LIKED_SONGS_ID, track.uri, 'previous')).rejects.toThrow('ID is invalid')
    expect(request).not.toHaveBeenCalled()
    request.mockResolvedValueOnce(Response.json({}, { status: 200 }))
    await expect(api.remove('list', track.uri, 'previous')).rejects.toMatchObject({ status: 200 })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('submits each write once, surfaces uncertain results, and enforces size limits', async () => {
    const { request, api } = harness()
    request
      .mockRejectedValueOnce(new Error('simulated network failure'))
      .mockResolvedValueOnce(Response.json(playlist, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ snapshot_id: 'new' }))
    await expect(api.append('list', ['spotify:track:track'])).rejects.toThrow(
      'did not confirm',
    )
    expect(request).toHaveBeenCalledTimes(1)
    await expect(
      api.replace('list', Array(101).fill('spotify:track:track')),
    ).rejects.toThrow('100')
    expect(request).toHaveBeenCalledTimes(1)
    await expect(api.createPlaylist('Private test')).resolves.toMatchObject({
      id: 'list',
    })
    expect(request.mock.calls[1]?.[1]?.body).toBe(
      '{"name":"Private test","public":false}',
    )
    await expect(api.replace('list', [])).resolves.toBe('new')
    expect(request.mock.calls[2]?.[1]).toMatchObject({
      method: 'PUT',
      body: '{"uris":[]}',
    })
  })
})

describe('Spotify Liked Songs', () => {
  const profile = { id: 'owner', account_id: 'stable' }
  const account = { id: 'stable', userId: 'owner', name: 'Test profile' }
  const secondTrack = { ...track, id: 'other', uri: 'spotify:track:other' }

  it('verifies ownership, paginates, and fingerprints order and track metadata', async () => {
    const { request, api } = harness()
    const read = async (tracks: unknown[], onPage?: (completed: number, total: number) => void) => {
      request
        .mockResolvedValueOnce(Response.json(profile))
        .mockResolvedValueOnce(
          Response.json({
            offset: 0,
            total: 2,
            items: [{ track: tracks[0] }],
            next: 'https://api.spotify.com/v1/me/tracks?offset=1&limit=50',
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            offset: 1,
            total: 2,
            items: [{ track: tracks[1] }],
            next: null,
          }),
        )
        .mockResolvedValueOnce(Response.json(profile))
      return api.readLikedSongs(account, undefined, onPage)
    }
    const onPage = vi.fn()
    const original = await read([track, secondTrack], onPage)
    expect(onPage.mock.calls).toEqual([[1, 2], [2, 2]])
    expect(original.playlist).toEqual({
      id: LIKED_SONGS_ID,
      name: 'Liked Songs',
      ownerId: 'owner',
      snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(original.items.map((item) => item.uri)).toEqual([
      track.uri,
      secondTrack.uri,
    ])
    expect((await read([track, secondTrack])).playlist.snapshotId).toBe(
      original.playlist.snapshotId,
    )
    expect((await read([secondTrack, track])).playlist.snapshotId).not.toBe(
      original.playlist.snapshotId,
    )
    expect(
      (await read([{ ...track, explicit: true }, secondTrack])).playlist
        .snapshotId,
    ).not.toBe(original.playlist.snapshotId)
    expect(String(request.mock.calls[1][0])).toBe(
      'https://api.spotify.com/v1/me/tracks?limit=50&offset=0',
    )
    expect(String(request.mock.calls[2][0])).toBe(
      'https://api.spotify.com/v1/me/tracks?limit=50&offset=1',
    )
  })

  it('fails closed for an account change or an incomplete saved-tracks page', async () => {
    const { request, api } = harness()
    request
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(
        Response.json({ offset: 0, total: 0, items: [], next: null }),
      )
      .mockResolvedValueOnce(
        Response.json({ id: 'otherUser', account_id: 'otherAccount' }),
      )
      .mockResolvedValueOnce(Response.json(profile))
      .mockResolvedValueOnce(
        Response.json({ offset: 0, total: 2, items: [{ track }], next: null }),
      )
    await expect(api.readLikedSongs(account)).rejects.toMatchObject({
      status: 409,
    })
    await expect(api.readLikedSongs(account)).rejects.toThrow(
      'incomplete or inconsistent',
    )
  })

  it('rejects its virtual source ID for playlist mutations', async () => {
    const { request, api } = harness()
    await expect(api.append(LIKED_SONGS_ID, [track.uri])).rejects.toThrow(
      'invalid',
    )
    await expect(api.replace(LIKED_SONGS_ID, [])).rejects.toThrow('invalid')
    expect(request).not.toHaveBeenCalled()
  })
})

function authHarness() {
  const values = new Map<string, string>()
  const session = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  }
  const base = 'http://127.0.0.1:5173'
  const history = { state: null, replaceState: vi.fn() }
  const location = {
    href: base + '/',
    origin: base,
    pathname: '/',
    assign: vi.fn(),
  }
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('sessionStorage', session)
  vi.stubGlobal('window', { history, location })
  vi.stubGlobal('fetch', request)
  return {
    location,
    history,
    request,
    values,
    auth: new SpotifyAuth('a'.repeat(32)),
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('Spotify PKCE', () => {
  it('cleans callback parameters and rejects an unexpected state before exchanging the code', async () => {
    const { auth, request, location, history } = authHarness()
    await auth.beginLogin()
    location.href += '?code=untrusted&state=wrong&other=keep#/settings'
    await expect(auth.completeCallback()).rejects.toThrow(
      'could not be verified',
    )
    expect(history.replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/?other=keep#/settings',
    )
    expect(request).not.toHaveBeenCalled()
  })

  it('exchanges an S256 login once, refreshes the session, and clears an expired refresh token', async () => {
    const { auth, request, location } = authHarness()
    await auth.beginLogin()
    const authorization = new URL(location.assign.mock.calls[0][0])
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorization.searchParams.get('scope')?.split(' ')).toContain(
      'user-library-read',
    )
    location.href +=
      '?code=trusted&state=' + authorization.searchParams.get('state')
    request
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'access',
          refresh_token: 'refresh',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ error: 'invalid_grant' }, { status: 400 }),
      )
    await expect(
      Promise.all([auth.completeCallback(), auth.completeCallback()]),
    ).resolves.toEqual([true, true])
    expect(request).toHaveBeenCalledTimes(1)
    const form = request.mock.calls[0]?.[1]?.body as URLSearchParams
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(form.get('code_verifier')!),
    )
    expect(authorization.searchParams.get('code_challenge')).toBe(
      Buffer.from(digest).toString('base64url'),
    )
    expect(await auth.accessToken()).toBe('access')
    expect(auth.hasSession()).toBe(true)
    expect(auth.hasLibraryReadScope()).toBe(true)
    await expect(auth.accessToken('access')).rejects.toMatchObject({
      status: 401,
    })
    expect(auth.hasSession()).toBe(false)
    expect(auth.hasLibraryReadScope()).toBe(false)
  })

  it.each([
    ['older pending authorization', true, undefined],
    ['an explicit partial grant', false, 'playlist-read-private'],
  ])(
    'leaves library access unconfirmed for %s',
    async (_case, legacy, scope) => {
      const { auth, request, location, values } = authHarness()
      await auth.beginLogin()
      const authorization = new URL(location.assign.mock.calls[0][0])
      if (legacy) {
        const key = [...values.keys()].find((entry) =>
          entry.endsWith(':pending'),
        )!
        const { requestedScopes, ...pending } = JSON.parse(values.get(key)!)
        expect(requestedScopes).toContain('user-library-read')
        values.set(key, JSON.stringify(pending))
      }
      location.href +=
        '?code=trusted&state=' + authorization.searchParams.get('state')
      request
        .mockResolvedValueOnce(
          Response.json({
            access_token: 'access',
            refresh_token: 'refresh',
            expires_in: 3600,
            scope,
          }),
        )
        .mockResolvedValueOnce(
          Response.json({ access_token: 'refreshed', expires_in: 3600 }),
        )
      await expect(auth.completeCallback()).resolves.toBe(true)
      expect(auth.hasLibraryReadScope()).toBe(false)
      await expect(auth.accessToken('access')).resolves.toBe('refreshed')
      expect(auth.hasLibraryReadScope()).toBe(false)
    },
  )

  it('deduplicates concurrent refreshes and uses the rotated token thereafter', async () => {
    const { auth, request, location } = authHarness()
    await auth.beginLogin()
    const authorization = new URL(location.assign.mock.calls[0][0])
    location.href +=
      '?code=trusted&state=' + authorization.searchParams.get('state')
    request
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'first',
          refresh_token: 'original',
          expires_in: 3600,
          scope: 'playlist-read-private user-library-read',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          access_token: 'second',
          refresh_token: 'rotated',
          expires_in: 3600,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ access_token: 'third', expires_in: 3600 }),
      )
    await auth.completeCallback()
    expect(auth.hasLibraryReadScope()).toBe(true)
    expect(new SpotifyAuth('a'.repeat(32)).hasLibraryReadScope()).toBe(true)
    await expect(
      Promise.all([auth.accessToken('first'), auth.accessToken('first')]),
    ).resolves.toEqual(['second', 'second'])
    expect(request).toHaveBeenCalledTimes(2)
    expect(auth.hasLibraryReadScope()).toBe(true)
    await expect(auth.accessToken('second')).resolves.toBe('third')
    expect(
      (request.mock.calls[2]?.[1]?.body as URLSearchParams).get(
        'refresh_token',
      ),
    ).toBe('rotated')
    auth.logout()
    expect(auth.hasLibraryReadScope()).toBe(false)
  })
})


describe('Shared Spotify rate-limit wait', () => {
  it('waits for a missing-header fallback and declines quota or longer delays', async () => {
    vi.useFakeTimers()
    try {
      await expect(waitForSpotifyRateLimit(new SpotifyError('quota', 429, 'QUOTA_EXCEEDED', 1))).resolves.toBe(false)
      await expect(waitForSpotifyRateLimit(new SpotifyError('long', 429, 'RATE_LIMITED', 61))).resolves.toBe(false)
      const completed = vi.fn()
      const pending = waitForSpotifyRateLimit(new SpotifyError('temporary', 429, 'RATE_LIMITED')).then(completed)
      await vi.advanceTimersByTimeAsync(29_999)
      expect(completed).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(completed).toHaveBeenCalledWith(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels the wait without leaving an active timer', async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const pending = waitForSpotifyRateLimit(
        new SpotifyError('temporary', 429, 'RATE_LIMITED', 60), controller.signal,
      )
      const check = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      controller.abort()
      await check
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

import type { SpotifyCredentials } from './auth'
import { SpotifyError } from './errors'

export const SPOTIFY_API_URL = 'https://api.spotify.com'

const errorMessages: Record<number, string> = {
  400: 'Spotify rejected the request. Check the playlist or track details.',
  401: 'The Spotify session expired. Connect again if the problem persists.',
  403: 'Spotify denied access. Check playlist ownership, app access, and the app owner’s Premium subscription.',
  404: 'Spotify could not find that playlist or track, or it is unavailable.',
  429: 'Spotify is rate limiting requests. Wait and try again.',
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function retryDelay(response: Response): number {
  const value = response.headers.get('Retry-After')?.trim()
  if (!value) return 1_000
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp)
    ? Math.max(0, timestamp - Date.now())
    : 1_000
}

export class SpotifyClient {
  private rateLimitedUntil = 0

  constructor(
    private readonly credentials: SpotifyCredentials,
    private readonly request = globalThis.fetch.bind(globalThis),
    private readonly wait = pause,
  ) {}

  async json(
    path: string,
    method: 'GET' | 'POST' | 'PUT' = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const url = new URL(path, SPOTIFY_API_URL)
    if (
      url.origin !== SPOTIFY_API_URL ||
      url.username ||
      url.password ||
      !url.pathname.startsWith('/v1/')
    ) {
      throw new SpotifyError('Spotify returned an invalid API URL.')
    }

    let rejectedToken: string | undefined
    let refreshed = false
    let retries = 0
    for (;;) {
      signal?.throwIfAborted()
      // Keep reads bounded, and avoid new requests before an observed Retry-After time.
      const remaining = this.rateLimitedUntil - Date.now()
      if (remaining > 10_000 || (method !== 'GET' && remaining > 0)) {
        throw new SpotifyError(errorMessages[429], 429)
      }
      if (remaining > 0) await this.wait(remaining)
      signal?.throwIfAborted()
      const token = await this.credentials.accessToken(rejectedToken)
      signal?.throwIfAborted()
      let response: Response
      try {
        response = await this.request(url, {
          method,
          headers: {
            Authorization: 'Bearer ' + token,
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: 'no-store',
          redirect: 'error',
          signal,
        })
      } catch {
        signal?.throwIfAborted()
        if (method === 'GET' && retries < 2) {
          await this.wait(250 * 2 ** retries++)
          continue
        }
        throw new SpotifyError(
          method === 'GET'
            ? 'Could not reach Spotify. Check your connection.'
            : 'Spotify did not confirm the write. Refresh the playlist before trying again.',
        )
      }

      if (response.ok) {
        try {
          return await response.json()
        } catch {
          throw new SpotifyError(
            method === 'GET'
              ? 'Spotify returned an unreadable response.'
              : 'Spotify did not confirm the write. Refresh the playlist before trying again.',
          )
        }
      }

      if (response.status === 401) {
        if (method === 'GET' && !refreshed) {
          refreshed = true
          rejectedToken = token
          continue
        }
        if (refreshed) this.credentials.logout()
      }

      if (response.status === 429) {
        const payload = (await response.json().catch(() => null)) as {
          reason?: unknown
          error?: { reason?: unknown }
        } | null
        const delay = retryDelay(response)
        this.rateLimitedUntil = Math.max(
          this.rateLimitedUntil,
          Date.now() + delay,
        )
        if (
          payload?.reason === 'QUOTA_EXCEEDED' ||
          payload?.error?.reason === 'QUOTA_EXCEEDED'
        ) {
          throw new SpotifyError(
            'The Spotify developer account’s API quota is exhausted. Try again later.',
            429,
          )
        }
        if (method === 'GET' && retries < 2 && delay <= 10_000) {
          retries++
          continue
        }
      }

      if (method === 'GET' && response.status >= 500 && retries < 2) {
        await this.wait(250 * 2 ** retries++)
        continue
      }
      throw new SpotifyError(
        errorMessages[response.status] ??
          (method === 'GET'
            ? 'Spotify could not complete the request.'
            : 'Spotify did not confirm the write. Refresh the playlist before trying again.'),
        response.status,
      )
    }
  }
}

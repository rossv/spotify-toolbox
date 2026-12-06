import type { SpotifyCredentials } from './auth'
import { SpotifyError, type SpotifyLimitReason } from './errors'

export const SPOTIFY_API_URL = 'https://api.spotify.com'

const errorMessages: Record<number, string> = {
  400: 'Spotify rejected the request. Check the playlist or track details.',
  401: 'The Spotify session expired. Connect again if the problem persists.',
  403: 'Spotify denied access. Check playlist ownership, app access, and the app owner’s Premium subscription.',
  404: 'Spotify could not find that playlist or track, or it is unavailable.',
}

const MAX_RATE_LIMIT_WAIT_MS = 60_000
const FALLBACK_RATE_LIMIT_WAIT_MS = 30_000

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Wait for one known temporary throttle. Callers own their retry budget. */
export async function waitForSpotifyRateLimit(
  error: unknown,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted()
  if (
    !(error instanceof SpotifyError) ||
    error.status !== 429 ||
    error.reason !== 'RATE_LIMITED'
  ) {
    return false
  }
  const ms =
    error.retryAfterSeconds === undefined
      ? FALLBACK_RATE_LIMIT_WAIT_MS
      : error.retryAfterSeconds * 1000
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_RATE_LIMIT_WAIT_MS)
    return false
  await pause(ms, signal)
  signal?.throwIfAborted()
  return true
}

interface RateLimit {
  until: number
  reason: SpotifyLimitReason
  hasRetryAfter: boolean
}

function rateLimitError(
  limit: RateLimit,
  source: 'response' | 'cooldown',
): SpotifyError {
  const retryAfterSeconds = limit.hasRetryAfter
    ? Math.max(0, Math.ceil((limit.until - Date.now()) / 1000))
    : undefined
  const message =
    limit.reason === 'QUOTA_EXCEEDED'
      ? 'The Spotify developer account’s API quota is exhausted.'
      : 'Spotify is rate limiting requests.'
  const action = retryAfterSeconds
    ? ' Retry in about ' + retryAfterSeconds + ' seconds.'
    : ' Try again later.'
  return new SpotifyError(
    message + action,
    429,
    limit.reason,
    retryAfterSeconds,
    source,
  )
}

function retryDelay(response: Response): number | undefined {
  const value = response.headers.get('Retry-After')?.trim()
  if (!value) return undefined
  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isSafeInteger(seconds * 1000) ? seconds * 1000 : undefined
  }
  // Date.parse also accepts strings like "1.5" as calendar dates.
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return undefined
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp)
    ? Math.max(0, timestamp - Date.now())
    : undefined
}

export class SpotifyClient {
  private rateLimit?: RateLimit

  constructor(
    private readonly credentials: SpotifyCredentials,
    private readonly request = globalThis.fetch.bind(globalThis),
    private readonly wait = pause,
  ) {}

  async json(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return (await this.jsonWithStatus(path, method, body, signal)).data
  }

  async jsonWithStatus(
    path: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ data: unknown; status: number }> {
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
    let rateLimitWaited = 0
    for (;;) {
      signal?.throwIfAborted()
      // Keep reads bounded, and avoid new requests before an observed Retry-After time.
      const limit = this.rateLimit
      const remaining = limit ? limit.until - Date.now() : 0
      if (
        limit &&
        remaining > 0 &&
        (rateLimitWaited + remaining > MAX_RATE_LIMIT_WAIT_MS ||
          method !== 'GET' ||
          limit.reason === 'QUOTA_EXCEEDED')
      ) {
        throw rateLimitError(limit, 'cooldown')
      }
      if (remaining > 0) {
        rateLimitWaited += remaining
        await this.wait(remaining, signal)
      }
      signal?.throwIfAborted()
      const token = await this.credentials.accessToken(rejectedToken)
      signal?.throwIfAborted()
      // A concurrent request may have extended the cooldown while we waited.
      if (this.rateLimit !== limit) continue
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
          await this.wait(250 * 2 ** retries++, signal)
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
          return { data: await response.json(), status: response.status }
        } catch {
          throw new SpotifyError(
            method === 'GET'
              ? 'Spotify returned an unreadable response.'
              : 'Spotify did not confirm the write. Refresh the playlist before trying again.',
            response.status,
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
        const retryAfter = retryDelay(response)
        signal?.throwIfAborted()
        const delay = retryAfter ?? FALLBACK_RATE_LIMIT_WAIT_MS
        const limit: RateLimit = {
          until: Date.now() + delay,
          hasRetryAfter: retryAfter !== undefined,
          reason:
            payload?.reason === 'QUOTA_EXCEEDED' ||
            payload?.error?.reason === 'QUOTA_EXCEEDED'
              ? 'QUOTA_EXCEEDED'
              : 'RATE_LIMITED',
        }
        if (!this.rateLimit || limit.until >= this.rateLimit.until) {
          this.rateLimit = limit
        }
        if (
          limit.reason === 'RATE_LIMITED' &&
          method === 'GET' &&
          retries < 2 &&
          rateLimitWaited + delay <= MAX_RATE_LIMIT_WAIT_MS
        ) {
          retries++
          continue
        }
        throw rateLimitError(limit, 'response')
      }

      if (method === 'GET' && response.status >= 500 && retries < 2) {
        await this.wait(250 * 2 ** retries++, signal)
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

import { SpotifyError } from './errors'

const ACCOUNTS_URL = 'https://accounts.spotify.com'
const LIBRARY_READ_SCOPE = 'user-library-read'
const SCOPES = [
  'playlist-read-private',
  'playlist-modify-private',
  'playlist-modify-public',
  LIBRARY_READ_SCOPE,
].join(' ')
const CALLBACK_PARAMS = ['code', 'state', 'error', 'error_description'] as const

interface PendingLogin {
  verifier: string
  state: string
  redirectUri: string
  startedAt: number
  requestedScopes: string
}

interface AccessToken {
  value: string
  expiresAt: number
}

export interface SpotifyCredentials {
  accessToken(rejectedToken?: string): Promise<string>
  logout(): void
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

function randomCode(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

export class SpotifyAuth implements SpotifyCredentials {
  private readonly sessionKey: string
  private readonly pendingKey: string
  private readonly scopesKey: string
  private access?: AccessToken
  private refreshRequest?: Promise<string>
  private callbackRequest?: Promise<boolean>
  private generation = 0

  constructor(
    private readonly clientId: string,
    private readonly redirectUri = window.location.origin +
      window.location.pathname,
  ) {
    const namespace =
      'spotify-toolbox:' + new URL(redirectUri).pathname + ':' + clientId
    this.sessionKey = namespace + ':refresh'
    this.pendingKey = namespace + ':pending'
    this.scopesKey = namespace + ':scopes'
  }

  hasSession(): boolean {
    return !!this.access || !!sessionStorage.getItem(this.sessionKey)
  }

  hasLibraryReadScope(): boolean {
    const scopes = sessionStorage.getItem(this.scopesKey)
    return (
      this.hasSession() &&
      (scopes?.split(/\s+/).includes(LIBRARY_READ_SCOPE) ?? false)
    )
  }

  async beginLogin(): Promise<void> {
    if (!/^[a-f0-9]{32}$/i.test(this.clientId)) {
      throw new SpotifyError('Enter a valid Spotify Client ID in Settings.')
    }
    const redirect = new URL(this.redirectUri)
    if (
      redirect.origin !== window.location.origin ||
      redirect.pathname !== window.location.pathname ||
      redirect.search ||
      redirect.hash ||
      (redirect.protocol !== 'https:' &&
        !(
          redirect.protocol === 'http:' &&
          ['127.0.0.1', '[::1]'].includes(redirect.hostname)
        ))
    ) {
      throw new SpotifyError(
        'Open the app at its registered HTTPS or loopback address.',
      )
    }

    const verifier = randomCode()
    const state = randomCode()
    const hash = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(verifier),
    )
    const pending: PendingLogin = {
      verifier,
      state,
      redirectUri: this.redirectUri,
      startedAt: Date.now(),
      requestedScopes: SCOPES,
    }
    sessionStorage.setItem(this.pendingKey, JSON.stringify(pending))
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      scope: pending.requestedScopes,
      code_challenge_method: 'S256',
      code_challenge: base64url(new Uint8Array(hash)),
      state,
    })
    window.location.assign(ACCOUNTS_URL + '/authorize?' + params)
  }

  completeCallback(): Promise<boolean> {
    // Share in-flight completion if application startup is invoked twice.
    return (this.callbackRequest ??= this.finishLogin())
  }

  private async finishLogin(): Promise<boolean> {
    const url = new URL(window.location.href)
    const query = url.searchParams
    if (!CALLBACK_PARAMS.some((param) => query.has(param))) return false

    const code = query.getAll('code')
    const state = query.getAll('state')
    const errors = query.getAll('error')
    for (const param of CALLBACK_PARAMS) query.delete(param)
    window.history.replaceState(
      window.history.state,
      '',
      url.pathname + url.search + url.hash,
    )

    const raw = sessionStorage.getItem(this.pendingKey)
    sessionStorage.removeItem(this.pendingKey)
    let pending: Partial<PendingLogin> | null = null
    try {
      pending = raw ? (JSON.parse(raw) as Partial<PendingLogin>) : null
    } catch {
      // A corrupt pending login is handled the same way as an expired one.
    }
    if (
      !pending ||
      state.length !== 1 ||
      !state[0] ||
      state[0] !== pending.state ||
      typeof pending.verifier !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(pending.verifier) ||
      pending.redirectUri !== this.redirectUri ||
      window.location.origin + window.location.pathname !== this.redirectUri ||
      typeof pending.startedAt !== 'number' ||
      !Number.isFinite(pending.startedAt) ||
      pending.startedAt > Date.now() ||
      Date.now() - pending.startedAt > 15 * 60_000
    ) {
      throw new SpotifyError(
        'The Spotify login request expired or could not be verified. Connect again.',
      )
    }
    if (errors.length)
      throw new SpotifyError(
        'Spotify authorization did not complete. Connect again.',
      )
    if (code.length !== 1 || !code[0])
      throw new SpotifyError(
        'Spotify did not return a valid authorization code.',
      )
    this.logout()
    await this.exchange(
      {
        grant_type: 'authorization_code',
        code: code[0],
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      },
      typeof pending.requestedScopes === 'string'
        ? pending.requestedScopes
        : undefined,
    )
    return true
  }

  async accessToken(rejectedToken?: string): Promise<string> {
    if (
      this.access &&
      this.access.value !== rejectedToken &&
      this.access.expiresAt > Date.now() + 30_000
    ) {
      return this.access.value
    }
    if (this.refreshRequest) return this.refreshRequest
    const refreshToken = sessionStorage.getItem(this.sessionKey)
    if (!refreshToken)
      throw new SpotifyError('Connect your Spotify account to continue.', 401)

    const request = this.exchange({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    })
    this.refreshRequest = request
    try {
      return await request
    } finally {
      if (this.refreshRequest === request) this.refreshRequest = undefined
    }
  }

  logout(): void {
    this.generation++
    this.access = undefined
    this.refreshRequest = undefined
    sessionStorage.removeItem(this.sessionKey)
    sessionStorage.removeItem(this.scopesKey)
    sessionStorage.removeItem(this.pendingKey)
  }

  private async exchange(
    params: Record<string, string>,
    requestedScopes?: string,
  ): Promise<string> {
    const generation = this.generation
    let response: Response
    try {
      response = await fetch(ACCOUNTS_URL + '/api/token', {
        method: 'POST',
        body: new URLSearchParams({ ...params, client_id: this.clientId }),
        cache: 'no-store',
        redirect: 'error',
      })
    } catch {
      throw new SpotifyError(
        'Could not reach Spotify to authorize this session. Check your connection.',
      )
    }
    const data = (await response.json().catch(() => null)) as {
      error?: string
      access_token?: string
      expires_in?: number
      refresh_token?: string
      scope?: string
    } | null
    if (generation !== this.generation)
      throw new SpotifyError('The Spotify session changed. Connect again.', 401)
    if (!response.ok) {
      if (data?.error === 'invalid_grant' || response.status === 401) {
        this.logout()
        throw new SpotifyError(
          'Your Spotify session expired or was revoked. Connect again.',
          401,
        )
      }
      throw new SpotifyError(
        'Spotify rejected the token request. Check the Client ID and redirect URI.',
        response.status,
      )
    }
    if (
      !data ||
      typeof data.access_token !== 'string' ||
      !data.access_token ||
      typeof data.expires_in !== 'number' ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 ||
      (params.grant_type === 'authorization_code' &&
        (typeof data.refresh_token !== 'string' || !data.refresh_token))
    )
      throw new SpotifyError('Spotify returned an incomplete token response.')

    if (typeof data.refresh_token === 'string' && data.refresh_token) {
      sessionStorage.setItem(this.sessionKey, data.refresh_token)
    }
    // OAuth permits scope omission when the grant matches the request.
    // The fallback comes only from the validated authorization transaction.
    const scope = data.scope === undefined ? requestedScopes : data.scope
    if (typeof scope === 'string') {
      sessionStorage.setItem(this.scopesKey, scope)
    } else if (data.scope !== undefined) {
      sessionStorage.removeItem(this.scopesKey)
    }
    this.access = {
      value: data.access_token,
      expiresAt: Date.now() + data.expires_in * 1000,
    }
    return this.access.value
  }
}

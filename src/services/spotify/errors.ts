export type SpotifyLimitReason = 'RATE_LIMITED' | 'QUOTA_EXCEEDED'

export class SpotifyError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly reason?: SpotifyLimitReason,
    readonly retryAfterSeconds?: number,
    readonly rateLimitSource?: 'response' | 'cooldown',
  ) {
    super(message)
    this.name = 'SpotifyError'
  }
}

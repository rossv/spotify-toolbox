import type { SpotifyCredentials } from './auth'
import { SPOTIFY_API_URL, SpotifyClient } from './client'
import { SpotifyError } from './errors'

export { SpotifyAuth } from './auth'
export { waitForSpotifyRateLimit } from './client'
export { SpotifyError, type SpotifyLimitReason } from './errors'

export const PLAYLIST_WRITE_LIMIT = 100
export const LIKED_SONGS_ID = 'library:liked-songs'

export interface Account {
  id: string
  name: string
  userId?: string
}

export interface Track {
  id: string
  uri: string
  name: string
  artists: string[]
  album: string
  durationMs: number
  explicit: boolean | null
  available: boolean
}

export interface Playlist {
  id: string
  name: string
  ownerId: string
  snapshotId: string
  total?: number
}

export interface PlaylistItem {
  uri: string | null
  track: Track | null
}

export interface PlaylistRead {
  playlist: Playlist
  items: PlaylistItem[]
}

type PageProgress = (completed: number, total: number) => void

export interface Spotify {
  me(signal?: AbortSignal): Promise<Account>
  ownedPlaylists(signal?: AbortSignal): Promise<Playlist[]>
  likedSongsCount(signal?: AbortSignal): Promise<number>
  playlistCount(id: string, signal?: AbortSignal): Promise<number>
  playlist(id: string, signal?: AbortSignal): Promise<Playlist>
  readPlaylist(
    id: string,
    signal?: AbortSignal,
    onPage?: PageProgress,
  ): Promise<PlaylistRead>
  readLikedSongs(
    account: Account,
    signal?: AbortSignal,
    onPage?: PageProgress,
  ): Promise<PlaylistRead>
  search(query: string, signal?: AbortSignal): Promise<Track[]>
  track(id: string, signal?: AbortSignal): Promise<Track>
  createPlaylist(name: string, signal?: AbortSignal): Promise<Playlist>
  append(
    id: string,
    uris: readonly string[],
    signal?: AbortSignal,
  ): Promise<string>
  remove?(
    id: string,
    uri: string,
    snapshot: string,
    signal?: AbortSignal,
  ): Promise<string>
  replace(
    id: string,
    uris: readonly string[],
    signal?: AbortSignal,
  ): Promise<string>
}

function invalidPayload(): SpotifyError {
  return new SpotifyError(
    'Spotify returned incomplete or inconsistent data. Refresh the playlist and try again.',
  )
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function validTotal(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function decodePlaylist(value: unknown): Playlist {
  const data = asObject(value)
  const id = string(data?.id)
  const ownerId = string(asObject(data?.owner)?.id)
  const snapshotId = string(data?.snapshot_id)
  if (!id || !ownerId || !snapshotId) throw invalidPayload()
  const total =
    validTotal(asObject(data?.items)?.total) ??
    validTotal(asObject(data?.tracks)?.total)
  return {
    ...(total === undefined ? {} : { total }),
    id,
    ownerId,
    snapshotId,
    name: string(data?.name) ?? 'Untitled playlist',
  }
}

function decodeTrack(value: unknown): Track | null {
  const data = asObject(value)
  const id = string(data?.id)
  const uri = string(data?.uri)
  const name = string(data?.name)
  if (
    !data ||
    data.type !== 'track' ||
    data.is_local ||
    !id ||
    !uri ||
    !name ||
    uri !== 'spotify:track:' + id
  ) {
    return null
  }
  const artists: unknown[] = Array.isArray(data.artists) ? data.artists : []
  return {
    id,
    uri,
    name,
    artists: artists.flatMap((artist) => string(asObject(artist)?.name) ?? []),
    album: string(asObject(data.album)?.name) ?? '',
    durationMs: typeof data.duration_ms === 'number' ? data.duration_ms : 0,
    explicit: typeof data.explicit === 'boolean' ? data.explicit : null,
    available:
      data.is_playable !== false && !asObject(data.restrictions)?.reason,
  }
}

function decodeItem(value: unknown): PlaylistItem {
  if (value === null) return { uri: null, track: null }
  const item = asObject(value)
  if (!item || (!('item' in item) && !('track' in item))) throw invalidPayload()
  const data = 'item' in item ? item.item : item.track
  if (data === null) return { uri: null, track: null }
  const object = asObject(data)
  if (!object || typeof object.type !== 'string') throw invalidPayload()
  const uri =
    string(asObject(object.linked_from)?.uri) ?? string(object.uri) ?? null
  return { uri, track: item.is_local ? null : decodeTrack(data) }
}

function pathId(id: string): string {
  if (!/^[a-z0-9]+$/i.test(id))
    throw new SpotifyError('The Spotify item ID is invalid.')
  return id
}

export class SpotifyService implements Spotify {
  private readonly client: SpotifyClient

  constructor(
    credentials: SpotifyCredentials,
    client = new SpotifyClient(credentials),
  ) {
    this.client = client
  }

  async me(signal?: AbortSignal): Promise<Account> {
    const data = asObject(
      await this.client.json('/v1/me', 'GET', undefined, signal),
    )
    const userId = string(data?.id)
    if (!userId) throw invalidPayload()
    return {
      id: string(data?.account_id) ?? userId,
      userId,
      name: string(data?.display_name) ?? userId,
    }
  }

  async ownedPlaylists(signal?: AbortSignal): Promise<Playlist[]> {
    const account = await this.me(signal)
    const playlists = await this.pages(
      '/v1/me/playlists',
      (value) => (value === null ? null : decodePlaylist(value)),
      signal,
    )
    return playlists.filter(
      (value): value is Playlist =>
        value !== null && value.ownerId === account.userId,
    )
  }

  likedSongsCount(signal?: AbortSignal): Promise<number> {
    return this.count('/v1/me/tracks?limit=1', signal)
  }

  async playlistCount(id: string, signal?: AbortSignal): Promise<number> {
    return this.count(
      '/v1/playlists/' +
        pathId(id) +
        '/items?limit=1&fields=total&additional_types=episode',
      signal,
    )
  }

  private async count(path: string, signal?: AbortSignal): Promise<number> {
    const response = await this.client.json(path, 'GET', undefined, signal)
    const total = validTotal(asObject(response)?.total)
    if (total === undefined) {
      throw new SpotifyError('Spotify did not return a valid item count.')
    }
    return total
  }

  async playlist(id: string, signal?: AbortSignal): Promise<Playlist> {
    const result = decodePlaylist(
      await this.client.json(
        '/v1/playlists/' + pathId(id) + '?fields=id,name,owner(id),snapshot_id',
        'GET',
        undefined,
        signal,
      ),
    )
    if (result.id !== id) throw invalidPayload()
    return result
  }

  async readPlaylist(
    id: string,
    signal?: AbortSignal,
    onPage?: PageProgress,
  ): Promise<PlaylistRead> {
    const before = await this.playlist(id, signal)
    const items = await this.pages(
      '/v1/playlists/' + pathId(id) + '/items',
      decodeItem,
      signal,
      onPage,
      'episode',
    )
    const after = await this.playlist(id, signal)
    if (
      before.ownerId !== after.ownerId ||
      before.snapshotId !== after.snapshotId
    ) {
      throw new SpotifyError(
        'The Spotify playlist changed during the read. Refresh and try again.',
        409,
      )
    }
    return { playlist: after, items }
  }

  async readLikedSongs(
    account: Account,
    signal?: AbortSignal,
    onPage?: PageProgress,
  ): Promise<PlaylistRead> {
    const ownerId = account.userId ?? account.id
    const verifyOwner = async () => {
      const active = await this.me(signal)
      if (
        active.id !== account.id ||
        (active.userId ?? active.id) !== ownerId
      ) {
        throw new SpotifyError(
          'The signed-in Spotify account changed. Connect again before reading Liked Songs.',
          409,
        )
      }
    }
    await verifyOwner()
    const items = await this.pages(
      '/v1/me/tracks',
      (value) => {
        const entry = asObject(value)
        if (!entry || !('track' in entry)) throw invalidPayload()
        return decodeItem(entry)
      },
      signal,
      onPage,
    )
    await verifyOwner()

    // Spotify exposes no library snapshot. Include all normalized fields used
    // by sync so a metadata change is detectable even when order is unchanged.
    const encoded = new TextEncoder().encode(JSON.stringify(items))
    const digest = await crypto.subtle.digest('SHA-256', encoded)
    signal?.throwIfAborted()
    const snapshotId = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    return {
      playlist: {
        id: LIKED_SONGS_ID,
        name: 'Liked Songs',
        ownerId,
        snapshotId,
      },
      items,
    }
  }

  async search(query: string, signal?: AbortSignal): Promise<Track[]> {
    if (!query.trim()) return []
    const params = new URLSearchParams({ q: query, type: 'track', limit: '10' })
    const data = asObject(
      await this.client.json('/v1/search?' + params, 'GET', undefined, signal),
    )
    const items = asObject(data?.tracks)?.items
    if (!Array.isArray(items)) throw invalidPayload()
    return items.flatMap((item) => decodeTrack(item) ?? [])
  }

  async track(id: string, signal?: AbortSignal): Promise<Track> {
    const track = decodeTrack(
      await this.client.json(
        '/v1/tracks/' + pathId(id),
        'GET',
        undefined,
        signal,
      ),
    )
    if (!track)
      throw new SpotifyError('Spotify did not return a supported track.', 404)
    return track
  }

  async createPlaylist(name: string, signal?: AbortSignal): Promise<Playlist> {
    if (!name.trim())
      throw new SpotifyError('Enter a name for the new playlist.')
    return decodePlaylist(
      await this.client.json(
        '/v1/me/playlists',
        'POST',
        { name: name.trim(), public: false },
        signal,
      ),
    )
  }

  append(
    id: string,
    uris: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.write(id, uris, 'POST', signal)
  }

  replace(
    id: string,
    uris: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.write(id, uris, 'PUT', signal)
  }

  async remove(
    id: string,
    uri: string,
    snapshot: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!/^spotify:track:[a-z0-9]+$/i.test(uri) || !snapshot.trim()) {
      throw new SpotifyError(
        'Playlist removal requires a valid Spotify track URI and playlist version.',
      )
    }
    return this.updateItems(
      id,
      'DELETE',
      { items: [{ uri }], snapshot_id: snapshot },
      signal,
    )
  }

  private async write(
    id: string,
    uris: readonly string[],
    method: 'POST' | 'PUT',
    signal?: AbortSignal,
  ): Promise<string> {
    if (
      uris.length > PLAYLIST_WRITE_LIMIT ||
      (method === 'POST' && uris.length === 0)
    ) {
      throw new SpotifyError(
        'Each Spotify playlist write must use a valid batch of up to 100 tracks.',
      )
    }
    if (uris.some((uri) => !/^spotify:track:[a-z0-9]+$/i.test(uri))) {
      throw new SpotifyError(
        'The playlist write contains an invalid Spotify track URI.',
      )
    }
    return this.updateItems(id, method, { uris }, signal)
  }

  private async updateItems(
    id: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.client.jsonWithStatus(
      '/v1/playlists/' + pathId(id) + '/items',
      method,
      body,
      signal,
    )
    const snapshot = string(asObject(response.data)?.snapshot_id)
    if (!snapshot)
      throw new SpotifyError(
        'Spotify did not confirm the write. Refresh the playlist before trying again.',
        response.status,
      )
    return snapshot
  }

  private async pages<T>(
    path: string,
    decode: (item: unknown) => T,
    signal?: AbortSignal,
    onPage?: PageProgress,
    additionalType?: string,
  ): Promise<T[]> {
    const items: T[] = []
    const params = new URLSearchParams({ limit: '50' })
    if (additionalType) params.set('additional_types', additionalType)
    let total: number | undefined
    for (;;) {
      params.set('offset', String(items.length))
      const data = asObject(
        await this.client.json(path + '?' + params, 'GET', undefined, signal),
      )
      if (
        !data ||
        !Array.isArray(data.items) ||
        typeof data.total !== 'number' ||
        !Number.isSafeInteger(data.total) ||
        data.total < 0 ||
        data.offset !== items.length ||
        (data.next !== null && typeof data.next !== 'string') ||
        (total !== undefined && data.total !== total)
      )
        throw invalidPayload()
      total = data.total
      for (const item of data.items) items.push(decode(item))
      if (
        items.length > total ||
        (data.next === null) !== (items.length === total)
      )
        throw invalidPayload()
      if (data.next !== null) {
        let url: URL
        try {
          url = new URL(data.next, SPOTIFY_API_URL)
        } catch {
          throw invalidPayload()
        }
        const offsets = url.searchParams.getAll('offset')
        if (
          data.items.length === 0 ||
          url.origin !== SPOTIFY_API_URL ||
          url.pathname !== path ||
          url.username ||
          url.password ||
          url.hash ||
          offsets.length !== 1 ||
          offsets[0] !== String(items.length)
        )
          throw invalidPayload()
      }
      signal?.throwIfAborted()
      onPage?.(items.length, total)
      if (data.next === null) return items
    }
  }
}

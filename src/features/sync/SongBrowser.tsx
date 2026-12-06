import { useId, useMemo, useRef, useState } from 'react'
import type { ManagedSong } from './index'
import './song-browser.css'

const PAGE_SIZE = 50

type Props = {
  songs: ManagedSong[] | null
  busy: boolean
  canEdit: boolean
  error: string
  onLoad: () => void
  onExclude: (song: ManagedSong) => void
}

export function SongBrowser({
  songs,
  busy,
  canEdit,
  error,
  onLoad,
  onExclude,
}: Props) {
  const summaryRef = useRef<HTMLParagraphElement>(null)
  const prefix = useId()
  const goToPage = (next: number) => {
    setPage(next)
    summaryRef.current?.focus({ preventScroll: true })
    summaryRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    return needle
      ? (songs ?? []).filter((song) =>
          `${song.name} ${song.artist} ${song.album}`
            .toLocaleLowerCase()
            .includes(needle),
        )
      : (songs ?? [])
  }, [songs, query])
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  return (
    <section
      className="song-browser stack"
      aria-label="Songs in clean playlist"
    >
      <div>
        <h3>Songs in clean playlist</h3>
        <p className="muted">
          Exclude removes the song from this copy now and keeps it out on future
          refreshes. An exclusion applies to every occurrence.
        </p>
      </div>
      <div>
        <button
          className="button button--secondary"
          disabled={busy}
          onClick={onLoad}
        >
          {songs ? 'Reload songs' : 'Browse songs'}
        </button>
      </div>
      {error && (
        <p className="status" role="alert">
          {error}
        </p>
      )}
      {songs && (
        <>
          <label className="form-field">
            Search songs
            <input
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
              placeholder="Title, artist, or album"
            />
          </label>
          <p
            ref={summaryRef}
            tabIndex={-1}
            className="muted"
            aria-live="polite"
          >
            {filtered.length.toLocaleString()}{' '}
            {filtered.length === 1 ? 'song' : 'songs'}
            {query.trim() ? ' found' : ''}
            {filtered.length > PAGE_SIZE
              ? ` · page ${current + 1} of ${pages}`
              : ''}
          </p>
          {!filtered.length ? (
            <p>
              {songs.length === 0
                ? 'This clean playlist is empty.'
                : 'No songs match this search.'}
            </p>
          ) : (
            <ul className="song-browser__list">
              {filtered
                .slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)
                .map((song, index) => (
                  <li
                    className="song-browser__row"
                    key={`${song.position}:${index}`}
                  >
                    <div
                      className="song-browser__details"
                      id={`${prefix}-${song.position}`}
                    >
                      <strong>
                        {song.trackId &&
                        /^[A-Za-z0-9]{22}$/.test(song.trackId) ? (
                          <a
                            href={`https://open.spotify.com/track/${song.trackId}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {song.name}
                          </a>
                        ) : (
                          song.name
                        )}
                      </strong>
                      <span>
                        {song.artist || 'Unknown artist'}
                        {song.album ? ` · ${song.album}` : ''}
                      </span>
                      {song.excluded && <span>Excluded; refresh pending</span>}
                      {!song.exclusion && <span>Unavailable to exclude</span>}
                    </div>
                    <button
                      className="button button--secondary song-browser__action"
                      disabled={
                        busy || !canEdit || !song.exclusion || song.excluded
                      }
                      aria-describedby={`${prefix}-${song.position}`}
                      onClick={() => onExclude(song)}
                    >
                      {song.excluded ? 'Excluded' : 'Exclude'}
                    </button>
                  </li>
                ))}
            </ul>
          )}
          {pages > 1 && (
            <nav aria-label="Song pages">
              <button
                className="button button--secondary"
                disabled={current === 0}
                onClick={() => goToPage(current - 1)}
              >
                Previous
              </button>{' '}
              <span>
                Page {current + 1} of {pages}
              </span>{' '}
              <button
                className="button button--secondary"
                disabled={current + 1 >= pages}
                onClick={() => goToPage(current + 1)}
              >
                Next
              </button>
            </nav>
          )}
        </>
      )}
    </section>
  )
}

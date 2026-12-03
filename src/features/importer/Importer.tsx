import {
  OperationProgress,
  type ProgressUpdate,
} from '../../components/OperationProgress'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Playlist, Spotify } from '../../services/spotify'
import { accountStorage } from '../../services/storage'
import {
  clearImporterDraft,
  readImporterDraft,
  saveImporterDraft,
  type ImporterDraft,
} from './draft'
import { parseInput, readInput, trackId, type Columns } from './input'
import { resolveRow, spotifyMessage, type MatchRow } from './matching'
import {
  downloadReport,
  importErrorMessage,
  reviewReport,
  runImport,
  verifyPreviousImport,
  type ImportResult,
} from './writer'

interface Props {
  spotify: Spotify | null
  accountId: string | null
  onConnect: () => void
}

const fields = [
  ['title', 'Track title'],
  ['artist', 'Artist'],
  ['album', 'Album'],
  ['id', 'Spotify track ID or link'],
] as const

export function Importer(props: Props) {
  const [initialDraft] = useState(readImporterDraft)
  const [input, setInput] = useState(initialDraft?.input ?? '')
  useEffect(clearImporterDraft, [])
  return (
    <ImporterWorkflow
      key={props.accountId ?? 'signed-out'}
      {...props}
      input={input}
      setInput={setInput}
      draft={initialDraft}
    />
  )
}

function ImporterWorkflow({
  spotify,
  accountId,
  onConnect,
  input,
  setInput,
  draft,
}: Props & {
  input: string
  setInput: (value: string) => void
  draft: ImporterDraft | null
}) {
  const parsed = useMemo(() => readInput(input), [input])
  const [format, setFormat] = useState<ImporterDraft['format']>(
    draft?.format ?? 'auto',
  )
  const [hasHeader, setHasHeader] = useState(draft?.hasHeader ?? true)
  const [mapping, setMapping] = useState<Columns | null>(draft?.mapping ?? null)
  const structured =
    format === 'columns' || (format === 'auto' && parsed.structured)
  const columns = structured ? (mapping ?? parsed.defaultColumns) : undefined
  const rows = useMemo(
    () => parseInput(parsed, columns, hasHeader),
    [parsed, columns, hasHeader],
  )
  const [matches, setMatches] = useState<MatchRow[] | null>(null)
  const [cleanOnly, setCleanOnly] = useState(draft?.cleanOnly ?? false)
  const [skipDuplicates, setSkipDuplicates] = useState(true)
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [loadingPlaylists, setLoadingPlaylists] = useState(false)
  const [destination, setDestination] = useState('')
  const [playlistName, setPlaylistName] = useState('')
  const [busy, setBusy] = useState<'analyze' | 'import' | 'verify' | null>(null)
  const [progress, setProgress] = useState<ProgressUpdate | null>(null)
  const [analysisNote, setAnalysisNote] = useState('')
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const [playlistError, setPlaylistError] = useState('')
  const [pending, setPending] = useState(false)
  const [recoveryMessage, setRecoveryMessage] = useState('')
  const [conflictSnapshot, setConflictSnapshot] = useState<string>()
  const [result, setResult] = useState<ImportResult | null>(null)
  const working = useRef<AbortController | null>(null)
  const playlistRequest = useRef<AbortController | null>(null)
  const available = useRef(true)
  const sequence = useRef(0)

  useEffect(() => {
    available.current = true
    return () => {
      available.current = false
      working.current?.abort()
    }
  }, [])

  const refreshPlaylists = useCallback(async () => {
    if (!spotify) return
    playlistRequest.current?.abort()
    const controller = new AbortController()
    playlistRequest.current = controller
    setPlaylistError('')
    setLoadingPlaylists(true)
    try {
      const items = await spotify.ownedPlaylists(controller.signal)
      if (!controller.signal.aborted) setPlaylists(items)
    } catch (reason) {
      if (!controller.signal.aborted) setPlaylistError(spotifyMessage(reason))
    } finally {
      if (playlistRequest.current === controller) {
        playlistRequest.current = null
        setLoadingPlaylists(false)
      }
    }
  }, [spotify])

  useEffect(() => {
    void refreshPlaylists()
    return () => {
      playlistRequest.current?.abort()
      playlistRequest.current = null
    }
  }, [refreshPlaylists])

  useEffect(() => {
    if (!accountId || !destination || destination === 'new') return
    let latest = true
    void accountStorage(accountId)
      .getOperation(destination)
      .then(
        (operation) => {
          if (latest) setPending(operation?.kind === 'import')
        },
        (reason) => {
          if (latest) setPlaylistError(importErrorMessage(reason))
        },
      )
    return () => {
      latest = false
    }
  }, [accountId, destination])

  function clearReview() {
    sequence.current++
    setMatches(null)
    setResult(null)
    setError('')
    setAnalysisNote('')
  }

  function changeInput(value: string) {
    clearReview()
    setMapping(null)
    setInput(value)
  }

  async function analyze() {
    if (!spotify || working.current) return
    clearReview()
    const controller = new AbortController()
    working.current = controller
    setBusy('analyze')
    const resolved: MatchRow[] = []
    const orderedIndices = rows
      .map((_, index) => index)
      .sort(
        (left, right) =>
          Number(Boolean(rows[right].id)) - Number(Boolean(rows[left].id)),
      )
    const message = 'Analyzing track list…'
    setProgress({ message, completed: 0, total: rows.length })
    try {
      for (const [position, index] of orderedIndices.entries()) {
        if (controller.signal.aborted) break
        resolved[index] = await resolveRow(
          rows[index],
          spotify,
          cleanOnly,
          controller.signal,
        )
        if (!controller.signal.aborted) {
          setProgress({ message, completed: position + 1, total: rows.length })
        }
      }
      if (!available.current) return
      if (controller.signal.aborted) {
        setAnalysisNote('Analysis cancelled.')
      } else {
        setMatches(resolved)
        setAnalysisNote(
          `Analyzed ${rows.length} ${rows.length === 1 ? 'row' : 'rows'}.`,
        )
      }
    } catch (reason) {
      if (available.current && !controller.signal.aborted)
        setError(spotifyMessage(reason))
    } finally {
      finishOperation()
    }
  }

  function finishOperation() {
    working.current = null
    if (!available.current) return
    setBusy(null)
    setStopping(false)
    setProgress(null)
  }

  function stopOperation(message: string) {
    working.current?.abort()
    setStopping(true)
    setProgress((current) => ({ ...current, message }))
  }

  function updateRow(index: number, changes: Partial<MatchRow>) {
    setMatches(
      (current) =>
        current?.map((match, number) =>
          number === index ? { ...match, ...changes } : match,
        ) ?? null,
    )
    setResult(null)
  }

  async function override(value: string, index: number) {
    const id = trackId(value)
    if (!id || !spotify) return 'Enter a valid Spotify track ID or link.'
    if (!matches?.[index]) return 'Analyze the list first.'
    const row = matches[index].row
    const version = sequence.current
    const found = await resolveRow(
      { number: row.number, input: row.input, id },
      spotify,
      cleanOnly,
    )
    if (version !== sequence.current || working.current)
      return 'Wait for the current operation to finish.'
    if (!found.selected)
      return found.message ?? 'Spotify could not find this track.'
    const track = found.selected
    setMatches(
      (current) =>
        current?.map((match, number) =>
          number === index
            ? {
                ...match,
                selected: track,
                kind: 'override',
                message: undefined,
                skipped: false,
                candidates: match.candidates.some(
                  (candidate) => candidate.id === track.id,
                )
                  ? match.candidates
                  : [...match.candidates, track],
              }
            : match,
        ) ?? null,
    )
    setResult(null)
    return ''
  }

  async function write() {
    if (!spotify || !accountId || !matches || !destination || working.current)
      return
    const controller = new AbortController()
    working.current = controller
    setBusy('import')
    setProgress({ message: 'Checking the destination…' })
    setResult(null)
    setPlaylistError('')
    try {
      const output = await runImport({
        spotify,
        storage: accountStorage(accountId),
        destination:
          destination === 'new' ? { name: playlistName } : { id: destination },
        matches,
        skipDuplicates,
        cancelled: () => controller.signal.aborted,
        onProgress: (update) => {
          if (!controller.signal.aborted) setProgress(update)
        },
      })
      if (!available.current) return
      setResult(output)
      setPending(output.needsRecovery)
      if (destination === 'new' && output.destinationId) {
        setDestination(output.destinationId)
        void refreshPlaylists()
      }
    } catch (reason) {
      if (available.current) setPlaylistError(importErrorMessage(reason))
    } finally {
      finishOperation()
    }
  }

  async function verify(reviewedSnapshot?: string) {
    if (!spotify || !accountId || !destination || busy) return
    setBusy('verify')
    setProgress({ message: 'Verifying the previous import…' })
    setRecoveryMessage('')
    setPlaylistError('')
    try {
      const verified = await verifyPreviousImport(
        spotify,
        accountStorage(accountId),
        destination,
        reviewedSnapshot,
      )
      setRecoveryMessage(verified.message)
      setConflictSnapshot(verified.conflictSnapshot)
      setPending(!!verified.conflictSnapshot)
      setSkipDuplicates(true)
    } catch (reason) {
      setPlaylistError(importErrorMessage(reason))
    } finally {
      finishOperation()
    }
  }

  const selected =
    matches?.filter((match) => match.selected && !match.skipped).length ?? 0

  return (
    <div className="stack">
      <header className="page-heading">
        <h1>Playlist Importer</h1>
        <p>
          Paste a track list or upload a CSV, then review matches before adding
          them to Spotify.
        </p>
      </header>
      <section className="panel stack" aria-labelledby="import-input">
        <h2 id="import-input">Track list</h2>
        <label className="form-field">
          Upload a CSV or text file
          <input
            type="file"
            accept=".csv,.txt,text/plain,text/csv"
            disabled={!!busy}
            onChange={async (event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              const version = ++sequence.current
              try {
                const text = await file.text()
                if (
                  available.current &&
                  version === sequence.current &&
                  !working.current
                )
                  changeInput(text)
              } catch {
                if (available.current && version === sequence.current) {
                  setError(
                    'This file could not be opened. Try pasting the list.',
                  )
                }
              }
            }}
          />
        </label>
        <label className="form-field">
          Paste tracks
          <textarea
            rows={6}
            value={input}
            disabled={!!busy}
            onChange={(event) => changeInput(event.target.value)}
            placeholder={'1. Yellow - Coldplay\n2. Dreams - Fleetwood Mac'}
          />
        </label>
        <p className="muted">
          Use Song - Artist, Track and Artist columns, or Spotify track IDs and
          links.
        </p>
        {input.trim() && (
          <label className="form-field">
            Input format
            <select
              value={format}
              disabled={!!busy}
              onChange={(event) => {
                clearReview()
                setFormat(event.target.value as typeof format)
              }}
            >
              <option value="auto">Detect automatically</option>
              <option value="list">One track per line</option>
              <option value="columns">CSV columns</option>
            </select>
          </label>
        )}
        {structured && (
          <fieldset className="stack" disabled={!!busy}>
            <legend>Map CSV columns</legend>
            <label>
              <input
                type="checkbox"
                checked={hasHeader}
                onChange={(event) => {
                  clearReview()
                  setHasHeader(event.target.checked)
                }}
              />{' '}
              First row contains column names
            </label>
            {fields.map(([key, label]) => (
              <label key={key} className="form-field">
                {label}
                <select
                  value={columns?.[key] ?? -1}
                  onChange={(event) => {
                    clearReview()
                    setMapping({
                      ...(columns ?? parsed.defaultColumns),
                      [key]: Number(event.target.value),
                    })
                  }}
                >
                  <option value={-1}>Unused</option>
                  {Array.from({ length: parsed.width }, (_, index) => (
                    <option key={index} value={index}>
                      {hasHeader && parsed.header[index]?.trim()
                        ? parsed.header[index]
                        : `Column ${index + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
        )}
        <label>
          <input
            type="checkbox"
            disabled={!!busy}
            checked={cleanOnly}
            onChange={(event) => {
              clearReview()
              setCleanOnly(event.target.checked)
            }}
          />{' '}
          Include only tracks Spotify marks as non-explicit
        </label>
        {spotify ? (
          <button
            className="button button--primary"
            type="button"
            disabled={!rows.length || !!busy}
            onClick={() => void analyze()}
          >
            Analyze tracks
          </button>
        ) : (
          <button
            className="button button--primary"
            type="button"
            onClick={() => {
              saveImporterDraft({
                input,
                format,
                hasHeader,
                mapping,
                cleanOnly,
              })
              onConnect()
            }}
          >
            Connect Spotify to analyze
          </button>
        )}
        {busy === 'analyze' && progress && (
          <OperationProgress progress={progress}>
            <button
              className="button button--secondary"
              type="button"
              disabled={stopping}
              onClick={() => stopOperation('Cancelling analysis…')}
            >
              Cancel analysis
            </button>
          </OperationProgress>
        )}
        {analysisNote && (
          <p className="status" role="status">
            {analysisNote}
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </section>
      {matches && (
        <section className="panel stack" aria-labelledby="import-review">
          <h2 id="import-review">Review matches</h2>
          <p>
            {selected} of {matches.length} selected for import
          </p>
          {!selected && (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => downloadReport(reviewReport(matches))}
            >
              Download CSV report
            </button>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Input</th>
                  <th scope="col">Match</th>
                  <th scope="col">Track</th>
                  <th scope="col">Skip</th>
                </tr>
              </thead>
              <tbody>
                {matches.map((match, index) => (
                  <tr key={match.row.number}>
                    <th scope="row">
                      {match.row.number}. {match.row.input}
                    </th>
                    <td>
                      {match.kind}
                      {match.message && (
                        <div className="muted">{match.message}</div>
                      )}
                    </td>
                    <td>
                      {match.candidates.length > 0 && (
                        <select
                          aria-label={`Match for row ${match.row.number}`}
                          value={match.selected?.id ?? ''}
                          disabled={!!busy || match.skipped}
                          onChange={(event) =>
                            updateRow(index, {
                              selected: match.candidates.find(
                                (track) => track.id === event.target.value,
                              ),
                            })
                          }
                        >
                          <option value="">Choose a match</option>
                          {match.candidates.map((track) => (
                            <option key={track.id} value={track.id}>
                              {track.name} — {track.artists.join(', ')} ·{' '}
                              {track.album || 'Unknown album'}
                              {track.explicit === true ? ' · Explicit' : ''}
                            </option>
                          ))}
                        </select>
                      )}
                      {match.selected && (
                        <p>
                          <a
                            href={`https://open.spotify.com/track/${encodeURIComponent(match.selected.id)}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Listen on Spotify
                          </a>
                        </p>
                      )}
                      <TrackOverride
                        disabled={!!busy || !!match.skipped}
                        apply={(value) => override(value, index)}
                      />
                    </td>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Skip row ${match.row.number}`}
                        checked={!!match.skipped}
                        disabled={!!busy}
                        onChange={(event) =>
                          updateRow(index, { skipped: event.target.checked })
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {spotify && (
        <section className="panel stack" aria-labelledby="import-destination">
          <h2 id="import-destination">Destination</h2>
          <label className="form-field">
            Playlist
            <select
              value={destination}
              disabled={!!busy}
              onChange={(event) => {
                setPending(false)
                setRecoveryMessage('')
                setConflictSnapshot(undefined)
                setDestination(event.target.value)
              }}
            >
              <option value="">Choose an owned playlist</option>
              <option value="new">Create a private playlist</option>
              {playlists.map((playlist) => (
                <option key={playlist.id} value={playlist.id}>
                  {playlist.name}
                </option>
              ))}
            </select>
          </label>
          {destination && destination !== 'new' && (
            <a
              href={`https://open.spotify.com/playlist/${encodeURIComponent(destination)}`}
              target="_blank"
              rel="noreferrer"
            >
              Open destination in Spotify
            </a>
          )}
          <button
            className="button button--secondary"
            type="button"
            disabled={!!busy || loadingPlaylists}
            onClick={() => void refreshPlaylists()}
          >
            Refresh playlists
          </button>
          {loadingPlaylists && (
            <OperationProgress
              progress={{ message: 'Loading owned playlists…' }}
            />
          )}
          {(busy === 'import' || busy === 'verify') && progress && (
            <OperationProgress progress={progress}>
              {busy === 'import' && (
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={stopping}
                  onClick={() =>
                    stopOperation('Stopping at the next safe point…')
                  }
                >
                  Stop after current batch
                </button>
              )}
            </OperationProgress>
          )}
          {playlistError && <p role="alert">{playlistError}</p>}
          {pending && (
            <button
              className="button button--secondary"
              type="button"
              disabled={!!busy}
              onClick={() => void verify()}
            >
              {busy === 'verify' ? 'Verifying…' : 'Verify previous import'}
            </button>
          )}
          {recoveryMessage && <p role="status">{recoveryMessage}</p>}
          {pending && conflictSnapshot && (
            <button
              className="button button--secondary"
              type="button"
              disabled={!!busy}
              onClick={() => void verify(conflictSnapshot)}
            >
              I reviewed the playlist. Use its current state
            </button>
          )}
          {destination === 'new' && (
            <label className="form-field">
              Playlist name
              <input
                value={playlistName}
                disabled={!!busy}
                onChange={(event) => setPlaylistName(event.target.value)}
              />
            </label>
          )}
          {matches && (
            <>
              <label>
                <input
                  type="checkbox"
                  checked={skipDuplicates}
                  disabled={!!busy}
                  onChange={(event) => setSkipDuplicates(event.target.checked)}
                />{' '}
                Skip tracks already in the playlist or selected above
              </label>
              <button
                className="button button--primary"
                type="button"
                disabled={
                  !!busy ||
                  pending ||
                  !selected ||
                  !destination ||
                  (destination === 'new' && !playlistName.trim())
                }
                onClick={() => void write()}
              >
                Import {selected} {selected === 1 ? 'track' : 'tracks'}
              </button>
            </>
          )}
        </section>
      )}
      {result && (
        <section className="panel stack" aria-labelledby="import-results">
          <h2 id="import-results">Import results</h2>
          {result.status === 'cancelled' && (
            <p>Import stopped at the next safe point.</p>
          )}
          <p role="status">
            {result.rows.filter((row) => row.status === 'imported').length}{' '}
            imported ·{' '}
            {result.rows.filter((row) => row.status === 'skipped').length}{' '}
            skipped ·{' '}
            {result.rows.filter((row) => row.status === 'unmatched').length}{' '}
            unmatched ·{' '}
            {result.rows.filter((row) => row.status === 'error').length} errors
          </p>
          {result.message && <p role="alert">{result.message}</p>}
          {result.rows.some((row) => row.status !== 'imported') && (
            <details>
              <summary>View skipped rows and errors</summary>
              <ul>
                {result.rows
                  .filter((row) => row.status !== 'imported')
                  .map((row) => (
                    <li key={row.number}>
                      Row {row.number} · {row.input} · {row.detail}
                    </li>
                  ))}
              </ul>
            </details>
          )}
          <button
            className="button button--secondary"
            type="button"
            onClick={() => downloadReport(result.rows)}
          >
            Download CSV report
          </button>
        </section>
      )}
    </div>
  )
}

function TrackOverride({
  disabled,
  apply,
}: {
  disabled: boolean
  apply: (value: string) => Promise<string>
}) {
  const [value, setValue] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <details>
      <summary>Use a Spotify link or ID</summary>
      <label className="form-field">
        Track link or ID
        <input
          value={value}
          disabled={disabled || busy}
          onChange={(event) => setValue(event.target.value)}
        />
      </label>
      <button
        className="button button--secondary"
        type="button"
        disabled={disabled || busy || !value.trim()}
        onClick={async () => {
          setBusy(true)
          setMessage((await apply(value)) || 'Track selected.')
          setBusy(false)
        }}
      >
        Use track
      </button>
      {message && <span role="status">{message}</span>}
    </details>
  )
}

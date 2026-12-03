import type { ProgressUpdate } from '../../components/OperationProgress'
import Papa from 'papaparse'
import {
  PLAYLIST_WRITE_LIMIT,
  type Account,
  type PlaylistRead,
  type Spotify,
} from '../../services/spotify'
import type { AccountStorage } from '../../services/storage'
import { spotifyMessage, type MatchRow } from './matching'

type Status = 'imported' | 'skipped' | 'unmatched' | 'error' | 'pending'

export interface ReportRow {
  number: number
  input: string
  track: string
  id: string
  status: Status
  detail: string
}

export interface ImportResult {
  rows: ReportRow[]
  message: string
  destinationId?: string
  needsRecovery: boolean
  status: 'success' | 'no-change' | 'partial' | 'failed' | 'cancelled'
}

type Destination = { id: string } | { name: string }

function sameUris(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    left.every((uri, index) => uri === right[index])
  )
}

function guardOwner(ownerId: string, account: Account) {
  if (ownerId !== (account.userId ?? account.id))
    throw new Error('Choose a playlist owned by the connected account.')
}

async function readOwned(spotify: Spotify, account: Account, id: string) {
  const read = await spotify.readPlaylist(id)
  if (read.playlist.id !== id)
    throw new Error(
      'Spotify returned a different playlist. Refresh the playlist list.',
    )
  guardOwner(read.playlist.ownerId, account)
  return read
}

function sequence(read: PlaylistRead) {
  return read.items.map((item) => item.uri ?? 'missing:playlist-item')
}

export function importErrorMessage(error: unknown) {
  return error instanceof Error && error.constructor === Error
    ? error.message
    : spotifyMessage(error)
}

async function protectDestination(storage: AccountStorage, id: string) {
  if (
    (await storage.listManagedPlaylists()).some(
      (entry) => entry.sourceId === id || entry.destinationId === id,
    )
  ) {
    throw new Error(
      'This playlist is used by Clean Playlist Sync. Choose another destination.',
    )
  }
}

export function reviewReport(matches: MatchRow[]): ReportRow[] {
  return matches.map((match) => ({
    number: match.row.number,
    input: match.row.input,
    track: match.selected?.name ?? '',
    id: match.selected?.id ?? '',
    status: match.skipped
      ? 'skipped'
      : match.selected
        ? 'pending'
        : match.kind === 'error'
          ? 'error'
          : 'unmatched',
    detail: match.skipped
      ? 'Skipped in review.'
      : match.selected
        ? ''
        : (match.message ?? 'No match selected.'),
  }))
}

export async function runImport({
  spotify,
  storage,
  destination,
  matches,
  skipDuplicates,
  cancelled,
  onProgress,
}: {
  spotify: Spotify
  storage: AccountStorage
  destination: Destination
  matches: MatchRow[]
  skipDuplicates: boolean
  cancelled: () => boolean
  onProgress: (update: ProgressUpdate) => void
}): Promise<ImportResult> {
  const rows = reviewReport(matches)
  let destinationId = 'id' in destination ? destination.id : undefined
  let message = ''
  let needsRecovery = false
  let stopped = false
  try {
    if (!rows.some((row) => row.status === 'pending'))
      throw new Error('Select at least one track in review.')
    const account = await spotify.me()
    if (account.id !== storage.accountId)
      throw new Error('The Spotify account changed. Analyze the list again.')
    if (cancelled()) {
      stopped = true
    } else {
      if ('name' in destination) {
        let created
        try {
          onProgress({ message: 'Creating a private playlist…' })
          created = await spotify.createPlaylist(destination.name.trim())
        } catch (error) {
          throw new Error(
            `${spotifyMessage(error)} Refresh your playlists to check whether Spotify created the playlist before trying again.`,
            { cause: error },
          )
        }
        guardOwner(created.ownerId, account)
        destinationId = created.id
      }
      if (!destinationId) throw new Error('Choose a destination playlist.')
      const id = destinationId
      await storage.withDestinationLock(id, async () => {
        if (cancelled()) {
          stopped = true
          return
        }
        onProgress({ message: 'Reading the destination playlist…' })
        await protectDestination(storage, id)
        let read = await readOwned(spotify, account, id)
        let before = sequence(read)
        if (await storage.getOperation(id)) {
          needsRecovery = true
          throw new Error(
            'Verify the previous write to this playlist before importing.',
          )
        }

        const seen = new Set(before)
        const planned: { report: ReportRow; uri: string }[] = []
        for (const [index, match] of matches.entries()) {
          const report = rows[index]
          if (report.status !== 'pending' || !match.selected) continue
          if (skipDuplicates && seen.has(match.selected.uri)) {
            report.status = 'skipped'
            report.detail = 'Duplicate track.'
          } else {
            planned.push({ report, uri: match.selected.uri })
            seen.add(match.selected.uri)
          }
        }
        const total = planned.length
        for (
          let index = 0;
          index < planned.length;
          index += PLAYLIST_WRITE_LIMIT
        ) {
          if (cancelled()) {
            stopped = true
            break
          }
          onProgress({
            message: 'Checking the destination before the next batch…',
            completed: index,
            total,
          })
          const latest = await spotify.playlist(id)
          guardOwner(latest.ownerId, account)
          if (
            latest.id !== id ||
            latest.snapshotId !== read.playlist.snapshotId
          ) {
            throw new Error(
              'The destination changed during import. Review the playlist before continuing.',
            )
          }
          if (cancelled()) {
            stopped = true
            break
          }
          const batch = planned.slice(index, index + PLAYLIST_WRITE_LIMIT)
          const uris = batch.map((item) => item.uri)
          const after = [...before, ...uris]
          await storage.putOperation({
            destinationId: id,
            kind: 'import',
            before,
            after,
          })
          needsRecovery = true
          if (cancelled()) {
            await storage.clearOperation(id)
            needsRecovery = false
            stopped = true
            break
          }
          let appendError: unknown
          let snapshot: string | undefined
          try {
            onProgress({
              message: 'Adding a batch of tracks…',
              completed: index,
              total,
            })
            snapshot = await spotify.append(id, uris)
          } catch (error) {
            appendError = error
          }
          onProgress({
            message: 'Verifying the batch in Spotify…',
            completed: index,
            total,
          })
          const check = await readOwned(spotify, account, id).catch(
            () => undefined,
          )
          if (
            !check ||
            (snapshot && check.playlist.snapshotId !== snapshot) ||
            !sameUris(sequence(check), after)
          ) {
            const reason = appendError ? `${spotifyMessage(appendError)} ` : ''
            throw new Error(
              `${reason}The last batch could not be verified. Select this playlist to verify the previous import before writing again.`,
            )
          }
          read = check
          before = after
          for (const { report } of batch) report.status = 'imported'
          await storage.clearOperation(id)
          needsRecovery = false
          onProgress({
            message: 'Batch verified.',
            completed: index + batch.length,
            total,
          })
        }
      })
    }
  } catch (error) {
    message = importErrorMessage(error)
  }

  for (const row of rows) {
    if (row.status !== 'pending') continue
    row.status = stopped ? 'skipped' : 'error'
    row.detail = stopped
      ? 'Import cancelled before this row.'
      : 'Import stopped before this track was verified.'
  }
  const counts = {
    imported: rows.filter((row) => row.status === 'imported').length,
    skipped: rows.filter((row) => row.status === 'skipped').length,
    unmatched: rows.filter((row) => row.status === 'unmatched').length,
    errors: rows.filter((row) => row.status === 'error').length,
  }
  const status = stopped
    ? 'cancelled'
    : counts.imported
      ? counts.errors || counts.unmatched || message
        ? 'partial'
        : 'success'
      : message || counts.errors
        ? 'failed'
        : 'no-change'
  try {
    await storage.addActivity({
      kind: 'import',
      status,
      destinationId,
      counts,
      message,
    })
  } catch {
    message = [message, 'Activity could not be saved to this browser.']
      .filter(Boolean)
      .join(' ')
  }
  return { rows, message, status, destinationId, needsRecovery }
}

export async function verifyPreviousImport(
  spotify: Spotify,
  storage: AccountStorage,
  id: string,
  reviewedSnapshot?: string,
): Promise<{ message: string; conflictSnapshot?: string }> {
  const account = await spotify.me()
  if (account.id !== storage.accountId)
    throw new Error('The Spotify account changed. Connect again.')
  return storage.withDestinationLock(id, async () => {
    await protectDestination(storage, id)
    const pending = await storage.getOperation(id)
    if (!pending)
      return { message: 'There is no unfinished write for this playlist.' }
    if (pending.kind !== 'import')
      throw new Error('Verify this write from Clean Playlist Sync.')
    const read = await readOwned(spotify, account, id)
    const actual = sequence(read)
    const applied = sameUris(actual, pending.after)
    const unchanged = sameUris(actual, pending.before)
    if (!applied && !unchanged) {
      if (reviewedSnapshot !== read.playlist.snapshotId) {
        return {
          message:
            'The playlist differs from both recorded states. Review the current tracks in Spotify before continuing.',
          conflictSnapshot: read.playlist.snapshotId,
        }
      }
      await storage.clearOperation(id)
      return {
        message:
          'Using the current destination. Duplicate skipping is enabled for your next import.',
      }
    }
    await storage.clearOperation(id)
    return {
      message: applied
        ? 'Spotify applied the previous batch. Keep duplicate skipping enabled if you restart the import.'
        : 'Spotify did not apply the previous batch. Review the destination before restarting the import.',
    }
  })
}

export function downloadReport(rows: ReportRow[]) {
  const csv = Papa.unparse(rows, { escapeFormulae: true })
  const url = URL.createObjectURL(
    new Blob([csv], { type: 'text/csv;charset=utf-8' }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = 'spotify-import-report.csv'
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

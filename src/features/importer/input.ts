import Papa from 'papaparse'

const spotifyId = /^[A-Za-z0-9]{22}$/

export function trackId(value: string): string | undefined {
  const input = value.trim()
  if (spotifyId.test(input)) return input
  if (input.startsWith('spotify:track:')) {
    const id = input.slice('spotify:track:'.length)
    return spotifyId.test(id) ? id : undefined
  }
  try {
    const url = new URL(input)
    if (
      url.origin !== 'https://open.spotify.com' ||
      url.username ||
      url.password
    )
      return
    const match = /^\/(?:intl-[a-z]+\/)?track\/([A-Za-z0-9]{22})\/?$/i.exec(
      url.pathname,
    )
    return match?.[1]
  } catch {
    return undefined
  }
}

export interface Columns {
  title: number
  artist: number
  album: number
  id: number
}

export interface InputRow {
  number: number
  input: string
  id?: string
  title?: string
  artist?: string
  album?: string
  error?: string
}

const fieldAliases: Record<keyof Columns, string[]> = {
  title: ['track', 'title', 'song', 'trackname', 'songtitle'],
  artist: ['artist', 'artists', 'artistname', 'artistnames'],
  album: ['album', 'albumname'],
  id: [
    'id',
    'trackid',
    'trackurl',
    'trackuri',
    'spotifyid',
    'spotifyurl',
    'spotifyuri',
    'url',
    'uri',
  ],
}

export function readInput(value: string) {
  const result = Papa.parse<string[]>(value.replace(/^\uFEFF/, ''), {
    skipEmptyLines: false,
  })
  const first = result.data.findIndex((row) => row.some((cell) => cell.trim()))
  const header = result.data[first] ?? []
  const defaultColumns: Columns = { title: -1, artist: -1, album: -1, id: -1 }
  for (const field of Object.keys(defaultColumns) as (keyof Columns)[]) {
    defaultColumns[field] = header.findIndex((cell) =>
      fieldAliases[field].includes(
        cell
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, ''),
      ),
    )
  }
  return {
    ...result,
    defaultColumns,
    header,
    first,
    structured:
      defaultColumns.id >= 0 ||
      (defaultColumns.title >= 0 && defaultColumns.artist >= 0),
    width: result.data.reduce((width, row) => Math.max(width, row.length), 0),
  }
}

export function parseInput(
  parsed: ReturnType<typeof readInput>,
  columns?: Columns,
  hasHeader = true,
): InputRow[] {
  return parsed.data.flatMap<InputRow>((cells, index) => {
    if (
      (columns && hasHeader && index === parsed.first) ||
      !cells.some((cell) => cell.trim())
    )
      return []
    const number = index + 1
    const input = (
      columns ? cells.join(' / ') : cells.join(parsed.meta.delimiter)
    ).trim()
    const error = parsed.errors.find(
      (issue) => issue.row === index && issue.type !== 'Delimiter',
    )
    if (error) return [{ number, input, error: 'Malformed CSV record.' }]

    if (columns) {
      const idValue = cells[columns.id]?.trim()
      const id = idValue
        ? trackId(idValue)
        : trackId(cells[columns.title]?.trim() ?? '')
      if (id) return [{ number, input, id }]
      if (idValue)
        return [{ number, input, error: 'Invalid Spotify track ID or link.' }]
      const title = cells[columns.title]?.trim()
      const artist = cells[columns.artist]?.trim()
      const album = cells[columns.album]?.trim()
      if (title && artist) return [{ number, input, title, artist, album }]
    } else {
      const line = input.replace(/^\d+\.\s+/, '')
      const id = trackId(line)
      if (id) return [{ number, input, id }]
      const split = line.indexOf(' - ')
      if (split > 0) {
        const title = line.slice(0, split).trim()
        const artist = line.slice(split + 3).trim()
        if (title && artist) return [{ number, input, title, artist }]
      }
    }
    return [
      {
        number,
        input,
        error: 'Enter a title and artist, or a Spotify track ID or link.',
      },
    ]
  })
}

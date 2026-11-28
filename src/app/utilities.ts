import { ArrowDownToLine, RefreshCw } from 'lucide-react'

export const utilities = [
  {
    href: '#/importer',
    label: 'Playlist importer',
    description:
      'Paste or upload a track list, review matches, and add them to a playlist.',
    icon: ArrowDownToLine,
  },
  {
    href: '#/sync',
    label: 'Clean playlist sync',
    description:
      'Create a cleaner playlist and manage exclusions when you refresh.',
    icon: RefreshCw,
  },
] as const

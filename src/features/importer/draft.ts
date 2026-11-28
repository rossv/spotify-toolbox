import type { Columns } from './input'

const key = 'spotify-toolbox:import-connect-draft'
const lifetimeMs = 15 * 60_000

export interface ImporterDraft {
  input: string
  format: 'auto' | 'list' | 'columns'
  hasHeader: boolean
  mapping: Columns | null
  cleanOnly: boolean
}

export function saveImporterDraft(draft: ImporterDraft) {
  try {
    if (draft.input.trim())
      sessionStorage.setItem(
        key,
        JSON.stringify({ draft, expires: Date.now() + lifetimeMs }),
      )
  } catch {
    // Staging remains available in the current page when storage is blocked or full.
  }
}

export function readImporterDraft(): ImporterDraft | null {
  try {
    const saved = sessionStorage.getItem(key)
    if (!saved) return null
    const value = JSON.parse(saved)
    if (
      typeof value.expires === 'number' &&
      value.expires > Date.now() &&
      typeof value.draft?.input === 'string'
    ) {
      return value.draft as ImporterDraft
    }
  } catch {
    return null
  }
  return null
}

export function hasImporterDraft() {
  return readImporterDraft() !== null
}

export function clearImporterDraft() {
  try {
    sessionStorage.removeItem(key)
  } catch {
    // Session storage may be unavailable.
  }
}

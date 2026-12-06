import { useState } from 'react'
import { Download, FileUp, Plug } from 'lucide-react'
import type { Account, Spotify } from '../../services/spotify'
import { accountStorage } from '../../services/storage'
import { InstallApp } from '../../components/InstallApp'
import { OperationProgress } from '../../components/OperationProgress'
import { Button } from '../../components/ui/button'

interface SettingsProps {
  clientId: string
  account: Account | null
  spotify: Spotify | null
  onSave: (value: string) => void
  onConnect: () => void
  onLogout: () => void
}

export function Settings({
  clientId,
  account,
  spotify,
  onSave,
  onConnect,
  onLogout,
}: SettingsProps) {
  const [input, setInput] = useState(clientId)
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<'merge' | 'replace'>('merge')
  const [confirm, setConfirm] = useState<'restore' | 'reset' | null>(null)
  const [result, setResult] = useState('')
  const [taskLabel, setTaskLabel] = useState('')
  const working = taskLabel !== ''
  async function run(label: string, task: () => Promise<string>) {
    setTaskLabel(label)
    setResult('')
    try {
      setResult(await task())
    } catch (error) {
      setResult(
        error instanceof Error
          ? error.message
          : 'The operation could not finish.',
      )
    } finally {
      setTaskLabel('')
      setConfirm(null)
    }
  }
  const redirect = window.location.origin + window.location.pathname
  const store = account && accountStorage(account.id)
  return (
    <section className="stack">
      <header className="page-heading">
        <h1>Settings</h1>
        <p>Manage your Spotify connection and this browser’s playlist rules.</p>
      </header>
      {working && <OperationProgress progress={{ message: taskLabel }} />}
      <section className="panel settings-section">
        <h2>
          <Plug size={22} aria-hidden="true" /> Spotify connection
        </h2>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            const value = input.trim()
            if (!/^[0-9a-f]{32}$/i.test(value)) {
              setResult(
                'Enter the 32-character public Client ID from your Spotify dashboard.',
              )
              return
            }
            onSave(value)
            setResult('Client ID saved. You can connect Spotify.')
          }}
        >
          <label className="form-field">
            Public Client ID
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              placeholder="32-character Spotify Client ID"
              required
            />
          </label>
          <p>
            Create or select a Web API app in the{' '}
            <a
              href="https://developer.spotify.com/dashboard"
              target="_blank"
              rel="noreferrer"
            >
              Spotify developer dashboard
            </a>
            . Register the following redirect URI exactly, including the
            trailing slash.
          </p>
          <code className="redirect-uri">{redirect}</code>
          <div className="actions">
            <Button
              variant="secondary"
              type="submit"
              disabled={working || input.trim() === clientId}
            >
              Save Client ID
            </Button>
            {account ? (
              <Button
                type="button"
                variant="secondary"
                disabled={working}
                onClick={onLogout}
              >
                Disconnect {account.name}
              </Button>
            ) : (
              <Button
                type="button"
                disabled={!clientId || working || input.trim() !== clientId}
                onClick={onConnect}
              >
                Connect Spotify
              </Button>
            )}
          </div>
        </form>
        <p>
          Your access token stays in memory. This tab keeps a refresh token in
          session storage so you can reload. Disconnect to clear the session.
        </p>
      </section>
      <section className="panel settings-section">
        <h2>Configuration backup</h2>
        <p>
          Playlist relationships, exclusions and clean alternative choices are
          stored in this browser. Export a backup before switching devices or
          clearing site data.
        </p>
        {account && store && spotify ? (
          <>
            <Button
              variant="secondary"
              disabled={working}
              onClick={() =>
                void run('Exporting configuration…', async () => {
                  const backup = await store.exportBackup()
                  const url = URL.createObjectURL(
                    new Blob([JSON.stringify(backup, null, 2)], {
                      type: 'application/json',
                    }),
                  )
                  const a = document.createElement('a')
                  a.href = url
                  a.download = 'spotify-toolbox-backup.json'
                  a.click()
                  setTimeout(() => URL.revokeObjectURL(url), 1000)
                  return 'Backup exported.'
                })
              }
            >
              <Download size={16} />
              Export JSON
            </Button>
            <label className="form-field">
              Restore from file
              <input
                type="file"
                accept=".json,application/json"
                disabled={working}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null)
                  setConfirm(null)
                }}
              />
            </label>
            <label className="form-field">
              Restore mode
              <select
                value={mode}
                disabled={working}
                onChange={(e) => {
                  setMode(e.target.value as typeof mode)
                  setConfirm(null)
                }}
              >
                <option value="merge">Merge with local configuration</option>
                <option value="replace">Replace local configuration</option>
              </select>
            </label>
            {confirm !== 'restore' ? (
              <Button
                variant="secondary"
                disabled={working || !file}
                onClick={() => setConfirm('restore')}
              >
                <FileUp size={16} />
                Restore backup
              </Button>
            ) : (
              <div className="notice">
                <p>
                  {mode === 'merge'
                    ? 'Merge this file into your current configuration?'
                    : 'Replace this account’s configuration with the selected backup?'}{' '}
                  Ownership will be checked with Spotify. Restored relationships
                  require verification at the next refresh.
                </p>
                <div className="actions">
                  <Button
                    disabled={working}
                    onClick={() =>
                      void run(
                        'Checking ownership and restoring the backup…',
                        async () => {
                          if (!file || file.size > 10 * 1024 * 1024)
                            throw new Error(
                              'Choose a JSON file smaller than 10 MB.',
                            )
                          let data: unknown
                          try {
                            data = JSON.parse(await file.text())
                          } catch {
                            throw new Error('Choose a valid JSON backup.')
                          }
                          const current = await spotify.me()
                          if (current.id !== account.id)
                            throw new Error(
                              'The active Spotify account changed. Reconnect first.',
                            )
                          await store.restoreBackup(
                            data,
                            mode,
                            async (id) =>
                              (await spotify.playlist(id)).ownerId ===
                              (current.userId ?? current.id),
                          )
                          return 'Backup restored. Open Clean playlist sync to verify the restored relationships.'
                        },
                      )
                    }
                  >
                    Confirm {mode}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={working}
                    onClick={() => setConfirm(null)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
            <hr />
            <h3>Clear local account data</h3>
            <p>
              This deletes this account’s saved rules, relationships and history
              on this device. Your playlists stay on Spotify.
            </p>
            {confirm !== 'reset' ? (
              <Button
                variant="secondary"
                disabled={working}
                onClick={() => setConfirm('reset')}
              >
                Clear local data
              </Button>
            ) : (
              <div className="actions">
                <Button
                  variant="danger"
                  disabled={working}
                  onClick={() =>
                    void run('Clearing local account data…', async () => {
                      await store.reset()
                      return 'Local account data cleared.'
                    })
                  }
                >
                  Confirm deletion
                </Button>
                <Button
                  variant="secondary"
                  disabled={working}
                  onClick={() => setConfirm(null)}
                >
                  Cancel
                </Button>
              </div>
            )}
          </>
        ) : (
          <p>
            Connect Spotify to export or restore the configuration for your
            account.
          </p>
        )}
      </section>
      <InstallApp />
      <div aria-live="polite" className={result ? 'notice' : ''}>
        {result}
      </div>
    </section>
  )
}

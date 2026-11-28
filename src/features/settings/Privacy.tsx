export function Privacy() {
  return (
    <section className="stack">
      <header className="page-heading">
        <h1>Privacy</h1>
        <p>How this personal playlist workspace uses your data.</p>
      </header>
      <article className="panel settings-section">
        <h2>Connecting to Spotify</h2>
        <p>
          Spotify handles sign-in. The app sends track lookups, playlist
          requests and the changes you initiate directly from your browser to
          Spotify. It requests access to read your Liked Songs and private
          playlists, and to edit your public or private playlists. Liked Songs
          is read only. Your password stays with Spotify.
        </p>
        <h2>Data on this device</h2>
        <p>
          The public Client ID stays in browser settings. The access token stays
          in memory and the refresh token stays in tab session storage. When you
          connect from the importer, your staged list can be held temporarily in
          this tab to resume after sign-in.
        </p>
        <p>
          IndexedDB holds account-specific playlist IDs and names, exclusions,
          alternative choices, verified track ordering, incomplete write records
          and up to 250 activity entries. Sync history keeps counts and error
          summaries. Detailed track decisions are held in memory and can be
          downloaded as a CSV. Downloaded JSON backups contain configuration and
          track IDs. Store them wherever you keep your private files.
        </p>
        <h2>Hosting</h2>
        <p>
          GitHub Pages serves the application files and fonts. GitHub receives
          ordinary web request information when serving the site. The app uses
          no analytics and operates without an application server. Spotify
          handles connected requests under its privacy policy.
        </p>
        <h2>Disconnecting and deleting</h2>
        <p>
          Use Settings to export your rules or clear local account data.
          Disconnect clears the session. You can remove the app’s authorization
          in your Spotify account. Downloaded backups can be deleted separately.
        </p>
        <div className="actions">
          <a className="button button--secondary" href="#/settings">
            Open Settings
          </a>
          <a
            href="https://www.spotify.com/account/apps/"
            target="_blank"
            rel="noreferrer"
          >
            Manage Spotify access
          </a>
          <a
            href="https://www.spotify.com/legal/privacy-policy/"
            target="_blank"
            rel="noreferrer"
          >
            Spotify privacy
          </a>
          <a
            href="https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement"
            target="_blank"
            rel="noreferrer"
          >
            GitHub privacy
          </a>
        </div>
      </article>
    </section>
  )
}

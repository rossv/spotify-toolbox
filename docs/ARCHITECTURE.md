# Architecture

The dashboard and hash router are static React components. The production build lives under the repository subpath on GitHub Pages. App initialization completes the PKCE callback before rendering feature routes. The manifest supports installation in compatible browsers. A narrowly scoped service worker caches same-origin versioned build assets. Spotify operations require connectivity. Fonts and artwork ship with the app.

## Feature boundaries

| Module | Responsibilities |
| --- | --- |
| `src/app`, `src/components`, `src/features/dashboard` | Account session, utility navigation, notifications, dashboard and shared controls |
| `src/services/spotify` | PKCE, session refresh, account identity, pagination validation, rate limiting and normalized Spotify responses |
| `src/features/importer` | Input and column mapping, match scoring and review, batched writes, recovery and CSV reports |
| `src/features/sync` | Owner checks, ordered comparison, relationship rules, substitution matching, manual-removal inference, journal and verified refresh |
| `src/services/storage` | Versioned Dexie tables, local locks, activity retention and validated configuration backup |
| `src/features/activity`, `src/features/settings` | Activity, public Client ID configuration, account data management and privacy disclosure |

## Writes and recovery

Each workflow verifies the account and target. The importer protects both sides of a managed sync relationship. The sync reads a complete source and destination and rejects inconsistent snapshots. It derives an ordered output from original IDs, exclusions and eligible alternatives. Identical output produces no write. Straight additions can append; more complex changes use controlled replacement in batches. Every batch is journaled before mutation. The final verified baseline retains ordered mappings for later removal detection.

Liked Songs is an account-scoped, read-only source. Spotify supplies saved tracks through offset pagination without a playlist snapshot. The sync compares complete ordered library reads before updating the destination and again before committing a changed destination’s baseline. An edit during a multi-batch write can require journal recovery. Ordinary playlists continue to use Spotify’s snapshot IDs.

A lost response can mean Spotify applied the write. Both features read the resulting destination and reconcile it with recorded state. A user must review ambiguous recovery. External changes may race the last snapshot check because Spotify offers no atomic multi-request transaction. An uncertain playlist creation can leave a private, empty playlist; check Spotify before creating another.

Web Locks serialize account operations across participating tabs, including changes affecting multiple playlists. Browsers without Web Locks serialize operations within one tab. Use a single tab in those browsers. The lock cannot coordinate other devices or Spotify clients.

The account’s most recent 250 activity entries are retained locally. Backups contain configuration and verified IDs, including baseline mappings. They omit credentials, activity and pending operations. Restoring validates Spotify ownership and makes imported state stale. A pending operation must be resolved before clearing storage through Settings.

## Verification

After an acknowledged write, Clean Sync uses the returned snapshot to check the next batch boundary. If Spotify reports a different version on read, the sync reads the entire destination under a stable snapshot and checks every expected occurrence in order. Only a match allows the next batch to proceed. Final verification saves the snapshot from the verified playlist read. A mismatch never triggers an automatic replay of an acknowledged batch.

Unit and integration suites cover PKCE, transport, pagination, parsing and ranking, import batches, uncertain writes, relationship safeguards, removal inference, substitutions, persistence and backup. Browser tests run against the built Pages path on mobile and desktop. Mock authentication and playlist tests can run in CI without a Spotify identity. The [API notes](API.md) distinguish documented endpoints from real-account verification.

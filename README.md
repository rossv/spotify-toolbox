# Playlist Toolbox

A personal playlist workspace built with React, TypeScript and Vite for [GitHub Pages](https://rossv.github.io/spotify-toolbox/). Everything runs in your browser.

## Connect Spotify

1. Open the [Spotify developer dashboard](https://developer.spotify.com/dashboard) and select or create a Web API app. Development Mode requires a Premium app owner. Add any other authorized test user in the app’s user management.
2. Add these exact redirect URIs and save the app settings.
   - Production — `https://rossv.github.io/spotify-toolbox/`
   - Local development — `http://127.0.0.1:5173/`
3. Copy the app’s **public Client ID** into Toolbox → Settings → Public Client ID, then select **Save Client ID** and **Connect Spotify**. Authorize access to read your saved tracks and manage playlists. A client secret is never needed.
4. To preconfigure the public ID for all visitors, set the repository Actions **variable** `VITE_SPOTIFY_CLIENT_ID` and rerun the deployment workflow. Browser Settings can override it.

## Use the tools

- **Playlist importer** accepts CSV, a pasted list, Spotify track links, URIs and IDs. Map columns if needed, analyze the list, review ambiguous matches and choose an owned destination. New playlists are private. Duplicate skipping is enabled by default. Download the CSV report after an import.
- **Clean playlist sync** creates a private destination from an owned playlist or **Liked Songs**. For an existing connection, select **Liked Songs** and tap **Enable Liked Songs** if prompted. Approve the saved-tracks permission with Spotify, then select **Create and refresh**. Refresh one or all managed relationships manually. The app preserves source order and duplicate occurrences, excludes tracks marked explicit or unsupported, and writes only to the destination. Per-relationship exclusions apply to every occurrence of the original ID. Optional alternatives rely on metadata, which cannot establish that audio is profanity-free.
- **Managing changes** lets you exclude or restore tracks and review substitutions. A complete removal from a verified destination can become an exclusion. Ambiguous differences, large removals, missing baselines and uncertain writes may require review. An accepted repair can remove manual additions from the destination. Avoid editing the same playlist elsewhere during a refresh.
- **Activity and backup** are local to the Spotify account and browser origin. Export configuration in Settings before switching browsers or clearing data. Restore validates ownership and makes imported baselines stale until verified. Clear local data in Settings to remove that account’s configuration and history.

## Use an existing clean playlist on another computer

Sign in to the same Spotify account and open **Clean Playlist Sync**. Select the original source, such as **Liked Songs**. Under **Destination setup**, choose **Use an existing playlist**, select your clean copy, and click **Link existing playlist**. The link is saved in this browser. Your Spotify playlist keeps its ID, URL and contents.

The playlist selectors and managed playlist list show source and destination counts. The source total is before filtering. The destination total counts the entries already in the clean copy. Spotify counts each playlist entry, including repeated tracks and episodes.

Select **Refresh** beside the linked playlist when ready. If a populated playlist differs from the planned clean copy, the first refresh pauses for review. Choosing **Continue with repair** can remove extra tracks and restore missing ones. To bring over custom exclusions and alternative selections, export a configuration backup from **Settings** on the original computer and restore it on the new one.

## Find and exclude a song

In **Clean playlist sync**, tap **Manage** beside a clean copy to open its songs. You can also tap the copy’s name under **Managed playlists** on the dashboard. Search by title, artist or album across the whole destination, including tracks beyond the current page. Tap **Exclude** beside a song to save a rule for this copy and start a refresh. The rule applies to every occurrence. The original playlist and Liked Songs stay intact.

If Spotify interrupts the refresh or the app asks you to review a change, the saved exclusion still applies on the next refresh. Use **Restore and refresh** in the copy’s exclusions to make the song eligible again. Rules stay in this browser and can travel with a Settings backup.

## Install on your phone

Open the app in your phone’s browser. In Android Chrome, use **Install app** in Settings when available, or choose **Install app** from Chrome’s menu. In iPhone Safari, tap **Share → Add to Home Screen** and enable **Open as Web App** if offered.

After the first online load, the installed Toolbox can open offline. Browsing Spotify playlists and applying changes require an internet connection. When Toolbox offers an update, finish any active sync before selecting **Update app**.

## Investigate a partial clean sync

For help diagnosing an interrupted refresh, open **Run details** and choose **Copy run summary**. It includes the app build, the step where the run stopped, batch counts and any reported HTTP status. Track lists and playlist names stay out of the summary.

Spotify accepts up to 100 tracks per playlist write. A clean copy can span many batches. **Run details** shows HTTP 429 when Spotify reports a rate limit. For a temporary limit within the automatic wait window, Clean Sync pauses, reads the destination, and checks which tracks Spotify accepted. If the batch is still missing and the source and destination pass verification, it retries that batch once. A longer wait, exhausted developer quota, or conflicting edit leaves the operation available for inspection. Follow any retry time shown before refreshing the same copy.

During a sync or import, the progress bar names the current step. Counts refer to that step, such as source entries read or destination tracks confirmed. Steps that are waiting for Spotify show an animated bar. You can follow a running clean sync from another Toolbox screen and return to its controls.

Open **Clean playlist sync**, choose **Manage** for the existing clean copy, and select **Inspect destination**. Use the same browser and Spotify account that ran the sync. Inspection reads the current destination and compares it with the ordered target saved before the interrupted write. Missing, extra and out-of-order items can explain a discrepancy even when two counts match. An older run may have no recorded source count or filtering breakdown.

If **After batch** matches and the live tracks are the start of the planned sequence, select **Refresh** beside the same clean copy. Refresh reads the source and destination again. If that sequence still matches, it keeps those tracks and appends the remainder in order.

After a new refresh, the run report shows the source count, expected clean count, last observed destination count, and how far the writes progressed, when those values are known. Review the decisions for individual source occurrences or download the CSV before closing the tab. An explicit track filtered by your rules is an expected omission. A partial status means the sync has a write record and did not finish verification. Check the stage and error in **Activity** before refreshing the same relationship to reconcile it.

## Run locally

Requires Node.js 24 and npm. From a clean checkout run:

```sh
npm ci
npm run dev
```

Open `http://127.0.0.1:5173/`. For a local build-time default, copy `.env.example` to `.env.local` and set the public ID. The production build uses the Pages subpath and hash routes.

## Test and deploy

```sh
npm run lint
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

The browser suite serves the production build under `/spotify-toolbox/` and tests desktop and mobile layouts. Authenticated test scenarios intercept Spotify traffic with synthetic fixtures. For an existing Chromium installation, set `CHROMIUM_PATH` to its executable.

In repository **Settings → Pages → Build and deployment**, select **GitHub Actions**. Push to `main` or run **Verify and deploy Spotify Toolbox** from the Actions tab. The workflow checks types, lint, Vitest, production build and Playwright before deploying the same artifact. Pull requests run checks only.

For a live read-only smoke test, connect your own Spotify app, open Clean playlist sync, and confirm Liked Songs and your owned playlists appear in the source selector. Repeat on localhost and Pages with their respective redirect URIs registered. A live write test requires separate approval and disposable playlists.

[API verification and quotas](docs/API.md) · [Architecture and recovery](docs/ARCHITECTURE.md) · [Product specification](docs/SPECIFICATION.md) · [Implementation plan](docs/IMPLEMENTATION_PLAN.md)

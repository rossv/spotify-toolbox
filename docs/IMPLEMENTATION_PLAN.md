# Implementation plan

Implement incrementally, with testable commits and explicit gates. Follow SPECIFICATION.md and AGENTS.md. Prioritize working core features over optional polish.

| Phase | Tasks | Gate |
|---|---|---|
| 0: feasibility | Inspect repo, verify Spotify current PKCE, endpoints, scopes, quotas, CORS and Pages callback; document exact assumptions. Bootstrap minimal Vite app, mock mode and deployment workflow. | Live login/read owned playlists on Pages (requires user credentials/config); if unavailable, report blocker and proceed with mocks, never claim live success. |
| 1: foundation | React/TS dark responsive shell, utility registry, routing, settings, API client, typed schemas, error handling, account-scoped Dexie migrations, activity log. | Typecheck/lint/tests/build; mock pagination/token refresh/rate-limit tests. |
| 2: importer | CSV/text/ID parser, column mapping, search ranking, match review, playlist selector, batch writer, results export. | Legacy format works; malformed rows, duplicate skip, ambiguous match, partial failure and uncertain write tests. |
| 3: sync core | Relationship creation, explicit filtering, ordered occurrence diff, owned destination guard, journal, verification, per-playlist/all refresh, UI. | Exact output sequence, no-op zero writes, source-read failure zero writes, duplicates/order, interrupted write recovery. |
| 4: custom exclusions | In-app exclude/restore, safe manual-removal inference, stale baseline and bulk-removal safeguards, per-playlist management. | Exclusion persists across source removal/re-add; source+destination removal not inferred; partial duplicates, manual additions, stale backup and partial failure tests. |
| 5: alternatives | Candidate ranking, explicit verification, conservative auto-match, review and remembered mappings. | No explicit/unrelated substitutes; ambiguous excluded; source mapping and rejection tests. |
| 6: release | Backup/restore, mobile accessibility, optional PWA, documentation, CI/CD, smoke test. | Tests pass; production build works under Pages subpath; live smoke test only against disposable playlists with user permission. |

## Suggested structure
```
src/app/{App.tsx,router.tsx,utilities.ts}
src/components/{ui,layout,PlaylistSelector.tsx,TrackTable.tsx,ProgressDialog.tsx}
src/features/{dashboard,csv-importer,playlist-sync,activity,settings}
src/services/spotify/{auth.ts,client.ts,playlists.ts,tracks.ts}
src/services/storage/{database.ts,backup.ts}
src/{hooks,types,styles}
tests/{unit,integration,e2e}
.github/workflows/{ci.yml,deploy.yml}
docs/{SPECIFICATION.md,IMPLEMENTATION_PLAN.md,ARCHITECTURE.md}
AGENTS.md
README.md
.env.example
```

## Test matrix
- Parser: numbered list, hyphens in titles, quoted CSV, BOM, empty/malformed rows, IDs, URL validation, column mapping.
- Matching: exact, ambiguous, different artist, live/remix, optional explicit filter, override and missing results.
- Import: order, duplicates in file/existing playlist, batch boundaries, 429, partial failure, uncertain response reconciliation.
- Sync: initial copy, explicit exclusions, source additions/removals/reorder, duplicates, unchanged no writes, unsupported items, legitimate empty source, partial source read failure, ownership guards, concurrent edits, multiple tabs, interruption, verify mismatch.
- Exclusions: in-app removal and restore, direct Spotify deletion, manual extra additions, source removed simultaneously, duplicate occurrence removal, substitution removed, stale baseline, bulk deletion and empty destination safeguard, interrupted sync not inferred.
- Alternatives: high-confidence unique match, ambiguous/no match, explicit candidate rejected, prior rejection retained, custom candidate exclusion, changed eligibility.
- Security/storage: PKCE state mismatch, callback cleanup, expired token, account mismatch, no secret in build/log/export, backup schema validation, stale import, migrations, logout/reset behavior.
- Browser: desktop/mobile, keyboard, Pages subpath refresh, progress/error states, installability if supported.

## Release instructions
Document Spotify dashboard setup and exact redirect URIs; set public client ID via build variable or runtime configuration; never include secret. GitHub Pages source GitHub Actions, build with locked dependencies, CI permissions minimal and deployment on main only. Include user steps if repo Pages settings or Spotify app access cannot be configured by agent. Provide test results, remaining blockers and changed files. Do not mutate actual user playlists unless explicitly authorized; live smoke tests use disposable playlists only.

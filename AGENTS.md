# Agent instructions

- Read SPECIFICATION.md and IMPLEMENTATION_PLAN.md (or docs equivalents) before editing. Treat explicit user decisions as requirements; proposed defaults may be revised with documented rationale.
- Build a static TypeScript/React/Vite application for GitHub Pages, not Python backend or server. Manual sync only. Keep dependencies modest; use strict TS and modular feature architecture.
- First inspect existing repo and working tree. Do not overwrite unrelated user changes. Preserve existing Python importer in its original repository. Work in incremental phases, run tests, report actual results.
- Verify official Spotify API docs for actual current endpoint names, scopes, batch limits, quotas and auth. Do not invent API behavior. Use mocks when credentials unavailable; clearly distinguish mock and live validation.
- Never commit secrets, tokens, real account data, or print credentials. PKCE with state validation; no client secret. Scope browser persistence to account, avoid unnecessary metadata retention.
- Never modify source playlists. Verify destination ownership, identity and complete source retrieval before writes. No blind retries of writes; journal and reconcile. Do not infer exclusions from incomplete or stale state. Preserve order and duplicate occurrences; no writes on no-op.
- Keep manual exclusions persistent, explicit rules higher priority than alternatives, and use safe recovery for ambiguity or mass deletions. No actual Spotify mutations without user permission; use disposable test playlists for approved live tests.
- Implement usable responsive, accessible dark UI; no fake connected status or mock data in production. Use clear actionable errors and progress. No background scheduling or external services in v1.
- Run lint, typecheck, unit/integration tests and production build; add browser tests where appropriate. Keep docs up to date. Do not claim success for unrun tests or unavailable deployment.
- Prefer sensible documented defaults and proceed with independent work; ask only when an essential irreversible decision or missing credential blocks progress. Report blockers, tradeoffs, deviations and next actions at each milestone.

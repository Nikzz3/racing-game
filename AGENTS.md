# Sunset Ridge Racing

A browser-based 3D multiplayer racing game (Three.js client, Node.js WebSocket server,
Postgres leaderboard). See `CONTRIBUTING.md` for how to run it and `CONTEXT.md` for the domain
glossary.

## Agent skills

### Issue tracker

Issues and PRDs live as GitHub issues (`Nikzz3/racing-game`), via the `gh` CLI. External
PRs are **not** a triage surface. Issues labelled `sandcastle` are picked up by the
Sandcastle AFK pipeline (`.sandcastle/`) — the dispatch trigger, distinct from the
`ready-for-agent` triage state. See `docs/agents/issue-tracker.md`.

### Triage labels

Five state roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`,
`wontfix`) plus two category roles (`bug`, `enhancement`); label strings equal role names.
See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### End-to-end testing

Playwright is the outside-in bookend and Vitest is the feature-development inner loop.
See `docs/agents/e2e-testing.md` for suite conventions, commands, and growth rules.

### Verifying changes

Prove a client, server or shared change in the running game before calling it done, with the
`verify-racing-game` skill. Which journeys to run per change and the report format:
`docs/agents/verifying.md`.

### Rendering

How a frame is made, what each quality tier draws, and how to film the same race on two builds:
`docs/rendering.md`. Read it before changing materials, lights, shadows or post-processing.

### Worktrees

T3 Code threads run in git worktrees; the setup action declared in `t3.json` (imported once
per machine via _Settings → Projects → Actions_) copies `.env` from the main checkout,
installs dependencies and starts the shared Postgres on creation. Ports 8080/5173 are
shared with the main checkout — use `PORT=8090 CLIENT_PORT=5183 npm run dev` when another
checkout is already serving. See
"Working in git worktrees" in `CONTRIBUTING.md`.

### Desktop releases

The desktop installers bundle `client/`, `shared/` and `desktop/`, so a change landing on
`master` that touches any of them ships to players only through a new release. Release it
in the same task, without waiting to be asked: bump `version` in `desktop/package.json`,
commit, push, then push the matching `v<version>` tag. Server-only, docs-only and CI-only
changes need no release. Flow and what the tag triggers: `docs/releasing.md`.

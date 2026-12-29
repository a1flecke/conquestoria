---
paths:
  - "scripts/dev-server.sh"
  - ".claude/hooks/dev-server-lifecycle.sh"
  - ".claude/hooks/block-raw-dev-server.sh"
  - "tests/hooks/dev-server*.test.sh"
  - "tests/hooks/block-raw-dev-server.test.sh"
---

# Dev Server Rules

Split out of `hooks-and-tooling.md` (#2005). Why: `docs/rules-rationale/hooks-and-tooling.md` → "Dev servers (#1564)".

`scripts/dev-server.sh` is the only way to run a dev server:

| Command | What it does |
|---|---|
| `start` | Serves this worktree with `yarn dev --strictPort` on a per-worktree port (5200 + path hash); prints the URL, worktree, branch and the `preview_start {url}` to use. Reuses a live server. |
| `stop` | Stops this worktree's server by its recorded pid and job tree; refuses another worktree's record. |
| `status` | Every dev server on the host: `LIVE` / `EXPIRED` / `ORPHAN` / `DEAD` / `UNKNOWN` (processes cannot be listed here), port, age, time left, branch, worktree. |
| `reap` | Stops servers whose worktree is gone or whose lifetime elapsed; never a live in-date server. |

- A server stops itself on `stop`, after `DEV_SERVER_TTL_SECONDS` (7200), when its worktree disappears, or when it
  exits; `dev-server-lifecycle.sh` stops the session's server at `SessionEnd` and reaps stale ones at `SessionStart`.
  `block-raw-dev-server.sh` refuses `yarn dev` / `yarn vite` / `npx vite` / `vite`.
- **Never report a stop you could not see.** A server is a tree (sh → yarn → vite); a macOS agent sandbox refuses `ps`, so
  the walk falls back to `pgrep -P` (`hvl_job_tree_pids`). With neither, `start`, `stop` and `reap` refuse and keep the
  record. A supervisor deletes only a record that names its own pid.
- Open the page with the preview's `url` form (`preview_start {url: http://localhost:<port>/conquestoria/}`), never its
  `name` form (that serves the folder the session was launched in). Run `stop` when done; audio keeps playing otherwise.
  After editing a scenario or catalog, reload with a new `?v=N`.
- Pinned by `tests/hooks/dev-server.test.sh`, `dev-server-whole-tree.test.sh`, `dev-server-lifecycle.test.sh` and `block-raw-dev-server.test.sh`.

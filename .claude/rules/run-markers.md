---
paths:
  - "scripts/host-verification-lease.sh"
  - "scripts/run-playwright.sh"
  - "scripts/verify-local-status.sh"
  - "scripts/run-with-capacity-slot.sh"
  - "tests/hooks/run-markers.test.sh"
  - "tests/hooks/run-playwright.test.sh"
  - "package.json"
---

# Run Markers: Every Process a Verification Run Starts Is Known (#2117)

Why: `docs/rules-rationale/hooks-and-tooling.md` → "Run markers: the same guard for every verification run (#2117)".

## A run marks what it starts, by inheritance
- A verification job starts only through `hvl_run_registering_job` (the push gate, durable runs, ai-long,
  `run-with-capacity-slot.sh`) or `scripts/run-playwright.sh` (every `test:web-smoke*` script). Both register a run in
  `<host scope>/runs/` and give the job two inherited markers: descriptor 7 on the run's marker file, and
  `CONQUESTORIA_RUN_ID` in the environment (Node passes no extra descriptor to its children; macOS shows no
  environment for system binaries; each covers what the other cannot).
- Never identify a run's processes by name, command line or process group. A process holding the marker is the
  run's; nothing else is.

## Leftovers are stopped at the end; orphans are reported, never stopped by status
- When the job ends, `run_marker_end` stops exactly the pids still holding the run's marker and names them on
  stderr. A leftover is a bug in what the run started: fix it, do not widen the grace.
- Locally the supervisor (`verification-supervisor.py`) may reach a leftover first: its `drain(live, reason)` names
  each pid before signalling it, with the same words. `reason` is required, so no path stops processes silently; which
  of the two wins is a race, so a test checks only that the leftover is stopped and named
  (`tests/hooks/lib/verification-supervisor.py`).
- A cancel handler never signals its own shell. The supervisor holds the marker from `run_marker_begin` to
  `run_marker_detach`, so `run_marker_cancel` closes it before listing the holders to signal; otherwise the handler
  re-enters itself (`run-markers.test.sh`, scenario 8, under `sh` and `dash`).
- A run whose supervisor was killed outright keeps its record. `yarn verify:local:status` lists its live holders as
  `ORPHAN` rows (`--json`: `orphans`) with their age and CPU time, and stays read-only. Stop one only by its pid.
- A new entry point that starts Vitest workers, browsers or servers goes through one of the two runners above
  (`run-playwright.test.sh` fails a `playwright test` script that does not). Tested by `run-markers.test.sh`.

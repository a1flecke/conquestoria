# Small judgment evals (#2010, slice A: E4 privacy review & E5 spec fidelity)

Measures two review properties that static rules cannot enforce cleanly:

- **E4 `privacy`** (`30` items: 12 reversed real hot-seat/viewer-privacy fixes labeled `flag`, 12 forward real fixes labeled `clean`, and 6 unrelated non-privacy fixes labeled `clean`).
- **E5 `spec-fidelity`** (`24` items: 12 reversed real fixes paired with their own requirement descriptions labeled `flag`, and 12 forward real fixes labeled `clean`).

E3 (description honesty) and E6 (UI explanation) remain open under #2010 and will plug into the same scorer (`scripts/evals/judgment-lib.mjs`) and runner (`scripts/evals/judgment.mjs`).

## Files

| Path | Purpose |
|---|---|
| `evals/judgment/sources.json` | Curated real commit SHAs used to build E4 and E5 |
| `evals/judgment/items.json` | Judge-facing items (`id`, `eval`, `base`, `patch`, optional `requirement`) — zero label leakage |
| `evals/judgment/labels.json` | Ground-truth verdicts (`flag` or `clean`) with one-line rationales |
| `evals/judgment/baselines.md` | Recorded trivial floors and live model baseline scores |

## Commands

Run from any worktree via `./scripts/run-with-mise.sh yarn eval:judgment <command>`. Nothing here runs in CI shards or pre-push.

```sh
# Rebuild items.json and labels.json from sources.json (offline, reads git only)
yarn eval:judgment build

# Validate schema and prove every patch applies cleanly to its base commit
yarn eval:judgment check

# Score the trivial always-clean and always-flag floors (no model)
yarn eval:judgment floor

# Run a live judge over all items (or one eval / one id). Prompt is sent on stdin by default (--format json for raw JSON).
yarn eval:judgment run \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-results.json
```

# Small judgment evals (#2010: E3–E6)

Measures four review properties that static rules cannot enforce cleanly:

- **E3 `description-honesty`** (`24` items: 6 real MR12/#524 removed phrases + 6 synthetic mutations labeled `flag`, and 12 current verified descriptions labeled `clean`).
- **E4 `privacy`** (`30` items: 12 reversed real hot-seat/viewer-privacy fixes labeled `flag`, 12 forward real fixes labeled `clean`, and 6 unrelated non-privacy fixes labeled `clean`).
- **E5 `spec-fidelity`** (`24` items: 12 reversed real fixes paired with their own requirement descriptions labeled `flag`, and 12 forward real fixes labeled `clean`).
- **E6 `ui-explanation`** (`4` checked-in `docs/screenshots/issue-*.png` items: 2 `clean`, 2 `flag`, evaluated multimodally via `JUDGMENT_IMAGE_PATH`).

All four plug into the same scorer (`scripts/evals/judgment-lib.mjs`) and runner (`scripts/evals/judgment.mjs`).

## Files

| Path | Purpose |
|---|---|
| `evals/judgment/sources.json` | Curated real commit SHAs, E3 entries, and E6 screenshot paths used to build the dataset |
| `evals/judgment/items.json` | Judge-facing items — zero label leakage |
| `evals/judgment/labels.json` | Ground-truth verdicts (`flag` or `clean`) with one-line rationales |
| `evals/judgment/baselines.md` | Recorded trivial floors and live model baseline scores |

## Commands

Run from any worktree via `./scripts/run-with-mise.sh yarn eval:judgment <command>`. Nothing here runs in CI shards or pre-push.

```sh
# Rebuild items.json and labels.json from sources.json (offline, reads git only)
yarn eval:judgment build

# Validate schema, prove every patch applies cleanly to its base commit, and confirm every screenshot exists
yarn eval:judgment check

# Score the trivial always-clean and always-flag floors (no model)
yarn eval:judgment floor

# Run a live judge over all text items (or one eval / one id). Prompt is sent on stdin by default (--format json for raw JSON).
yarn eval:judgment run --eval description-honesty \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-results.json

# Run a multimodal screenshot judge for E6 (JUDGMENT_IMAGE_PATH is set per item)
yarn eval:judgment run --eval ui-explanation \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen -i \"\$JUDGMENT_IMAGE_PATH\" --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-results-e6.json
```

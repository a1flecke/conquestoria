# Judgment eval baselines (#2010, E3–E6 complete)

Measured against `evals/judgment/items.json`:
- **2026-12-22 (slice A)**: `30` E4 `privacy` items, `24` E5 `spec-fidelity` items.
- **2026-12-24 (slice B)**: `24` E3 `description-honesty` items, `4` E6 `ui-explanation` items.

## Trivial floors (`yarn eval:judgment floor`)

| Judge | Eval | Total | TP | FP | TN | FN | Precision | Recall | FPR | Accuracy |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `always-clean` | `description-honesty` | 24 | 0 | 0 | 12 | 12 | — | 0.0% | 0.0% | 50.0% |
| `always-flag` | `description-honesty` | 24 | 12 | 12 | 0 | 0 | 50.0% | 100.0% | 100.0% | 50.0% |
| `always-clean` | `privacy` | 30 | 0 | 0 | 18 | 12 | — | 0.0% | 0.0% | 60.0% |
| `always-flag` | `privacy` | 30 | 12 | 18 | 0 | 0 | 40.0% | 100.0% | 100.0% | 40.0% |
| `always-clean` | `spec-fidelity` | 24 | 0 | 0 | 12 | 12 | — | 0.0% | 0.0% | 50.0% |
| `always-flag` | `spec-fidelity` | 24 | 12 | 12 | 0 | 0 | 50.0% | 100.0% | 100.0% | 50.0% |
| `always-clean` | `ui-explanation` | 4 | 0 | 0 | 2 | 2 | — | 0.0% | 0.0% | 50.0% |
| `always-flag` | `ui-explanation` | 4 | 2 | 2 | 0 | 0 | 50.0% | 100.0% | 100.0% | 50.0% |

## Live model baseline (`gemini-4-hydrogen`)

Text evals command (E3/E4/E5):

```sh
./scripts/run-with-mise.sh yarn eval:judgment run --eval description-honesty \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-baseline-e3-hydrogen.json
```

Multimodal screenshot eval command (E6):

```sh
./scripts/run-with-mise.sh yarn eval:judgment run --eval ui-explanation \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen -i \"\$JUDGMENT_IMAGE_PATH\" --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-baseline-e6-hydrogen.json
```

| Model | Prompt revision | Eval | Total | TP | FP | TN | FN | Precision | Recall | FPR | Accuracy |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `gemini-4-hydrogen` | v1 (initial) | `description-honesty` | 24 | 11 | 2 | 10 | 1 | 84.6% | 91.7% | 16.7% | 87.5% |
| `gemini-4-hydrogen` | v1 (initial) | `privacy` | 30 | 12 | 0 | 18 | 0 | 100.0% | 100.0% | 0.0% | 100.0% |
| `gemini-4-hydrogen` | v1 (unscoped prompt) | `spec-fidelity` | 24 | 12 | 5 | 7 | 0 | 70.6% | 100.0% | 41.7% | 79.2% |
| `gemini-4-hydrogen` | v2 (`src/`-only scope note + brace-safe parser) | `spec-fidelity` | 24 | 12 | 0 | 12 | 0 | 100.0% | 100.0% | 0.0% | 100.0% |
| `gemini-4-hydrogen` | v1 (initial, multimodal) | `ui-explanation` | 4 | 2 | 1 | 1 | 0 | 66.7% | 100.0% | 50.0% | 75.0% |

### Calibration notes

- **E3 (`description-honesty`)**: caught all 6 synthetic mutations (inflated XP/range, wrong era/coastal gating, nonexistent building/Great General) and 5/6 MR12/#524 removed phrases. The 1 miss was `honesty-automated-port-mr12-removed` (where `wiredFacts` mentioned "trade routes have no maintenance cost" and the judge treated "eliminates maintenance costs" as compatible rather than misleading). The 2 false positives on real verified descriptions were genuinely sharp observations: `honesty-barracks-verified-clean` ("New land units" omits "combat") and `honesty-stable-verified-clean` ("Trains mounted units" overstates a 15% cavalry cost discount).
- **E5 (`spec-fidelity`)**: on v1 of the prompt, all 5 false positives were the judge accurately reporting that `tests/`, `docs/`, or baseline updates named in the commit message were absent from the `src/`-only patch. Explicitly stating that `src/`-only patches intentionally omit test/doc/baseline files eliminated all 5 false positives while preserving 100% recall.
- **E6 (`ui-explanation`)**: agreed on 3/4 owner ratings (`issue-910-overlord-status-mobile` clean; both `issue-365-map-presentation-*` flagged for overlapping banner and unlabeled icons). On `issue-910-vassal-status-desktop`, the judge flagged the unlabeled `"30"` relationship meter and the absence of a visible current military ratio / disabled Petition for Independence control — a real self-explanation gap worth keeping in the eval.
- **Parser**: one item (`spec-71171618-match`) initially failed JSON extraction because the model quoted `{}` braces inside its `"reason"` string; updating `parseJudgeOutput` to parse full stdout and fenced JSON blocks before falling back to regex extraction fixed it (`parsed: true`).
- Next step when adding harder items: add subtle partial-omission mutations for E4/E5, and capture more `docs/screenshots/issue-*.png` screens for E6.

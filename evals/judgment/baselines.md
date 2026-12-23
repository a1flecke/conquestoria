# Judgment eval baselines (#2010, slice A)

Measured on 2026-12-22 against `evals/judgment/items.json` (`30` E4 privacy items, `24` E5 spec-fidelity items).

## Trivial floors (`yarn eval:judgment floor`)

| Judge | Eval | Total | TP | FP | TN | FN | Precision | Recall | FPR | Accuracy |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `always-clean` | `privacy` | 30 | 0 | 0 | 18 | 12 | — | 0.0% | 0.0% | 60.0% |
| `always-flag` | `privacy` | 30 | 12 | 18 | 0 | 0 | 40.0% | 100.0% | 100.0% | 40.0% |
| `always-clean` | `spec-fidelity` | 24 | 0 | 0 | 12 | 12 | — | 0.0% | 0.0% | 50.0% |
| `always-flag` | `spec-fidelity` | 24 | 12 | 12 | 0 | 0 | 50.0% | 100.0% | 100.0% | 50.0% |

## Live model baseline (`gemini-4-hydrogen`)

Command:

```sh
./scripts/run-with-mise.sh yarn eval:judgment run \
  --judge-cmd "gemini-api generate -m gemini-4-hydrogen --stdin --stream=false --jq '[.steps[]? | select(.type==\"model_output\") | .content[]? | select(.type==\"text\") | .text] | join(\"\")'" \
  --out .verification/judgment-baseline-hydrogen.json
```

| Model | Prompt revision | Eval | Total | TP | FP | TN | FN | Precision | Recall | FPR | Accuracy |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `gemini-4-hydrogen` | v1 (initial) | `privacy` | 30 | 12 | 0 | 18 | 0 | 100.0% | 100.0% | 0.0% | 100.0% |
| `gemini-4-hydrogen` | v1 (unscoped prompt) | `spec-fidelity` | 24 | 12 | 5 | 7 | 0 | 70.6% | 100.0% | 41.7% | 79.2% |
| `gemini-4-hydrogen` | v2 (`src/`-only scope note + brace-safe parser) | `spec-fidelity` | 24 | 12 | 0 | 12 | 0 | 100.0% | 100.0% | 0.0% | 100.0% |

### Calibration notes

- On v1 of the `spec-fidelity` prompt, all 5 false positives were the judge accurately reporting that `tests/`, `docs/`, or baseline updates named in the commit message were absent from the `src/`-only patch. Explicitly stating that `src/`-only patches intentionally omit test/doc/baseline files eliminated all 5 false positives while preserving 100% recall.
- One item (`spec-71171618-match`) initially failed JSON extraction because the model quoted `{}` braces inside its `"reason"` string; updating `parseJudgeOutput` to parse full stdout and fenced JSON blocks before falling back to regex extraction fixed it (`parsed: true`).
- Next step when adding harder E4/E5 items: add subtle partial-omission mutations (dropping one branch of a requirement rather than reversing the whole fix) so the benchmark retains headroom below 100%.

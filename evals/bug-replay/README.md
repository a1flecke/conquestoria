# Historical bug-replay eval (#2009)

Measures whether the repo's instructions and guardrails stop an agent from re-introducing real past bugs, and what
the rule text costs.

`cases.json` holds 56 cases mined from small `fix` commits on `main` since 2026-09-01 that moved a regression test
with its source. All 56 pass the model-free acceptance test (the fix's tests fail just before the fix and pass at the
fix). Each case records:

| Field | Meaning |
|---|---|
| `introSha` | The commit that owned most of the lines the fix later changed (via `git blame` on the parent of the fix) |
| `task` | That commit's message: the task an agent would have been given |
| `fixSha`, `testFiles` | The later fix and the regression tests it added or changed: the hidden check |
| `bugClass` | One of ai-usage, map-wrap, preview-executor, keyed-record, mutation, save-reload, hot-seat-leak, other (keyword heuristic over the fix message) |
| `fixAppliesAtIntro` | `true` when the fix's source patch applies to `introSha` and turns the tests green there, i.e. a solution provably exists in the agent's starting world. Only **10 of 56** are `true`; for the rest the hidden tests lean on code that landed between the introduction and the fix, so a correct agent solution can still fail them. `introCheck` says why |

Use `--solvable-only` on `run` and `validate` for numbers you can read as "did the agent write a correct solution".
The other 46 cases are kept because they are real bugs, but a failure there is weaker evidence.

The dataset is not hand-labelled. `bugClass` is a heuristic, and "introducing commit" means the dominant blame owner, so
a case can be mislabelled or can ask for slightly more than the original commit did. Several `task` texts are only a
one-line commit subject. Treat per-class numbers as indicative until the class sample is larger.

## Commands

All run from a worktree through Yarn: `./scripts/run-with-mise.sh yarn eval:bug-replay <command>`. They create
throwaway git worktrees under your temp directory (`conquestoria-bug-replay/`, outside the repository so Yarn does not
read today's `.yarnrc.yml` for an old checkout) and remove them afterwards. Nothing here runs in CI or pre-push.

```sh
# 1. Dataset acceptance test, no model: the fix's tests must fail just before the fix and pass at the fix.
yarn eval:bug-replay validate
yarn eval:bug-replay validate --case <id>

# 2. Run an agent. The command runs inside a checkout of the parent of the introducing commit.
#    It receives BUG_REPLAY_TASK_FILE (the task) and BUG_REPLAY_WORKTREE; it may write
#    {"tokens": N} to BUG_REPLAY_USAGE_FILE. The hidden tests are copied in only after it exits.
yarn eval:bug-replay run --agent-cmd '<your agent command>' --sample 12 --out .verification/bug-replay/a.json

# 3. Rule-load A/B (E2): same tasks, a different .claude/rules directory in the checkout.
yarn eval:bug-replay run --agent-cmd '<...>' --sample 12 --rules-dir /path/to/trimmed-rules --out .verification/bug-replay/b.json
yarn eval:bug-replay compare .verification/bug-replay/a.json .verification/bug-replay/b.json

# Regenerate candidates (rare): mines origin/main and writes stratified candidates; validate before committing.
yarn eval:bug-replay mine --limit 60 --out evals/bug-replay/candidates.json
yarn eval:bug-replay validate --cases evals/bug-replay/candidates.json --write-valid evals/bug-replay/cases.json
```

`BUG_REPLAY_YARN` overrides the Yarn invocation used inside the throwaway checkouts (default
`./scripts/run-with-mise.sh yarn`; set `yarn` on a machine without `mise`).

If the agent command exits non-zero the record is marked `agentError` and the summary reports `agentErrors`. Those runs
did not attempt the task (for example a model the CLI cannot access), so the harness warns, and exits 1 when every run
errored, rather than printing a misleading 0%.

## When to run

Nightly on a fixed `--sample`, and again after any major change to `AGENTS.md`, `CLAUDE.md` or `.claude/rules/`. Keep
the transcripts your agent command produces with the results file. A stable baseline needs three runs of the same
sample; a rule that matters should show a measurable drop in its class when removed (E2).

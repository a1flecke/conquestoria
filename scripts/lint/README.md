# Type-aware source lint

`./scripts/dev.sh lint-src` checks the TypeScript source tree with the same
ESLint rules the Claude PostToolUse hook runs for an edited file. The hooks
CI job runs the full check after immutable install. The editor uses the
edited worktree's configuration and PnP map. Both checks run without ESLint's
file cache because an imported type can change a diagnostic in an unchanged
file.

The initial baseline records findings for the existing source tree. Each row
identifies a file and records the fingerprints of its findings, with `*N` for
repeated occurrences. A fingerprint includes the rule ID, diagnostic text,
and trimmed source lines covered by the diagnostic. Moving a finding without
editing those lines preserves its fingerprint. Additional occurrences and
stale fingerprints fail the check. Parser and configuration errors always
surface as failures.

When eliminating an existing finding, remove its fingerprint or decrement
its occurrence count. `./scripts/run-with-mise.sh yarn lint:src:refresh-baseline`
regenerates the ledger for an intentional, reviewed change to the rules or
baseline. Review the baseline diff before committing it. A different finding
should be fixed at its source. The bulk of the initial ledger comes from
`no-unnecessary-condition`. The existing TypeScript configuration assumes
indexed reads succeed, which can make real checks on sparse records look
redundant. Changing that compiler setting requires its own migration.

The baseline also tracks the existing double assertions described in #2006.
They cover session initialization, legacy save decoding, audio context
adaptation, and renderer operation recording. The existing sites retain
their exact fingerprints until their owning paths can be repaired and tested.

The same lint rules check ownership, session publication, gameplay callers,
deterministic simulation seeds, markup color, and sprite/UI conventions. The
existing `scripts/check-src-rule-violations.sh` entry point delegates to ESLint
for named files or `--all`. Rule fixtures live in `tests/hooks/source-lint-rules.mjs`.
The architecture tests own import-graph rules. The reviewed legacy simulation
seed sites retain their location and rationale in `.claude/rng-legacy-baseline.txt`.

#!/usr/bin/env bash
# Proof for #1982: knip ratchet normalizer and baseline comparison reject new unused exports/files/deps.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"

"$REPO_ROOT/scripts/run-with-mise.sh" node --input-type=module -e "
import assert from 'node:assert/strict';
import { normalizeKnipReport, diffAgainstBaseline } from '$REPO_ROOT/scripts/knip-ratchet.mjs';

const baseReport = {
  issues: [
    {
      file: 'src/a.ts',
      exports: [{ name: 'oldUnused', line: 10, col: 1 }],
      types: [{ name: 'OldType', line: 20, col: 1 }],
      dependencies: [],
    },
  ],
};
const baseKeys = normalizeKnipReport(baseReport);
assert.deepEqual(baseKeys, ['export:src/a.ts:oldUnused', 'type:src/a.ts:OldType']);

// Line number shifts do not cause churn
const shiftedReport = {
  issues: [
    {
      file: 'src/a.ts',
      exports: [{ name: 'oldUnused', line: 99, col: 5 }],
      types: [{ name: 'OldType', line: 120, col: 1 }],
    },
  ],
};
assert.deepEqual(diffAgainstBaseline(normalizeKnipReport(shiftedReport), baseKeys), {
  added: [],
  resolved: [],
});

// A planted unused export or unused dependency is flagged as added
const regressedReport = {
  issues: [
    {
      file: 'src/a.ts',
      exports: [{ name: 'oldUnused' }, { name: 'plantedDeadExport' }],
      types: [{ name: 'OldType' }],
      dependencies: [{ name: 'phantom-dep' }],
    },
  ],
};
const diff = diffAgainstBaseline(normalizeKnipReport(regressedReport), baseKeys);
assert.deepEqual(diff.added, ['dependency:phantom-dep', 'export:src/a.ts:plantedDeadExport']);
assert.deepEqual(diff.resolved, []);

// Removing an old unused export is reported as resolved (allowed)
const cleanedReport = {
  issues: [
    {
      file: 'src/a.ts',
      exports: [],
      types: [{ name: 'OldType' }],
    },
  ],
};
const cleanDiff = diffAgainstBaseline(normalizeKnipReport(cleanedReport), baseKeys);
assert.deepEqual(cleanDiff.added, []);
assert.deepEqual(cleanDiff.resolved, ['export:src/a.ts:oldUnused']);
"

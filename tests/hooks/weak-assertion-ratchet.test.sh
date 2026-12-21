#!/usr/bin/env bash
# Proof for #1988: weak-assertion ratchet counts AST weak matchers, ignores comments/strings, and rejects growth.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"

"$REPO_ROOT/scripts/run-with-mise.sh" yarn node --input-type=module -e "
import assert from 'node:assert/strict';
import { countWeakAssertionsInSource, diffCounts } from '$REPO_ROOT/scripts/weak-assertion-ratchet.mjs';

const sample = \`
// expect(x).toBeTruthy(); comment must not count
const text = 'expect(x).toBeDefined()';
expect(a).toBeTruthy();
expect(b).toBeDefined();
expect(() => fn()).not.toThrow();
expect(c).not.toBeNull();
expect(d).toBe(42);
expect(() => bad()).toThrow();
expect(e).toBeNull();
\`;

assert.equal(countWeakAssertionsInSource(sample, 'sample.test.ts'), 4);

const baseline = { 'tests/systems/a.test.ts': 2 };
assert.deepEqual(diffCounts({ 'tests/systems/a.test.ts': 2 }, baseline), { grown: [], shrunk: [] });
assert.deepEqual(diffCounts({ 'tests/systems/a.test.ts': 3 }, baseline).grown, [
  { file: 'tests/systems/a.test.ts', prev: 2, count: 3 },
]);
assert.deepEqual(diffCounts({ 'tests/systems/a.test.ts': 1 }, baseline).shrunk, [
  { file: 'tests/systems/a.test.ts', prev: 2, count: 1 },
]);
assert.deepEqual(diffCounts({ 'tests/systems/a.test.ts': 2, 'tests/systems/new.test.ts': 1 }, baseline).grown, [
  { file: 'tests/systems/new.test.ts', prev: 0, count: 1 },
]);
"

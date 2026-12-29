import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #1004 architecture-gate meta-checks. These are the cheap, structural half
 * of the determinism contract and stay in the regular local selection. The expensive
 * whole-simulation trajectory contracts live in
 * tests/app/simulation-determinism.test.ts (intensive-simulations local selection), which THIS file
 * asserts is correctly registered as intensive.
 */

const REPO_ROOT = resolve(process.cwd());
const TIER_SCRIPT = resolve(REPO_ROOT, 'scripts/run-tests-by-local-tier.sh');
const HEAVY_DETERMINISM_FILE = 'tests/app/simulation-determinism.test.ts';

describe('#1004 — local test-tier registration', () => {
  it(`registers ${HEAVY_DETERMINISM_FILE} in intensive simulations so the regular push gate skips it`, () => {
    const tierScript = readFileSync(TIER_SCRIPT, 'utf8');
    const slowBlock = tierScript.slice(
      tierScript.indexOf('SLOW_TEST_FILES="'),
      tierScript.indexOf('"', tierScript.indexOf('SLOW_TEST_FILES="') + 'SLOW_TEST_FILES="'.length) + 1,
    );
    expect(slowBlock).toContain(HEAVY_DETERMINISM_FILE);
  });

  it('keeps the pre-existing determinism-guard in intensive simulations too', () => {
    const tierScript = readFileSync(TIER_SCRIPT, 'utf8');
    expect(tierScript).toContain('tests/app/determinism-guard.test.ts');
  });

  it('registers the M1.5 80-turn save/reload continuity suite in intensive simulations (#2459)', () => {
    const tierScript = readFileSync(TIER_SCRIPT, 'utf8');
    const slowBlock = tierScript.slice(
      tierScript.indexOf('SLOW_TEST_FILES="'),
      tierScript.indexOf('"', tierScript.indexOf('SLOW_TEST_FILES="') + 'SLOW_TEST_FILES="'.length) + 1,
    );
    expect(slowBlock).toContain('tests/determinism/save-reload-continuity.test.ts');
  });
});

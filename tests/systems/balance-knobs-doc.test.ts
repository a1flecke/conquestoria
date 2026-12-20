import { fixtureValue } from '../helpers/fixture-value';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderBalanceKnobsDoc } from '../helpers/balance-knobs-report';

// #2005: docs/balance-knobs.md is generated from source so the balance rules never restate a constant that can drift.
// Regenerate with UPDATE_BALANCE_KNOBS=1 ./scripts/dev.sh test tests/systems/balance-knobs-doc.test.ts
const DOC = join(process.cwd(), 'docs/balance-knobs.md');
const RULES = join(process.cwd(), '.claude/rules');

describe('docs/balance-knobs.md', () => {
  it('is in sync with source', () => {
    const rendered = renderBalanceKnobsDoc();
    if (process.env.UPDATE_BALANCE_KNOBS === '1') writeFileSync(DOC, rendered);
    expect(existsSync(DOC)).toBe(true);
    expect(readFileSync(DOC, 'utf8')).toBe(rendered);
  });

  it('names only rule files that exist, each of which points back at it', () => {
    const rules = [...renderBalanceKnobsDoc().matchAll(/Rule: `\.claude\/rules\/([a-z-]+\.md)`/g)].map(match => match[1]);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of new Set(rules)) {
      const path = join(RULES, fixtureValue(rule));
      expect(existsSync(path), rule).toBe(true);
      expect(readFileSync(path, 'utf8'), rule).toContain('docs/balance-knobs.md');
    }
  });
});

import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_SHORTLIST_CUT_MARKERS,
  findShortlistCutViolations,
  type SourceFile,
} from '../helpers/shortlist-cut-boundaries';
import { simTimeout } from '../helpers/sim-timeout';

const ROOT = resolve(__dirname, '../..');
const SCANNED = ['src/ai', 'src/systems', 'src/core'];

function sourceFiles(dir: string): SourceFile[] {
  return readdirSync(resolve(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.name.endsWith('.ts')) return [];
    return [{ path: relative(ROOT, resolve(ROOT, path)), source: readFileSync(resolve(ROOT, path), 'utf8') }];
  });
}

const check = (source: string) => findShortlistCutViolations([{ path: 'src/ai/example.ts', source }]);

describe('a front cut is never searched afterwards (#1922)', () => {
  // 4.0 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('finds no unmarked cut in src, and exactly the reviewed markers', () => {
    const { violations, markers } = findShortlistCutViolations(SCANNED.flatMap(sourceFiles));

    expect(violations.map(violation => `${violation.path}:${violation.line} ${violation.message}`)).toEqual([]);
    expect(markers).toEqual(EXPECTED_SHORTLIST_CUT_MARKERS);
  }, simTimeout(1_975));

  describe('flags', () => {
    it.each([
      ['a filter in the same chain', 'const best = ranked.slice(0, 3).filter(isReachable);'],
      ['a search past map and sort links', 'const route = ports\n  .slice(0, 3)\n  // why\n  .map(routeTo)\n  .sort(byLength)\n  .find(Boolean);'],
      ['a search on the variable it initialises', 'const shortlist = ranked.slice(0, 3);\nconst site = shortlist.find(isReachable);'],
      ['a spread of it that is then searched', 'const near = ranked.slice(0, 6);\nconst spot = [...beside, ...near].find(isReachable);'],
      ['a search on a variable that holds it in one branch', 'const near = far ? [] : ranked.slice(0, 6);\nconst spot = near.find(isReachable);'],
      ['a loop over it that skips', 'const shortlist = ranked.slice(0, 8).map(entry => entry.item);\nfor (const item of shortlist) {\n  if (!item.ok) continue;\n  use(item);\n}'],
    ])('%s', (_label, source) => {
      expect(check(source).violations).toHaveLength(1);
    });
  });

  describe('allows', () => {
    it.each([
      ['a filter before the cut', 'const best = ranked.filter(isReachable).slice(0, 3);'],
      ['a cut that is only mapped', 'const best = ranked.slice(0, 3).map(entry => entry.id);'],
      ['a loop that never skips', 'const best = ranked.slice(0, 3);\nfor (const item of best) use(item);'],
      ['a skip that belongs to a nested loop', 'const best = ranked.slice(0, 3);\nfor (const item of best) {\n  for (const other of item.list) { if (!other) continue; }\n}'],
      ['a cut that does not start at 0', 'const rest = ranked.slice(1, 3).filter(isReachable);'],
      ['a marked cut', 'const firstTwo = routes\n  // shortlist-cut: only the first two routes earn the bonus\n  .slice(0, 2).some(route => route.id === id);'],
    ])('%s', (_label, source) => {
      expect(check(source).violations).toEqual([]);
    });

    it('counts a marked cut toward its file\'s reviewed total', () => {
      const { markers } = check('// shortlist-cut: membership in the first two\nconst firstTwo = routes.slice(0, 2).some(isThis);');
      expect(markers).toEqual({ 'src/ai/example.ts': 1 });
    });
  });
});

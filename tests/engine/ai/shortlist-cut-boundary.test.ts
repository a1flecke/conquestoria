import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_SHORTLIST_CUT_MARKERS,
  EXPECTED_STRAIGHT_LINE_MARKERS,
  findShortlistCutViolations,
  findStraightLinePicks,
  type SourceFile,
} from '../../helpers/shortlist-cut-boundaries';
import { simTimeout } from '../../helpers/sim-timeout';

const ROOT = resolve(__dirname, '../../..');
const SCANNED = ['src/domain', 'src/systems', 'src/core', 'src/engine'];

function sourceFiles(dir: string): SourceFile[] {
  return readdirSync(resolve(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.name.endsWith('.ts')) return [];
    return [{ path: relative(ROOT, resolve(ROOT, path)), source: readFileSync(resolve(ROOT, path), 'utf8') }];
  });
}

const check = (source: string) => findShortlistCutViolations([{ path: 'src/engine/ai/example.ts', source }]);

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
      expect(markers).toEqual({ 'src/engine/ai/example.ts': 1 });
    });
  });
});

describe('the nearest by straight line is not taken for the nearest that can be reached (#1934)', () => {
  const picks = (source: string) => findStraightLinePicks([{ path: 'src/engine/ai/example.ts', source }]);
  const byDistance = 'sort((a, b) => mapDistance(map, from, a) - mapDistance(map, from, b))';

  it('finds no unmarked pick in src/engine/ai, and exactly the reviewed markers', () => {
    const { violations, markers } = findStraightLinePicks(sourceFiles('src/engine/ai'));

    expect(violations.map(violation => `${violation.path}:${violation.line} ${violation.message}`)).toEqual([]);
    expect(markers).toEqual(EXPECTED_STRAIGHT_LINE_MARKERS);
  });

  it.each([
    ['[0] in the same chain', `const target = cities.${byDistance}[0];`],
    ['.at(0) past a map', `const target = cities.${byDistance}.map(city => city.id).at(0);`],
    ['requireIndex', `const target = requireIndex([...cities].${byDistance}, 0);`],
    ['a pick from the variable it initialises', `const ranked = cities.${byDistance};\nconst target = requireIndex(ranked, 0);`],
    ['a sort on a distance measured earlier', 'const target = near.sort((a, b) => a.distance - b.distance)[0];'],
    ['a distance under its short name', 'const target = near.sort((a, b) => a.dist - b.dist)[0];'],
  ])('flags %s', (_label, source) => {
    expect(picks(source).violations).toHaveLength(1);
  });

  it.each([
    ['trying them in turn', `const target = cities.${byDistance}.find(canReach);`],
    ['takeFeasible', `const target = takeFeasible(cities.${byDistance}, { want: 1, maxChecks: 6, isFeasible })[0];`],
    ['a sort on something else', 'const target = cities.sort((a, b) => b.value - a.value)[0];'],
  ])('allows %s', (_label, source) => {
    expect(picks(source).violations).toEqual([]);
  });

  it('counts a marked pick', () => {
    expect(picks(`// straight-line: already in sight\nconst target = cities.${byDistance}[0];`))
      .toEqual({ violations: [], markers: { 'src/engine/ai/example.ts': 1 } });
  });
});

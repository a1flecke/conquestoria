import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  measureStrictIndex,
  measureStrictIndexDetailed,
  ratchetProblems,
  refreshBaseline,
} from '../../scripts/strict-index-ratchet.mjs';

// #1975: `noUncheckedIndexedAccess` is ratcheted per file. These tests run the real measurement on tiny temporary
// projects, so they prove the check's behaviour without type-checking the whole repository; the repository itself is
// checked by `./scripts/dev.sh strict-index` (CI: the hooks job, next to the source lint).

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'strict-index-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, noUncheckedIndexedAccess: true, noEmit: true, target: 'ES2022', lib: ['ES2022'], types: [] },
    include: ['src/**/*.ts'],
  }));
  mkdirSync(join(dir, 'src'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'src', name), text);
  return dir;
}

const CLEAN = 'export function first(xs: number[]): number { return xs[0] ?? 0; }\n';
const DEBT = [
  'const civs: Record<string, { name: string }> = {};',
  'export const a: string = civs["a"].name;',
  'export const b: string = civs["b"].name;',
  '',
].join('\n');

describe('#1975 strict-index ratchet', () => {
  it('rejects exchanging a finding for a different one in the same file, even during refresh', () => {
    const dir = makeProject({ 'debt.ts': DEBT + 'export const c = civs["c"]!;\n' });
    const measure = () => measureStrictIndexDetailed(join(dir, 'tsconfig.json'), dir).files;
    const baseline = measure();
    const path = join(dir, 'src/debt.ts');
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, '\n' + original);
    expect(ratchetProblems(measure(), baseline)).toEqual([]);
    for (const id of ['a', 'c']) {
      writeFileSync(path, original.replace(`["${id}"]`, '["other"]'));
      const swapped = measure();
      expect(ratchetProblems(swapped, baseline)).toEqual([expect.stringContaining('new indexed access')]);
      expect(ratchetProblems(swapped, swapped, baseline)).toEqual([expect.stringContaining('merge base')]);
      expect(refreshBaseline(swapped, baseline).refused).toHaveLength(1);
    }
    writeFileSync(path, original.replace('civs["a"].name', 'civs["a"]?.name ?? ""'));
    expect(refreshBaseline(measure(), baseline).refused).toEqual([]);
  });

  it('counts unchecked-index errors per file, and nothing for a clean file', () => {
    const dir = makeProject({ 'clean.ts': CLEAN, 'debt.ts': DEBT });
    expect(measureStrictIndex(join(dir, 'tsconfig.json'), dir)).toEqual({
      'src/debt.ts': { diagnostics: 2, suppressions: 0 },
    });
  });

  it('rejects the partial-civilization write from 910d95e6a under tsconfig.strict-index.json', () => {
    const capture = [
      'interface Civilization { id: string; cities: string[]; units: string[] }',
      'export function capture(civilizations: Record<string, Civilization>, newOwner: string, unitId: string): void {',
      '  civilizations[newOwner] = { ...civilizations[newOwner], units: [...civilizations[newOwner].units, unitId] };',
      '}',
      '',
    ].join('\n');
    const dir = makeProject({ 'clean.ts': CLEAN, 'capture.ts': capture });
    const diagnostics = measureStrictIndex(join(dir, 'tsconfig.json'), dir)['src/capture.ts']?.diagnostics ?? 0;
    // the spread of `Civilization | undefined` cannot be a Civilization, and `.units` of it is unchecked
    expect(diagnostics).toBeGreaterThanOrEqual(2);
  });

  it('fails on a new unchecked lookup in a clean file', () => {
    const baseline = { 'src/debt.ts': { diagnostics: 2, suppressions: 0 } };
    const dir = makeProject({ 'clean.ts': CLEAN + 'export const z: number = [1, 2][5] + 1;\n', 'debt.ts': DEBT });
    const problems = ratchetProblems(measureStrictIndex(join(dir, 'tsconfig.json'), dir), baseline);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^src\/clean\.ts: 1 unchecked-index error/);
  });

  it('fails on a new unchecked lookup in a file that already has debt', () => {
    const baseline = { 'src/debt.ts': { diagnostics: 2, suppressions: 0 } };
    const dir = makeProject({ 'clean.ts': CLEAN, 'debt.ts': DEBT + 'export const c: string = civs["c"].name;\n' });
    const problems = ratchetProblems(measureStrictIndex(join(dir, 'tsconfig.json'), dir), baseline);
    expect(problems).toEqual([expect.stringMatching(/^src\/debt\.ts: 3 unchecked-index errors, baseline 2/)]);
  });

  it('counts a lookup silenced with ! or an `as` cast as a suppression, which is ratcheted too', () => {
    const silenced = [
      'const xs: number[] = [];',
      'export const a: number = xs[0]!;',
      'export const b = xs[1] as number;',
      'export const c = (xs[2])!;',
      'export const d = [1, 2] as const;',
      'export const e: number = xs.at(0)!;',
      '',
    ].join('\n');
    const dir = makeProject({ 'clean.ts': CLEAN, 'silenced.ts': silenced });
    const current = measureStrictIndex(join(dir, 'tsconfig.json'), dir);
    expect(current).toEqual({ 'src/silenced.ts': { diagnostics: 0, suppressions: 3 } });
    expect(ratchetProblems(current, {})).toEqual([
      expect.stringMatching(/^src\/silenced\.ts: 3 suppressed indexed accesses \(! or as\), baseline 0/),
    ]);
  });

  it('requires a stale baseline entry to be lowered or removed (two-way)', () => {
    const dir = makeProject({ 'clean.ts': CLEAN, 'debt.ts': DEBT });
    const current = measureStrictIndex(join(dir, 'tsconfig.json'), dir);
    expect(ratchetProblems(current, {
      'src/debt.ts': { diagnostics: 3, suppressions: 0 },
      'src/clean.ts': { diagnostics: 1, suppressions: 0 },
    })).toEqual([
      expect.stringMatching(/^src\/clean\.ts: baseline lists 1 unchecked-index error, the file has 0/),
      expect.stringMatching(/^src\/debt\.ts: baseline lists 3 unchecked-index errors, the file has 2/),
    ]);
  });

  it('fails when the baseline grew against the merge base, so a refresh cannot admit new debt', () => {
    const current = { 'src/debt.ts': { diagnostics: 3, suppressions: 1 }, 'src/new.ts': { diagnostics: 1, suppressions: 0 } };
    const previous = { 'src/debt.ts': { diagnostics: 2, suppressions: 1 } };
    expect(ratchetProblems(current, current, previous)).toEqual([
      expect.stringMatching(/^src\/debt\.ts: the baseline raised unchecked-index errors from 2 to 3/),
      expect.stringMatching(/^src\/new\.ts: the baseline raised unchecked-index errors from 0 to 1/),
    ]);
  });

  it('refresh only lowers entries and drops clean files; it refuses to raise one', () => {
    const baseline = { 'src/a.ts': { diagnostics: 4, suppressions: 2 }, 'src/b.ts': { diagnostics: 1, suppressions: 0 } };
    expect(refreshBaseline({ 'src/a.ts': { diagnostics: 3, suppressions: 2 } }, baseline)).toEqual({
      baseline: { 'src/a.ts': { diagnostics: 3, suppressions: 2 } },
      refused: [],
    });
    expect(refreshBaseline({ 'src/a.ts': { diagnostics: 5, suppressions: 2 }, 'src/c.ts': { diagnostics: 1, suppressions: 0 } }, baseline).refused)
      .toEqual([expect.stringMatching(/^src\/a\.ts/), expect.stringMatching(/^src\/c\.ts/)]);
  });

  it('keeps the checked-in baseline sorted, positive and pointing at existing files', () => {
    const root = resolve(__dirname, '../..');
    const baseline = JSON.parse(readFileSync(resolve(root, 'scripts/data/strict-index-baseline.json'), 'utf8')).files;
    const names = Object.keys(baseline);
    expect(names).toEqual([...names].sort());
    for (const name of names) {
      expect(() => readFileSync(resolve(root, name)), `${name} is listed but does not exist`).not.toThrow();
      const entry = baseline[name];
      expect(entry.sites).toHaveLength(entry.diagnostics + entry.suppressions);
      expect(entry.sites).toEqual([...entry.sites].sort());
      expect(entry.diagnostics + entry.suppressions, `${name} is listed with nothing to pay down`).toBeGreaterThan(0);
    }
  });
});

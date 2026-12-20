import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fixtureValue } from '../helpers/fixture-value';
import {
  measureStrictIndex,
  measureStrictIndexDetailed,
} from '../../scripts/strict-index-ratchet.mjs';

const dirs: string[] = [];
const buildProject = resolve(__dirname, '../../tsconfig.json');
const buildConfig = JSON.parse(readFileSync(buildProject, 'utf8'));
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'strict-index-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
    extends: buildProject,
    compilerOptions: { lib: ['ES2022'], types: [] },
    include: buildConfig.include,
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

describe('#1975 strict indexing', () => {
  it('checks indexed reads in production and tests in the normal build', () => {
    expect(buildConfig.compilerOptions.noUncheckedIndexedAccess).toBe(true);
    expect(buildConfig.include).toEqual(expect.arrayContaining(['src/**/*.ts', 'src/**/*.tsx', 'tests/**/*.ts', 'tests/**/*.tsx']));
    const lint = JSON.parse(readFileSync(resolve(__dirname, '../../tsconfig.strict-index.json'), 'utf8'));
    expect(lint.extends).toBe('./tsconfig.json');
    expect(lint.include).toEqual(expect.arrayContaining(['src/**/*.ts', 'src/**/*.tsx']));
  });

  it('counts unchecked-index errors per file, and nothing for a clean file', () => {
    const dir = makeProject({ 'clean.ts': CLEAN, 'debt.ts': DEBT });
    expect(measureStrictIndex(join(dir, 'tsconfig.json'), dir)).toEqual({
      'src/debt.ts': { diagnostics: 2, suppressions: 0 },
    });
  });

  it('rejects an unchecked read in a test even with clean production code', () => {
    const dir = makeProject({ 'clean.ts': CLEAN });
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests/read.test.ts'), 'export const result: string = ["one"][2];');
    expect(measureStrictIndex(join(dir, 'tsconfig.json'), dir)).toEqual({
      'tests/read.test.ts': { diagnostics: 1, suppressions: 0 },
    });
  });

  it('rejects the partial-civilization write from 910d95e6a under strict indexed access', () => {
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

  it('counts a lookup silenced with ! or an `as` cast as a failure', () => {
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
  });

  it('reports every new unsafe read, even in a file with another error', () => {
    const dir = makeProject({ 'a.ts': DEBT + 'export const z: number = [1, 2][5] + 1;\n' });
    const { messages } = measureStrictIndexDetailed(join(dir, 'tsconfig.json'), dir);
    expect(messages['src/a.ts']).toHaveLength(3);
    expect(messages['src/a.ts']).toContainEqual(expect.stringContaining('src/a.ts:3:'));
  });

  it('refuses to check a project that disables strict indexing', () => {
    const dir = makeProject({ 'a.ts': CLEAN });
    const project = join(dir, 'tsconfig.json');
    writeFileSync(project, JSON.stringify({ compilerOptions: { strict: true } }));
    expect(() => measureStrictIndex(project, dir)).toThrow(/Strict indexed access/);
  });

  it('requires a fixture entry without discarding falsy or nullable values', () => {
    const entries: (number | null | false | string)[] = [0, false, '', null];
    expect(entries.map((_, i) => fixtureValue(entries[i]))).toEqual(entries);
    expect(() => fixtureValue(entries[entries.length])).toThrow(/fixture entry/);
  });
});

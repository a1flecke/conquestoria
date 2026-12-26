import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import {
  countDraftCasts,
  findDraftCasts,
  measureWritable,
  measureWritableDetailed,
  METHOD,
  methodProblem,
  ratchetProblems,
  refreshBaseline,
} from '../../scripts/immutable-state-ratchet.mjs';
import { inventoryDownstreamWrites, inventoryRootWrites } from '../../scripts/simulation-root-audit.mjs';

// #1976: the writable members still reachable from `GameState` are ratcheted per declaring type, and casts to `Draft`
// are refused. The measurement runs on tiny temporary projects here; the last test runs it on the repository, which
// takes about a second because it builds a program from `src/core/types.ts` alone.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OPTIONS: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts'], types: [] };

it('inventories each direct write through a typed state alias and ignores unrelated fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'simulation-root-audit-'));
  dirs.push(root);
  mkdirSync(join(root, 'src', 'core'), { recursive: true });
  writeFileSync(join(root, 'src', 'core', 'types.ts'), `
    export interface Unit { hp: number; label?: string }
    export interface GameState { units: Record<string, Unit> }
  `);
  const path = 'src/main.ts';
  const entry = join(root, path);
  writeFileSync(entry, [
    "import { type GameState as Published } from './core/types';",
    'export function act(state: Published, key: string) {',
    '  const { units } = state;',
    '  const unit = units[key];',
    '  unit.hp += 2;',
    '  --unit.hp;',
    '  delete unit.label;',
    '  state.units[key] = { hp: 2 };',
    '  if (unit.hp > 0) return unit;',
    '  const ui = { hp: 0 };',
    '  ui.hp++;',
    '  return { ...state, units: {} };',
    '}',
  ].join('\n') + '\n');
  const program = ts.createProgram([entry], OPTIONS);
  expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
  const result = inventoryRootWrites(program, root, [path]);
  expect(result.roots).toEqual([{ path, lines: 13, directWrites: 4 }]);
  expect(result.rows.map(({ line, column, symbol, expression, caller, disposition }) =>
    [line, column, symbol, expression, caller, disposition])).toEqual([
    [5, 3, 'Unit', 'unit.hp += 2', 'act', 'needs-ownership-trace'],
    [6, 3, 'Unit', '--unit.hp', 'act', 'needs-ownership-trace'],
    [7, 3, 'Unit', 'delete unit.label', 'act', 'needs-ownership-trace'],
    [8, 3, 'GameState', 'state.units[key] = { hp: 2 }', 'act', 'needs-ownership-trace'],
  ]);
});

it('classifies an indirect collection write once and distinguishes draft writes and replacement creation', () => {
  const root = mkdtempSync(join(tmpdir(), 'simulation-write-audit-'));
  dirs.push(root);
  const entry = join(root, 'entry.ts');
  writeFileSync(entry, `
    interface GameState { units: Record<string, string[]> }
    function reward(state: GameState, key: string, port: (state: GameState) => void) {
      const { units: collection } = state;
      const alias = collection[key];
      credit(alias);
      credit(collection[key]);
      const draft = { ...collection };
      draft[key] = ['owned'];
      const ui: string[] = [];
      credit(ui);
      port(state);
      return { ...state, units: draft };
    }
    function credit(items: string[]) { items.push('credit'); }
  `);
  const program = ts.createProgram([entry], OPTIONS);
  expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
  const result = inventoryDownstreamWrites(program, root, [
    {
      path: 'entry.ts', caller: 'reward',
      inputs: { state: ['published-state-write', 'fixture session input'] },
      dynamic: { port: 'Callback implementation is supplied by the caller.' },
    },
    { path: 'entry.ts', caller: 'credit' },
  ]);
  expect(result.filter(row => row.category !== 'replacement').map(row => [
    row.category, row.expression, row.caller, row.disposition,
  ])).toEqual([
    ['direct-write', "draft[key] = ['owned']", 'reward', 'owned-draft-write'],
    ['dynamic-call', 'port(state)', 'reward', 'unresolved'],
    ['mutator-call', "items.push('credit')", 'credit', 'published-state-write'],
  ]);
  expect(result.filter(row => row.category === 'replacement').map(row => [
    row.expression, row.disposition,
  ])).toEqual([
    ['{ ...collection }', 'replacement-state-creation'],
    ['{ ...state, units: draft }', 'replacement-state-creation'],
  ]);
});

function measure(text: string, rootType = 'State') {
  const dir = mkdtempSync(join(tmpdir(), 'immutable-state-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'));
  const entry = join(dir, 'src', 'types.ts');
  writeFileSync(entry, text);
  return measureWritableDetailed(entry, rootType, dir, OPTIONS);
}

describe('#1976 immutable-state ratchet: measurement', () => {
  it('counts writable fields, mutable arrays, tuples, maps, sets and index signatures, per declaring type', () => {
    const { files, members } = measure([
      'export interface Unit { hp: number; readonly id: string }',
      'export interface State {',
      '  turn: number;',
      '  readonly log: string[];',
      '  readonly pair: [number, number];',
      '  readonly byId: Map<string, number>;',
      '  readonly seen: Set<string>;',
      '  readonly units: Record<string, Unit>;',
      '}',
      '',
    ].join('\n'));
    expect(members['src/types.ts#State']).toEqual([
      'byId (mutable Map)',
      'log (mutable array)',
      'pair (mutable tuple)',
      'seen (mutable Set)',
      'turn',
      'units[index] (writable index signature)',
    ]);
    expect(files['src/types.ts#Unit']).toEqual({ writable: 1 });
  });

  it('counts nothing for a type declared readonly all the way down', () => {
    const { files } = measure([
      'export interface Unit { readonly hp: number; readonly tags: readonly string[] }',
      'export interface State {',
      '  readonly turn: number;',
      '  readonly log: readonly string[];',
      '  readonly pair: readonly [number, number];',
      '  readonly byId: ReadonlyMap<string, Unit>;',
      '  readonly seen: ReadonlySet<string>;',
      '  readonly units: Readonly<Record<string, Unit>>;',
      '  readonly cities: { readonly [id: string]: Unit };',
      '  readonly createdAt: Date;',
      '  readonly onChange?: (next: State) => void;',
      '}',
      '',
    ].join('\n'));
    expect(files).toEqual({});
  });

  it('follows nested, optional and union members, and treats a mapped Readonly<> as readonly', () => {
    const { files } = measure([
      'interface Inner { value: number }',
      'interface Frozen { value: number; list: number[] }',
      'export interface State {',
      '  readonly maybe?: Inner | null;',
      '  readonly frozen: Readonly<Frozen>;',
      '}',
      '',
    ].join('\n'));
    // Readonly<> fixes the field but not the array inside it: only a deep conversion counts as done
    expect(files).toEqual({ 'src/types.ts#Frozen': { writable: 1 }, 'src/types.ts#Inner': { writable: 1 } });
  });
});

describe('#1976 immutable-state ratchet: a shared container counts at every field', () => {
  // TypeScript makes one type object for every `string[]`, `Record<string, number>` or `[number, number]` in a program.
  // Counted once per type, the container was charged to whichever field the walk reached first, so converting that
  // field moved the count to another type, and every other field of the same shape was never counted at all.
  const shape = (readonlyA: boolean) => [
    readonlyA
      ? 'interface A { readonly ids: readonly string[]; readonly byId: Readonly<Record<string, number>>; readonly pair: readonly [number, number] }'
      : 'interface A { readonly ids: string[]; readonly byId: Record<string, number>; readonly pair: [number, number] }',
    'interface B { readonly ids: string[]; readonly byId: Record<string, number>; readonly pair: [number, number] }',
    'interface C { readonly ids?: string[]; readonly more?: string[] }',
    'export interface State { readonly a: A; readonly b: B; readonly c: C }',
    '',
  ].join('\n');

  it('charges each field that uses a shared container type, optional ones (`string[] | undefined`) included', () => {
    expect(measure(shape(false)).files).toEqual({
      'src/types.ts#A': { writable: 3 }, 'src/types.ts#B': { writable: 3 }, 'src/types.ts#C': { writable: 2 },
    });
  });

  it('leaves every other type unchanged when one of them is converted', () => {
    expect(measure(shape(true)).files).toEqual({ 'src/types.ts#B': { writable: 3 }, 'src/types.ts#C': { writable: 2 } });
  });
});

describe('#1976 immutable-state ratchet: casts to Draft', () => {
  const casts = (text: string) => countDraftCasts(ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true));

  it('counts `as Draft<…>` and `<Draft<…>>`, and nothing else', () => {
    expect(casts('const a = state as Draft<GameState>;\nconst b = <Draft<Unit>>unit;\n')).toBe(2);
    expect(casts('const a = draftOf(state);\nconst b: Draft<Unit> = createUnit();\nconst c = x as Readonly<Unit>;\n')).toBe(0);
  });

  it('counts a cast to `WorkingState`, the writable form of a whole game state', () => {
    expect(casts('const a = state as WorkingState;\nconst b = value as unknown as WorkingState;\n')).toBe(2);
    expect(casts('const a: WorkingState = workingStateOf(state);\n')).toBe(0);
  });

  it('finds none in the repository', () => {
    expect(findDraftCasts()).toEqual({});
  });
});

describe('#1976 immutable-state ratchet: the baseline', () => {
  it('fails growth in any type, and names it', () => {
    const problems = ratchetProblems({ 'a#Unit': { writable: 3 }, 'a#New': { writable: 1 } }, { 'a#Unit': { writable: 2 } });
    expect(problems).toHaveLength(2);
    expect(problems.join('\n')).toContain('a#New: 1 writable member, baseline 0');
    expect(problems.join('\n')).toContain('a#Unit: 3 writable members, baseline 2');
  });

  it('fails a stale entry until it is lowered', () => {
    expect(ratchetProblems({ 'a#Unit': { writable: 1 } }, { 'a#Unit': { writable: 2 } })[0]).toContain('immutable-state-refresh');
    expect(ratchetProblems({}, { 'a#Unit': { writable: 2 } })[0]).toContain('the type has 0');
  });

  it('fails a baseline raised against the merge base', () => {
    const problems = ratchetProblems({ 'a#Unit': { writable: 3 } }, { 'a#Unit': { writable: 3 } }, { 'a#Unit': { writable: 2 } });
    expect(problems).toEqual(['a#Unit: the baseline raised writable members from 2 to 3 against the merge base; the baseline only shrinks']);
  });

  it('refresh lowers and drops entries but refuses growth', () => {
    const { baseline, refused } = refreshBaseline(
      { 'a#Unit': { writable: 1 }, 'a#City': { writable: 5 } },
      { 'a#Unit': { writable: 2 }, 'a#City': { writable: 4 }, 'a#Gone': { writable: 9 } },
    );
    expect(baseline).toEqual({ 'a#Unit': { writable: 1 }, 'a#City': { writable: 4 } });
    expect(refused).toEqual(['a#City: has 5 writable members, baseline 4']);
  });

  it('re-records every count once, and only, when the baseline was measured with an older method', () => {
    const current = { 'a#Unit': { writable: 3 } };
    expect(refreshBaseline(current, { 'a#Unit': { writable: 2 } }, METHOD - 1))
      .toEqual({ baseline: current, refused: [], remeasured: true });
    expect(refreshBaseline(current, { 'a#Unit': { writable: 2 } }, METHOD).refused).toHaveLength(1);
    expect(methodProblem(METHOD)).toBeNull();
    expect(methodProblem(METHOD - 1)).toContain('immutable-state-refresh');
  });

  it('matches the repository, measured with the current method', () => {
    const { method, files } = JSON.parse(readFileSync('scripts/data/immutable-state-baseline.json', 'utf8'));
    expect(method).toBe(METHOD);
    expect(ratchetProblems(measureWritable(), files)).toEqual([]);
  });
});

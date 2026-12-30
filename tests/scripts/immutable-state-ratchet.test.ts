import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { canUnitAttackTarget } from '@/systems/attack-targeting';
import { previewUnitCityBombardment, resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { compareCanonicalKey } from '@/kernel/canonical-serialization';
import { createNewGame } from '@/engine/setup/game-state';
import { workingStateOf } from '@/core/working-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCityInState } from '@/systems/city-founding-system';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import { EventBus } from '@/kernel/event-bus';
import { mapNeighbors } from '@/kernel/hex-utils';
import { owned } from '../helpers/owned-state';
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
import {
  inventoryBaselineAudit,
  inventoryDownstreamWrites,
  inventoryRootWrites,
} from '../../scripts/simulation-root-audit.mjs';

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

describe('#2453 M0.1 complete baseline audit inventory fixtures', () => {
  function buildFixtureProgram(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), 'm0-baseline-audit-'));
    dirs.push(root);
    const entryPaths: string[] = [];
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(root, relPath);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, content);
      entryPaths.push(abs);
    }
    const program = ts.createProgram(entryPaths, OPTIONS);
    expect(ts.getPreEmitDiagnostics(program)).toEqual([]);
    return { root, program };
  }

  const BASE_TYPES = `
    export interface HexCoord { readonly q: number; readonly r: number }
    export interface IdCounters { nextUnitId: number }
    export interface HexTile { readonly coord: HexCoord; terrain: string; resource?: string }
    export interface GameMap { readonly tiles: Record<string, HexTile> }
    export interface Unit { id: string; owner: string; hp: number; tags: string[]; position: HexCoord }
    export interface City { id: string; owner: string; population: number; position: HexCoord }
    export interface Civilization { id: string; gold: number; era: number; atWarWith: string[]; generalHistory: string[] }
    export interface GameState {
      readonly turn: number;
      readonly era: number;
      readonly currentPlayer: string;
      readonly map: GameMap;
      readonly units: Record<string, Unit>;
      readonly cities: Record<string, City>;
      readonly civilizations: Record<string, Civilization>;
      readonly idCounters: IdCounters;
      readonly wars?: Record<string, { id: string }>;
      readonly espionage?: Record<string, unknown>;
      readonly reconReveals?: readonly { coord: HexCoord }[];
      readonly materialReservesByCiv?: Record<string, number>;
    }
  `;

  it('inventories out-of-core indirect writes, mutators, Object.assign, dynamic calls and ignores false positives', () => {
    const { root, program } = buildFixtureProgram({
      'src/core/types.ts': BASE_TYPES,
      'src/core/reexports.ts': `export type { GameState as PublishedState, Unit as UnitModel } from './types';`,
      'src/kernel/immutability.ts': `export type Draft<T> = T; export function draftOf<T>(v: T): Draft<T> { return v; }`,
      'src/systems/helper.ts': `
        import type { UnitModel } from '../core/reexports';
        export function damageUnit(u: UnitModel, n: number) { u.hp -= n; }
        export function runMutator(u: UnitModel, fn: (target: UnitModel) => void) { fn(u); }
      `,
      'src/application/controllers/combat-controller.ts': `
        import type { PublishedState } from '../../core/reexports';
        import { draftOf } from '../../kernel/immutability';
        import { damageUnit, runMutator } from '../../systems/helper';
        export function resolveStrike(state: PublishedState, id: string, notify: (s: PublishedState) => void) {
          const { units } = state;
          const target = units[id];
          damageUnit(target, 5);
          runMutator(target, (u) => { u.tags.push('hit'); });
          Object.assign(target, { hp: 10 });
          const owned = draftOf(target);
          owned.hp += 1;
          const nextUnits = { ...units };
          nextUnits[id] = owned;
          const uiBox = { style: { opacity: '0.75' } };
          Object.assign(uiBox.style, { opacity: '1' });
          if (target.hp > 0) notify(state);
          return { ...state, units: nextUnits };
        }
      `,
    });

    const first = inventoryBaselineAudit(program, root, { revision: 'fixture-sha', roots: [] });
    const second = inventoryBaselineAudit(program, root, { revision: 'fixture-sha', roots: [] });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));

    const keys = first.rows.map(r => `${r.category}|${r.path}|${r.line}|${r.column}|${r.symbol}`);
    expect(new Set(keys).size).toBe(keys.length);

    const byKey = (cat: string, exprSub: string) =>
      first.rows.find(r => r.category === cat && r.expression.includes(exprSub));

    expect(byKey('direct-write', 'u.hp -= n')).toMatchObject({
      path: 'src/systems/helper.ts',
      caller: 'damageUnit',
      disposition: 'published-state-write',
    });
    expect(byKey('mutator-call', "u.tags.push('hit')")).toMatchObject({
      path: 'src/application/controllers/combat-controller.ts',
      disposition: 'published-state-write',
    });
    expect(byKey('mutator-call', 'Object.assign(target')).toMatchObject({
      path: 'src/application/controllers/combat-controller.ts',
      area: 'controllers',
      disposition: 'published-state-write',
    });
    expect(byKey('direct-write', 'owned.hp += 1')).toMatchObject({
      disposition: 'owned-draft-write',
    });
    expect(byKey('direct-write', 'nextUnits[id] = owned')).toMatchObject({
      disposition: 'owned-draft-write',
    });
    expect(byKey('replacement', '{ ...state, units: nextUnits }')).toMatchObject({
      disposition: 'replacement-state-creation',
    });
    expect(byKey('dynamic-call', 'notify(state)')).toMatchObject({
      disposition: 'unresolved',
    });
    expect(byKey('dynamic-call', 'fn(u)')).toMatchObject({
      path: 'src/systems/helper.ts',
      disposition: 'unresolved',
    });
    // False positives: DOM/UI Object.assign and pure read must not appear as writes
    expect(first.rows.some(r => r.expression.includes('uiBox.style'))).toBe(false);
    expect(first.rows.some(r => r.category === 'direct-write' && r.expression.includes('target.hp > 0'))).toBe(false);
  });

  it('inventories raw GameState receivers and guarded vs unguarded privileged reads in UI, renderer, and AI', () => {
    const { root, program } = buildFixtureProgram({
      'src/core/types.ts': BASE_TYPES,
      'src/domain/visibility/index.ts': `
        import type { GameState, Unit } from '../../core/types';
        export function getVisibleUnitsForPlayer(state: GameState, viewerId: string): Unit[] {
          return Object.values(state.units).filter(u => u.owner === viewerId);
        }
      `,
      'src/adapters/ui/status-panel.ts': `
        import type { GameState } from '../../core/types';
        import { getVisibleUnitsForPlayer } from '../../domain/visibility/index';
        interface PanelProps { state: GameState; viewerId: string }
        export function renderSafe(props: PanelProps) {
          const visible = getVisibleUnitsForPlayer(props.state, props.viewerId);
          return visible.length + props.state.era;
        }
        export function renderLeaky(state: GameState) {
          const allUnits = Object.values(state.units);
          const warCount = Object.keys(state.wars ?? {}).length;
          const esp = state.espionage;
          return allUnits.length + warCount + (esp ? 1 : 0);
        }
      `,
      'src/adapters/renderer/map-overlay.ts': `
        import type { GameState } from '../../core/types';
        export function createOverlay(getState: () => GameState) {
          return () => {
            const s = getState();
            return Object.values(s.cities).length + (s.reconReveals?.length ?? 0);
          };
        }
      `,
      'src/engine/ai/ai-planner.ts': `
        import type { GameState } from '../../core/types';
        export function planTurn(state: GameState, civId: string) {
          const civ = state.civilizations[civId];
          const reserves = state.materialReservesByCiv?.[civId] ?? 0;
          const closureReader = () => state.cities['c1']?.population ?? 0;
          return (civ?.atWarWith.length ?? 0) + reserves + closureReader();
        }
      `,
    });

    const audit = inventoryBaselineAudit(program, root, { revision: 'fixture-sha', roots: [] });

    expect(audit.rows.find(r => r.category === 'raw-state-receiver' && r.caller === 'renderSafe')).toMatchObject({
      area: 'ui',
      disposition: 'props-or-port',
    });
    expect(audit.rows.find(r => r.category === 'raw-state-receiver' && r.caller === 'renderLeaky')).toMatchObject({
      area: 'ui',
      disposition: 'direct-param',
    });
    expect(audit.rows.find(r => r.category === 'raw-state-receiver' && r.caller === 'createOverlay')).toMatchObject({
      area: 'renderer',
      disposition: 'props-or-port',
    });
    expect(audit.rows.find(r => r.category === 'raw-state-receiver' && r.caller === 'closureReader')).toMatchObject({
      area: 'ai',
      disposition: 'closure-capture',
    });

    const guardedRead = audit.rows.find(
      r => r.category === 'privileged-read' && r.path === 'src/adapters/ui/status-panel.ts' && r.caller === 'renderSafe',
    );
    expect(guardedRead).toMatchObject({ disposition: 'guarded-read' });

    const leakyReads = audit.rows.filter(
      r => r.category === 'privileged-read' && r.path === 'src/adapters/ui/status-panel.ts' && r.caller === 'renderLeaky',
    );
    expect(leakyReads.map(r => r.symbol)).toEqual(
      expect.arrayContaining(['GameState.units', 'GameState.wars', 'GameState.espionage']),
    );
    expect(leakyReads.every(r => r.disposition === 'unguarded-privileged-read')).toBe(true);

    const rendererReads = audit.rows.filter(
      r => r.category === 'privileged-read' && r.path === 'src/adapters/renderer/map-overlay.ts',
    );
    expect(rendererReads.map(r => r.symbol)).toEqual(
      expect.arrayContaining(['GameState.cities', 'GameState.reconReveals']),
    );

    const aiReads = audit.rows.filter(
      r => r.category === 'privileged-read' && r.path === 'src/engine/ai/ai-planner.ts',
    );
    expect(aiReads.map(r => r.symbol)).toEqual(
      expect.arrayContaining(['GameState.civilizations', 'GameState.materialReservesByCiv', 'GameState.cities']),
    );
  });

  it('inventories RNG factories/draws/previews, unsorted traversals, save codecs, modifiers, spatial loops, creation and transfers', () => {
    const { root, program } = buildFixtureProgram({
      'src/core/types.ts': BASE_TYPES,
      'src/kernel/immutability.ts': `export type Draft<T> = T; export function draftOf<T>(v: T): Draft<T> { return v; }`,
      'src/kernel/hex-utils.ts': `
        import type { HexCoord } from '../core/types';
        export function mapHexesInRange(c: HexCoord, r: number): HexCoord[] { return [c]; }
      `,
      'src/kernel/simulation-rng.ts': `
        export function createSimulationRng(_s: { readonly turn: number }, _k: { domain: string; actorId: string }): () => number {
          return () => 0.5;
        }
      `,
      'src/domain/units/unit-creation.commands.ts': `
        import type { HexCoord, IdCounters, Unit } from '../../core/types';
        export function createUnit(_type: string, owner: string, position: HexCoord, counters: IdCounters): Unit {
          return { id: 'u-' + (counters.nextUnitId++), owner, hp: 100, tags: [], position };
        }
      `,
      'src/domain/units/unit-handover.commands.ts': `
        import type { GameState, Unit } from '../../core/types';
        export function withNewOwner(_s: GameState, u: Unit, owner: string): Unit {
          return { ...u, owner };
        }
      `,
      'src/domain/units/spawn-placement.queries.ts': `
        import type { GameState, HexCoord } from '../../core/types';
        export function findLegalSpawnTile(_s: GameState, _q: { ownerId: string }, candidates: HexCoord[]): HexCoord | null {
          return candidates[0] ?? null;
        }
      `,
      'src/systems/combat-system.ts': `
        import type { GameState, HexCoord } from '../core/types';
        import { draftOf } from '../kernel/immutability';
        import { mapHexesInRange } from '../kernel/hex-utils';
        import { createSimulationRng } from '../kernel/simulation-rng';
        import { createUnit } from '../domain/units/unit-creation.commands';
        import { withNewOwner } from '../domain/units/unit-handover.commands';
        import { findLegalSpawnTile } from '../domain/units/spawn-placement.queries';
        export const FLANK_BONUS = 1.25;
        export const PENALTY_MULT = 0.75;
        export function resolveBattle(state: GameState, origin: HexCoord) {
          const rng = createSimulationRng(state, { domain: 'battle', actorId: 'u1' });
          const roll = rng();
          const sortedIds = Object.keys(state.units).sort();
          const unsortedIds = Object.keys(state.cities);
          const tile = findLegalSpawnTile(state, { ownerId: 'p1' }, [origin]);
          for (const hex of mapHexesInRange(origin, 2)) {
            if (hex.q > 99) break;
          }
          const leakedUnit = createUnit('warrior', 'p1', tile ?? origin, state.idCounters);
          const safeCounters = draftOf(state.idCounters);
          const safeUnit = createUnit('warrior', 'p1', tile ?? origin, safeCounters);
          const transferred = withNewOwner(state, safeUnit, 'p2');
          return { roll: roll * 0.9, sortedIds, unsortedIds, leakedUnit, transferred };
        }
      `,
      'src/application/controllers/map-previews.ts': `
        import type { GameState } from '../../core/types';
        import { createSimulationRng } from '../../kernel/simulation-rng';
        export function previewOdds(state: GameState) {
          const previewRng = createSimulationRng(state, { domain: 'preview', actorId: 'u1' });
          return previewRng();
        }
      `,
      'src/adapters/storage/save-manager.ts': `
        import type { GameState } from '../../core/types';
        export function serializeSaveFile(state: GameState): string {
          return JSON.stringify(state);
        }
      `,
      'src/adapters/ui/style-only.ts': `
        export function makeBox() {
          const el = { style: { opacity: '0.75', scale: 1.25 } };
          return el;
        }
      `,
    });

    const audit = inventoryBaselineAudit(program, root, { revision: 'fixture-sha', roots: [] });

    expect(audit.rows.find(r => r.category === 'rng-factory' && r.caller === 'resolveBattle')).toMatchObject({
      disposition: 'keyed-simulation-rng',
    });
    expect(audit.rows.find(r => r.category === 'rng-draw' && r.caller === 'resolveBattle')).toBeTruthy();
    expect(audit.rows.find(r => r.category === 'rng-preview' && r.caller === 'previewOdds')).toMatchObject({
      disposition: 'preview-rng-risk',
    });

    // Unsorted traversal flagged; sorted traversal NOT flagged
    const traversals = audit.rows.filter(r => r.category === 'unsorted-traversal');
    expect(traversals.some(r => r.expression.includes('Object.keys(state.cities)'))).toBe(true);
    expect(traversals.some(r => r.expression.includes('Object.keys(state.units)'))).toBe(false);

    expect(audit.rows.find(r => r.category === 'save-codec' && r.caller === 'serializeSaveFile')).toBeTruthy();

    const modifiers = audit.rows.filter(r => r.category === 'modifier-factor');
    expect(modifiers.map(r => r.symbol)).toEqual(expect.arrayContaining(['1.25', '0.75', '0.9']));
    // UI style-only literal must not be flagged as a gameplay modifier factor
    expect(modifiers.some(r => r.path === 'src/adapters/ui/style-only.ts')).toBe(false);

    expect(audit.rows.find(r => r.category === 'spawn-search' && r.caller === 'resolveBattle')).toBeTruthy();
    expect(audit.rows.find(r => r.category === 'spatial-loop' && r.caller === 'resolveBattle')).toBeTruthy();
    expect(audit.rows.find(r => r.category === 'ownership-transfer' && r.caller === 'resolveBattle')).toBeTruthy();

    const creations = audit.rows.filter(r => r.category === 'unit-creation' && r.caller === 'resolveBattle');
    expect(creations.map(r => r.disposition)).toEqual(
      expect.arrayContaining(['published-counter-creation', 'draft-counter-creation']),
    );
  });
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

describe('#2454 M0.2 baseline coupling report reconciliation and witnesses', () => {
  const REPORT_PATH = 'docs/audits/baseline-coupling-report.md';

  function parseMarkedTable(markdown: string, startMarker: string, endMarker: string): string[][] {
    const start = markdown.indexOf(startMarker);
    const end = markdown.indexOf(endMarker);
    expect(start, `missing marker ${startMarker}`).toBeGreaterThan(-1);
    expect(end, `missing marker ${endMarker}`).toBeGreaterThan(start);
    const block = markdown.slice(start + startMarker.length, end).trim();
    const lines = block.split('\n').map(l => l.trim()).filter(l => l.startsWith('|'));
    // Drop header and separator rows
    return lines.slice(2).map(line =>
      line.split('|').slice(1, -1).map(cell => cell.trim()),
    );
  }

  it('reconciles 100% of M0.1 inventory buckets and areas with zero silent exclusions and honors #2004', () => {
    const report = readFileSync(REPORT_PATH, 'utf8');
    // Preserved historical baseline: first 10 lines must NOT trigger the live-generated marker (#2004)
    const header = report.split('\n').slice(0, 10).join('\n');
    expect(/Generated by `|GENERATED FILE|do not edit by hand/i.test(header)).toBe(false);
    expect(report).toContain('597229a54bcfc424c50502cafe08faaa135d794d');

    const reconciliationRows = parseMarkedTable(report, '<!-- M0_RECONCILIATION_START -->', '<!-- M0_RECONCILIATION_END -->');
    expect(reconciliationRows).toHaveLength(29);
    const totalFromCategories = reconciliationRows.reduce((sum, cols) => sum + Number(cols[2]!.replaceAll(',', '')), 0);
    expect(totalFromCategories).toBe(5919);

    const expectedCategories = [
      'direct-write', 'dynamic-call', 'modifier-factor', 'mutator-call', 'ownership-transfer',
      'privileged-read', 'raw-state-receiver', 'replacement', 'rng-draw', 'rng-factory',
      'rng-preview', 'save-codec', 'spatial-loop', 'spawn-search', 'unit-creation', 'unsorted-traversal',
    ];
    const seenCategories = [...new Set(reconciliationRows.map(cols => cols[0]!.replaceAll('`', '')))].sort();
    expect(seenCategories).toEqual(expectedCategories);

    const areaRows = parseMarkedTable(report, '<!-- M0_AREA_START -->', '<!-- M0_AREA_END -->');
    expect(areaRows).toHaveLength(15);
    const totalFromAreas = areaRows.reduce((sum, cols) => sum + Number(cols[1]!.replaceAll(',', '')), 0);
    expect(totalFromAreas).toBe(5919);

    // Every required zero-count category is explicitly recorded
    for (const zeroCat of [
      'root-direct-writes',
      'ui-renderer-controller-published-writes',
      'simulation-math-random',
      'core-state-map-set-fields',
      'machine-local-asset-paths',
    ]) {
      expect(report).toContain(`\`${zeroCat}\``);
    }

    // Complete 11 actions x 6 actor groups matrix with no empty cells
    const matrixRows = parseMarkedTable(report, '<!-- M0_MATRIX_START -->', '<!-- M0_MATRIX_END -->');
    expect(matrixRows).toHaveLength(11);
    for (const row of matrixRows) {
      expect(row).toHaveLength(7);
      for (const cell of row) expect(cell.length).toBeGreaterThan(5);
    }
  });

  it('reproduces Witness W1 (#2366): canUnitAttackTarget masks a garrisoned city as a unit target', () => {
    const base = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed: 'm02-w1', gameTitle: 'm02-w1' });
    const settler = Object.values(base.units).find(u => u.owner === base.currentPlayer && u.type === 'settler')!;
    const { state: withCity, cityId } = foundCityInState(base, settler.id, new EventBus());
    const aiId = Object.keys(withCity.civilizations).find(id => id !== withCity.currentPlayer)!;
    const atWar = declareMajorWar(withCity, withCity.currentPlayer, aiId).state;
    const state = workingStateOf(atWar);

    const targetCity = state.cities[cityId]!;
    const adjacent = mapNeighbors(state.map, targetCity.position)[0]!;

    const garrison = createUnit('spearman', targetCity.owner, targetCity.position, state.idCounters);
    const catapult = createUnit('catapult', aiId, adjacent, state.idCounters);
    state.units[garrison.id] = garrison;
    state.units[catapult.id] = catapult;
    owned(state.civilizations, targetCity.owner).units = [...owned(state.civilizations, targetCity.owner).units, garrison.id];
    owned(state.civilizations, aiId).units = [...owned(state.civilizations, aiId).units, catapult.id];

    // Confirmed #2366 divergence: with a garrison on the city tile, canUnitAttackTarget returns targetType 'unit', never 'city'
    const withGarrison = canUnitAttackTarget(state, catapult, targetCity.position);
    expect(withGarrison.ok).toBe(true);
    if (withGarrison.ok) expect(withGarrison.targetType).toBe('unit');

    // Removing all defending units on the city tile exposes targetType 'city'
    for (const [uid, unit] of Object.entries(state.units)) {
      if (unit.position.q === targetCity.position.q && unit.position.r === targetCity.position.r) {
        delete state.units[uid];
      }
    }
    const withoutGarrison = canUnitAttackTarget(state, catapult, targetCity.position);
    expect(withoutGarrison.ok).toBe(true);
    if (withoutGarrison.ok) expect(withoutGarrison.targetType).toBe('city');
  });

  it('reproduces Witness W2: previewUnitCityBombardment reads the execution counter-fire RNG key without mutating state', () => {
    const base = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed: 'm02-w2', gameTitle: 'm02-w2' });
    const settler = Object.values(base.units).find(u => u.owner === base.currentPlayer && u.type === 'settler')!;
    const { state: withCity, cityId } = foundCityInState(base, settler.id, new EventBus());
    const aiId = Object.keys(withCity.civilizations).find(id => id !== withCity.currentPlayer)!;
    const atWar = declareMajorWar(withCity, withCity.currentPlayer, aiId).state;
    const state = workingStateOf(atWar);

    const targetCity = state.cities[cityId]!;
    owned(state.cities, targetCity.id).buildings = [...targetCity.buildings, 'walls'];
    const adjacent = mapNeighbors(state.map, targetCity.position)[0]!;
    const catapult = createUnit('catapult', aiId, adjacent, state.idCounters);
    state.units[catapult.id] = catapult;
    owned(state.civilizations, aiId).units = [...owned(state.civilizations, aiId).units, catapult.id];

    const beforeJson = JSON.stringify(state);
    const preview = previewUnitCityBombardment(state, catapult, state.cities[targetCity.id]!);
    expect(JSON.stringify(state)).toBe(beforeJson);

    const resolved = resolveUnitCityBombardment(state, {
      attackerUnitId: catapult.id,
      cityId: targetCity.id,
      source: 'ai',
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(preview.counterFire).toBe(resolved.counterFireDamage);
      expect(preview.hpLoss).toBe(resolved.hpLost);
    }
  });

  it('verifies Witness W6 resolved: M1.1 (#2455) adds the versioned outer envelope and M1.2 (#2456) canonicalizes unordered payload dictionaries', () => {
    const base = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, seed: 'm02-w6', gameTitle: 'm02-w6' });
    const raw = serializeSaveFile(base);
    const parsedObj = JSON.parse(raw) as Record<string, unknown>;
    expect(parsedObj).toHaveProperty('envelopeVersion', 1);
    expect(parsedObj).toHaveProperty('checksum');
    expect(parsedObj).toHaveProperty('turn', base.turn);

    // Permuting unordered `units` insertion order now produces identical canonical bytes.
    const reversedUnits = Object.fromEntries(Object.entries(base.units).reverse());
    const permutedRaw = serializeSaveFile({ ...base, units: reversedUnits });
    expect(permutedRaw).toBe(raw);

    const parsed = parseSaveFile(raw);
    expect(parsed.status).toBe('success');
    if (parsed.status === 'success') {
      const sortedUnitKeys = Object.keys(base.units).sort(compareCanonicalKey);
      expect(Object.keys(parsed.state.units)).toEqual(sortedUnitKeys);
    }
  });
});

import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, TerrainType, UnitType } from '@/core/types';
import { APPROACH_REACH, approachField, turnsToStrike, walkerOf, type ApproachField, type ApproachGround } from '@/engine/ai/ai-approach-field';
import { groundFor } from '@/engine/ai/ai-assault';
import { createOperationalRouting, getKnownMoves, getKnownPathMap } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { createRng } from '@/kernel/deterministic-rng';
import { hexKey, mapHexesInRange } from '@/kernel/hex-utils';
import { fixtureValue } from '../../helpers/fixture-value';
import { createMicroBoard, type MicroBoardOptions } from '../../helpers/micro-board';
import { at, piece, scene } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const TARGET = at(5, 5);
/** Two movement points a turn, and a blow at the tile next to it. */
const SWORD = walkerOf({ type: 'swordsman' });
const BOW = walkerOf({ type: 'archer' });

/** Every tile is known, so the board alone decides the routes. */
function inFullView<S extends GameState>(state: S): S {
  const civ = fixtureValue(state.civilizations[ME]);
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  return { ...state, civilizations: { ...state.civilizations, [ME]: { ...civ, visibility: { ...civ.visibility, tiles } } } };
}

function ground(options: MicroBoardOptions = {}, extra: Partial<ApproachGround> = {}): ApproachGround {
  const state = inFullView(createMicroBoard({ width: 12, height: 12, civs: { player: { units: [] }, [ME]: { units: [] } }, ...options }));
  return {
    map: getKnownPathMap(state, ME, createOperationalRouting()), owner: ME, completedTechs: [],
    blocked: new Set(), denied: new Set(), watched: new Set(), ...extra,
  };
}
const terrain = (kind: TerrainType, ...keys: string[]) => Object.fromEntries(keys.map(key => [key, { terrain: kind }]));
const wayFrom = (field: ApproachField, key: string): number => field.left.get(key) ?? Infinity;

describe('the way to a target (#2308)', () => {
  it('is shortest where the unit can strike, and never crosses the target', () => {
    const field = approachField(ground(), TARGET, SWORD);
    expect(turnsToStrike(field, at(4, 5))).toBe(0);
    expect(wayFrom(field, '4,5')).toBeLessThan(wayFrom(field, '3,5'));
    expect(wayFrom(field, '3,5')).toBeLessThan(wayFrom(field, '2,5'));
    // The target's own tile is where the enemy is, not a way through.
    expect(field.left.has('5,5')).toBe(false);
    expect(wayFrom(approachField(ground(), TARGET, BOW), '3,5')).toBe(wayFrom(field, '4,5'));
  });

  it('goes around mountains, water, structures and closed land', () => {
    const wall = ['3,3', '3,4', '3,5', '3,6', '3,7'];
    const open = wayFrom(approachField(ground(), TARGET, SWORD), '2,5');
    const sea = wayFrom(approachField(ground({ tiles: terrain('ocean', ...wall) }), TARGET, SWORD), '2,5');
    const structures = wayFrom(approachField(ground({}, { blocked: new Set(wall) }), TARGET, SWORD), '2,5');
    const closed = ground({ tiles: Object.fromEntries(wall.map(key => [key, { owner: 'player' }])) }, { denied: new Set(['player']) });
    const border = approachField(closed, TARGET, SWORD);
    expect(sea).toBeGreaterThan(open);
    expect(structures).toBe(sea);
    expect(wayFrom(border, '2,5')).toBe(sea);
    expect(border.left.has('3,5')).toBe(false);
  });

  it('knows no way over ground the civilization has not seen', () => {
    const state = createMicroBoard({ width: 12, height: 12 });
    const map = getKnownPathMap(state, ME, createOperationalRouting());
    const field = approachField({ map, owner: ME, completedTechs: [], blocked: new Set(), denied: new Set(), watched: new Set() }, at(9, 9), SWORD);
    expect([...field.left.keys()].every(key => key in map.tiles)).toBe(true);
    expect(field.left.has('0,0')).toBe(false);
  });

  it('looks a bounded distance out', () => {
    const long = ground({ width: 40, height: 6 });
    const field = approachField(long, at(1, 3), SWORD);
    expect(Math.max(...field.left.values())).toBe(APPROACH_REACH);
    expect(field.left.has('39,3')).toBe(false);
    expect(Math.max(...approachField(long, at(1, 3), SWORD, 8).left.values())).toBe(8);
  });
});

describe('the turns the way takes (#2308)', () => {
  // Row 5 is the only land, so there is one way to the target, over these tiles.
  const sea = Array.from({ length: 144 }, (_, index) => `${index % 12},${Math.floor(index / 12)}`).filter(key => !key.endsWith(',5'));
  const LANE = [at(4, 5), at(3, 5), at(2, 5), at(1, 5), at(0, 5)];
  const turns = (type: UnitType, kind: TerrainType = 'grassland', watched: string[] = []): number[] => {
    const field = approachField(ground({ terrain: kind, tiles: terrain('ocean', ...sea) }, { watched: new Set(watched) }), TARGET, walkerOf({ type }));
    return LANE.map(hex => turnsToStrike(field, hex));
  };

  it('are few enough to walk and strike in one, for a unit with movement left when it arrives', () => {
    expect(turns('swordsman')).toEqual([0, 0, 1, 1, 2]);
    expect(turns('archer')).toEqual([0, 0, 0, 1, 1]);
    // One movement point: a catapult that has come within range fires the turn after.
    expect(turns('catapult')).toEqual([0, 0, 1, 2, 3]);
  });

  it('count a stop beside every enemy on the way', () => {
    expect(turns('swordsman', 'grassland', ['4,5'])).toEqual([0, 1, 1, 2, 2]);
    expect(turns('swordsman', 'grassland', ['4,5', '3,5'])).toEqual([0, 1, 2, 2, 3]);
  });

  it('lose what is left of one when the next step costs more', () => {
    // A horse has three points and a hill costs two.
    expect(turns('horseman', 'hills')).toEqual([0, 0, 1, 2, 3]);
  });

  it('take any single step, whatever it costs', () => {
    expect(turns('swordsman', 'mountain')).toEqual([0, 1, 2, 3, 4]);
  });

  it('have no end where there is no way', () => {
    const field = approachField(ground({ tiles: terrain('ocean', '0,1', '1,0', '1,1') }), TARGET, SWORD);
    expect(turnsToStrike(field, at(0, 0))).toBe(Infinity);
  });

  it('are the ones the movement rules give, on every tile of a crowded board', () => {
    const kinds: readonly TerrainType[] = ['grassland', 'plains', 'forest', 'hills', 'mountain', 'coast'];
    const walkers: readonly UnitType[] = ['swordsman', 'horseman', 'cavalry', 'archer', 'catapult'];
    walkers.forEach((type, board) => {
      const random = createRng(`approach ${type}`);
      const pick = <T>(values: readonly T[]): T => fixtureValue(values[Math.floor(random() * values.length)]);
      const tiles = Object.fromEntries(Array.from({ length: 81 }, (_, index) => {
        const key = `${index % 9},${Math.floor(index / 9)}`;
        return [key, key === '4,4' ? { terrain: 'grassland' as const } : { terrain: pick(kinds), hasRoad: random() < 0.15 }];
      }));
      const land = Object.keys(tiles).filter(key => tiles[key]?.terrain !== 'coast' && key !== '4,4' && key !== '0,0');
      const foes = ['a', 'b', 'c'].map(id => {
        const [q = 0, r = 0] = pick(land).split(',').map(Number);
        return piece(id, 'warrior', 'player', at(q, r));
      });
      const state = inFullView(scene({
        width: 9, height: 9, wraps: board % 2 === 1, tiles, player: { atWarWith: [ME] },
        ai: { techs: board % 2 === 1 ? ['military-logistics', 'bridge-building'] : [] },
        rivers: [{ from: at(3, 4), to: at(4, 4) }, { from: at(5, 5), to: at(5, 6) }],
        pieces: [...foes, piece('walker', type, ME, at(0, 0))], verifyInvariants: false,
      }));
      const target = at(4, 4);
      const foeUnits = Object.values(state.units).filter(unit => unit.owner === 'player');
      const held = new Set(foeUnits.map(unit => hexKey(unit.position)));
      const walker = fixtureValue(state.units['walker']);
      const routing = createOperationalRouting();
      const context = { state, actorId: ME, routing, threats: createThreatMap(state, ME, routing) };
      const base = groundFor(context, walker, foeUnits);
      const field = approachField({ ...base, blocked: new Set([...base.blocked, ...held]) }, target, walkerOf(walker), Infinity);

      // The same question put to the movement range: how many turns until a unit that starts afresh on a tile can strike?
      const strikes = new Set(mapHexesInRange(state.map, target, walkerOf(walker).range).map(hexKey).filter(key => key !== hexKey(target)));
      const moves = new Map(land.concat('0,0').filter(key => !held.has(key)).map(key => {
        const tile = fixtureValue(state.map.tiles[key]);
        const standing = { ...walker, position: tile.coord };
        const board = { ...state, units: { ...state.units, walker: standing } };
        const { reachable, actable } = getKnownMoves(board, standing, createOperationalRouting());
        const onWay = (hex: HexCoord) => hexKey(hex) !== hexKey(target);
        return [key, { reachable: reachable.filter(onWay).map(hexKey), actable: actable.filter(onWay).map(hexKey) }] as const;
      }));
      const turns = new Map([...moves].filter(([key, { actable }]) => strikes.has(key) || actable.some(hex => strikes.has(hex))).map(([key]) => [key, 0]));
      for (let turn = 1, grown = true; grown; turn += 1) {
        const next = [...moves].filter(([key, { reachable }]) => !turns.has(key) && reachable.some(hex => turns.has(hex))).map(([key]) => key);
        for (const key of next) turns.set(key, turn);
        grown = next.length > 0;
      }
      expect(turns.size).toBeGreaterThan(20);
      expect(Math.max(...turns.values())).toBeGreaterThan(2);
      expect(Object.fromEntries([...moves.keys()].map(key => [key, turnsToStrike(field, fixtureValue(state.map.tiles[key]).coord)])))
        .toEqual(Object.fromEntries([...moves.keys()].map(key => [key, turns.get(key) ?? Infinity])));
    });
  });
});

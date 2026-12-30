/**
 * #1025 MR4 guard — `getMovementBlockerReason` (the player-facing tap explainer in
 * `unit-movement-explainer.ts`) is now the VIEWER-SCOPED PROJECTION of
 * `resolveUnitMoveIntent`, not a second legality implementation. This pins that every
 * resolver rejection for an explored destination surfaces the identical explainer code.
 */
import type { Draft } from '@/kernel/immutability';
import { describe, it, expect } from 'vitest';
import type { GameMap, GameState, HexCoord, HexTile, TerrainType, UnitType } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { seededLcg } from '@/kernel/deterministic-rng';
import { hexKey, mapDistance, parseHexKey } from '@/kernel/hex-utils';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { createEmptyPirateState } from '@/core/pirate-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getMovementBlockerReason } from '@/application/view-models/unit-movement-explainer';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { findPath, getPathMovementCost } from '@/domain/units/pathfinding.queries';
import { getZoneOfControlAt } from '@/domain/units/zone-of-control.queries';
import { at, piece, scene } from '../engine/ai/puzzles/puzzle-harness';
import { owned } from '../helpers/owned-state';

function grassland(w: number, h: number): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < w; q++) for (let r = 0; r < h; r++) {
    tiles[hexKey({ q, r })] = {
      coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, hasRoad: false, wonder: null,
    };
  }
  return { width: w, height: h, wrapsHorizontally: false, tiles, rivers: [] };
}

function fixture(): { state: GameState; moverId: string } {
  const map = grassland(6, 4);
  const c = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
  const mover = createUnit('warrior', 'civ-a', { q: 0, r: 0 }, c);
  mover.movementPointsLeft = 2;
  const state = {
    turn: 1, era: 1, gameId: 'parity', currentPlayer: 'civ-a', gameOver: false, winner: null, map,
    units: { [mover.id]: mover },
    cities: { 'city-b': { id: 'city-b', name: 'B', owner: 'civ-b', position: { q: 3, r: 0 } } },
    barbarianCamps: { 'camp-1': { id: 'camp-1', position: { q: 1, r: 2 } } },
    pirates: createEmptyPirateState(),
    tribalVillages: {},
    civilizations: {
      'civ-a': { id: 'civ-a', units: [mover.id], techState: { completed: [] }, visibility: { tiles: Object.fromEntries(Object.keys(map.tiles).map(k => [k, 'visible'])) }, diplomacy: createDiplomacyState(['civ-a', 'civ-b'], 'civ-a') },
      'civ-b': { id: 'civ-b', units: [], techState: { completed: [] }, diplomacy: createDiplomacyState(['civ-a', 'civ-b'], 'civ-b') },
    },
  } as unknown as GameState;
  return { state, moverId: mover.id };
}

describe('#1025 MR4 — resolver ↔ tap-explainer parity', () => {
  it('every resolver rejection for an explored destination yields the same explainer code', () => {
    const { state, moverId } = fixture();
    const mismatches: string[] = [];
    for (const key of Object.keys(state.map.tiles)) {
      const [q, r] = key.split(',').map(Number) as [number, number];
      if (hexKey(state.units[moverId]!.position) === key) continue;
      const res = resolveUnitMoveIntent(state, moverId, { q, r }, { actor: 'player', civId: 'civ-a' });
      if (res.ok || res.reason === 'missing-unit') continue;
      const reason = getMovementBlockerReason(state, moverId, { q, r });
      if (reason?.code !== res.reason) {
        mismatches.push(`${key}: resolver=${res.reason} explainer=${reason?.code ?? 'null'}`);
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
  });
});

describe('range ↔ resolver parity beside enemies', () => {
  const asPlayer = { actor: 'player', civId: 'player' } as const;
  const GROUND: readonly TerrainType[] = ['grassland', 'grassland', 'plains', 'forest', 'hills', 'mountain', 'coast'];
  const MOVERS: readonly UnitType[] = ['swordsman', 'cavalry', 'archer', 'tank'];
  const BOARDS = 80;

  /** The whole board in the player's view: what stays hidden is then the test's to choose. */
  function reveal(state: WorkingState): WorkingState {
    owned(owned(state.civilizations, 'player'), 'visibility').tiles =
      Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
    return state;
  }

  /** Mixed ground with roads and rivers, drawn from `seed`: a unit of `player` at (4,4) among enemies, all in view. */
  function skirmish(seed: number): WorkingState {
    const rng = seededLcg(seed);
    for (let i = 0; i < 8; i++) rng(); // the first draws of neighbouring seeds are nearly equal
    const below = (n: number) => Math.min(n - 1, Math.floor(rng() * n));
    const size = 9;
    const tiles: Record<string, Partial<Omit<HexTile, 'coord' | 'regionKey'>>> = {};
    const rivers: Array<{ from: HexCoord; to: HexCoord }> = [];
    for (let q = 0; q < size; q++) for (let r = 0; r < size; r++) {
      const terrain = q === 4 && r === 4 ? 'grassland' : GROUND[below(GROUND.length)]!;
      tiles[hexKey({ q, r })] = { terrain, hasRoad: terrain !== 'coast' && rng() < 0.25 };
      if (q + 1 < size && rng() < 0.12) rivers.push({ from: at(q, r), to: at(q + 1, r) });
    }
    const land = Object.keys(tiles).filter(key => key !== '4,4' && tiles[key]!.terrain !== 'coast');
    const foes = Array.from({ length: 1 + below(4) }, (_, i) =>
      piece(`foe-${i}`, i === 3 ? 'settler' : 'warrior', 'ai-1', parseHexKey(land.splice(below(land.length), 1)[0]!)));
    return reveal(scene({
      width: size, height: size, wraps: rng() < 0.3, tiles, rivers,
      player: { atWarWith: ['ai-1'], techs: rng() < 0.5 ? ['military-logistics'] : [] },
      pieces: [piece('mine', MOVERS[below(MOVERS.length)]!, 'player', at(4, 4)), ...foes],
    }));
  }

  const isOccupied = (state: GameState, coord: HexCoord) =>
    Object.values(state.units).some(unit => hexKey(unit.position) === hexKey(coord));

  /** The tiles the range offers to walk to, each with the least movement for which it is offered. */
  function offers(state: GameState): Map<string, number> {
    const unit = state.units.mine!;
    const least = new Map<string, number>();
    for (let points = 0.5; points <= unit.movementPointsLeft; points += 0.5) {
      const range = getMovementRangeDetails(
        { ...state, units: { ...state.units, mine: { ...unit, movementPointsLeft: points } } }, 'mine');
      for (const coord of range.reachable) {
        const key = hexKey(coord);
        if (!least.has(key) && !isOccupied(state, coord)) least.set(key, points);
      }
    }
    return least;
  }

  function expectParity(state: GameState, label: string): number {
    const mine = state.units.mine!;
    let plainRouteStops = 0;
    for (const [key, points] of offers(state)) {
      const to = parseHexKey(key);
      const name = `${label}: ${mine.type} to ${key}`;
      const resolution = resolveUnitMoveIntent(state, 'mine', to, asPlayer);
      const moved = executeUnitMove(state, 'mine', to, asPlayer);
      if (!resolution.ok || !moved.ok) throw new Error(`${name}: refused, ${resolution.ok ? 'on execution' : resolution.reason}`);
      expect(hexKey(moved.to), name).toBe(key);
      // A neighbour is offered as a forced march whatever the step costs, so the range names no price for it.
      if (mapDistance(state.map, mine.position, to) > 1) expect(resolution.command.cost, name).toBe(points);

      const mover = { unit: mine, completedTechs: state.civilizations.player!.techState.completed };
      const plain = findPath(mine.position, to, state.map, 'land', mover)!;
      // A forced march replaces a plain route that costs too much (#1934).
      if (getPathMovementCost(plain, state.map, 'land', mover) > mine.movementPointsLeft) continue;
      const held = plain.slice(1, -1).some(coord => getZoneOfControlAt(state, mine, coord).limited);
      if (held) plainRouteStops++;
      else if (!plain.slice(1).some(coord => isOccupied(state, coord))) expect(resolution.command.path, name).toEqual(plain);
    }
    return plainRouteStops;
  }

  it('every tile the range offers beside one enemy on open ground is where the unit arrives', () => {
    for (const mover of ['cavalry', 'swordsman'] as const) {
      const state = reveal(scene({
        player: { atWarWith: ['ai-1'] },
        pieces: [piece('mine', mover, 'player', at(3, 3)), piece('foe', 'warrior', 'ai-1', at(2, 5))],
      }));
      expect(offers(state).has('4,4')).toBe(true);
      expect(expectParity(state, 'open ground')).toBeGreaterThan(0);
    }
  });

  it('holds on seeded boards, for the price the range promised, and leaves every open plain route as it is', () => {
    let plainRouteStops = 0;
    for (let seed = 1; seed <= BOARDS; seed++) plainRouteStops += expectParity(skirmish(seed), `seed ${seed}`);
    expect(plainRouteStops).toBeGreaterThan(20);
  });

  it('an enemy out of sight may stop or refuse a move, and never chooses its route', () => {
    let walkedIntoHidden = 0;
    let refusedByHidden = 0;
    for (let seed = 1; seed <= BOARDS; seed++) {
      const state = skirmish(seed);
      const hidden = state.units['foe-0']!;
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(hidden.position)] = 'fog';
      const asKnown = { ...state, units: { ...state.units } };
      delete asKnown.units[hidden.id];
      for (const tile of Object.values(state.map.tiles)) {
        const name = `seed ${seed} to ${hexKey(tile.coord)}`;
        const planned = resolveUnitMoveIntent(asKnown, 'mine', tile.coord, asPlayer);
        const actual = resolveUnitMoveIntent(state, 'mine', tile.coord, asPlayer);
        if (actual.ok) {
          expect(planned.ok && planned.command.path, name).toEqual(actual.command.path);
          if (actual.command.path.slice(1, -1).some(coord => getZoneOfControlAt(state, state.units.mine!, coord)
            .sourceUnitIds.includes(hidden.id))) walkedIntoHidden++;
        } else if (planned.ok) {
          expect(actual.reason, name).toBe('occupied');
          expect(planned.command.path, name).toContainEqual(hidden.position);
          refusedByHidden++;
        }
      }
    }
    expect(walkedIntoHidden).toBeGreaterThan(5);
    expect(refusedByHidden).toBeGreaterThan(5);
  });
});

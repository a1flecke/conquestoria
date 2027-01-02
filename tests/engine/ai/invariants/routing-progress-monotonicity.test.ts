/**
 * #2301: an actor on its way to a place it can reach never steps A, B, A. Boards are a wall with one gap plus scattered
 * mountains and water, where the way round leads away from the goal first.
 */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import type { HexCoord, TerrainType } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';
import { processPurposefulBarbarians } from '@/systems/barbarian-system';
import { isTerrainPassableForBeast } from '@/systems/beast-system';
import { routeNpcUnitFullTurn } from '@/domain/combat/npc-tactics-shared.queries';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
import { EventBus } from '@/kernel/event-bus';
import { planPurposefulMinorCivTurn } from '@/domain/minor-civs/minor-civ-tactics.commands';
import { createMicroBoard, type MicroBoardOptions } from '../../../helpers/micro-board';
import { addBoar, PROPERTY_SEED } from '../../../helpers/midgame-boards';
import { owned, ownedPirates } from '../../../helpers/owned-state';

const WIDTH = 12;
const HEIGHT = 9;
const WALL = 5;

interface Maze { gap: number; rubble: ReadonlyArray<readonly [number, number, boolean]>; start: number; goal: number }

const maze = fc.record({
  gap: fc.nat(HEIGHT - 1),
  rubble: fc.array(fc.tuple(fc.nat(WIDTH - 1), fc.nat(HEIGHT - 1), fc.boolean()), { maxLength: 14 }),
  start: fc.nat(999),
  goal: fc.nat(999),
});

function lay(spec: Maze) {
  const tiles: Record<string, { terrain: TerrainType }> = {};
  for (let r = 0; r < HEIGHT; r++) if (r !== spec.gap) tiles[hexKey({ q: WALL, r })] = { terrain: 'mountain' };
  for (const [q, r, wet] of spec.rubble) tiles[hexKey({ q, r })] = { terrain: wet ? 'ocean' : 'mountain' };
  const open = (coord: HexCoord) => coord.q >= 0 && coord.q < WIDTH && coord.r >= 0 && coord.r < HEIGHT
    && !tiles[hexKey(coord)];
  const land: HexCoord[] = [];
  for (let q = 0; q < WIDTH; q++) for (let r = 0; r < HEIGHT; r++) if (open({ q, r })) land.push({ q, r });
  return { tiles, open, land };
}

/** Walking steps over open land from every tile that can reach `goal`. */
function stepsTo(open: (coord: HexCoord) => boolean, goal: HexCoord): Map<string, number> {
  const steps = new Map([[hexKey(goal), 0]]);
  const queue = [goal];
  for (let head = 0; head < queue.length; head++) {
    const at = queue[head]!;
    for (const next of mapNeighbors({ width: WIDTH, height: HEIGHT, wrapsHorizontally: false }, at)) {
      if (!open(next) || steps.has(hexKey(next))) continue;
      steps.set(hexKey(next), steps.get(hexKey(at))! + 1);
      queue.push(next);
    }
  }
  return steps;
}

/**
 * A board with the actor's goal and a start from which the goal is reachable: between `least` and `most` steps away.
 */
function setUp(spec: Maze, least: number, most: number) {
  const { tiles, open, land } = lay(spec);
  const goal = land[spec.goal % land.length]!;
  const distances = stepsTo(open, goal);
  const starts = land.filter(coord => {
    const steps = distances.get(hexKey(coord)) ?? Infinity;
    return steps >= least && steps <= most;
  });
  fc.pre(starts.length > 0);
  const board = (options: MicroBoardOptions) =>
    createMicroBoard({ seed: 'routing', width: WIDTH, height: HEIGHT, turn: 40, tiles, ...options });
  return { tiles, goal, start: starts[spec.start % starts.length]!, board };
}

/** Move the actor `steps` times as its planner asks, and fail on the first return to where it just came from. */
function walkIt(state: WorkingState, unitId: string, arrived: (at: HexCoord) => boolean, next: () => HexCoord | undefined): void {
  const path = [hexKey(state.units[unitId]!.position)];
  for (let step = 0; step < 20 && !arrived(state.units[unitId]!.position); step++) {
    const to = next();
    if (!to) return;
    owned(state, 'units')[unitId]!.position = { ...to };
    state.turn += 1;
    path.push(hexKey(to));
    expect(path.at(-3), `walked ${path.join(' > ')}`).not.toBe(path.at(-1));
  }
}

const empty = { player: { units: [] }, 'ai-1': { units: [] } };

describe('routing progress (#2301)', () => {
  test.prop([maze], { seed: PROPERTY_SEED, numRuns: 24 })('a raider walking home to its camp', spec => {
    const { goal, start, board } = setUp(spec, 3, 6);
    const state = board({
      civs: empty, camps: [{ id: 'camp-1', at: goal }],
      units: [{ type: 'warrior', owner: 'barbarian', at: start, id: 'raider' }],
    });

    walkIt(state, 'raider', at => mapDistance(state.map, at, goal) <= 1, () => {
      const planned = processPurposefulBarbarians(state);
      state.opponentAI = planned.opponentAI;
      return planned.moveOrders.find(order => order.unitId === 'raider')?.toCoord;
    });
  });

  test.prop([maze], { seed: PROPERTY_SEED, numRuns: 20 })('a city-state unit walking home', spec => {
    const { goal, start, board } = setUp(spec, 5, 12);
    const state = board({ civs: empty, minorCivs: [{ definitionId: 'sparta', at: goal }] });
    const unitId = state.minorCivs['mc-sparta']!.units[0]!;
    owned(state, 'units')[unitId]!.position = { ...start };

    walkIt(state, unitId, at => mapDistance(state.map, at, goal) <= 3, () => {
      const planned = planPurposefulMinorCivTurn(state, 'mc-sparta');
      return planned.moveOrders.find(order => order.unitId === unitId)?.to;
    });
  });

  // The router the beasts and pirates share, unleashed: inside a real leash the walk is too short to need a way round.
  test.prop([maze], { seed: PROPERTY_SEED, numRuns: 40 })('a beast walking back to its lair', spec => {
    const { goal, start, board } = setUp(spec, 4, 12);
    const state = board({ civs: empty });
    addBoar(state, goal);
    owned(state, 'units').boar!.position = { ...start };

    walkIt(state, 'boar', at => hexKey(at) === hexKey(goal), () => routeNpcUnitFullTurn(
      state.map, state.units.boar!, goal,
      { canEnter: coord => isTerrainPassableForBeast('beast_boar', state.map.tiles[hexKey(coord)]!.terrain) },
    )?.destination);
  });

  // #2311: a fleet closing on a ship that lies still, through the same mazes with land for walls.
  test.prop([maze], { seed: PROPERTY_SEED, numRuns: 20 })('a pirate frigate closing on a becalmed transport', spec => {
    const { tiles, goal, start, board } = setUp(spec, 4, 10);
    const sea: Record<string, { terrain: TerrainType }> = {};
    for (let q = 0; q < WIDTH; q++) {
      for (let r = 0; r < HEIGHT; r++) sea[hexKey({ q, r })] = { terrain: tiles[hexKey({ q, r })] ? 'plains' : 'coast' };
    }
    const state = board({
      tiles: sea, civs: empty,
      units: [
        { type: 'pirate_frigate', owner: 'pirate-1', at: start, id: 'flag' },
        { type: 'transport', owner: 'player', at: goal, id: 'prize' },
      ],
    });
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'pirate-1', spawnedRound: state.turn, behavior: 'raiding', maritimeStage: 3, notoriety: 2,
      shipIds: ['flag'], tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: 'flag', relocation: { planned: null, lastRelocatedRound: null } },
      transitionGuards: { emittedEventKeys: [] },
    };

    let now = state;
    const path = [hexKey(start)];
    for (let step = 0; step < 8 && now.units.prize && mapDistance(now.map, now.units.flag!.position, goal) > 1; step++) {
      now = { ...processPiratesForCompletedRound(now, new EventBus(), { combatPort: fallbackCombatCommandPort }).state, turn: now.turn + 1 } as typeof now;
      const at = hexKey(now.units.flag!.position);
      if (at === path.at(-1)) break;
      path.push(at);
      expect(path.at(-3), `sailed ${path.join(' > ')}`).not.toBe(path.at(-1));
    }
    expect(path.length, 'the fleet set out').toBeGreaterThan(1);
  });
});

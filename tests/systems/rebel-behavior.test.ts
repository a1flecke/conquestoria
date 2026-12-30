import { describe, expect, it, vi } from 'vitest';
import type { GameState, HexCoord } from '@/core/types';
import { routeFactionTransition, routeRebelPillage } from '@/application/notification-routes/empire-routes';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { REVOLT_REBEL_RADIUS } from '@/domain/governance/faction-unrest-model.queries';
import { processRebelTurn as rawProcessRebelTurn } from '@/domain/governance/rebel-behavior.commands';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processRebelTurn = (
  state: Parameters<typeof rawProcessRebelTurn>[0],
  bus: Parameters<typeof rawProcessRebelTurn>[1],
  movementPort?: Parameters<typeof rawProcessRebelTurn>[2],
  combatPort = fallbackCombatCommandPort,
) => rawProcessRebelTurn(state, bus, movementPort, combatPort);
import { createMicroBoard, type MicroBoardOptions } from '../helpers/micro-board';
import { assertGameStateInvariants } from '../helpers/game-state-invariants';

const CITY = { q: 5, r: 5 };

function revolt(
  units: NonNullable<MicroBoardOptions['units']>,
  options: Partial<MicroBoardOptions> = {},
): GameState {
  return createMicroBoard({
    seed: 'rebels', width: 14, height: 12, turn: 40,
    civs: { player: { units: [], cities: [CITY] }, 'ai-1': { units: [] } },
    units,
    ...options,
  });
}

const band = (at: HexCoord = { q: 6, r: 5 }, id = 'rebel') => ({ id, type: 'swordsman' as const, owner: 'rebels', at });

function hurt(state: GameState, id: string, health: number): GameState {
  return { ...state, units: { ...state.units, [id]: { ...state.units[id]!, health } } };
}

function play(state: GameState, rounds: number): GameState {
  let next = state;
  for (let round = 0; round < rounds; round++) next = { ...processRebelTurn(next, new EventBus()), turn: next.turn + 1 };
  return next;
}

describe('rebel bands (#2312)', () => {
  it('breaks up when it is crushed with a soldier on top of it, and says so', () => {
    const state = hurt(revolt([band(), { id: 'guard', type: 'swordsman', owner: 'player', at: { q: 7, r: 5 } }]), 'rebel', 10);
    const bus = new EventBus();
    const dispersed = vi.fn();
    bus.on('faction:rebels-dispersed', dispersed);

    const after = processRebelTurn(state, bus);

    expect(after.units.rebel).toBeUndefined();
    expect(dispersed).toHaveBeenCalledWith({ cityId: Object.keys(state.cities)[0], owner: 'player', coord: { q: 6, r: 5 } });
  });

  it('spares civilians on Explorer and not on Standard', () => {
    const units = [band(), { id: 'worker', type: 'worker' as const, owner: 'player', at: { q: 7, r: 5 } }];

    const gentle = processRebelTurn(revolt(units, { challenge: 'explorer' }), new EventBus());
    const standard = processRebelTurn(revolt(units), new EventBus());

    expect(gentle.units.worker?.health).toBe(100);
    expect(standard.units.worker?.health ?? 0).toBeLessThan(100);
  });

  it('burns one improvement per city a round on Explorer', () => {
    const tiles = {
      '6,5': { improvement: 'farm' as const, owner: 'player' },
      '4,5': { improvement: 'mine' as const, owner: 'player' },
    };
    const units = [band(), band({ q: 4, r: 5 }, 'other')];
    const burned = (state: GameState) => ['6,5', '4,5'].filter(key => state.map.tiles[key]!.improvement === 'none').length;

    expect(burned(processRebelTurn(revolt(units, { tiles, challenge: 'explorer' }), new EventBus()))).toBe(1);
    expect(burned(processRebelTurn(revolt(units, { tiles }), new EventBus()))).toBe(2);
  });

  it('never goes beyond the ground its revolt is judged on, however far the prey runs', () => {
    let state = revolt([band(), { id: 'bait', type: 'scout', owner: 'player', at: { q: 11, r: 5 } }]);
    const city = Object.values(state.cities)[0]!;
    for (let round = 0; round < 6; round++) {
      state = play(state, 1);
      expect(mapDistance(state.map, state.units.rebel!.position, city.position)).toBeLessThanOrEqual(REVOLT_REBEL_RADIUS);
      expect(hexKey(state.units.rebel!.position)).not.toBe(hexKey(city.position));
    }
  });

  it('leaves the board once its city has seceded: its cause is won', () => {
    const state = revolt([band()]);
    const city = Object.values(state.cities)[0]!;
    const seceded: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: {
          ...state.civilizations.player!,
          breakaway: { originOwnerId: 'ai-1', originCityId: city.id, startedTurn: 39, establishesOnTurn: 60, status: 'secession' },
        },
      },
    };

    expect(processRebelTurn(seceded, new EventBus()).units.rebel).toBeUndefined();
  });

  it('plays the same from a saved game, and every round leaves a sound state', () => {
    const tiles = { '6,6': { improvement: 'farm' as const, owner: 'player' } };
    const start = revolt([
      band(), band({ q: 8, r: 6 }, 'other'),
      { id: 'guard', type: 'warrior', owner: 'player', at: { q: 4, r: 6 } },
    ], { tiles });
    let live = start;
    let reloaded = structuredClone(start);
    for (let round = 0; round < 5; round++) {
      live = processTurn(live, new EventBus());
      reloaded = processTurn(JSON.parse(JSON.stringify(reloaded)) as GameState, new EventBus());
      assertGameStateInvariants(live);
    }

    expect(JSON.parse(JSON.stringify(reloaded.units))).toEqual(JSON.parse(JSON.stringify(live.units)));
    expect(JSON.parse(JSON.stringify(reloaded.map.tiles))).toEqual(JSON.parse(JSON.stringify(live.map.tiles)));
  });

  it('ignores dead rebel units instead of reviving them through rest healing', () => {
    const start = revolt([band({ q: 8, r: 6 }, 'dead-rebel')]);
    const withDeadRebel: GameState = {
      ...start,
      units: {
        ...start.units,
        'dead-rebel': { ...start.units['dead-rebel']!, health: 0 },
      },
    };
    const next = processRebelTurn(withDeadRebel, new EventBus());
    expect(next.units['dead-rebel']?.health).toBe(0);
  });
});

describe('who hears about rebels (#2312)', () => {
  const state = revolt([band()], { tiles: { '6,5': { improvement: 'farm', owner: 'player' }, '9,9': {} } });
  const pillage = (coord: HexCoord, pillagerOwnerId = 'rebels') =>
    ({ coord, improvement: 'farm' as const, roadPillaged: false, pillagerOwnerId });

  it('tells only the owner of the land what was burned', () => {
    const sink = vi.fn();

    routeRebelPillage(state, pillage({ q: 6, r: 5 }), sink);

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0]?.slice(0, 2)).toEqual(['player', 'Rebels wrecked a farm on your land.']);
  });

  it('says nothing for unclaimed land or for another pillager', () => {
    const sink = vi.fn();

    routeRebelPillage(state, pillage({ q: 9, r: 9 }), sink);
    routeRebelPillage(state, pillage({ q: 6, r: 5 }, 'barbarian'), sink);

    expect(sink).not.toHaveBeenCalled();
  });

  it('tells the city owner that a band broke up', () => {
    const sink = vi.fn();
    const cityId = Object.keys(state.cities)[0]!;

    routeFactionTransition(state, { type: 'faction:rebels-dispersed', cityId, owner: 'player', coord: { q: 6, r: 5 } }, sink);

    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0]?.[0]).toBe('player');
  });
});

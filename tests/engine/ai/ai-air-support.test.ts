import { describe, expect, it } from 'vitest';
import type { City, GameState, HexCoord } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { baseForward, lookAhead, strikeWings } from '@/engine/ai/ai-air-support';
import type { BattleContext } from '@/engine/ai/ai-assault';
import { beginCoordinatedTurn, type TurnUnderway } from '@/engine/ai/ai-coordinated-turn';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { fixtureValue } from '../../helpers/fixture-value';
import { owned, ownedFirst } from '../../helpers/owned-state';
import { assertAirBaseIntegrity } from '../../helpers/save-state-invariants';
import { at, piece, scene, surveyed, type Piece, type SceneOptions } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const HOME = at(1, 5);
const FRONT = at(8, 5);
const mine = (id: string, type: Piece['type'], coord: HexCoord) => piece(id, type, ME, coord);

/** Two own cities with airfields, seven tiles apart. An aircraft among `pieces` is based in the city it stands in. */
function board(pieces: Piece[], options: Partial<SceneOptions> = {}): WorkingState {
  const state = scene({ width: 18, height: 11, player: { atWarWith: [ME] }, ai: { cities: [HOME, FRONT] }, ...options, pieces });
  for (const { id, type, at: coord } of pieces) {
    if (!UNIT_DEFINITIONS[type].airOperation) continue;
    const city: City | undefined = Object.values(state.cities).find(({ position }) => hexKey(position) === hexKey(coord));
    if (city) owned(state.units, id).airBase = { kind: 'city', cityId: city.id };
  }
  for (const id of Object.keys(state.cities)) ownedFirst(state.cities, city => city.id === id).buildings.push('airfield');
  return state;
}

const contextFor = (state: GameState): BattleContext => {
  const routing = createOperationalRouting();
  return { state, actorId: ME, routing, threats: createThreatMap(state, ME, routing) };
};
const begin = (state: GameState): TurnUnderway => beginCoordinatedTurn(state, ME, new EventBus(), createOperationalRouting());
const orders = (turn: TurnUnderway): string[] => turn.steps.map(({ action }) => `${action.unitId} ${action.kind}`);
const where = (turn: TurnUnderway, id: string): HexCoord => fixtureValue(turn.state.units[id]).position;

describe('looking from the air before anybody decides (#2308)', () => {
  const near = at(4, 5);
  const far = at(1, 1);
  const scouted = (fog: HexCoord[], { targets = [near, far], held = [] as string[] } = {}): TurnUnderway => {
    const state = surveyed(surveyed(board([mine('scout', 'recon_aircraft', HOME)]), ME), ME, fog.map(hexKey));
    const turn = begin(state);
    lookAhead(turn, ME, new Set(held), { targets, waters: [] });
    return turn;
  };

  it('flies over the nearest target it cannot see, and shows what is there', () => {
    const turn = scouted([near, far]);
    expect(turn.steps.map(({ action }) => action)).toEqual([{ kind: 'air-recon', unitId: 'scout', target: near }]);
    expect(getVisibility(fixtureValue(turn.state.civilizations[ME]).visibility, near)).toBe('visible');
    expect(turn.unitIds.has('scout')).toBe(true);
  });

  it('passes over a target already in view, and stays home when all are', () => {
    expect(scouted([far]).steps.map(({ action }) => action)).toEqual([{ kind: 'air-recon', unitId: 'scout', target: far }]);
    expect(orders(scouted([]))).toEqual([]);
  });

  it('does not fly an aircraft that is held back, or to a place out of its range', () => {
    expect(orders(scouted([near], { held: ['scout'] }))).toEqual([]);
    expect(orders(scouted([at(16, 5)], { targets: [at(16, 5)] }))).toEqual([]);
  });

  it('patrols a convoy once', () => {
    const waters = [at(4, 5)];
    const turn = begin(board([mine('one', 'maritime_patrol_aircraft', HOME), mine('two', 'maritime_patrol_aircraft', HOME)]));
    lookAhead(turn, ME, new Set(), { targets: [], waters });
    expect(orders(turn)).toEqual(['one patrol']);
    expect(turn.state.patrolReveals).toHaveLength(1);
  });
});

describe('the aircraft that may open an attack (#2308)', () => {
  it('are those that strike, are free, and need not guard against a bomber in view', () => {
    const own = [mine('bomber', 'bomber', FRONT), mine('spent', 'bomber', FRONT), mine('held', 'bomber', FRONT),
      mine('fighter', 'jet_fighter', FRONT), mine('scout', 'recon_aircraft', FRONT)];
    const wings = (pieces: Piece[], options: Partial<SceneOptions> = {}): string[] => {
      const state = board(pieces, options);
      owned(state.units, 'spent').hasActed = true;
      return strikeWings(surveyed(state, ME), ME, new Set(['held'])).map(({ id }) => id);
    };
    expect(wings(own)).toEqual(['bomber', 'fighter']);
    const raiders = { player: { cities: [at(12, 5)], atWarWith: [ME] } };
    expect(wings([...own, piece('raid', 'bomber', 'player', at(12, 5))], raiders)).toEqual(['bomber']);
  });
});

describe('basing the wings within reach of the fight (#2308)', () => {
  const based = (state: GameState, goals: HexCoord[], held: string[] = []): TurnUnderway => {
    const turn = begin(state);
    baseForward(contextFor, turn, ME, new Set(held), goals);
    assertAirBaseIntegrity(turn.state);
    return turn;
  };

  it('moves a wing to the base from where it can strike', () => {
    const state = board([mine('wing', 'bomber', HOME)]);
    expect(orders(based(state, [at(12, 5)]))).toEqual(['wing air-rebase']);
    expect(where(based(state, [at(12, 5)]), 'wing')).toEqual(FRONT);
  });

  it('leaves it where it is when it reaches the goal, no base would, it is held back, or there is no goal', () => {
    const state = board([mine('wing', 'bomber', HOME)]);
    expect(orders(based(state, [at(6, 5)]))).toEqual([]);
    expect(orders(based(state, [at(17, 5)]))).toEqual([]);
    expect(orders(based(state, [at(12, 5)], ['wing']))).toEqual([]);
    expect(orders(based(state, []))).toEqual([]);
  });

  it('sails a carrier to where its aircraft reach the goal, and stops there', () => {
    const goal = at(16, 0);
    const water = Object.fromEntries(Array.from({ length: 18 }, (_, q) => [`${q},0`, { terrain: 'coast' as const }]));
    const start = board([mine('deck', 'carrier', at(1, 0)), mine('jet', 'naval_strike_aircraft', at(1, 0))], { tiles: water });
    owned(start.units, 'jet').airBase = { kind: 'carrier', unitId: 'deck' };
    let state: GameState = surveyed(start, ME);
    const range = fixtureValue(UNIT_DEFINITIONS.naval_strike_aircraft.airOperation).operationalRange;
    const first = based(state, [goal]);
    expect(orders(first)).toEqual(['deck move']);
    expect(where(first, 'jet')).toEqual(where(first, 'deck'));
    for (let round = 0; round < 6; round += 1) {
      const { state: now } = based(state, [goal]);
      state = { ...now, units: Object.fromEntries(Object.entries(now.units).map(([id, unit]) =>
        [id, { ...unit, hasActed: false, movementPointsLeft: UNIT_DEFINITIONS[unit.type].movementPoints }])) };
    }
    expect(mapDistance(state.map, fixtureValue(state.units['deck']).position, goal)).toBeLessThanOrEqual(range);
    expect(orders(based(state, [goal]))).toEqual([]);
  });
});

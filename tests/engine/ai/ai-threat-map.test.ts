import { describe, expect, it, vi } from 'vitest';
import type { GameState, HexCoord } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import * as forecasts from '@/systems/battle-forecast';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const WAR = { atWarWith: [ME] };

/** The whole board in sight, except `fog`. */
function board(pieces: Piece[], options: Parameters<typeof scene>[0] = {}, fog: string[] = []): WorkingState {
  const state = scene({ player: { ...WAR, cities: [at(0, 0)] }, ai: { cities: [at(9, 9)] }, pieces, ...options });
  const civ = fixtureValue(state.civilizations[ME]);
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, fog.includes(key) ? 'fog' as const : 'visible' as const]));
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return state;
}
const field = (state: GameState) => createThreatMap(state, ME, createOperationalRouting()).at(state);
const mine = (state: GameState) => fixtureValue(state.units['mine']);
const danger = (state: GameState, hex: HexCoord) => field(state).danger(hex, mine(state));

describe('threat map (#2307)', () => {
  it('counts an enemy as far as it can walk and strike, and no farther', () => {
    const state = board([piece('mine', 'warrior', ME, at(9, 5)), piece('foe', 'swordsman', 'player', at(3, 5))]);
    // Two tiles of movement and one of reach.
    expect(danger(state, at(6, 5)).damage).toBeGreaterThan(0);
    expect(danger(state, at(7, 5))).toEqual({ damage: 0, killRisk: 0 });
  });

  it('walks over the ground: water keeps the enemy out', () => {
    const water = Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`4,${r}`, { terrain: 'coast' as const }]));
    const pieces = [piece('mine', 'warrior', ME, at(9, 5)), piece('foe', 'swordsman', 'player', at(3, 5))];
    expect(danger(board(pieces), at(5, 5)).damage).toBeGreaterThan(0);
    expect(danger(board(pieces, { tiles: water }), at(5, 5)).damage).toBe(0);
  });

  it('adds up attackers: three can kill what one cannot', () => {
    const foes = [at(4, 5), at(4, 4), at(4, 6)].map((coord, index) => piece(`foe${index}`, 'swordsman', 'player', coord));
    const alone = board([piece('mine', 'warrior', ME, at(5, 5)), ...foes.slice(0, 1)]);
    const crowd = board([piece('mine', 'warrior', ME, at(5, 5)), ...foes]);
    expect(danger(crowd, at(5, 5)).killRisk).toBeGreaterThan(danger(alone, at(5, 5)).killRisk);
    expect(danger(crowd, at(5, 5)).damage).toBeLessThanOrEqual(100);
  });

  it('lets only as many strike as there is room for on a causeway', () => {
    const causeway = Object.fromEntries(Array.from({ length: 10 }, (_, r) => r).filter(r => r !== 5)
      .flatMap(r => [5, 6].map(q => [`${q},${r}`, { terrain: 'coast' as const }])));
    const foes = [piece('foe', 'swordsman', 'player', at(4, 5)), piece('foe2', 'swordsman', 'player', at(4, 4))];
    const open = danger(board([piece('mine', 'rifleman', ME, at(6, 5)), ...foes]), at(6, 5));
    const held = danger(board([piece('mine', 'rifleman', ME, at(6, 5)), ...foes], { tiles: causeway }), at(6, 5));
    expect(held.damage).toBeGreaterThan(0);
    expect(held.damage).toBeLessThan(open.damage);
  });

  it('ignores what this civilization cannot see, and units at peace', () => {
    const pieces = [piece('mine', 'warrior', ME, at(5, 5)), piece('foe', 'swordsman', 'player', at(4, 5))];
    const hidden = board(pieces, {}, ['4,5']);
    expect(danger(hidden, at(5, 5)).damage).toBe(0);
    const peace = board(pieces, { player: { cities: [at(0, 0)] } });
    expect(danger(peace, at(5, 5)).damage).toBe(0);
  });

  it('finds a harmless scout no reason to call a tile unsafe', () => {
    const scout = board([piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'scout', 'player', at(4, 5))]);
    const tank = board([piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'tank', 'player', at(4, 5))]);
    expect(field(scout).isSafeScreeningHex(at(5, 5), mine(scout))).toBe(true);
    expect(field(tank).isSafeScreeningHex(at(5, 5), mine(tank))).toBe(false);
  });

  it('reads a scratch state for losses and health without forecasting the unchanged again', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)),
      piece('foe', 'swordsman', 'player', at(4, 5)), piece('foe2', 'swordsman', 'player', at(4, 4)),
    ]);
    const map = createThreatMap(state, ME, createOperationalRouting());
    const before = map.at(state).danger(at(5, 5), mine(state));
    const forecast = vi.spyOn(forecasts, 'forecastCombat');
    try {
      const { foe: _dead, ...left } = state.units;
      const after = map.at({ ...state, units: left }).danger(at(5, 5), mine(state));
      expect(after.damage).toBeLessThan(before.damage);
      expect(after.damage).toBeGreaterThan(0);
      expect(forecast).not.toHaveBeenCalled();
    } finally {
      forecast.mockRestore();
    }
  });

  it('counts own combat units near a tile, not workers and not the unit itself', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)), piece('friend', 'archer', ME, at(6, 5)),
      piece('worker', 'worker', ME, at(5, 6)), piece('far', 'archer', ME, at(9, 5)),
    ]);
    expect(field(state).supporters(at(5, 5), mine(state))).toBe(1);
  });
});

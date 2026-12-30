import { describe, expect, it, vi } from 'vitest';
import type { GameState, HexCoord } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import * as forecasts from '@/domain/combat/battle-forecast.queries';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, embarked, piece, scene, type Piece } from './puzzles/puzzle-harness';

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

  it('expects a blow from an enemy already in range, and discounts one that must come over (#2308)', () => {
    const next = (coord: HexCoord) => danger(board([piece('mine', 'warrior', ME, at(9, 5)), piece('foe', 'swordsman', 'player', coord)]), at(5, 5));
    const beside = next(at(4, 5));
    const near = next(at(3, 5));
    expect(near.damage).toBeCloseTo(0.7 * beside.damage);
    expect(near.killRisk).toBeLessThanOrEqual(beside.killRisk);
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

  it('answers for a fight that has not happened yet, and leaves the map as it was (#2308)', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)),
      piece('foe', 'swordsman', 'player', at(4, 5)), piece('foe2', 'swordsman', 'player', at(4, 4)),
    ]);
    const map = createThreatMap(state, ME, createOperationalRouting());
    const facing = (threats: typeof map, board: GameState = state) => threats.at(board).danger(at(5, 5), mine(state));
    const both = facing(map);
    const { foe: _dead, ...left } = state.units;
    const one = facing(map, { ...state, units: left });
    expect(facing(map.after(new Map([['foe', 0]])))).toEqual(one);
    const hurt = facing(map.after(new Map([['foe', 20]])));
    expect(hurt.damage).toBeGreaterThan(one.damage);
    expect(hurt.damage).toBeLessThan(both.damage);
    expect(facing(map)).toEqual(both);
  });

  it('counts own combat units near a tile, not workers and not the unit itself', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)), piece('friend', 'archer', ME, at(6, 5)),
      piece('worker', 'worker', ME, at(5, 6)), piece('far', 'archer', ME, at(9, 5)),
    ]);
    expect(field(state).supporters(at(5, 5), mine(state))).toBe(1);
  });

  it('counts an enemy the civilization only remembers, where and as it recalls it (#2308)', () => {
    const state = board([piece('mine', 'warrior', ME, at(5, 5)), piece('foe', 'swordsman', 'player', at(0, 9))], {}, ['0,9']);
    const recalled = { ...fixtureValue(state.units['foe']), position: at(4, 5) };
    const known = createThreatMap(state, ME, createOperationalRouting(), [recalled]).at(state);
    expect(danger(state, at(5, 5)).damage).toBe(0);
    expect(known.danger(at(5, 5), mine(state)).damage).toBeGreaterThan(0);
  });

  it('names the enemies that could come up to a tile next turn with a move left to use there (#2308)', () => {
    const arriving = (foe: Piece) => field(board([piece('mine', 'warrior', ME, at(9, 5)), foe])).arrivals(at(5, 5)).map(({ id }) => id);
    expect(arriving(piece('foe', 'swordsman', 'player', at(4, 5)))).toEqual(['foe']);
    expect(arriving(piece('foe', 'swordsman', 'player', at(3, 5)))).toEqual(['foe']);
    // Two steps leave a swordsman nothing to act with; a rider still has a move.
    expect(arriving(piece('foe', 'swordsman', 'player', at(2, 5)))).toEqual([]);
    expect(arriving(piece('foe', 'horseman', 'player', at(2, 5)))).toEqual(['foe']);
    const woods = Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`4,${r}`, { terrain: 'forest' as const }]));
    const wooded = board([piece('mine', 'warrior', ME, at(9, 5)), piece('foe', 'swordsman', 'player', at(3, 5))], { tiles: woods });
    expect(field(wooded).arrivals(at(5, 5))).toEqual([]);
  });

  it('does not expect one that a fight has killed to come (#2308)', () => {
    const state = board([piece('mine', 'warrior', ME, at(9, 5)), piece('foe', 'swordsman', 'player', at(3, 5))]);
    const map = createThreatMap(state, ME, createOperationalRouting());
    expect(map.at(state).arrivals(at(5, 5))).toHaveLength(1);
    expect(map.after(new Map([['foe', 0]])).at(state).arrivals(at(5, 5))).toEqual([]);
  });

  it('names the unit that would take a blow in another\'s place (#2308)', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)), piece('hurt', 'warrior', ME, at(6, 5), 20), piece('strong', 'swordsman', ME, at(6, 5)),
    ]);
    expect(field(state).shield(at(6, 5), mine(state))?.id).toBe('strong');
    expect(field(state).shield(at(5, 5), mine(state))).toBeUndefined();
  });

  it('ignores dead enemies and dead friendly supporters', () => {
    const state = board([
      piece('mine', 'warrior', ME, at(5, 5)),
      piece('dead-foe', 'swordsman', 'player', at(4, 5), 0),
      piece('dead-friend', 'archer', ME, at(6, 5), 0),
    ]);
    expect(danger(state, at(5, 5)).damage).toBe(0);
    expect(field(state).supporters(at(5, 5), mine(state))).toBe(0);
  });

  it('#2573: forecasts amphibious landing danger from a visible hostile transport using fog-safe capacity estimates', () => {
    const sea = Object.fromEntries(
      Array.from({ length: 10 }, (_, r) => [0, 1, 2, 3].map(q => [`${q},${r}`, { terrain: 'coast' as const }])).flat(),
    );
    const emptyTransport = board(
      [piece('mine', 'warrior', ME, at(4, 5)), piece('boat', 'transport', 'player', at(1, 5))],
      { tiles: sea },
    );
    const loadedTransport = board(
      [piece('mine', 'warrior', ME, at(4, 5)), piece('boat', 'transport', 'player', at(1, 5)), piece('rider', 'tank', 'player', at(5, 5))],
      { tiles: sea },
    );
    embarked(loadedTransport, 'boat', ['rider']);

    // Coastal tile (4,5) is within sailing + landing reach from (1,5).
    const emptyDanger = danger(emptyTransport, at(4, 5));
    const loadedDanger = danger(loadedTransport, at(4, 5));
    expect(emptyDanger.damage).toBeGreaterThan(0);
    expect(loadedDanger).toEqual(emptyDanger);
    expect(field(emptyTransport).arrivals(at(4, 5)).length).toBeGreaterThan(0);
    // One tile inland (5,5) is reachable next turn after disembarking on the coast.
    expect(danger(emptyTransport, at(5, 5)).damage).toBeGreaterThan(0);
    // Deep inland (8,5) is beyond landing reach.
    expect(danger(emptyTransport, at(8, 5))).toEqual({ damage: 0, killRisk: 0 });
    // Sinking the transport clears its landing threat.
    const map = createThreatMap(emptyTransport, ME, createOperationalRouting());
    expect(map.after(new Map([['boat', 0]])).at(emptyTransport).arrivals(at(4, 5))).toEqual([]);
  });

  it('#2573: remembers a hostile transport that slipped into fog when forecasting landing danger', () => {
    const sea = Object.fromEntries(
      Array.from({ length: 10 }, (_, r) => [0, 1, 2, 3].map(q => [`${q},${r}`, { terrain: 'coast' as const }])).flat(),
    );
    const state = board(
      [piece('mine', 'warrior', ME, at(4, 5)), piece('boat', 'transport', 'player', at(1, 5))],
      { tiles: sea },
      ['1,5'],
    );
    const recalledBoat = { ...fixtureValue(state.units['boat']), position: at(1, 5) };
    expect(danger(state, at(4, 5)).damage).toBe(0);
    const known = createThreatMap(state, ME, createOperationalRouting(), [recalledBoat]).at(state);
    expect(known.danger(at(4, 5), mine(state)).damage).toBeGreaterThan(0);
    expect(known.arrivals(at(4, 5)).length).toBeGreaterThan(0);
  });
});

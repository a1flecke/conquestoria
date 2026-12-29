import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, TerrainType, Unit, UnitType } from '@/core/types';
import {
  assaultDelay, groundFor, marchAssault, outlasts, planAssault, type Assault, type AssaultTarget, type BattleContext,
} from '@/engine/ai/ai-assault';
import { beginCoordinatedTurn } from '@/engine/ai/ai-coordinated-turn';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { PTE } from '@/engine/ai/ai-value-model';
import { EventBus } from '@/kernel/event-bus';
import { mapDistance } from '@/kernel/hex-utils';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece, type SceneOptions } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const CITY: AssaultTarget = { id: 'west', position: at(2, 5) };

/** A board in full view but for the tiles in `fog`, 14 tiles wide, with nothing on it but the pieces. */
function board(pieces: Piece[], options: Partial<SceneOptions> = {}, fog: string[] = []): GameState {
  const state = scene({ width: 14, height: 11, player: { atWarWith: [ME] }, ...options, pieces });
  const civ = fixtureValue(state.civilizations[ME]);
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, fog.includes(key) ? 'fog' as const : 'visible' as const]));
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return state;
}
const terrain = (kind: TerrainType, ...hexes: HexCoord[]) => Object.fromEntries(hexes.map(({ q, r }) => [`${q},${r}`, { terrain: kind }]));
const column = (q: number, except: number[] = []) => Array.from({ length: 11 }, (_, r) => r).filter(r => !except.includes(r)).map(r => at(q, r));
const mine = (id: string, type: UnitType, q: number, r: number) => piece(id, type, ME, at(q, r));
const theirs = (id: string, type: UnitType, q: number, r: number) => piece(id, type, 'player', at(q, r));

const unitsOf = (state: GameState, owner: string): Unit[] => Object.values(state.units).filter(unit => unit.owner === owner);
const contextOf = (state: GameState, routing = createOperationalRouting()): BattleContext =>
  ({ state, actorId: ME, routing, threats: createThreatMap(state, ME, routing) });
function plan(state: GameState, targets: AssaultTarget[] = [CITY]): Assault | null {
  const context = contextOf(state);
  const force = unitsOf(state, ME);
  const foes = unitsOf(state, 'player');
  return planAssault(context, groundFor(context, fixtureValue(force[0]), foes), force, targets, foes);
}
const planned = (state: GameState, targets?: AssaultTarget[]): Assault => fixtureValue(plan(state, targets) ?? undefined);
function march(state: GameState, assault: Assault): GameState {
  const routing = createOperationalRouting();
  const turn = beginCoordinatedTurn(state, ME, new EventBus(), routing);
  marchAssault(current => contextOf(current, routing), turn, assault);
  return turn.state;
}
const toCity = (state: GameState, id: string): number => mapDistance(state.map, fixtureValue(state.units[id]).position, CITY.position);

describe('where a force goes (#2308)', () => {
  it('takes the city it can be at soonest, not the one nearest on the map', () => {
    const near = { id: 'near', position: at(5, 5) };
    const far = { id: 'far', position: at(12, 5) };
    const force = [mine('a', 'swordsman', 8, 5), mine('b', 'swordsman', 8, 6)];
    expect(planned(board(force), [far, near]).target.id).toBe('near');
    // A strait with one crossing far to the north: the near city is now the longer march.
    expect(planned(board(force, { tiles: terrain('coast', ...column(7, [0])) }), [far, near]).target.id).toBe('far');
  });

  it('is made up of those who can walk there, nearest first, and is no force without them', () => {
    const split = { tiles: terrain('coast', ...column(7)) };
    const assault = planned(board([mine('far', 'swordsman', 6, 5), mine('near', 'swordsman', 4, 5), mine('cut', 'swordsman', 9, 5)], split));
    expect(assault.members.map(member => member.unit.id)).toEqual(['near', 'far']);
    expect(plan(board([mine('cut', 'swordsman', 9, 5)], split))).toBeNull();
    expect(plan(board([mine('a', 'swordsman', 4, 5)]), [])).toBeNull();
  });
});

describe('when a force goes in (#2308)', () => {
  // Each of them a turn from the city.
  const force = [mine('a', 'swordsman', 5, 5), mine('b', 'swordsman', 5, 4), mine('c', 'swordsman', 4, 6)];

  it('closes in on what it would outlast, and gathers outside of what it would not', () => {
    const weak = planned(board([...force, theirs('guard', 'warrior', 2, 5)]));
    expect(weak).toMatchObject({ committed: true, pace: 0 });
    const strong = planned(board([...force, theirs('g1', 'musketeer', 2, 5), theirs('g2', 'musketeer', 2, 4), theirs('g3', 'musketeer', 1, 5)]));
    expect(strong).toMatchObject({ committed: false, pace: 1 });
  });

  it('counts only the enemies that can come to the city', () => {
    const away = planned(board([...force, theirs('g1', 'musketeer', 12, 1), theirs('g2', 'musketeer', 12, 2), theirs('g3', 'musketeer', 12, 3)]));
    expect(away.committed).toBe(true);
  });

  it('wants a clear margin, a larger one on Explorer, and a fight that ends', () => {
    const state = (challenge: 'explorer' | 'standard' | 'veteran') => contextOf(board([mine('a', 'swordsman', 5, 5)], { challenge }));
    const even = { killTurns: 2, deathTurns: 2 };
    const better = { killTurns: 2, deathTurns: 3 };
    expect(outlasts(state('standard'), even)).toBe(false);
    expect(outlasts(state('standard'), better)).toBe(true);
    expect(outlasts(state('explorer'), better)).toBe(false);
    expect(outlasts(state('veteran'), better)).toBe(true);
    expect(outlasts(state('standard'), { killTurns: 9, deathTurns: 90 })).toBe(false);
  });
});

describe('an enemy in the way (#2308, #2210)', () => {
  // One ford across the water at 6,5, with an enemy in it, and another far to the south.
  const lane = { tiles: terrain('coast', ...column(6, [5, 10])) };
  const force = [mine('a', 'swordsman', 9, 5), mine('b', 'swordsman', 10, 5), mine('c', 'swordsman', 11, 5)];

  it('is worth the turns it costs those behind it', () => {
    const { openings } = planned(board([...force, theirs('cork', 'warrior', 6, 5)], lane));
    expect([...openings.keys()]).toEqual(['6,5']);
    // Two of the three can use the ford in the next turn, and the way round costs each of them three turns.
    expect(openings.get('6,5')).toBe(2 * 3 * PTE.advance);
  });

  it('is worth little on open ground, and nothing off the way or in the city itself', () => {
    const openingAt = (pieces: Piece[], options?: Partial<SceneOptions>) => planned(board([...force, ...pieces], options)).openings;
    expect(openingAt([theirs('cork', 'warrior', 6, 5)]).get('6,5') ?? 0).toBeLessThan(2 * 3 * PTE.advance / 2);
    expect(openingAt([theirs('aside', 'warrior', 7, 1)]).size).toBe(0);
    expect(openingAt([theirs('guard', 'warrior', 2, 5)], lane).size).toBe(0);
  });
});

describe('the march (#2308)', () => {
  it('closes on a city it can take, and stays out of reach of one it cannot', () => {
    const nearest = (defence: Piece[]): number => {
      const state = board([mine('a', 'swordsman', 5, 5), mine('b', 'swordsman', 5, 4), mine('c', 'swordsman', 4, 6), ...defence]);
      const after = march(state, planned(state));
      return Math.min(...['a', 'b', 'c'].map(id => toCity(after, id)));
    };
    expect(nearest([theirs('guard', 'warrior', 2, 5)])).toBe(1);
    expect(nearest([theirs('g1', 'musketeer', 2, 5), theirs('g2', 'musketeer', 2, 4), theirs('g3', 'musketeer', 1, 5)])).toBeGreaterThan(1);
  });

  it('goes in past defenders it has to stop beside, and does not wait on their doorstep', () => {
    // Four soldiers with the better odds, and an empty city behind two defenders who never stir.
    const state = board([
      mine('a', 'swordsman', 5, 5), mine('b', 'swordsman', 5, 5), mine('c', 'spearman', 6, 5), mine('d', 'spearman', 6, 5),
      theirs('north', 'spearman', 4, 4), theirs('south', 'swordsman', 3, 6),
    ]);
    const assault = planned(state);
    expect(assault.committed).toBe(true);
    const after = march(state, assault);
    const beside = ['a', 'b', 'c', 'd'].map(id => fixtureValue(after.units[id]).position)
      .filter(hex => [at(4, 4), at(3, 6)].some(foe => mapDistance(state.map, hex, foe) === 1));
    expect(beside.length).toBeGreaterThanOrEqual(2);
  });

  it('holds back whoever is ahead until a second unit is there with it', () => {
    const state = board([mine('ahead', 'swordsman', 5, 5), mine('behind', 'swordsman', 10, 5)]);
    const after = march(state, planned(state));
    expect(toCity(after, 'ahead')).toBeGreaterThan(1);
    expect(toCity(after, 'behind')).toBe(toCity(state, 'behind') - 2);
  });

  it('puts the archers behind the line', () => {
    const state = board([
      mine('bow', 'archer', 8, 5), mine('sword', 'swordsman', 8, 4), mine('sword-2', 'swordsman', 8, 6),
      theirs('guard', 'warrior', 2, 5),
    ]);
    const after = march(state, planned(state));
    expect(toCity(after, 'sword')).toBeLessThan(toCity(state, 'sword'));
    expect(toCity(after, 'sword')).toBeLessThan(toCity(after, 'bow'));
    expect(toCity(after, 'sword-2')).toBeLessThan(toCity(after, 'bow'));
  });

  it('goes elsewhere where somebody out of sight stands on the tile it wants', () => {
    const force = [mine('a', 'swordsman', 8, 5), mine('b', 'swordsman', 8, 6)];
    const open = board(force);
    // Both of them would stop there, and the plan knows of nobody.
    const { q, r } = fixtureValue(march(open, planned(open)).units['a']).position;
    const after = march(board([...force, theirs('lurker', 'warrior', q, r)], {}, [`${q},${r}`]), planned(open));
    for (const { id, at: start } of force) {
      expect(fixtureValue(after.units[id]).position).not.toEqual(start);
      expect(fixtureValue(after.units[id]).position).not.toEqual(at(q, r));
    }
  });

  it('leaves a unit that has acted where it is', () => {
    const state = board([mine('done', 'swordsman', 8, 5), mine('fresh', 'swordsman', 8, 6)]);
    const spent: GameState = { ...state, units: { ...state.units, done: { ...fixtureValue(state.units['done']), hasActed: true } } };
    const after = march(spent, planned(spent));
    expect(fixtureValue(after.units['done']).position).toEqual(at(8, 5));
    const dead: GameState = { ...state, units: { ...state.units, done: { ...fixtureValue(state.units['done']), health: 0 } } };
    const afterDead = march(dead, planned(state));
    expect(fixtureValue(afterDead.units['done']).position).toEqual(at(8, 5));
    expect(toCity(after, 'fresh')).toBeLessThan(toCity(spent, 'fresh'));
  });
});

describe('soldiers who come through the air (#2308)', () => {
  const HOME = at(9, 5);
  // A strait cuts their city off from the enemy's, so nobody can walk there.
  const strait = { tiles: terrain('coast', ...column(7)), ai: { cities: [HOME], techs: ['airborne-warfare'] } };
  function airborne(pieces: Piece[], building: string, aircraft: string[] = []): GameState {
    const state = board(pieces, strait);
    const home = fixtureValue(Object.values(state.cities).find(({ owner }) => owner === ME));
    return {
      ...state, cities: { ...state.cities, [home.id]: { ...home, buildings: [building] } },
      units: Object.fromEntries(Object.entries(state.units).map(([id, unit]) =>
        [id, aircraft.includes(id) ? { ...unit, airBase: { kind: 'city' as const, cityId: home.id } } : unit])),
    };
  }
  const landed = (state: GameState, id: string): void => {
    const context = contextOf(state);
    const force = unitsOf(state, ME).filter(unit => !unit.airBase);
    const assault = planAssault(context, groundFor(context, fixtureValue(force[0]), []), force, [CITY], []);
    expect(assault?.members.map(({ unit }) => unit.id)).toContain(id);
    const after = march(state, fixtureValue(assault ?? undefined));
    // On the far side of the strait.
    expect(fixtureValue(after.units[id]).position.q).toBeLessThan(7);
    expect(toCity(after, id)).toBeLessThanOrEqual(4);
  };

  it('count as part of the force and land near the city: a paratrooper', () => {
    landed(airborne([mine('para', 'paratrooper', 9, 5), mine('ashore', 'infantry', 5, 5)], 'airfield'), 'para');
  });

  it('and whoever a helicopter can lift', () => {
    landed(airborne([mine('lift', 'attack_helicopter', 9, 5), mine('troops', 'infantry', 9, 5), mine('ashore', 'infantry', 5, 5)],
      'helicopter_base', ['lift']), 'troops');
  });
});

describe('what a tile costs the assault (#2308)', () => {
  it('is the turns a member loses against the best tile it can reach', () => {
    const state = board([mine('a', 'swordsman', 8, 5), mine('b', 'swordsman', 7, 6), mine('other', 'archer', 8, 4)]);
    const context = contextOf(state);
    const force = unitsOf(state, ME).filter(unit => unit.id !== 'other');
    const assault = planAssault(context, groundFor(context, fixtureValue(force[0]), []), force, [CITY], []);
    const delay = assaultDelay(context, assault);
    const a = fixtureValue(state.units['a']);
    expect(delay(a, at(6, 5))).toBe(0);
    expect(delay(a, at(8, 5))).toBe(PTE.advance);
    expect(delay(a, at(10, 5))).toBe(2 * PTE.advance);
    // Those outside the force lose nothing, and neither does anybody without one.
    expect(delay(fixtureValue(state.units['other']), at(10, 5))).toBe(0);
    expect(assaultDelay(context, null)(a, at(10, 5))).toBe(0);
  });
});

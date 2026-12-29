import { describe, expect, it, vi } from 'vitest';
import type { GameState, HexCoord } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import type { TurnUnderway } from '@/engine/ai/ai-coordinated-turn';
import * as chains from '@/engine/ai/ai-kill-chain';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { coordinateTactics } from '@/engine/ai/ai-tactical-coordinator';
import * as attacks from '@/engine/ai/ai-unit-attack-execution';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece, type SceneOptions } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(pieces: Piece[], options: Partial<SceneOptions> = {}): WorkingState {
  return scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [at(9, 9)] }, ...options, pieces });
}
const AT_PEACE: Partial<SceneOptions> = { player: { cities: [at(0, 0)] } };
/** The same board with every tile in view but `hidden`. */
function inView(state: WorkingState, hidden: readonly HexCoord[] = []): WorkingState {
  const civ = fixtureValue(state.civilizations[ME]);
  const fog = new Set(hidden.map(hexKey));
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, fog.has(key) ? 'fog' as const : 'visible' as const]));
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return refreshLastSeenPresentationsForCiv(state, ME) as WorkingState;
}
/** `state` for somebody who has seen all of it as it was in `before`, and has lost sight of `hex` since. */
function lostSight(state: WorkingState, before: GameState, hex: HexCoord): WorkingState {
  const { visibility } = fixtureValue(before.civilizations[ME]);
  state.civilizations[ME] = {
    ...fixtureValue(state.civilizations[ME]), visibility: { ...visibility, tiles: { ...visibility.tiles, [hexKey(hex)]: 'fog' } },
  };
  return state;
}
const coordinate = (state: GameState, held: string[] = []): TurnUnderway =>
  coordinateTactics(state, ME, prepareMajorCivStrategicPlan(state, ME), new Set(held), new EventBus());
const health = ({ state }: TurnUnderway, id: string): number => state.units[id]?.health ?? 0;
const where = ({ state }: TurnUnderway, id: string): HexCoord => fixtureValue(state.units[id]).position;
const kinds = (turn: TurnUnderway, id: string): string[] =>
  turn.steps.filter(({ action }) => action.unitId === id).map(({ action }) => action.kind);

const MINE = piece('mine', 'swordsman', ME, at(5, 5));
const PREY = piece('prey', 'warrior', 'player', at(4, 5));

describe('fights no plan asked for (#2307, #2308)', () => {
  it('takes one worth having, and says so', () => {
    const turn = coordinate(board([MINE, PREY]));
    expect(health(turn, 'prey')).toBeLessThan(100);
    expect(kinds(turn, 'mine')).toContain('attack');
    expect(turn.unitIds.has('mine')).toBe(true);
  });

  it('goes to the enemy and strikes it in the same turn', () => {
    const turn = coordinate(inView(board([piece('mine', 'archer', ME, at(7, 5)), PREY])));
    expect(kinds(turn, 'mine')).toEqual(['move', 'attack']);
    expect(health(turn, 'prey')).toBeLessThan(100);
  });

  it('strikes from another tile when somebody out of sight stands on the one it wanted', () => {
    // Two tiles are a step away from it and in range of its prey.
    const pieces = [piece('mine', 'archer', ME, at(7, 5)), piece('prey', 'warrior', 'player', at(4, 6))];
    const before = inView(board(pieces));
    const wanted = where(coordinate(before), 'mine');
    const turn = coordinate(lostSight(board([...pieces, piece('lurker', 'worker', 'player', wanted)]), before, wanted));
    expect(where(turn, 'mine')).not.toEqual(wanted);
    expect(kinds(turn, 'mine')).toEqual(['move', 'attack']);
    expect(health(turn, 'prey')).toBeLessThan(100);
  });

  it('leaves alone a unit that is held back', () => {
    const turn = coordinate(board([MINE, PREY]), ['mine']);
    expect(health(turn, 'prey')).toBe(100);
    expect(turn.unitIds.size).toBe(0);
  });

  it('does not fight at peace, out of reach, or at bad odds', () => {
    expect(health(coordinate(board([MINE, PREY], AT_PEACE)), 'prey')).toBe(100);
    expect(health(coordinate(board([MINE, piece('prey', 'warrior', 'player', at(1, 5))])), 'prey')).toBe(100);
    expect(health(coordinate(board([MINE, piece('prey', 'tank', 'player', at(4, 5))])), 'prey')).toBe(100);
  });

  it('does not strike what it cannot see', () => {
    const state = board([MINE, PREY]);
    const civ = fixtureValue(state.civilizations[ME]);
    state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles: { ...civ.visibility.tiles, '4,5': 'fog' } } };
    expect(health(coordinate(state), 'prey')).toBe(100);
  });

  it('picks the better of two fights', () => {
    const turn = coordinate(board([MINE, PREY, piece('hard', 'pikeman', 'player', at(6, 5))]));
    expect(health(turn, 'prey')).toBeLessThan(100);
    expect(health(turn, 'hard')).toBe(100);
  });

  it('keeps a badly hurt unit out of it, unless its blow finishes the enemy', () => {
    const archer = piece('mine', 'archer', ME, at(5, 5), 25);
    const river = { tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`4,${r}`, { terrain: 'coast' as const }])) };
    const foe = (left: number) => piece('prey', 'warrior', 'player', at(3, 5), left);
    expect(health(coordinate(board([archer, foe(100)], river)), 'prey')).toBe(100);
    expect(health(coordinate(board([archer, foe(5)], river)), 'prey')).toBe(0);
  });
});

describe('the cost of a war on several fronts (#2308)', () => {
  /** Four soldiers against three, around column `q` of a wide board. */
  const front = (q: number): Piece[] => [
    ...[at(q, 3), at(q, 4), at(q, 5), at(q, 6)].map((hex, index) => piece(`mine-${q}-${index}`, 'swordsman', ME, hex)),
    ...[at(q + 1, 3), at(q + 1, 4), at(q + 1, 5)].map((hex, index) => piece(`foe-${q}-${index}`, 'warrior', 'player', hex)),
  ];
  const searches = (pieces: Piece[]): number => {
    const search = vi.spyOn(chains, 'bestChain');
    try {
      const turn = coordinate(board(pieces, { width: 40, ai: { cities: [at(38, 9)] } }));
      expect(turn.steps.filter(({ action }) => action.kind === 'attack').length).toBeGreaterThan(1);
      return search.mock.calls.filter(([, units]) => units.length > 0).length;
    } finally {
      search.mockRestore();
    }
  };

  it('adds a far front at its own cost: an order there leaves the fights here as they were weighed', () => {
    expect(searches([...front(5), ...front(25)])).toBe(searches(front(5)) + searches(front(25)));
  });
});

describe('the army and an enemy city (#2308)', () => {
  const CITY = at(4, 5);
  const beside = [piece('a', 'swordsman', ME, at(5, 5)), piece('b', 'swordsman', ME, at(5, 4))];
  const withCity = (atWar: boolean): Partial<SceneOptions> => ({ player: { cities: [CITY], ...(atWar ? { atWarWith: [ME] } : {}) } });
  const owner = ({ state }: TurnUnderway): string => fixtureValue(Object.values(state.cities).find(city => hexKey(city.position) === hexKey(CITY))).owner;

  it('walks into one that stands open, but not at peace', () => {
    const turn = coordinate(board(beside, withCity(true)));
    expect(owner(turn)).toBe(ME);
    expect(turn.steps.map(({ action }) => action.kind)).toContain('capture-city');
    expect(owner(coordinate(board(beside, withCity(false))))).toBe('player');
  });

  // lh-standard-medium, round 301: three soldiers were spent on a city in which a third civilization's archer stood.
  it('sends nobody in while a visitor it is not at war with stands there', () => {
    const walkIn = vi.spyOn(attacks, 'occupyMajorCity');
    try {
      const state = board(beside, { ...withCity(true), minorCivs: [{ definitionId: 'sparta', at: at(1, 9) }] });
      const visitor = fixtureValue(Object.values(state.units).find(unit => unit.owner === 'mc-sparta'));
      state.units[visitor.id] = { ...visitor, position: { ...CITY } };
      expect(owner(coordinate(inView(state)))).toBe('player');
      expect(walkIn).not.toHaveBeenCalled();
    } finally {
      walkIn.mockRestore();
    }
  });

  it('sends nobody in whom an enemy out of sight stopped on the way', () => {
    const walkIn = vi.spyOn(attacks, 'occupyMajorCity');
    try {
      const ride = (...lurking: HexCoord[]) => coordinate(inView(board([
        piece('rider', 'cavalry', ME, at(8, 5)), ...lurking.map(hex => piece('lurker', 'warrior', 'player', hex)),
      ], withCity(true)), lurking));
      expect(kinds(ride(), 'rider')).toEqual(['move', 'capture-city']);
      walkIn.mockClear();
      // Stopped two tiles from the city, and beside it with no movement left.
      for (const [lurks, end] of [[at(5, 6), at(6, 5)], [at(5, 4), at(5, 5)]] as const) {
        const turn = ride(lurks);
        expect(kinds(turn, 'rider')).toEqual(['move']);
        expect(where(turn, 'rider')).toEqual(end);
      }
      expect(walkIn).not.toHaveBeenCalled();
    } finally {
      walkIn.mockRestore();
    }
  });

  it('marches on one it can reach together, and owns the orders it gave', () => {
    const far = [piece('a', 'swordsman', ME, at(8, 5)), piece('b', 'swordsman', ME, at(8, 6)), piece('c', 'archer', ME, at(9, 5))];
    const state = inView(board([...far, piece('home', 'warrior', ME, at(9, 9)), piece('guard', 'warrior', 'player', CITY)], withCity(true)));
    // An unfinished order to explore gives way to the march.
    state.units['a'] = { ...fixtureValue(state.units['a']), automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] } };
    const turn = coordinate(state);
    expect([...turn.unitIds].sort()).toEqual(['a', 'b', 'c', 'home']);
    expect(where(turn, 'home')).toEqual(at(9, 9));
    expect(where(turn, 'a').q).toBeLessThan(8);
    expect(fixtureValue(turn.state.units['a']).automation).toBeUndefined();
    expect(kinds(turn, 'a')).toEqual(['move']);
  });

  it('takes a city whose defenders never stir, though it must stop beside them on the way in', () => {
    const quiet = at(2, 5);
    const guards = [piece('north', 'spearman', 'player', at(4, 4)), piece('south', 'swordsman', 'player', at(3, 6))];
    const army = [at(5, 5), at(5, 5), at(6, 5), at(6, 5)].map((hex, index) => piece(`mine-${index}`, 'swordsman', ME, hex));
    let state: GameState = inView(board([...army, ...guards], { player: { cities: [quiet], atWarWith: [ME] } }));
    state = { ...state, civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), isHuman: true } } };
    const taken = () => Object.values(state.cities).some(city => city.owner === ME && hexKey(city.position) === hexKey(quiet));
    const bus = new EventBus();
    for (let round = 0; round < 6 && !taken(); round += 1) state = processTurn(processNonHumanMajorRound(state, bus).state, bus);
    expect(taken()).toBe(true);
  });

  it('gives the same orders from the same board', () => {
    const state = board([...beside, piece('guard', 'warrior', 'player', CITY)], withCity(true));
    expect(coordinate(state).steps.map(({ action }) => action)).toEqual(coordinate(state).steps.map(({ action }) => action));
  });
});

describe('an own city while the army is at war (#2308)', () => {
  const HOME = at(7, 5);
  const seats: Partial<SceneOptions> = { player: { cities: [at(1, 5)], atWarWith: [ME] }, ai: { cities: [HOME] } };
  const NAMES = ['a', 'b', 'c'];
  const army = (hex: HexCoord): Piece[] => NAMES.map(id => piece(id, 'swordsman', ME, hex));
  /** Near enough to ride into the city next turn, and too far to be fought this turn. */
  const RIDER = piece('rider', 'cavalry', 'player', at(7, 1));
  const atHome = (turn: TurnUnderway): string[] => NAMES.filter(id => hexKey(where(turn, id)) === hexKey(HOME));

  it('keeps one soldier while the others march, whether or not an enemy is near', () => {
    for (const enemies of [[], [RIDER]]) {
      const turn = coordinate(inView(board([...army(HOME), ...enemies], seats)));
      expect(atHome(turn)).toHaveLength(1);
      // No plan sends the guard away afterwards.
      expect([...turn.unitIds].sort()).toEqual(NAMES);
    }
  });

  it('gets one soldier back from an army that has just left it', () => {
    const turn = coordinate(inView(board([...army(at(6, 5)), RIDER], seats)));
    expect(atHome(turn)).toHaveLength(1);
  });

  it('is sent one from two turns away, who is there on the second', () => {
    let state: GameState = inView(board([...army(at(4, 5)), piece('defender', 'warrior', 'player', at(1, 5))], seats));
    const bus = new EventBus();
    const nearest = () => Math.min(...NAMES.map(id => mapDistance(state.map, fixtureValue(state.units[id]).position, HOME)));
    state = processTurn(processNonHumanMajorRound(state, bus).state, bus);
    expect(nearest()).toBeLessThan(3);
    state = processNonHumanMajorRound(state, bus).state;
    expect(nearest()).toBe(0);
  });

  it('is sent one by another way when somebody out of sight stands on the first', () => {
    const pieces = [...army(at(4, 5)), piece('defender', 'warrior', 'player', at(1, 5))];
    const before = inView(board(pieces, seats));
    const nearest = (turn: TurnUnderway) => NAMES.map(id => ({ id, hex: where(turn, id), left: mapDistance(turn.state.map, where(turn, id), HOME) }))
      .sort((left, right) => left.left - right.left)[0];
    const { id, hex, left } = fixtureValue(nearest(coordinate(before)));
    const turn = coordinate(lostSight(board([...pieces, piece('lurker', 'warrior', 'player', hex)], seats), before, hex));
    expect(where(turn, id)).not.toEqual(hex);
    expect(mapDistance(turn.state.map, where(turn, id), HOME)).toBeLessThan(mapDistance(turn.state.map, at(4, 5), HOME));
    expect(left).toBeLessThan(3);
  });

  it('gives its guard up to an army that cannot win without it and can with it', () => {
    const three = NAMES.map(id => piece(id, 'swordsman', ME, HOME));
    const against = (defenders: number) => coordinate(inView(board([
      ...three, ...Array.from({ length: defenders }, (_, index) => piece(`foe-${index}`, 'warrior', 'player', at(1, 5))),
    ], seats)));
    expect(atHome(against(1))).toHaveLength(1);
    const [needed] = [2, 3, 4, 5, 6].map(against).filter(turn => atHome(turn).length === 0);
    expect(needed).toBeDefined();
    // One that all of them could not win either keeps its guard while it waits for more.
    expect(atHome(against(12))).toHaveLength(1);
  });

  /** Every number of defenders the three of them take on together and two of them do not. */
  const hardFights = (pieces: readonly Piece[], options: Partial<SceneOptions>, enemy: HexCoord): TurnUnderway[] =>
    [2, 3, 4, 5, 6].map(defenders => coordinate(inView(board([
      ...pieces, ...Array.from({ length: defenders }, (_, index) => piece(`foe-${index}`, 'warrior', 'player', enemy)),
    ], options))));

  it('keeps a guard the army needs until it has to leave to arrive with the others (#2570)', () => {
    const town = at(6, 5);
    const with2 = (rear: HexCoord) => hardFights([piece('a', 'swordsman', ME, town), ...['b', 'c'].map(id => piece(id, 'swordsman', ME, rear))],
      { ...seats, ai: { cities: [town] } }, at(1, 5));
    for (const turn of with2(at(9, 5))) {
      expect(where(turn, 'a')).toEqual(town);
      expect(['b', 'c'].map(id => where(turn, id))).not.toContainEqual(at(9, 5));
    }
    // Once they are level with it, it goes with them.
    expect(with2(town).some(turn => hexKey(where(turn, 'a')) !== hexKey(town))).toBe(true);
  });

  it('keeps a guard that is too far from the fight to be of use in it (#2570)', () => {
    const edge = at(9, 5);
    const far: Partial<SceneOptions> = { player: { cities: [at(0, 5)], atWarWith: [ME] }, ai: { cities: [edge] } };
    for (const turn of hardFights(army(edge), far, at(0, 5))) {
      expect(NAMES.filter(id => hexKey(where(turn, id)) === hexKey(edge))).toHaveLength(1);
    }
  });

  it('keeps its guard while the army knows an enemy city and no way to it (#2570)', () => {
    const sea = Object.fromEntries([3, 4].flatMap(q => Array.from({ length: 10 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }])));
    const turn = coordinate(inView(board(army(HOME), { ...seats, tiles: sea })));
    expect(atHome(turn)).toHaveLength(3);
    expect(turn.unitIds.size).toBe(1);
  });

  it('is left to the home guard while no enemy city has been found', () => {
    const lost = coordinate(board(army(HOME), seats));
    expect(lost.unitIds.size).toBe(0);
    const after = processNonHumanMajorRound(board(army(HOME), seats), new EventBus()).state;
    expect(NAMES.filter(id => hexKey(fixtureValue(after.units[id]).position) === hexKey(HOME)).length).toBeGreaterThan(0);
  });

  it('gets nobody else back from the march than the one that is to stay', () => {
    const after = processNonHumanMajorRound(inView(board(army(HOME), seats)), new EventBus()).state;
    const soldiers = NAMES.map(id => fixtureValue(after.units[id]));
    expect(soldiers.filter(unit => hexKey(unit.position) === hexKey(HOME))).toHaveLength(1);
    expect(soldiers.flatMap(unit => (unit.automation?.mode === 'journey' ? [unit.automation.destination] : []))).toEqual([]);
  });
});

describe('who goes to sea (#2308)', () => {
  it('leaves the weakest soldier of a city at home', () => {
    const sea = Object.fromEntries([3, 4, 5].flatMap(q => Array.from({ length: 10 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }])));
    const turn = coordinate(inView(scene({
      tiles: sea, player: { cities: [at(1, 5)], atWarWith: [ME] }, ai: { cities: [at(6, 5)] },
      pieces: [piece('ship', 'galleon', ME, at(5, 5)), piece('strong', 'swordsman', ME, at(6, 5)), piece('able', 'swordsman', ME, at(6, 4)),
        piece('weak', 'warrior', ME, at(6, 6))],
    })));
    expect(kinds(turn, 'weak')).toEqual([]);
    expect(turn.unitIds.has('ship')).toBe(true);
    expect([...turn.unitIds].filter(id => id === 'strong' || id === 'able')).toHaveLength(2);
  });
});

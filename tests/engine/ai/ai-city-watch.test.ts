import { describe, expect, it } from 'vitest';
import type { City, HexCoord } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import type { BattleContext } from '@/engine/ai/ai-assault';
import { chooseGuards, cityPosts, stopOnTheWay, type Post } from '@/engine/ai/ai-city-watch';
import { createOperationalRouting } from '@/engine/ai/ai-operational-routing';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { cityWorth } from '@/engine/ai/ai-value-model';
import { hexKey } from '@/kernel/hex-utils';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene, type Piece, type SceneOptions } from './puzzles/puzzle-harness';

const ME = 'ai-1';
const HOME = at(5, 5);
const NEAR = at(3, 5);

/** A board in full view, with a city of mine at `HOME`. */
function board(pieces: Piece[], options: Partial<SceneOptions> = {}): WorkingState {
  const state = scene({ player: { cities: [at(0, 0)], atWarWith: [ME] }, ai: { cities: [HOME] }, ...options, pieces });
  const civ = fixtureValue(state.civilizations[ME]);
  const tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  state.civilizations[ME] = { ...civ, visibility: { ...civ.visibility, tiles } };
  return state;
}
function withCity(state: WorkingState, position: HexCoord, changes: Partial<City>): WorkingState {
  const city = cityAt(state, position);
  state.cities[city.id] = { ...city, ...changes };
  return state;
}
function contextOf(state: WorkingState): BattleContext {
  const routing = createOperationalRouting();
  return { state, actorId: ME, routing, threats: createThreatMap(state, ME, routing) };
}
const cityAt = (state: WorkingState, position: HexCoord): City =>
  fixtureValue(Object.values(state.cities).find(city => hexKey(city.position) === hexKey(position)));
const postsOn = (state: WorkingState, held: string[] = [], guards: ReadonlyMap<string, City> = new Map()): ReadonlyMap<string, Post> =>
  cityPosts(contextOf(state), new Set(held), guards);
const posted = (pieces: Piece[], options?: Partial<SceneOptions>, held?: string[]): string[] => [...postsOn(board(pieces, options), held).keys()];

describe('who stands in a city an enemy could walk into (#2308)', () => {
  const guard = piece('guard', 'swordsman', ME, HOME);

  it('keeps a soldier in it only while an enemy could enter it next turn', () => {
    expect(posted([guard, piece('raider', 'swordsman', 'player', NEAR)])).toEqual(['guard']);
    expect(posted([guard, piece('raider', 'swordsman', 'player', at(1, 5))])).toEqual([]);
    const sea = { tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`4,${r}`, { terrain: 'coast' as const }])) };
    expect(posted([guard, piece('raider', 'swordsman', 'player', NEAR)], sea)).toEqual([]);
  });

  it('fears only who could take a city: no ship, and nobody at peace', () => {
    const port = { tiles: { '4,5': { terrain: 'coast' as const }, '3,5': { terrain: 'coast' as const } } };
    expect(posted([guard, piece('raider', 'frigate', 'player', NEAR)], port)).toEqual([]);
    expect(posted([guard, piece('raider', 'swordsman', 'player', NEAR)], { player: { cities: [at(0, 0)] } })).toEqual([]);
  });

  it('calls in one that can be there this turn, and nobody from farther away', () => {
    const raider = piece('raider', 'swordsman', 'player', NEAR);
    expect(posted([piece('near', 'swordsman', ME, at(7, 5)), piece('far', 'swordsman', ME, at(9, 5)), raider])).toEqual(['near']);
    expect(posted([piece('far', 'swordsman', ME, at(9, 5)), raider])).toEqual([]);
  });

  it('leaves the better soldier to the army where a cheaper one will hold, and not where it would fall', () => {
    const both = [piece('cheap', 'warrior', ME, HOME), piece('good', 'pikeman', ME, HOME)];
    expect(posted([...both, piece('raider', 'warrior', 'player', NEAR, 40)])).toEqual(['cheap']);
    expect(posted([...both, piece('raider', 'knight', 'player', NEAR)])).toEqual(['good']);
  });

  it('sends help to a wounded soldier that cannot leave, and as many as it takes to hold (#2310)', () => {
    const [spare, raider] = [piece('spare', 'swordsman', ME, at(6, 5)), piece('raider', 'swordsman', 'player', NEAR)];
    expect(posted([piece('guard', 'swordsman', ME, HOME, 10), spare, raider], {}, ['guard'])).toEqual(['spare']);
    const wounded = ['one', 'two'].map(id => piece(id, 'swordsman', ME, HOME, 10));
    expect(posted([...wounded, spare, raider])).toEqual(['spare']);
    const pair = (type: 'warrior' | 'swordsman'): Piece[] => [piece('guard', type, ME, HOME), piece('spare', type, ME, at(6, 5))];
    const second = piece('raider-2', 'swordsman', 'player', at(4, 4));
    expect(posted([...pair('warrior'), raider, second]).sort()).toEqual(['guard', 'spare']);
    expect(posted([...pair('swordsman'), raider, second])).toHaveLength(1);
  });

  it('asks nobody where one stands that is not free to leave and will hold', () => {
    const pieces = [guard, piece('spare', 'warrior', ME, at(6, 5)), piece('raider', 'swordsman', 'player', NEAR)];
    expect(posted(pieces, {}, ['guard'])).toEqual([]);
    const state = board(pieces);
    const spent = { ...fixtureValue(state.units['guard']), hasActed: true, movementPointsLeft: 0 };
    expect([...postsOn({ ...state, units: { ...state.units, guard: spent } }).keys()]).toEqual([]);
  });

  it('gives one soldier one city, the greater first', () => {
    const TOWN = at(5, 9);
    const rider = piece('rider', 'horseman', ME, at(5, 7));
    const raiders = [piece('west', 'swordsman', 'player', NEAR), piece('south', 'swordsman', 'player', at(3, 9))];
    const postOf = (pieces: Piece[]) => postsOn(withCity(board([...pieces, ...raiders], { ai: { cities: [HOME, TOWN] } }), TOWN, { population: 9 }));
    const alone = postOf([rider]);
    expect([...alone.keys()]).toEqual(['rider']);
    expect(fixtureValue(alone.get('rider')).city.position).toEqual(TOWN);
    const both = postOf([rider, piece('other', 'swordsman', ME, at(6, 5))]);
    expect(fixtureValue(both.get('rider')).city.position).toEqual(TOWN);
    expect(fixtureValue(both.get('other')).city.position).toEqual(HOME);
  });

  it('is worth what the city would lose, and names who threatens it', () => {
    const post = fixtureValue(postsOn(board([guard, piece('raider', 'swordsman', 'player', NEAR), piece('idle', 'swordsman', 'player', at(1, 1))])).get('guard'));
    expect([...post.raiders]).toEqual(['raider']);
    expect(post.worth).toBeGreaterThan(0);
    expect(post.worth).toBeLessThan(cityWorth(post.city));
    const walled = withCity(board([guard, piece('raider', 'swordsman', 'player', NEAR)]), HOME, { buildings: ['walls'] });
    expect(fixtureValue(postsOn(walled).get('guard')).worth).toBeLessThan(post.worth);
  });
});

describe('who keeps a city while the army is away (#2308)', () => {
  const TOWN = at(5, 9);
  /** The guards of a board with no enemy on it, as `soldier@q,r` of the city each keeps. */
  const guardsOn = (pieces: Piece[], options: Partial<SceneOptions> = {}, held: string[] = []): string[] =>
    [...chooseGuards(contextOf(board(pieces, options)), new Set(held), [])].map(([id, city]) => `${id}@${hexKey(city.position)}`).sort();

  it('is the soldier worth least of those in it, in a war with another civilization and at no other time', () => {
    const both = [piece('good', 'pikeman', ME, HOME), piece('cheap', 'warrior', ME, HOME)];
    expect(guardsOn(both)).toEqual(['cheap@5,5']);
    expect(guardsOn(both, { player: { cities: [at(0, 0)] } })).toEqual([]);
  });

  it('is whoever is there soonest where nobody stands, the cheapest of those, and nobody from beyond two turns', () => {
    const [here, soon, cheap] = [piece('here', 'pikeman', ME, at(7, 5)), piece('soon', 'swordsman', ME, at(8, 5)), piece('cheap', 'warrior', ME, at(9, 5))];
    expect(guardsOn([cheap, soon, here])).toEqual(['here@5,5']);
    expect(guardsOn([soon, cheap])).toEqual(['cheap@5,5']);
    expect(guardsOn([piece('beyond', 'swordsman', ME, at(0, 5))])).toEqual([]);
  });

  it('is not one across the water while another has a way there', () => {
    const sea = { tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`6,${r}`, { terrain: 'coast' as const }])) };
    expect(guardsOn([piece('across', 'warrior', ME, at(7, 5)), piece('ashore', 'swordsman', ME, at(1, 5))], sea)).toEqual(['ashore@5,5']);
  });

  it('is not asked for where a soldier stands that will not leave', () => {
    const pieces = [piece('hurt', 'swordsman', ME, HOME), piece('spare', 'warrior', ME, at(6, 5))];
    expect(guardsOn(pieces, {}, ['hurt'])).toEqual([]);
    expect(guardsOn(pieces, {}, ['spare'])).toEqual(['hurt@5,5']);
  });

  it('is found for the greater city first when there are too few', () => {
    const state = withCity(board([piece('one', 'swordsman', ME, at(5, 7))], { ai: { cities: [HOME, TOWN] } }), TOWN, { population: 9 });
    expect([...chooseGuards(contextOf(state), new Set(), [])].map(([id, city]) => [id, city.position])).toEqual([['one', TOWN]]);
  });

  it('gives way to whoever holds the city best once an enemy could walk in', () => {
    const pieces = [piece('cheap', 'warrior', ME, HOME), piece('good', 'pikeman', ME, HOME)];
    const kept = (more: Piece[]): Array<[string, number]> => {
      const state = board([...pieces, ...more]);
      return [...postsOn(state, [], new Map([['cheap', cityAt(state, HOME)]]))].map(([id, { raiders }]) => [id, raiders.size]);
    };
    expect(kept([])).toEqual([['cheap', 0]]);
    expect(kept([piece('raider', 'knight', 'player', NEAR)])).toEqual([['good', 1]]);
  });

  it('is worth less where no enemy is in view, and has no post once it cannot move', () => {
    const state = board([piece('guard', 'swordsman', ME, HOME)]);
    const guards = new Map([['guard', cityAt(state, HOME)]]);
    const quiet = fixtureValue(postsOn(state, [], guards).get('guard'));
    expect(quiet.worth).toBeGreaterThan(0);
    const raided = board([piece('guard', 'swordsman', ME, HOME), piece('raider', 'swordsman', 'player', NEAR)]);
    expect(fixtureValue(postsOn(raided).get('guard')).worth).toBeGreaterThan(quiet.worth);
    expect([...postsOn(state, ['guard'], guards).keys()]).toEqual([]);
  });

  it('goes into its city when it can be there this turn, and nearer by the way it knows when it cannot', () => {
    const stop = (from: HexCoord, options: Partial<SceneOptions> = {}): HexCoord | undefined => {
      const state = board([piece('guard', 'swordsman', ME, from)], options);
      return stopOnTheWay(contextOf(state), [], fixtureValue(state.units['guard']), cityAt(state, HOME));
    };
    expect(stop(at(7, 5))).toEqual(HOME);
    expect(stop(at(8, 5))).toEqual(at(6, 5));
    const wall = { tiles: Object.fromEntries(Array.from({ length: 10 }, (_, r) => [`7,${r}`, { terrain: 'coast' as const }])) };
    expect(stop(at(8, 5), wall)).toBeUndefined();
  });

  it('returns no posts when the actor civilization is eliminated', () => {
    const state = board([piece('guard', 'swordsman', ME, HOME), piece('raider', 'swordsman', 'player', NEAR)]);
    state.civilizations[ME] = { ...fixtureValue(state.civilizations[ME]), isEliminated: true };
    expect([...postsOn(state).keys()]).toEqual([]);
  });
});

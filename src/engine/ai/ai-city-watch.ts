/**
 * #2308: who stands in which of a civilization's cities when its turn ends, while the rest of its army is away.
 *
 * In a war with another civilization one soldier stays in every city (`chooseGuards`), and the army marches with the
 * others. Leaving a city empty costs nothing on the day and a great deal in a long war: whoever passes walks in, its
 * owner takes it back, and so it goes on until neither side has the cities to end it.
 *
 * An enemy that could walk in next turn comes before that choice: whoever holds the city at the least cost then has it
 * for its post (`cityPosts`), and more go in while those there are not likely to live through that turn. A soldier with a post may still fight, but one that ends its turn elsewhere leaves the city
 * open (`ChainContext.postOf`), and after the fighting it goes in.
 */
import type { City, GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { canUnitOccupyCity } from '@/systems/city-capture-system';
import { getMajorCiv, getOwnedCities } from '@/domain/civs';
import { calculateCityAssaultStrengths, getCityOwnerBonus } from '@/systems/city-siege-system';
import { entryOf } from '@/kernel/record-entry';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { approachField, turnsToStrike, walkerOf, type ApproachField } from './ai-approach-field';
import { groundFor, type BattleContext } from './ai-assault';
import { getKnownMoves } from './ai-operational-routing';
import { exposureAt, threatsOf, worthOf } from './ai-tactics-ranking';
import { cityWorth } from './ai-value-model';

/** How often an enemy that could walk into an empty city does, and how often one does that nobody has seen. */
const WALKS_IN = 0.8;
const UNSEEN = 0.1;
/** The part of its worth an army gives up for each turn a soldier stands guard, so that a cheap one is spared first. */
const SPARED = 0.2;
/** A city nobody stands in gets a guard from this many turns' walk away, and no farther: the front keeps its soldiers. */
const TURNS_HOME = 2;

export interface Post {
  readonly city: City;
  /** The enemies that could enter the city next turn: none for a guard that is there in case one comes. */
  readonly raiders: ReadonlySet<string>;
  /** What the guard saves by being there when that turn begins, in PTE. */
  readonly worth: number;
  /** What is lost if nobody holds the city through that turn, in PTE. */
  readonly atStake: number;
}

const isIn = (unit: Unit, city: City): boolean => hexKey(unit.position) === hexKey(city.position);

/** The soldiers a city could have for its guard, wherever they are. */
const soldiersOf = ({ state, actorId }: BattleContext): Unit[] =>
  (getMajorCiv(state.civilizations, actorId)?.units ?? []).flatMap(id => entryOf(state.units, id) ?? []).filter(unit =>
    !unit.transportId && !unit.airBase && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land' && hasAICombatRole(unit.type));

/** `held` units do not move. */
const canGo = (unit: Unit, held: ReadonlySet<string>): boolean =>
  !held.has(unit.id) && !unit.hasActed && unit.movementPointsLeft > 0 && !unit.committedToRouteId;

/** The way into `city` for a soldier that walks like `unit`, from every tile near enough to send a guard from. */
function wayInto(context: BattleContext, foes: readonly Unit[], unit: Unit, city: City): ApproachField {
  const { points } = walkerOf(unit);
  return approachField(groundFor(context, unit, foes), city.position, { range: 1, points }, TURNS_HOME * points);
}

/**
 * The soldier that keeps each city in a war, by the soldier's id: the one in it that is worth least, or else the
 * nearest that can be there soon. A city with nobody near stays empty.
 */
export function chooseGuards(context: BattleContext, held: ReadonlySet<string>, foes: readonly Unit[]): Map<string, City> {
  const { state, actorId } = context;
  const guards = new Map<string, City>();
  if (majorCivWarOpponentIds(getMajorCiv(state.civilizations, actorId)?.diplomacy.atWarWith).length === 0) return guards;
  const cheapest = soldiersOf(context)
    .map(unit => ({ unit, worth: worthOf(context, unit) }))
    .sort((left, right) => left.worth - right.worth || left.unit.id.localeCompare(right.unit.id))
    .map(({ unit }) => unit);
  const empty: City[] = [];
  for (const city of getOwnedCities(state, actorId)) {
    const inside = cheapest.filter(unit => isIn(unit, city));
    const [guard] = inside;
    if (!guard) empty.push(city);
    else if (inside.every(unit => canGo(unit, held))) guards.set(guard.id, city);
  }
  empty.sort((left, right) => cityWorth(right) - cityWorth(left) || left.id.localeCompare(right.id));
  for (const city of empty) {
    const ways = new Map<number, ApproachField>();
    const turnsFrom = (unit: Unit): number => {
      const { points } = walkerOf(unit);
      let way = ways.get(points);
      if (!way) ways.set(points, way = wayInto(context, foes, unit, city));
      return turnsToStrike(way, unit.position);
    };
    const [nearest] = cheapest
      .filter(unit => canGo(unit, held) && !guards.has(unit.id))
      .map(unit => ({ id: unit.id, turns: turnsFrom(unit) }))
      .filter(({ turns }) => turns < TURNS_HOME)
      .sort((left, right) => left.turns - right.turns);
    if (nearest) guards.set(nearest.id, city);
  }
  return guards;
}

/** Where `unit` ends its turn on its way to `city`: in it, or as near as it gets by a way it knows. */
export function stopOnTheWay(context: BattleContext, foes: readonly Unit[], unit: Unit, city: City): HexCoord | undefined {
  const { reachable } = getKnownMoves(context.state, unit, context.routing);
  if (reachable.some(hex => hexKey(hex) === hexKey(city.position))) return city.position;
  const { left } = wayInto(context, foes, unit, city);
  const way = (hex: HexCoord): number => left.get(hexKey(hex)) ?? Infinity;
  return reachable.filter(hex => way(hex) < way(unit.position))
    .sort((one, other) => way(one) - way(other) || hexKey(one).localeCompare(hexKey(other))).at(0);
}

/**
 * The post of every unit that has one, by its id. The cities an enemy could enter next turn come first: as many as it
 * takes to hold them, or none where nobody can be in time. Then each of `guards` has its own.
 */
export function cityPosts(context: BattleContext, held: ReadonlySet<string>, guards: ReadonlyMap<string, City>): ReadonlyMap<string, Post> {
  const { state, actorId, routing } = context;
  const civ = getMajorCiv(state.civilizations, actorId);
  const posts = new Map<string, Post>();
  if (!civ || civ.isEliminated) return posts;
  const threats = threatsOf(context);
  const threatened = getOwnedCities(state, actorId).flatMap(city => {
    const raiders = threats.arrivals(city.position).filter(foe => canUnitOccupyCity(foe) && getMajorCiv(state.civilizations, foe.owner));
    if (raiders.length === 0) return [];
    const odds = raiders
      .map(foe => calculateCityAssaultStrengths(foe, city, civ.techState.completed, state.map,
        { defenderBonus: getCityOwnerBonus(state, city) }).winProbability)
      .filter(Number.isFinite);
    if (odds.length === 0) return [];
    const risk = WALKS_IN * Math.max(...odds) * cityWorth(city);
    return Number.isFinite(risk) ? [{ city, raiders: new Set(raiders.map(foe => foe.id)), risk }] : [];
  }).sort((left, right) => right.risk - left.risk || left.city.id.localeCompare(right.city.id));

  const soldiers = threatened.length > 0 ? soldiersOf(context) : [];
  for (const { city, raiders, risk } of threatened) {
    const falls = (unit: Unit): number => threats.danger(city.position, unit).killRisk;
    // Whoever is in the city and stays there holds it for as long as they live: one wounded soldier is not a garrison.
    let atStake = soldiers.filter(unit => isIn(unit, city) && !canGo(unit, held)).reduce((left, unit) => left * falls(unit), risk);
    const unheld = atStake === risk;
    const gate = hexKey(city.position);
    let near = soldiers.filter(unit => canGo(unit, held) && !posts.has(unit.id) && (isIn(unit, city)
      || (mapDistance(state.map, unit.position, city.position) <= UNIT_DEFINITIONS[unit.type].movementPoints
        && getKnownMoves(state, unit, routing).reachable.some(hex => hexKey(hex) === gate))));
    for (let called = 0; near.length > 0; called += 1) {
      const [guard] = near
        .map(unit => {
          const worth = atStake * (1 - falls(unit));
          return { unit, worth, score: worth - exposureAt(context, unit, city.position) - SPARED * worthOf(context, unit) };
        })
        .sort((left, right) => right.score - left.score || left.unit.id.localeCompare(right.unit.id));
      // The first goes in whatever it costs, and each one after it only where that saves more than it risks.
      if (!guard || (guard.score <= 0 && (called > 0 || !unheld))) break;
      posts.set(guard.unit.id, { city, raiders, worth: guard.worth, atStake });
      atStake *= falls(guard.unit);
      near = near.filter(unit => unit !== guard.unit);
    }
  }

  const manned = new Set([...posts.values()].map(({ city }) => city.id));
  for (const [id, city] of guards) {
    const unit = entryOf(state.units, id);
    if (!unit || !canGo(unit, held) || posts.has(id) || manned.has(city.id)) continue;
    posts.set(id, { city, raiders: new Set(), worth: UNSEEN * cityWorth(city), atStake: UNSEEN * cityWorth(city) });
  }
  return posts;
}

/** The posts on each board of a turn, worked out once for a board. */
export type CityWatch = (state: GameState) => ReadonlyMap<string, Post>;

export function watchCities(
  contextFor: (state: GameState) => BattleContext, held: ReadonlySet<string>, guards: ReadonlyMap<string, City>,
): CityWatch {
  const known = new WeakMap<GameState, ReadonlyMap<string, Post>>();
  return state => {
    let posts = known.get(state);
    if (!posts) known.set(state, posts = cityPosts(contextFor(state), held, guards));
    return posts;
  };
}

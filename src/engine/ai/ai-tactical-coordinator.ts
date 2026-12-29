/**
 * #2308: one civilization's army acting as one. The rest of the AI weighs each unit's next step by itself; here the
 * units in reach of the same enemy are weighed together, before any plan gives its orders.
 *
 *   1. Scouts fly, so that everything after them sees what is there.
 *   2. The best joint attack on the board is made, blow by blow, for as long as one is worth making (`ai-kill-chain`).
 *   3. In a war with another civilization one soldier stays in, or goes to, each city (`ai-city-watch`).
 *   4. A convoy fetches, crosses or lands (`ai-landing`); the warships it does not need may then fight.
 *   5. Whoever can still move goes where the assault on the nearest enemy city wants it (`ai-assault`).
 *   6. Aircraft with nothing in reach move to a base from where they have (`ai-air-support`).
 *
 * It takes every unit but those a caller holds back, a plan's own included: the plan counts what they did as its work.
 */
import type { BarbarianCamp, City, GameState, HexCoord, Unit } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getMajorCiv, OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/domain/civs';
import { getVisibility } from '@/domain/visibility';
import { getNavalEnduranceStatus } from '@/systems/naval-endurance';
import { entryOf } from '@/kernel/record-entry';
import { canStepIntoCity } from '@/systems/city-capture-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { canSpendUnitAction } from '@/systems/unit-order-state';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { baseForward, lookAhead, strikeWings } from './ai-air-support';
import { assaultDelay, groundFor, marchAssault, planAssault, type Assault, type AssaultTarget, type BattleContext, type Delay } from './ai-assault';
import { createBattlefield, type Battlefield } from './ai-battlefield';
import { chooseGuards, stopOnTheWay, watchCities, type CityWatch } from './ai-city-watch';
import { beginCoordinatedTurn, type TurnUnderway } from './ai-coordinated-turn';
import { isAIHostileOwner } from './ai-hostility';
import { bystanderOn } from './ai-known-foes';
import { bestChain, BEAM_WIDTH, type ChainContext, type ChainStep, type ChainTarget, type KillChain } from './ai-kill-chain';
import { gatherConvoy, sailAndLand } from './ai-landing';
import { createOperationalRouting, getKnownMoves } from './ai-operational-routing';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { exposureAt } from './ai-tactics-ranking';
import { because, type AIDecisionWhy } from './ai-decision-why';

/** Attack orders one civilization gives in a turn, at most. */
const MAX_ORDERS = 40;
/** Tiles a unit that stays out of a fight is weighed on: those that keep it nearest its way, then farthest from the enemy. */
const QUIET_TILES = 8;
/** Only what is this near a target counts in the fight over it: hardly a unit goes and strikes farther in a turn. */
const BEARING_RADIUS = 10;
/** One soldier is no army: it follows its plan. */
const MIN_ARMY = 2;
/** A guard farther than this from the enemy's city stays in its own: the fight would wait for it, with its city open. */
const GUARD_REACH_TURNS = 3;

/** The battlefield, and who has to be in which of the civilization's own cities when the turn ends. */
type GuardedField = Battlefield & { readonly postsIn: CityWatch };

const domainOf = (unit: Unit) => UNIT_DEFINITIONS[unit.type].domain ?? 'land';

const ownUnits = (state: GameState, civId: string): Unit[] =>
  (state.civilizations[civId]?.units ?? []).flatMap(id => entryOf(state.units, id) ?? []);

/** The civilization's own combat units on the map, but for those in `held` and ships that must first go home. */
function fighters(state: GameState, civId: string, held: ReadonlySet<string>): Unit[] {
  return ownUnits(state, civId).filter(unit => !held.has(unit.id) && !unit.airBase && !unit.transportId && !unit.committedToRouteId
    && hasAICombatRole(unit.type) && getNavalEnduranceStatus(unit) !== 'depleted');
}

/** The tiles worth attacking: an enemy in view stands there, or it is an enemy city or a camp in view. */
function targetsIn(state: GameState, civId: string, foes: readonly Unit[], openings: ReadonlyMap<string, number>): ChainTarget[] {
  const visibility = state.civilizations[civId]?.visibility;
  const inView = ({ position }: { position: HexCoord }): boolean => getVisibility(visibility, position) === 'visible';
  const targets = new Map<string, { position: HexCoord; foes: Unit[]; city?: City; barred?: boolean; camp?: BarbarianCamp }>();
  const at = (position: HexCoord) => {
    const key = hexKey(position);
    let target = targets.get(key);
    if (!target) targets.set(key, target = { position, foes: [] });
    return target;
  };
  for (const foe of foes) at(foe.position).foes.push(foe);
  for (const city of Object.values(state.cities)) {
    if (!isEnemyCity(state, civId, city.owner) || !inView(city)) continue;
    const target = at(city.position);
    target.city = city;
    target.barred = bystanderOn(state, civId, city.position);
  }
  for (const camp of Object.values(state.barbarianCamps)) if (inView(camp)) at(camp.position).camp = camp;
  return [...targets].sort(([left], [right]) => left.localeCompare(right)).map(([key, target]) => ({ ...target, opens: openings.get(key) ?? 0 }));
}

const isEnemyCity = (state: GameState, civId: string, owner: string): boolean =>
  owner !== civId && getMajorCiv(state.civilizations, owner) !== undefined && isAIHostileOwner(state, civId, owner);

function chainContext(field: GuardedField, state: GameState, delay: Delay): ChainContext {
  const context = field.contextFor(state);
  const foes = field.foesIn(state);
  const challenge = resolveOpponentChallenge(state);
  const moves = new Map<string, ReturnType<typeof getKnownMoves>>();
  const movesOf = (unit: Unit) => {
    let known = moves.get(unit.id);
    if (!known) moves.set(unit.id, known = getKnownMoves(state, unit, context.routing));
    return known;
  };
  const quiets = new Map<string, number>();
  const posts = field.postsIn(state);
  return {
    ...context, matrix: field.matrix, width: BEAM_WIDTH[challenge], delay,
    retreatHealth: OPPONENT_CHALLENGE_PROFILES[challenge].retreatHealthPercent,
    // A warship strikes from its station: one that sails into a fight leaves the ships and the shore behind it open.
    stances: unit => (domainOf(unit) === 'naval' ? [unit.position] : [unit.position, ...movesOf(unit).actable]),
    movementLeftAt: (unit, hex) => movesOf(unit).movementLeft.get(hexKey(hex)) ?? 0,
    postOf: unit => posts.get(unit.id),
    quiet(unit) {
      let quiet = quiets.get(unit.id);
      if (quiet !== undefined) return quiet;
      const post = posts.get(unit.id);
      quiet = post ? exposureAt(context, unit, post.city.position) : exposureAt(context, unit, unit.position) + delay(unit, unit.position);
      if (quiet > 0 && !post) {
        // straight-line: how far a blow would have to come, whatever the ground between
        const away = (hex: HexCoord): number => Math.min(...foes.map(foe => mapDistance(state.map, foe.position, hex)));
        quiet = Math.min(quiet, ...movesOf(unit).reachable
          .map(hex => ({ hex, delay: delay(unit, hex), away: away(hex) }))
          .sort((left, right) => left.delay - right.delay || right.away - left.away || hexKey(left.hex).localeCompare(hexKey(right.hex)))
          .slice(0, QUIET_TILES)
          .map(tile => exposureAt(context, unit, tile.hex) + tile.delay));
      }
      quiets.set(unit.id, quiet);
      return quiet;
    },
  };
}

/**
 * The best joint attack on each target in view. What happens far from a target does not change the fight over it, so
 * after an order only the fights near it are weighed again, whatever the size of the war.
 */
function createOutlook(civId: string, field: GuardedField, start: GameState, assault: Assault | null) {
  const delay = assaultDelay(field.contextFor(start), assault);
  const openings = assault?.openings ?? new Map<string, number>();
  const chains = new Map<string, { readonly position: HexCoord; readonly chain: KillChain | null }>();
  let board: ReadonlySet<{ readonly position: HexCoord }> = new Set();
  return {
    /** The attack worth most, by some of `units`. */
    best(state: GameState, units: readonly Unit[]): KillChain | null {
      const bears = (piece: { readonly position: HexCoord }, target: HexCoord): boolean =>
        mapDistance(state.map, piece.position, target) <= BEARING_RADIUS;
      const foes = field.foesIn(state);
      const before = board;
      board = new Set([...ownUnits(state, civId), ...foes, ...Object.values(state.cities), ...Object.values(state.barbarianCamps)]);
      const changed = [...board].filter(piece => !before.has(piece)).concat([...before].filter(piece => !board.has(piece)));
      for (const [key, { position }] of chains) if (changed.some(piece => bears(piece, position))) chains.delete(key);

      const context = chainContext(field, state, delay);
      let best: KillChain | null = null;
      for (const target of targetsIn(state, civId, foes, openings)) {
        const key = hexKey(target.position);
        const { chain } = chains.get(key)
          ?? { chain: bestChain(context, units.filter(unit => bears(unit, target.position)), target) };
        chains.set(key, { position: target.position, chain });
        if (chain && (!best || chain.worth > best.worth)) best = chain;
      }
      return best;
    },
    /** Weighs every fight afresh, once a unit could not do its part in one. */
    forget(): void { chains.clear(); },
  };
}

/**
 * Takes `unit` to where `step` acts from. An enemy's zone of control can stop it on the way, or leave it no movement to
 * strike or to walk into a city with.
 */
function takesPlace(turn: TurnUnderway, unit: Unit, { from, action }: ChainStep, why: AIDecisionWhy): boolean {
  if (hexKey(unit.position) === hexKey(from)) return true;
  if (!turn.order({ kind: 'move', unitId: unit.id, destination: from }, why)) return false;
  const arrived = entryOf(turn.state.units, unit.id);
  if (!arrived || hexKey(arrived.position) !== hexKey(from) || !canSpendUnitAction(arrived, turn.state.turn)) return false;
  const city = action.kind === 'capture-city' ? entryOf(turn.state.cities, action.cityId) : undefined;
  return !city || canStepIntoCity(turn.state, arrived, city);
}

/** Makes the best joint attack on the board, blow by blow, while one is worth making. `armed` gives who may take part. */
function fight(turn: TurnUnderway, civId: string, field: GuardedField, assault: Assault | null, armed: (state: GameState) => Unit[]): void {
  const outlook = createOutlook(civId, field, turn.state, assault);
  const refused = new Set<string>();
  for (let given = 0; given < MAX_ORDERS; given += 1) {
    const units = armed(turn.state).filter(unit => !unit.hasActed && (unit.airBase || unit.movementPointsLeft > 0) && !refused.has(unit.id));
    const best = units.length > 0 ? outlook.best(turn.state, units) : null;
    const step = best && best.worth > 0 ? best.steps[0] : undefined;
    const unit = step && entryOf(turn.state.units, step.unitId);
    if (!best || !unit) return;
    const why = because(best.terms);
    if (takesPlace(turn, unit, step, why) && turn.order(step.action, why)) continue;
    // Where somebody out of sight held the tile it wanted, it may strike from another. Otherwise it is out of the fight.
    if (!field.contextFor(turn.state).routing.shut.has(hexKey(step.from))) refused.add(unit.id);
    outlook.forget();
  }
}

type PlannedAssault = (staying: ReadonlySet<string>) => Assault | null;

/** Who keeps a city each this turn. Those `called` are the army's all the same: they set off when the assault is near. */
interface HomeWatch {
  readonly guards: ReadonlyMap<string, City>;
  readonly called: ReadonlySet<string>;
}

/**
 * Who keeps a city each while the army marches. An army that would not outlast the defence without them, and would with
 * those near enough to the enemy's city to join in, takes the ones it needs: guards that never left cost it 12 of every
 * 100 arena games (#2310). One whose way is shorter than the army's stays in its city until it has to leave to arrive
 * with the others (#2570). With no way to an enemy city, `waiting` says that the guards stay all the same.
 */
function guardsFor(
  context: BattleContext, held: ReadonlySet<string>, foes: readonly Unit[], planned: PlannedAssault, waiting: boolean,
): HomeWatch {
  const guards = chooseGuards(context, held, foes);
  const called = new Set<string>();
  if (guards.size === 0 || planned(new Set([...held, ...guards.keys()]))?.committed) return { guards, called };
  const everybody = planned(held);
  if (!everybody) return { guards: waiting ? guards : new Map(), called };
  const far = everybody.members.filter(({ unit, turns }) => guards.has(unit.id) && turns > GUARD_REACH_TURNS);
  const joined = far.length > 0 ? planned(new Set([...held, ...far.map(({ unit }) => unit.id)])) : everybody;
  if (!joined?.committed) return { guards, called };
  joined.members.forEach(({ unit }, index) => {
    const city = guards.get(unit.id);
    if (!city || index >= joined.takes) return;
    if (joined.pace > 0 && joined.turnsFrom(unit, city.position) <= joined.pace) called.add(unit.id);
    else guards.delete(unit.id);
  });
  return { guards, called };
}

/** Sends whoever a city needs into it, or on its way there, and returns them: they are the army's no longer. */
function manCities(turn: TurnUnderway, field: GuardedField): string[] {
  /** By another tile, where somebody out of sight stands on the first. */
  const walk = (unit: Unit, city: City, why: AIDecisionWhy): boolean => {
    const stop = stopOnTheWay(field.contextFor(turn.state), field.fightersIn(turn.state), unit, city);
    return stop !== undefined && (turn.order({ kind: 'move', unitId: unit.id, destination: stop }, why) || walk(unit, city, why));
  };
  return [...field.postsIn(turn.state)].flatMap(([unitId, { city, worth }]) => {
    const unit = entryOf(turn.state.units, unitId);
    if (!unit) return [];
    if (hexKey(unit.position) === hexKey(city.position)) {
      turn.claim(unitId);
      return [unitId];
    }
    return walk(unit, city, because({ 'a city kept from being walked into': worth })) ? [unitId] : [];
  });
}

export function coordinateTactics(
  state: GameState, civId: string, prepared: PreparedMajorCivPlan, held: ReadonlySet<string>, bus: EventBus,
): TurnUnderway {
  const { perception } = prepared;
  const routing = createOperationalRouting();
  const turn = beginCoordinatedTurn(state, civId, bus, routing);
  const board = createBattlefield(civId, perception, routing);

  const enemyCities = (): AssaultTarget[] => perception.knownCities.flatMap(({ id, position, owner }) =>
    position && isEnemyCity(turn.state, civId, owner) && turn.state.cities[id]?.owner !== civId ? [{ id, position }] : []);
  const planned: PlannedAssault = staying => {
    const army = fighters(turn.state, civId, staying).filter(unit => domainOf(unit) === 'land');
    const [lead] = army;
    if (!lead || army.length < MIN_ARMY) return null;
    const context = board.contextFor(turn.state);
    const foes = board.fightersIn(turn.state);
    return planAssault(context, groundFor(context, lead, foes), army, enemyCities(), foes);
  };
  const convoy = (staying: ReadonlySet<string>, walking: Assault | null) =>
    gatherConvoy(turn.state, civId, staying, new Set(walking?.members.map(({ unit }) => unit.id)));

  const { ships } = convoy(held, null);
  const loaded = ships.filter(ship => (ship.cargoUnitIds?.length ?? 0) > 0);
  lookAhead(turn, civId, held, {
    targets: enemyCities().map(({ position }) => position),
    waters: loaded.map(({ position }) => position),
  });

  // With no enemy city found yet, the soldiers are the home guard's, and those it does not need go looking for one. With
  // ships to cross in, the convoy chooses who stays at home.
  const waiting = enemyCities().length > 0 && ships.length === 0;
  const { guards, called } = guardsFor(board.contextFor(turn.state), held, board.fightersIn(turn.state), planned, waiting);
  const field: GuardedField = { ...board, postsIn: watchCities(board.contextFor, held, guards) };
  /** Those of `posted` the army cannot count on: a guard it has called up is one of its own, unless its city is in danger. */
  const lostToTheArmy = (posted: Iterable<string>): string[] => {
    const posts = field.postsIn(turn.state);
    return [...posted].filter(id => !called.has(id) || (posts.get(id)?.raiders.size ?? 0) > 0);
  };

  // With soldiers at sea, the warships wait to be told which of them sail along: one that has fired cannot.
  const guarding = loaded.length > 0;
  fight(turn, civId, field, planned(new Set([...held, ...lostToTheArmy(field.postsIn(turn.state).keys())])), now => [
    ...fighters(now, civId, held).filter(unit => !guarding || domainOf(unit) !== 'naval'),
    ...strikeWings(now, civId, held),
  ]);

  const manning = manCities(turn, field);
  const staying = new Set([...held, ...manning]);
  const assault = planned(new Set([...held, ...lostToTheArmy(manning)]));
  const forces = convoy(staying, assault);
  const [lead] = forces.soldiers;
  const foes = field.fightersIn(turn.state).filter(foe => domainOf(foe) === 'land');
  const beachhead = lead
    ? sailAndLand(field.contextFor, turn, groundFor(field.contextFor(turn.state), lead, foes), forces, enemyCities(), foes)
    : null;
  if (guarding) fight(turn, civId, field, assault, now => fighters(now, civId, held).filter(unit => domainOf(unit) === 'naval'));

  if (assault) marchAssault(field.contextFor, turn, { ...assault, members: assault.members.filter(({ unit }) => !staying.has(unit.id)) });
  baseForward(field.contextFor, turn, civId, held, [assault?.target, beachhead].flatMap(target => (target ? [target.position] : [])));
  return turn;
}

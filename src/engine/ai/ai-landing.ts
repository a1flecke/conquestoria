/**
 * #2308: an army that crosses the sea together. Sent one at a time, soldiers came ashore one at a time and died one at
 * a time, and a loaded ship waited alone in reach of a pirate (#1877). Here the soldiers with no way to walk to the
 * enemy meet at one shore, cross as one convoy and land in the same turn. Where an enemy could strike a transport, a
 * warship goes ahead to its tile and takes the blow. With no warship to do so, the soldiers stay ashore for as long as
 * the ship would probably be lost with them.
 *
 * Nothing is remembered between rounds. What the convoy does next is read off the board each time: somebody can still
 * be fetched, or it crosses, or it is near enough to land.
 */
import type { GameState, HexCoord, Unit } from '@/core/types';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { getNavalEnduranceStatus } from '@/systems/naval-endurance';
import { entryOf, requireIndex } from '@/kernel/record-entry';
import {
  canLoadUnitOntoTransport, canUnloadUnitFromTransport, getTransportCapacity, getTransportCargo, getTransportCargoUsed, getUnitCargoSize,
} from '@/systems/transport-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { approachField, turnsToStrike, walkerOf, type ApproachField, type ApproachGround, type Walker } from './ai-approach-field';
import { DEFENCE_RADIUS, outlasts, type AssaultTarget, type BattleContext } from './ai-assault';
import { battleOdds } from './ai-battle-odds';
import type { TurnUnderway } from './ai-coordinated-turn';
import { takeFeasible } from './ai-feasible-shortlist';
import { sailingSteps } from './ai-known-sea';
import { getKnownMoves } from './ai-operational-routing';
import { visibleForeignUnitKeys } from './ai-path-knowledge';
import { exposureAt, worthOf } from './ai-tactics-ranking';
import { PTE } from './ai-value-model';
import { because, sumOf, type AIDecisionWhy, type AITerms } from './ai-decision-why';

/** Movement points from the city within which a force comes ashore: four turns on foot. */
const LANDING_REACH = 8;
/** Water this near a city may lead to such a shore. */
const LANDING_RADIUS = 5;
/** Enemy cities weighed as targets, the soonest reached first. */
const MAX_TARGETS = 3;
/** Fewer soldiers than this do not set out, and a beach with room for this many is large enough. */
const MIN_FORCE = 2;
const BOATLOAD = 3;
/** A soldier more hurt than this stays and heals. */
const FIT_TO_SAIL = 60;
/** Soldiers this near a shore can meet a ship there, and turns the ships wait for them. */
const MEETING_RADIUS = 6;
const MEETING_TURNS = 3;
/** Shores whose ground is searched for a way to them. */
const MEETING_CHECKS = 3;
/** A loaded convoy that cannot land this turn waits this many steps off the beach. */
const STANDOFF_STEPS = 4;
/** Turns each enemy near the beach, and each spot the beach lacks, is worth sailing on for. */
const TURNS_PER_FOE = 1;
const TURNS_PER_SPOT = 1.5;
/** A warship this many steps away can still join the convoy. */
const ESCORT_REACH = 12;

const domainOf = (unit: Unit) => UNIT_DEFINITIONS[unit.type].domain ?? 'land';
const isLand = (terrain: string | undefined): boolean => terrain !== undefined && terrain !== 'coast' && terrain !== 'ocean';
const isFighter = (unit: Unit): boolean => hasAICombatRole(unit.type) && !unit.committedToRouteId;
/** Soldiers who walk together to a place next to something: as fast as the slowest of them. */
const partyOf = (soldiers: readonly Unit[]): Walker =>
  ({ range: 1, points: Math.min(...soldiers.map(soldier => walkerOf(soldier).points)) });

export interface LandingForces {
  readonly ships: readonly Unit[];
  /** Soldiers aboard those ships, and those ashore who may leave home and have nobody to walk to. */
  readonly soldiers: readonly Unit[];
  readonly warships: readonly Unit[];
}

/**
 * Who may cross: the ships that carry nobody but soldiers, the soldiers with nobody in `walking` to go with, and the
 * warships that need not go home first. The weakest soldier in or beside each own city stays with it, unless one of
 * `held` stands there already.
 */
export function gatherConvoy(state: GameState, civId: string, held: ReadonlySet<string>, walking: ReadonlySet<string>): LandingForces {
  const everybody = (state.civilizations[civId]?.units ?? []).flatMap(id => entryOf(state.units, id) ?? []);
  const own = everybody.filter(unit => !unit.airBase && !held.has(unit.id));
  const isSoldier = (unit: Unit): boolean => domainOf(unit) === 'land' && isFighter(unit);
  const kept = new Set(everybody.filter(unit => held.has(unit.id) && !unit.transportId && isSoldier(unit)).map(unit => hexKey(unit.position)));
  const ships = own.filter(unit => getTransportCapacity(unit) > 0 && getTransportCargo(state, unit.id).every(isSoldier))
    .sort((left, right) => left.id.localeCompare(right.id));
  const sailing = new Set(ships.map(ship => ship.id));
  const soldiers = own.filter(unit => isSoldier(unit) && !walking.has(unit.id) && (!unit.transportId || sailing.has(unit.transportId)));
  const might = (unit: Unit): number => UNIT_DEFINITIONS[unit.type].strength * unit.health;
  const guards = new Set<string>();
  for (const cityId of state.civilizations[civId]?.cities ?? []) {
    const city = entryOf(state.cities, cityId);
    const [weakest] = city && !kept.has(hexKey(city.position)) ? soldiers
      .filter(unit => !unit.transportId && !guards.has(unit.id) && mapDistance(state.map, unit.position, city.position) <= 1)
      .sort((left, right) => might(left) - might(right) || left.id.localeCompare(right.id)) : [];
    if (weakest) guards.add(weakest.id);
  }
  return {
    ships, soldiers: soldiers.filter(unit => !guards.has(unit.id)),
    warships: own.filter(unit => domainOf(unit) === 'naval' && isFighter(unit) && getTransportCapacity(unit) === 0
      && getNavalEnduranceStatus(unit) !== 'depleted'),
  };
}

interface Beach {
  readonly target: AssaultTarget;
  /** The water the ships make for, and how many soldiers can go ashore from it at once. */
  readonly water: HexCoord;
  readonly spots: number;
  /** The ground around the city, by the way left to it. */
  readonly ashore: ApproachField;
  readonly committed: boolean;
}

const turnsAtSea = (ship: Unit, steps: number | undefined): number =>
  (steps ?? Infinity) / UNIT_DEFINITIONS[ship.type].movementPoints;

/** The sea as each kind of hull among `ships` sails it, outward from where those ships are. */
function seaAround(ground: ApproachGround, ships: readonly Unit[]): (water: HexCoord) => number {
  const byHull = new Map(ships.map(ship => [ship.type, ship]));
  const fields = [...byHull.values()].map(ship => ({
    ship, steps: sailingSteps(ground.map, ship.type, ships.filter(other => other.type === ship.type).map(other => other.position)),
  }));
  return water => Math.min(...fields.map(({ ship, steps }) => turnsAtSea(ship, steps.get(hexKey(water)))));
}

/** Where the force does best to come ashore, over the enemy cities its ships can get near. */
function chooseBeach(
  context: BattleContext, ground: ApproachGround, { ships, soldiers }: LandingForces,
  targets: readonly AssaultTarget[], foes: readonly Unit[],
): Beach | null {
  if (soldiers.length === 0) return null;
  const { map } = ground;
  const sail = seaAround(ground, ships);
  const wanted = Math.min(BOATLOAD, soldiers.length);
  const [best] = targets
    .map(target => ({ target, sail: Math.min(...mapHexesInRange(map, target.position, LANDING_RADIUS).map(sail)) }))
    .filter(({ sail: turns }) => Number.isFinite(turns))
    .sort((left, right) => left.sail - right.sail || left.target.id.localeCompare(right.target.id))
    // shortlist-cut: every city here has water the ships can sail to; the beaches of the three nearest decide
    .slice(0, MAX_TARGETS)
    .flatMap(({ target }) => {
      const ashore = approachField(ground, target.position, partyOf(soldiers), LANDING_REACH);
      const defence = foes.filter(foe => mapDistance(map, foe.position, target.position) <= DEFENCE_RADIUS);
      const odds = battleOdds(context.state, context.actorId, soldiers, defence).at(-1);
      const committed = odds !== undefined && outlasts(context, odds);
      const waters = new Map<string, { water: HexCoord; march: number; spots: number }>();
      for (const key of ashore.left.keys()) {
        const land = requireIndex(map.tiles, key).coord;
        for (const water of mapNeighbors(map, land)) {
          if (!Number.isFinite(sail(water))) continue;
          const beach = waters.get(hexKey(water)) ?? { water, march: 0, spots: 0 };
          waters.set(hexKey(water), { water, march: beach.march + 1 + turnsToStrike(ashore, land), spots: beach.spots + 1 });
        }
      }
      return [...waters.values()].map(({ water, march, spots }) => ({
        target, water, spots, ashore, committed,
        turns: march / spots + sail(water) + TURNS_PER_SPOT * Math.max(0, wanted - spots)
          + TURNS_PER_FOE * foes.filter(foe => mapDistance(map, foe.position, water) <= DEFENCE_RADIUS).length,
      }));
    })
    .sort((left, right) => Number(right.committed) - Number(left.committed) || left.turns - right.turns
      || left.target.id.localeCompare(right.target.id) || hexKey(left.water).localeCompare(hexKey(right.water)));
  return best ?? null;
}

/** Where a ship ends its turn, the warship that goes there first, and what it risks there, in PTE. */
interface Berth {
  readonly hex: HexCoord;
  readonly escort?: Unit;
  readonly risk: number;
  /** What the escort's company spares the ship, less what it risks itself. */
  readonly spared: number;
  readonly terms: AITerms;
}

/** Where a ship and the soldiers meet. Stepping aboard from the shore is to a field what striking from there is. */
interface Meeting { readonly water: HexCoord; readonly way: ApproachField }

/** Turns until `soldier` can step aboard. */
const turnsToBoard = ({ way }: Meeting, soldier: Unit): number => turnsToStrike(way, soldier.position);

/** The shore where `ships` and the soldiers still on land meet soonest, or `null` when nobody can be there in time. */
function chooseMeeting(ground: ApproachGround, ships: readonly Unit[], waiting: readonly Unit[], beach: Beach): Meeting | null {
  const { map } = ground;
  const sail = seaAround(ground, ships);
  const [lead] = ships;
  if (!lead) return null;
  const across = sailingSteps(map, lead.type, [beach.water]);
  const waters = new Map(waiting.flatMap(soldier => mapHexesInRange(map, soldier.position, MEETING_RADIUS).map(hex => [hexKey(hex), hex] as const)));
  const ranked = [...waters].flatMap(([key, water]) => {
    const turns = sail(water) + turnsAtSea(lead, across.get(key));
    if (!Number.isFinite(turns) || !mapNeighbors(map, water).some(hex => entryOf(map.tiles, hexKey(hex)) && !across.has(hexKey(hex)))) return [];
    const march = waiting.reduce((sum, { type, position }) =>
      sum + mapDistance(map, position, water) / UNIT_DEFINITIONS[type].movementPoints, 0) / waiting.length;
    return [{ water, key, turns: turns + march }];
  }).sort((left, right) => left.turns - right.turns || left.key.localeCompare(right.key));
  let found: Meeting | null = null;
  takeFeasible(ranked, {
    want: 1, maxChecks: MEETING_CHECKS,
    isFeasible: ({ water }) => {
      const meeting = { water, way: approachField(ground, water, partyOf(waiting), LANDING_REACH) };
      if (!waiting.some(soldier => turnsToBoard(meeting, soldier) <= MEETING_TURNS)) return false;
      found = meeting;
      return true;
    },
  });
  return found;
}

/**
 * One convoy's turn, and the city it is for. `contextFor` gives what a state is worth and how dangerous it is; `foes`
 * are the enemy fighters on land that the civilization knows of.
 */
export function sailAndLand(
  contextFor: (state: GameState) => BattleContext,
  turn: TurnUnderway,
  ground: ApproachGround,
  forces: LandingForces,
  targets: readonly AssaultTarget[],
  foes: readonly Unit[],
): AssaultTarget | null {
  const now = (unit: Unit): Unit => entryOf(turn.state.units, unit.id) ?? unit;
  const { ships, warships } = forces;
  const room = (ship: Unit) => getTransportCapacity(ship) - getTransportCargoUsed(turn.state, ship.id);
  const aboard = forces.soldiers.filter(soldier => soldier.transportId);
  let places = ships.reduce((sum, ship) => sum + room(ship), 0);
  const called = forces.soldiers
    .filter(soldier => !soldier.transportId && soldier.health >= FIT_TO_SAIL)
    .filter(soldier => (places -= getUnitCargoSize(soldier)) >= 0);
  const soldiers = [...aboard, ...called];
  if (ships.length === 0 || (soldiers.length < MIN_FORCE && aboard.length === 0)) return null;
  const beach = chooseBeach(contextFor(turn.state), ground, { ...forces, soldiers }, targets, foes);
  if (!beach || (!beach.committed && aboard.length === 0)) return null;

  /**
   * Takes `unit` to `destination`. `false` when it is refused, because somebody out of sight stands there. That tile is
   * shut then, and whoever chose it chooses again.
   */
  const go = (unit: Unit, destination: HexCoord, why: AIDecisionWhy): boolean => {
    turn.claim(unit.id);
    return hexKey(now(unit).position) === hexKey(destination) || turn.order({ kind: 'move', unitId: unit.id, destination }, why);
  };
  const canMove = (unit: Unit): boolean => !unit.hasActed && unit.movementPointsLeft > 0;
  const tilesOf = (unit: Unit): HexCoord[] => [unit.position,
    ...(canMove(unit) ? getKnownMoves(turn.state, unit, contextFor(turn.state).routing).reachable : [])];

  // The warships no transport has called yet, and the tile each of the others covers.
  const free = new Set(warships.map(ship => ship.id));
  const covered = new Map<string, string>();
  const cover = (hex: HexCoord): Unit | null => entryOf(turn.state.units, covered.get(hexKey(hex)) ?? '') ?? null;
  const stepsTo = (hull: Unit, hex: HexCoord): ReadonlyMap<string, number> => sailingSteps(ground.map, hull.type, [hex]);
  /** The warship that is with `ship` already, or the nearest one that could come. */
  const escortOf = (ship: Unit): Unit | undefined => cover(ship.position) ?? [...free].flatMap(id => {
    const warship = entryOf(turn.state.units, id);
    const steps = warship && stepsTo(warship, warship.position).get(hexKey(ship.position));
    return warship && steps !== undefined && steps <= ESCORT_REACH ? [{ warship, steps }] : [];
  }).sort((left, right) => left.steps - right.steps || left.warship.id.localeCompare(right.warship.id)).at(0)?.warship;
  const send = (escort: Unit, hex: HexCoord, worth: number): boolean => {
    const from = hexKey(now(escort).position);
    if (!go(escort, hex, because({ 'a ship to guard': worth }))) return false;
    free.delete(escort.id);
    covered.delete(from);
    covered.set(hexKey(now(escort).position), escort.id);
    return true;
  };

  /** Where `ship` does best to end the turn, by what a tile is worth to it (`aim` says as what) and what it risks there. */
  const berthFor = (ship: Unit, aim: string, worthAt: (hex: HexCoord) => number): Berth | null => {
    const context = contextFor(turn.state);
    const escort = escortOf(ship);
    const reach = new Set(escort ? tilesOf(escort).map(hexKey) : []);
    let best: Berth | null = null;
    for (const hex of tilesOf(ship)) {
      const worth = worthAt(hex) - (hexKey(hex) === hexKey(ship.position) ? 0 : PTE.stir);
      if (!Number.isFinite(worth)) continue;
      const alone = exposureAt(context, ship, hex, cover(hex));
      const together = escort && alone > 0 && reach.has(hexKey(hex))
        ? exposureAt(context, ship, hex, escort) + exposureAt(context, escort, hex, null) : Infinity;
      const risk = Math.min(together, alone);
      const berth = { hex, risk, spared: alone - risk, terms: { [aim]: worth, 'danger at sea': -risk }, ...(together < alone ? { escort } : {}) };
      const lead = best ? sumOf(berth.terms) - sumOf(best.terms) : 1;
      if (!best || lead > 0 || (lead === 0 && hexKey(hex).localeCompare(hexKey(best.hex)) < 0)) best = berth;
    }
    return best;
  };
  const moor = (ship: Unit, { hex, escort, spared, terms }: Berth): boolean =>
    (!escort || send(escort, hex, spared)) && go(ship, hex, because({ 'the soldiers it carries': PTE.board, ...terms }));
  /** The next stop of `ship` on its way to `goal`, no nearer than `standoff` steps. */
  const nextStop = (ship: Unit, goal: HexCoord, standoff: number): Berth | null => {
    const steps = stepsTo(ship, goal);
    // Every turn at sea costs each soldier aboard a turn of the war.
    const perStep = PTE.advance * Math.max(1, ship.cargoUnitIds?.length ?? 0) / UNIT_DEFINITIONS[ship.type].movementPoints;
    return berthFor(ship, 'the time at sea', hex => {
      const left = steps.get(hexKey(hex)) ?? Infinity;
      return -perStep * Math.max(left, standoff) - PTE.aheadOfForce * Math.max(0, standoff - left);
    });
  };
  const standoffOf = (ship: Unit): number => Math.min(STANDOFF_STEPS, UNIT_DEFINITIONS[ship.type].movementPoints);

  let board: GameState | undefined;
  let taken: ReadonlySet<string> = new Set();
  /** The tiles somebody already stands on, as far as this side can see. */
  const occupied = (): ReadonlySet<string> => {
    if (board !== turn.state) {
      board = turn.state;
      const own = Object.values(board.units).filter(unit => unit.owner === ground.owner && !unit.transportId);
      taken = new Set([...visibleForeignUnitKeys(board, ground.owner), ...own.map(unit => hexKey(unit.position))]);
    }
    return taken;
  };
  const spotsBy = (water: HexCoord, onLand: (key: string) => boolean): HexCoord[] =>
    mapNeighbors(ground.map, water).filter(hex => onLand(hexKey(hex)) && !occupied().has(hexKey(hex)));
  /** Puts `soldier` ashore from `ship` on the tile that is worth most to it. */
  const unload = (ship: Unit, soldier: Unit, worthAt: (hex: HexCoord) => AITerms, onLand: (key: string) => boolean): void => {
    const [spot] = spotsBy(now(ship).position, onLand)
      .filter(hex => canUnloadUnitFromTransport(turn.state, ship.id, soldier.id, hex).ok)
      .map(hex => ({ hex, terms: worthAt(hex) }))
      .sort((left, right) => sumOf(right.terms) - sumOf(left.terms) || hexKey(left.hex).localeCompare(hexKey(right.hex)));
    if (spot) turn.order({ kind: 'unload', unitId: soldier.id, destination: spot.hex }, because({ 'getting ashore': PTE.land, ...spot.terms }));
  };

  /** Brings the warship that could guard `ship` nearer, when it is too far off to do so this turn. */
  const summon = (ship: Unit): void => {
    const escort = escortOf(ship);
    if (!escort || cover(ship.position)) return;
    const steps = stepsTo(escort, ship.position);
    const [nearest] = tilesOf(escort).map(hex => ({ hex, left: steps.get(hexKey(hex)) ?? Infinity }))
      .sort((left, right) => left.left - right.left || hexKey(left.hex).localeCompare(hexKey(right.hex)));
    if (nearest && !send(escort, nearest.hex, worthOf(contextFor(turn.state), ship))) summon(ship);
  };

  /** Sails `ship` on its way to `goal`. When it would risk more than the city is worth, whoever can get off does first. */
  const sail = (ship: Unit, goal: HexCoord, standoff: number): void => {
    let berth = nextStop(ship, goal, standoff);
    if (berth && berth.risk > PTE.city) {
      for (const soldier of getTransportCargo(turn.state, ship.id).filter(canMove)) {
        const context = contextFor(turn.state);
        unload(ship, soldier, hex => ({ 'danger ashore': -exposureAt(context, { ...soldier, transportId: undefined }, hex) }), key => isLand(entryOf(ground.map.tiles, key)?.terrain));
      }
      // An empty ship waits for them near where they left it.
      berth = getTransportCargo(turn.state, ship.id).length > 0 ? nextStop(now(ship), goal, standoff) : nextStop(now(ship), ship.position, 0);
      if (!berth?.escort) summon(ship);
    }
    if (berth && !moor(now(ship), berth)) sail(now(ship), goal, standoff);
  };

  /** Whether `ship` may put to sea with everybody it has room for: it would not risk more than the city is worth. */
  const mayLoad = (ship: Unit): boolean => {
    const crew = called.filter(soldier => !now(soldier).transportId).slice(0, room(ship)).map(soldier => soldier.id);
    const berth = nextStop({ ...ship, cargoUnitIds: [...(ship.cargoUnitIds ?? []), ...crew] }, beach.water, standoffOf(ship));
    return berth !== null && berth.risk <= PTE.city;
  };
  const embark = (soldier: Unit): boolean => {
    const ship = ships.map(now).find(candidate => canLoadUnitOntoTransport(turn.state, soldier.id, candidate.id).ok && mayLoad(candidate));
    return ship !== undefined && turn.order({ kind: 'load', unitId: soldier.id, transportId: ship.id }, because({ 'the passage to its target': PTE.board }));
  };
  /** Brings `soldier` nearer to where it can step aboard, out of harm's way where there is a choice. */
  const walkTo = (meeting: Meeting, soldier: Unit): void => {
    const context = contextFor(turn.state);
    const [nearest] = tilesOf(now(soldier))
      .map(hex => ({ hex, left: meeting.way.left.get(hexKey(hex)) ?? Infinity }))
      .filter(tile => Number.isFinite(tile.left))
      .sort((one, other) => one.left - other.left
        || exposureAt(context, soldier, one.hex) - exposureAt(context, soldier, other.hex) || hexKey(one.hex).localeCompare(hexKey(other.hex)));
    if (nearest && !go(soldier, nearest.hex, because({
      'nearer to its ship': PTE.advance, 'danger there': -exposureAt(context, soldier, nearest.hex),
    }))) walkTo(meeting, soldier);
  };

  // 1. While somebody can still come aboard in time, the ships that have room wait for them.
  const roomy = ships.filter(ship => room(ship) > 0);
  const meeting = called.length > 0 ? chooseMeeting(ground, roomy, called, beach) : null;
  if (meeting) {
    for (const ship of roomy) sail(now(ship), meeting.water, 0);
    for (const soldier of [...called].sort((left, right) => turnsToBoard(meeting, left) - turnsToBoard(meeting, right) || left.id.localeCompare(right.id))) {
      if (!Number.isFinite(turnsToBoard(meeting, soldier))) continue;
      turn.claim(soldier.id);
      if (!canMove(now(soldier)) || embark(soldier)) continue;
      walkTo(meeting, soldier);
      embark(soldier);
    }
    for (const ship of roomy.map(now)) if (room(ship) > 0 && !mayLoad(ship)) summon(ship);
    const stillComing = called.some(soldier => !now(soldier).transportId && turnsToBoard(meeting, now(soldier)) <= MEETING_TURNS);
    if (stillComing && roomy.some(ship => room(ship) > 0)) {
      for (const ship of ships) if (getTransportCargo(turn.state, ship.id).length > 0) turn.claim(ship.id);
      return beach.target;
    }
  }

  // 2. The whole convoy lands at once, or waits off the beach until it can.
  const convoy = ships.filter(ship => getTransportCargo(turn.state, ship.id).length > 0);
  const fresh = (ship: Unit) => getTransportCargo(turn.state, ship.id).filter(canMove);
  const onBeach = (key: string): boolean => beach.ashore.left.has(key);
  const ready = convoy.every(ship => {
    const wanted = Math.min(beach.spots, fresh(ship).length);
    return wanted > 0 && tilesOf(now(ship)).some(water => spotsBy(water, onBeach).length >= wanted);
  });
  for (const ship of convoy) {
    if (ready) comeAshore(now(ship));
    else sail(now(ship), beach.water, standoffOf(ship));
  }
  return beach.target;

  /** Brings a ship to where most of its soldiers can go ashore at once, on the best ground, and puts them there. */
  function comeAshore(ship: Unit): void {
    if (!beach) return;
    const context = contextFor(turn.state);
    const crew = [...fresh(ship)].sort((left, right) => worthOf(context, right) - worthOf(context, left) || left.id.localeCompare(right.id));
    const [first] = crew;
    if (!first) return;
    const landingTerms = (soldier: Unit, hex: HexCoord): AITerms => ({
      'turns from the assault': -PTE.advance * turnsToStrike(beach.ashore, hex),
      'danger ashore': -exposureAt(context, { ...soldier, transportId: undefined }, hex),
    });
    const landings = new Map(tilesOf(ship).map(water => {
      const spots = spotsBy(water, onBeach).map(hex => sumOf(landingTerms(first, hex))).sort((left, right) => right - left).slice(0, crew.length);
      return [hexKey(water), { landed: spots.length, worth: spots.reduce((sum, worth) => sum + worth, 0) }] as const;
    }));
    if (landings.size === 0) return;
    const most = Math.max(...[...landings.values()].map(({ landed }) => landed));
    // Whoever finds no room on the beach stays aboard.
    const berth = berthFor({ ...ship, cargoUnitIds: ship.cargoUnitIds?.slice(most) }, 'the ground ashore', water => {
      const landing = landings.get(hexKey(water));
      return landing?.landed === most ? landing.worth : -Infinity;
    });
    if (!berth) return;
    if (!moor(ship, berth)) return comeAshore(now(ship));
    for (const soldier of crew) unload(ship, soldier, hex => landingTerms(soldier, hex), onBeach);
  }
}

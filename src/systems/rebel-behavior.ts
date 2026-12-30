/**
 * #2312: what a band that rose against a city does each round. It wrecks what the city works, falls on whoever is
 * caught alone, presses the city itself, and breaks up when it is crushed. It never walks into a city and never goes
 * farther than the ground a revolt is judged on, and nothing about it is stored: each round reads the board.
 */
import type { City, GameState, HexCoord, Unit } from '@/core/types';
import { resolveChallengeForCiv, withUnit } from '@/domain/civs';
import { perceiveLocally } from '@/domain/visibility';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { publish, type EventBus } from '@/kernel/event-bus';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { canUnitAttackTarget } from './attack-targeting';
import { REVOLT_REBEL_RADIUS } from './faction-unrest-model';
import { chooseFocusTarget, isWorthStriking, type NpcWorldSenses, routeNpcUnitFullTurn } from './npc-tactics-shared';
import { resolveWorldActorAttack, walkNpcRoute } from './npc-world-actions';
import type { CombatCommandPort } from './combat-command-port';
import type { MovementCommandPort } from './movement-command-port';
import { createNpcWorldSenses } from './npc-world-senses';
import { applyPillageToState, canPillageTile } from './pillage-system';
import { resetUnitTurn } from './unit-lifecycle';
import { getBlockingMapEntityKeysForOwner } from './unit-movement-legality';
import { removeUnits } from './unit-removal-system';

const REBELS = 'rebels';
const REBEL_SIGHT = 4;
/** At this health, with a soldier on top of it, a band breaks up. */
const COLLAPSE_HEALTH = 15;
const RETREAT_HEALTH = 50;
const REST_HEALTH = 60;
const REST_HEAL = 10;

/** Gentler on Explorer: it spares civilians, only takes blows in its favour and burns little. */
const REBEL_CHALLENGE = {
  explorer: { minTrade: 1, harmsCivilians: false, pillagesPerCity: 1 },
  standard: { minTrade: 0.75, harmsCivilians: true, pillagesPerCity: Number.POSITIVE_INFINITY },
  veteran: { minTrade: 0.6, harmsCivilians: true, pillagesPerCity: Number.POSITIVE_INFINITY },
} as const;

function isSoldier(unit: Unit): boolean {
  return UNIT_DEFINITIONS[unit.type].strength > 0;
}

/** The city a band rose against: the nearest one a living empire holds. */
function originCity(state: GameState, from: HexCoord): City | undefined {
  return Object.values(state.cities)
    .filter(city => {
      const owner = state.civilizations[city.owner];
      return owner !== undefined && !owner.isEliminated;
    })
    // straight-line: which city the band rose against
    .sort((a, b) =>
      mapDistance(state.map, from, a.position) - mapDistance(state.map, from, b.position)
      || a.id.localeCompare(b.id))[0];
}

function nearestCoord(state: GameState, from: HexCoord, coords: readonly HexCoord[]): HexCoord | undefined {
  // straight-line: every candidate is within the few tiles of one city
  return [...coords].sort((a, b) =>
    mapDistance(state.map, from, a) - mapDistance(state.map, from, b) || hexKey(a).localeCompare(hexKey(b)))[0];
}

interface Band {
  unit: Unit;
  city: City;
  hostiles: Unit[];
  soldiers: Unit[];
  senses: NpcWorldSenses;
}

function senseBand(state: GameState, unit: Unit, city: City): Band {
  const senses = createNpcWorldSenses(state, REBELS);
  const view = perceiveLocally('rebel', state.map, Object.values(state.units), {
    actorId: REBELS,
    origins: [unit.position, city.position],
    radius: REBEL_SIGHT,
    isOwn: owner => owner === REBELS,
  });
  const hostiles = view.foreignUnits
    .filter(other => other.owner === city.owner && !other.transportId && !other.airBase && Number.isFinite(other.health) && other.health > 0 && !senses.isHidden(other))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { unit, city, hostiles, soldiers: hostiles.filter(isSoldier), senses };
}

function canStandFor(state: GameState, band: Band): (coord: HexCoord) => boolean {
  const occupied = new Set(Object.values(state.units)
    .filter(other => other.id !== band.unit.id && !other.transportId && !other.airBase && Number.isFinite(other.health) && other.health > 0)
    .map(other => hexKey(other.position)));
  const blocked = getBlockingMapEntityKeysForOwner(state, REBELS);
  const cities = new Set(Object.values(state.cities).map(city => hexKey(city.position)));
  const leash = Math.max(REVOLT_REBEL_RADIUS, mapDistance(state.map, band.unit.position, band.city.position));
  return coord => {
    const key = hexKey(coord);
    const terrain = state.map.tiles[key]?.terrain;
    return terrain !== undefined && terrain !== 'ocean' && terrain !== 'coast' && terrain !== 'mountain'
      && !occupied.has(key) && !blocked.has(key) && !cities.has(key)
      && mapDistance(state.map, coord, band.city.position) <= leash;
  };
}

function march(state: GameState, band: Band, goal: HexCoord, bus: EventBus, movementPort?: MovementCommandPort): GameState {
  const route = routeNpcUnitFullTurn(state.map, band.unit, goal, {
    canEnter: canStandFor(state, band),
    stopsOn: band.senses.zoneOfControlKeys(band.unit),
  });
  return route ? walkNpcRoute(state, band.unit.id, route.path, bus, movementPort) : state;
}

/** One step that puts more ground between a failing band and the nearest soldier. */
function fallBack(state: GameState, band: Band, bus: EventBus, movementPort?: MovementCommandPort): GameState {
  // straight-line: distance from the blades beside it, a step away
  const gap = (coord: HexCoord) => Math.min(...band.soldiers.map(soldier => mapDistance(state.map, coord, soldier.position)));
  const canStand = canStandFor(state, band);
  const step = mapNeighbors(state.map, band.unit.position)
    .filter(coord => canStand(coord) && gap(coord) > gap(band.unit.position))
    .sort((a, b) => gap(b) - gap(a) || hexKey(a).localeCompare(hexKey(b)))[0];
  return step ? walkNpcRoute(state, band.unit.id, [step], bus, movementPort) : state;
}

/** Where a band with nothing in reach goes: something to burn, else someone alone, else the city. */
function marchingGoal(state: GameState, band: Band): HexCoord {
  const { unit, city, hostiles, soldiers } = band;
  const toBurn = mapHexesInRange(state.map, city.position, REVOLT_REBEL_RADIUS).filter(coord => {
    const tile = state.map.tiles[hexKey(coord)];
    return tile?.owner === city.owner && canPillageTile(tile, REBELS);
  });
  const alone = hostiles
    .filter(other => mapDistance(state.map, other.position, city.position) <= REVOLT_REBEL_RADIUS
      && !soldiers.some(soldier =>
        soldier.id !== other.id && mapDistance(state.map, soldier.position, other.position) <= 1))
    .map(other => other.position);
  return nearestCoord(state, unit.position, toBurn)
    ?? nearestCoord(state, unit.position, alone)
    ?? city.position;
}

export function processRebelTurn(
  state: GameState,
  bus: EventBus,
  movementPort?: MovementCommandPort,
  combatPort?: CombatCommandPort,
): GameState {
  const bandIds = Object.values(state.units)
    .filter(unit => unit.owner === REBELS && !unit.transportId && !unit.airBase && Number.isFinite(unit.health) && unit.health > 0)
    .map(unit => unit.id)
    .sort();
  let next = state;
  for (const id of bandIds) {
    const unit = next.units[id];
    if (unit) next = withUnit(next, resetUnitTurn(unit));
  }

  const burnedByCity = new Map<string, number>();
  for (const id of bandIds) {
    const unit = next.units[id];
    if (!unit || !Number.isFinite(unit.health) || unit.health <= 0 || !isSoldier(unit)) continue;
    const city = originCity(next, unit.position);
    if (!city) continue;
    // The city left with the rebels' cause: they are its people now.
    const secession = next.civilizations[city.owner]?.breakaway;
    if (secession?.status === 'secession' && secession.originCityId === city.id) {
      next = removeUnits(next, [id], { reason: 'eliminated', bus }).state;
      continue;
    }

    const band = senseBand(next, unit, city);
    const tuning = REBEL_CHALLENGE[resolveChallengeForCiv(next, city.owner)];
    const beside = (coord: HexCoord, reach: number) => band.soldiers.some(soldier =>
      mapDistance(next.map, coord, soldier.position) <= reach);
    if (unit.health <= COLLAPSE_HEALTH && beside(unit.position, 1)) {
      next = removeUnits(next, [id], { reason: 'destroyed', bus }).state;
      bus.emit('faction:rebels-dispersed', { cityId: city.id, owner: city.owner, coord: { ...unit.position } });
      continue;
    }

    const worn = unit.health < RETREAT_HEALTH;
    const target = chooseFocusTarget(
      [unit],
      band.hostiles,
      (attacker, other) =>
        (tuning.harmsCivilians || isSoldier(other))
        && canUnitAttackTarget(next, attacker, other.position, { requireVisibility: false }).ok
        && isWorthStriking(attacker, other, band.senses.forecast,
          worn ? Number.POSITIVE_INFINITY : tuning.minTrade),
      band.senses.forecast,
    );
    if (target) {
      next = resolveWorldActorAttack(next, id, target.id, bus, combatPort);
      continue;
    }
    if (worn && beside(unit.position, 2)) {
      next = fallBack(next, band, bus, movementPort);
      continue;
    }

    const tile = next.map.tiles[hexKey(unit.position)];
    const burned = burnedByCity.get(city.id) ?? 0;
    if (burned < tuning.pillagesPerCity && tile?.owner === city.owner && canPillageTile(tile, REBELS)) {
      const result = applyPillageToState(next, id);
      if (result.ok) {
        next = result.state;
        publish(bus, result.events);
        burnedByCity.set(city.id, burned + 1);
        continue;
      }
    }

    if (unit.health < REST_HEALTH && !beside(unit.position, 2)) {
      next = withUnit(next, { ...unit, health: Math.min(100, unit.health + REST_HEAL), isResting: true });
      continue;
    }
    next = march(next, band, marchingGoal(next, band), bus, movementPort);
  }
  return next;
}

import { requireIndex } from '@/kernel/record-entry';
import type { City, CombatResult, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { OPPONENT_CHALLENGE_PROFILES, resolveOpponentChallenge } from '@/domain/civs';
import type {
  PirateFactionId,
  PirateFactionState,
  PirateIntentState,
  PirateRelocationPlan,
} from '@/core/pirate-state';
import { PIRATE_RELOCATION_DIRECTIONS } from '@/core/pirate-state';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';
import { mapDistance, hexKey, mapNeighbors, canonicalMapCoord } from '@/kernel/hex-utils';
import { createRng } from '@/kernel/deterministic-rng';
import {
  getPiratePlunderCap,
  PIRATE_SIEGE_BLOCKADE_TURNS,
  PIRATE_SIEGE_DAMAGE,
  PIRATE_SIEGE_MIN_STAGE,
} from './pirate-definitions';
import { isTradeUnitTypeInDomain, UNIT_DEFINITIONS } from '@/domain/roster';
import { findPath, getMovementStepCost, moveUnitWithZoneOfControl } from '@/domain/units';
import { canTurnIndependentThreatOn } from './threat-pressure-system';
import { isPirateTributeInForce } from './pirate-lapse';
import { isSubmarineType, isUnitConcealedFrom, perceiveLocally, type PirateFactionView } from '@/domain/visibility';

export type PirateIntent = PirateIntentState;

export interface PirateTransportKillFact {
  factionId: PirateFactionId;
  victimCivId: string;
  unitId: string;
}

export interface PirateRoundFacts {
  movements: PirateMovementFact[];
  attacks: CombatResult[];
  transportKills: PirateTransportKillFact[];
  attackPresentations?: Array<{
    visibleToViewerIds: string[];
    attackerType: UnitType;
    defenderType: UnitType;
    attackerOwnerId: string;
    defenderOwnerId: string;
  }>;
}

export interface PirateRaid {
  factionId: PirateFactionId;
  victimCivId: string;
  amount: number;
  cityId?: string;
  transportUnitId?: string;
}

export interface PirateBlockade {
  factionId: PirateFactionId;
  cityId: string;
  victimCivId: string;
}

export interface PirateSiege {
  factionId: PirateFactionId;
  cityId: string;
  victimCivId: string;
  rawDamage: number;
}

export interface PirateMovementFact {
  unitId: string;
  from: HexCoord;
  to: HexCoord;
  path: HexCoord[];
  presentationByViewer?: Record<string, {
    unit: Unit;
    visibleSegments: HexCoord[][];
  }>;
}

export interface PirateMutationResult {
  state: GameState;
  facts: {
    movements: PirateMovementFact[];
    relocation: {
      factionId: PirateFactionId;
      status: 'not-due' | 'moved' | 'cancelled';
      reason?: 'missing-faction' | 'not-flotilla' | 'flagship-missing' | 'attacked' | 'hostile-adjacent' | 'invalid-path' | 'placement-failed';
    };
  };
}

/** How far a fleet knows ports and the shipping on the lanes it works; warships it must see (#2311). */
const PIRATE_BEHAVIOR_SEARCH_LIMITS = {
  radius: 12,
  cities: 12,
} as const;

/** A defender this close to a prize or a port fights for it. */
const PIRATE_ESCORT_RADIUS = 2;
/** What the watchers of a haven see around it. */
const PIRATE_HEADQUARTERS_WATCH_RADIUS = 2;
const PIRATE_LOCAL_RISK_RADIUS = 7;

/** Plunder worth, on one scale with `escortThreat + coastalBatteryThreat + travelTurns`. */
const PIRATE_TARGET_VALUE = { prize: 4, port: 2, warship: 1 } as const;
/** Turns of trouble a defence as strong as the whole fleet costs. */
const PIRATE_ESCORT_THREAT_TURNS = 2;
const PIRATE_BATTERY_THREAT_TURNS = 2;

const DIRECTION_DELTAS = [
  { name: PIRATE_RELOCATION_DIRECTIONS[0], delta: { q: 0, r: -1 } },
  { name: PIRATE_RELOCATION_DIRECTIONS[1], delta: { q: 1, r: -1 } },
  { name: PIRATE_RELOCATION_DIRECTIONS[2], delta: { q: 1, r: 0 } },
  { name: PIRATE_RELOCATION_DIRECTIONS[3], delta: { q: 0, r: 1 } },
  { name: PIRATE_RELOCATION_DIRECTIONS[4], delta: { q: -1, r: 1 } },
  { name: PIRATE_RELOCATION_DIRECTIONS[5], delta: { q: -1, r: 0 } },
] as const satisfies ReadonlyArray<{
  name: PirateRelocationPlan['direction'];
  delta: HexCoord;
}>;

function neighbors(state: GameState, coord: HexCoord): HexCoord[] {
  return mapNeighbors(state.map, coord);
}

function isNaval(unit: Unit): boolean {
  return UNIT_DEFINITIONS[unit.type].domain === 'naval';
}

function isCombatNaval(unit: Unit): boolean {
  return isNaval(unit) && UNIT_DEFINITIONS[unit.type].strength > 0;
}

function isTransport(unit: Unit): boolean {
  return isNaval(unit) && UNIT_DEFINITIONS[unit.type].cargoCapacity !== undefined;
}

function isProtected(state: GameState, factionId: string, civId: string): boolean {
  const tribute = state.pirates?.factions[factionId]?.tributeByCiv[civId];
  return Boolean(tribute && isPirateTributeInForce(tribute, state.turn));
}

function contractAllowsTarget(state: GameState, factionId: string, ownerId: string): boolean {
  const contract = state.pirates?.factions[factionId]?.contract;
  return !contract || contract.targetId === ownerId;
}

function isEligibleVictim(state: GameState, factionId: string, ownerId: string): boolean {
  const civ = state.civilizations[ownerId];
  return Boolean(civ && !civ.isEliminated)
    && !isProtected(state, factionId, ownerId)
    && contractAllowsTarget(state, factionId, ownerId)
    // #1693: aiming a raid at a human is where the faction starts counting against that human's pressure cap.
    && canTurnIndependentThreatOn(state, ownerId, `pirate:${factionId}`);
}

function isCoastalCity(state: GameState, cityId: string): boolean {
  const city = state.cities[cityId];
  if (!city) return false;
  return neighbors(state, city.position).some(position => {
    const terrain = state.map.tiles[hexKey(position)]?.terrain;
    return terrain === 'coast' || terrain === 'ocean';
  });
}

function factionReferencePosition(state: GameState, factionId: string): HexCoord | null {
  const faction = state.pirates?.factions[factionId];
  if (!faction) return null;
  const units = faction.shipIds
    .map(id => state.units[id])
    .filter((unit): unit is Unit => Boolean(unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase));
  if (units.length > 0) return requireIndex([...units].sort((a, b) => a.id.localeCompare(b.id)), 0).position;
  return faction.headquarters.kind === 'coastal-enclave' ? faction.headquarters.position : null;
}

/** Whether `type` can hurt a raider: a warship, or a land unit that shoots across the water. */
function canDefendWaters(type: UnitType): boolean {
  const definition = UNIT_DEFINITIONS[type];
  if (definition.strength <= 0) return false;
  return definition.domain === 'naval'
    || ((definition.domain ?? 'land') === 'land' && definition.attackProfile?.kind === 'ranged');
}

/** Whether `defender` stands in defence of `ownerId` at `at`. */
function defends(state: GameState, defender: Unit, defenderType: UnitType, ownerId: string, at: HexCoord): boolean {
  return defender.owner === ownerId
    && Number.isFinite(defender.health)
    && defender.health > 0
    && !defender.airBase
    && canDefendWaters(defenderType)
    && mapDistance(state.map, defender.position, at) <= PIRATE_ESCORT_RADIUS;
}

export function isTransportEscorted(state: GameState, transport: Unit): boolean {
  if (
    !isTransport(transport)
    || transport.transportId
    || transport.airBase
    || (typeof transport.health === 'number' && (!Number.isFinite(transport.health) || transport.health <= 0))
    || state.civilizations[transport.owner]?.isEliminated
  ) {
    return false;
  }
  return Object.values(state.units).some(candidate =>
    candidate.id !== transport.id
    && !candidate.transportId
    && defends(state, candidate, candidate.type, transport.owner, transport.position));
}

function reachablePirateWaterKeys(
  state: GameState,
  from: HexCoord,
): Set<string> {
  const isNavigableWater = (coord: HexCoord): boolean => {
    const tile = state.map.tiles[hexKey(coord)];
    if (!tile) return false;
    return tile.terrain === 'coast'
      || tile.terrain === 'ocean'
      || Boolean(tile.freightPassage);
  };
  const maxRadius = PIRATE_BEHAVIOR_SEARCH_LIMITS.radius + 4;
  const reachable = new Set<string>();
  const queue: HexCoord[] = [];
  for (const seed of [from, ...mapNeighbors(state.map, from)]) {
    const key = hexKey(seed);
    if (!reachable.has(key) && isNavigableWater(seed)) {
      reachable.add(key);
      queue.push(seed);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = requireIndex(queue, head++);
    for (const neighbor of mapNeighbors(state.map, current)) {
      const key = hexKey(neighbor);
      if (reachable.has(key)) continue;
      if (mapDistance(state.map, from, neighbor) > maxRadius) continue;
      if (!isNavigableWater(neighbor)) continue;
      reachable.add(key);
      queue.push(neighbor);
    }
  }
  return reachable;
}

export function choosePirateIntent(state: GameState, factionId: string): PirateIntent | null {
  const faction = state.pirates?.factions[factionId];
  const from = factionReferencePosition(state, factionId);
  const leader = getPirateFleetLeader(state, factionId);
  if (!faction || !from || !leader) return null;

  const reachableWater = reachablePirateWaterKeys(state, from);
  if (reachableWater.size === 0) return null;
  const sighted = pirateSightings(state, factionId).entries;
  type Sighted = (typeof sighted)[number];
  // #1503: prizes are troop transports (cargo capacity) *and* merchant trade hulls.
  const prizes = sighted.filter(({ type }) => isPrizeType(type));
  const warships = sighted.filter(({ type }) => UNIT_DEFINITIONS[type].domain === 'naval' && UNIT_DEFINITIONS[type].strength > 0);
  const defendersOf = (ownerId: string, at: HexCoord) =>
    sighted.filter(({ unit, type }) => defends(state, unit, type, ownerId, at));
  const escortsSomething = ({ unit }: Sighted): boolean => prizes.some(prize => prize.unit.owner === unit.owner
    && mapDistance(state.map, prize.unit.position, unit.position) <= PIRATE_ESCORT_RADIUS);

  const fleetStrength = Math.max(1, pirateShips(state, faction)
    .reduce((sum, ship) => sum + UNIT_DEFINITIONS[ship.type].strength, 0));
  const speed = Math.max(1, UNIT_DEFINITIONS[leader.type].movementPoints);
  /** Value over risk: what it is worth, against its defenders, its guns and the voyage. */
  const score = (value: number, ownerId: string, at: HexCoord, batteryThreat = 0): number => {
    const escortStrength = defendersOf(ownerId, at).reduce((sum, { type }) => sum + UNIT_DEFINITIONS[type].strength, 0);
    // straight-line: turns to a target already filtered to water the fleet can sail
    const travelTurns = Math.max(1, Math.ceil(mapDistance(state.map, from, at) / speed));
    return value / (PIRATE_ESCORT_THREAT_TURNS * escortStrength / fleetStrength + batteryThreat + travelTurns);
  };
  type Candidate = { score: number; id: string; intent: PirateIntent };
  // The best score; ties by id, so the pick never depends on table order.
  const best = (candidates: Candidate[]): PirateIntent | null =>
    candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))[0]?.intent ?? null;

  // #2251: only targets in the connected water the fleet can reach, so it never locks onto a lake or across an isthmus.
  const isVictim = ({ unit }: Sighted): boolean =>
    reachableWater.has(hexKey(unit.position))
    && isEligibleVictim(state, factionId, unit.owner)
    && isAlwaysHostilePair(factionId, unit.owner);
  const raid = (value: number, { unit }: Sighted): Candidate => ({
    score: score(value, unit.owner, unit.position),
    id: unit.id,
    intent: { kind: 'raid', targetCivId: unit.owner, targetUnitId: unit.id, plannedRound: state.turn },
  });
  const isDefended = ({ unit }: Sighted): boolean =>
    defendersOf(unit.owner, unit.position).some(defender => defender.unit.id !== unit.id);

  const ports: Candidate[] = Object.values(state.cities)
    .filter(city =>
      mapDistance(state.map, from, city.position) <= PIRATE_BEHAVIOR_SEARCH_LIMITS.radius
      && isEligibleVictim(state, factionId, city.owner)
      && isCoastalCity(state, city.id)
      && (reachableWater.has(hexKey(city.position))
        || mapNeighbors(state.map, city.position).some(neighbor => reachableWater.has(hexKey(neighbor)))))
    // straight-line: ranks ports already filtered to reachable water
    .sort((a, b) => mapDistance(state.map, from, a.position) - mapDistance(state.map, from, b.position)
      || a.id.localeCompare(b.id))
    .slice(0, PIRATE_BEHAVIOR_SEARCH_LIMITS.cities)
    .map(city => ({
      score: score(PIRATE_TARGET_VALUE.port, city.owner, city.position,
        city.buildings.includes('coastal_battery') ? PIRATE_BATTERY_THREAT_TURNS : 0),
      id: city.id,
      intent: {
        // besieging shares blockading's 'blockade' intent kind (#522): both hold position at the city.
        kind: faction.behavior === 'blockading' || faction.behavior === 'besieging' ? 'blockade' as const : 'raid' as const,
        targetCivId: city.owner,
        targetCityId: city.id,
        plannedRound: state.turn,
      },
    }));

  const chosen = best([
    ...prizes.filter(entry => isVictim(entry) && !isDefended(entry)).map(entry => raid(PIRATE_TARGET_VALUE.prize, entry)),
    ...ports,
    ...warships
      .filter(entry => isVictim(entry) && !isPrizeType(entry.type) && !escortsSomething(entry))
      .map(entry => raid(PIRATE_TARGET_VALUE.warship, entry)),
  ]);
  if (chosen) return chosen;
  // Only a fleet set on a blockade goes after a defended convoy.
  return faction.behavior === 'blockading' || faction.behavior === 'besieging'
    ? best(prizes.filter(isVictim).map(entry => raid(PIRATE_TARGET_VALUE.prize, entry)))
    : null;
}

export function getPirateFleetLeader(state: GameState, factionId: string): Unit | null {
  const faction = state.pirates?.factions[factionId];
  if (!faction) return null;
  if (faction.headquarters.kind === 'deep-sea-flotilla') {
    const flagship = state.units[faction.headquarters.flagshipUnitId];
    if (flagship && faction.shipIds.includes(flagship.id)) return flagship;
  }
  return faction.shipIds
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit))
    .sort((a, b) =>
      UNIT_DEFINITIONS[b.type].strength - UNIT_DEFINITIONS[a.type].strength
      || a.id.localeCompare(b.id))[0] ?? null;
}

function pirateIntentTargetPosition(
  state: GameState,
  intent: PirateIntentState,
): HexCoord | null {
  if (intent.targetUnitId) return state.units[intent.targetUnitId]?.position ?? null;
  if (intent.targetCityId) return state.cities[intent.targetCityId]?.position ?? null;
  return null;
}

function pirateApproachPositions(
  state: GameState,
  target: HexCoord,
): HexCoord[] {
  const targetTerrain = state.map.tiles[hexKey(target)]?.terrain;
  if (targetTerrain === 'coast' || targetTerrain === 'ocean') return [target];
  return neighbors(state, target)
    .filter(coord => {
      const terrain = state.map.tiles[hexKey(coord)]?.terrain;
      return terrain === 'coast' || terrain === 'ocean';
    })
    .sort((a, b) => a.q - b.q || a.r - b.r);
}

function hasPiratePathToIntent(
  state: GameState,
  factionId: string,
  intent: PirateIntentState,
): boolean {
  const leader = getPirateFleetLeader(state, factionId);
  const target = pirateIntentTargetPosition(state, intent);
  if (!leader || !target) return false;
  return pirateApproachPositions(state, target).some(position =>
    Boolean(findPath(leader.position, position, state.map, 'naval', { unit: leader })));
}

function isPrizeType(type: UnitType): boolean {
  const definition = UNIT_DEFINITIONS[type];
  return definition.domain === 'naval'
    && (definition.cargoCapacity !== undefined || isTradeUnitTypeInDomain(type, 'naval'));
}

function pirateShips(state: GameState, faction: PirateFactionState): Unit[] {
  return faction.shipIds
    .map(id => state.units[id])
    .filter((unit): unit is Unit =>
      Boolean(unit && Number.isFinite(unit.health) && unit.health > 0 && !unit.transportId && !unit.airBase));
}

/**
 * What a pirate faction senses (#2311): what its ships and its haven can see, the shipping on the lanes it works, and
 * whoever sails in defence of that shipping. A concealed unit is not there. Each candidate's type is read once.
 */
function pirateSightings(state: GameState, factionId: string) {
  const faction = state.pirates?.factions[factionId];
  const lookouts: { at: HexCoord; range: number }[] = faction
    ? pirateShips(state, faction).map(ship => ({ at: ship.position, range: UNIT_DEFINITIONS[ship.type].visionRange }))
    : [];
  if (faction?.headquarters.kind === 'coastal-enclave') {
    lookouts.push({ at: faction.headquarters.position, range: PIRATE_HEADQUARTERS_WATCH_RADIUS });
  }
  const senses = {
    actorId: factionId,
    origins: lookouts.map(lookout => lookout.at),
    radius: PIRATE_BEHAVIOR_SEARCH_LIMITS.radius + PIRATE_ESCORT_RADIUS,
    isOwn: (owner: string) => owner === factionId,
  };
  const around = perceiveLocally('pirate', state.map, Object.values(state.units), senses).foreignUnits
    // Only a unit that could hide is asked whether it does.
    .map(unit => ({ unit, type: unit.type }))
    .filter(({ unit, type }) => {
      if (!Number.isFinite(unit.health) || unit.health <= 0 || unit.airBase) return false;
      const couldHide = (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land' || isSubmarineType(type);
      return !couldHide || !isUnitConcealedFrom(state, unit, factionId);
    });
  // straight-line: how close a sighting is to the fleet's nearest lookout
  const seenWithin = (at: HexCoord, range: (own: number) => number): boolean =>
    lookouts.some(lookout => mapDistance(state.map, lookout.at, at) <= range(lookout.range));
  const onLanes = around.filter(({ unit, type }) =>
    isPrizeType(type) && seenWithin(unit.position, () => PIRATE_BEHAVIOR_SEARCH_LIMITS.radius));
  const known = around.filter(({ unit, type }) =>
    onLanes.some(prize => prize.unit === unit)
    || seenWithin(unit.position, own => own)
    || onLanes.some(prize => defends(state, unit, type, prize.unit.owner, prize.unit.position)));
  return { entries: known, senses };
}

/** The same sightings as the faction's branded view. */
function pirateView(state: GameState, factionId: string): PirateFactionView {
  const { entries, senses } = pirateSightings(state, factionId);
  return perceiveLocally('pirate', state.map, entries.map(entry => entry.unit), senses);
}

function hostileWarships(state: GameState, view: PirateFactionView): Unit[] {
  return view.foreignUnits.filter(unit =>
    isCombatNaval(unit)
    && isEligibleVictim(state, view.actorId, unit.owner)
    && isAlwaysHostilePair(view.actorId, unit.owner));
}

/** The foreign warships a fleet knows to be there: what it flees. */
export function getPirateSightedWarships(state: GameState, factionId: string): readonly Unit[] {
  return pirateView(state, factionId).foreignUnits.filter(isCombatNaval);
}

function headquartersDefenseIntent(
  state: GameState,
  factionId: string,
): PirateIntentState | null {
  const faction = state.pirates?.factions[factionId];
  const leader = getPirateFleetLeader(state, factionId);
  if (!faction || !leader) return null;
  const headquartersPosition = faction.headquarters.kind === 'coastal-enclave'
    ? faction.headquarters.position
    : leader.position;
  // #2302: a ship in water the fleet cannot sail to is no one it can drive off. Beyond the search radius the water
  // was not walked, so nothing is ruled out there.
  const water = reachablePirateWaterKeys(state, leader.position);
  const threat = hostileWarships(state, pirateView(state, factionId))
    // straight-line: who is within the haven's watch
    .filter(unit => mapDistance(state.map, headquartersPosition, unit.position) <= PIRATE_HEADQUARTERS_WATCH_RADIUS)
    .filter(unit => water.has(hexKey(unit.position))
      || mapDistance(state.map, leader.position, unit.position) > PIRATE_BEHAVIOR_SEARCH_LIMITS.radius)
    // straight-line: the warship nearest the haven, of those the fleet can sail to
    .sort((a, b) =>
      mapDistance(state.map, headquartersPosition, a.position) - mapDistance(state.map, headquartersPosition, b.position)
      || a.id.localeCompare(b.id))[0];
  return threat ? {
    kind: 'raid',
    targetCivId: threat.owner,
    targetUnitId: threat.id,
    plannedRound: state.turn,
    lastProgressRound: state.turn,
    lastTargetDistance: mapDistance(state.map, leader.position, threat.position),
    mode: 'engage',
    leaderUnitId: leader.id,
  } : null;
}

export function shouldPirateFleetWithdraw(state: GameState, factionId: string): boolean {
  const faction = state.pirates?.factions[factionId];
  const leader = getPirateFleetLeader(state, factionId);
  if (!faction || !leader) return false;
  const ships = faction.shipIds
    .map(unitId => state.units[unitId])
    .filter((unit): unit is Unit => Boolean(unit));
  if (ships.length === 0) return false;
  const averageHealth = ships.reduce((total, unit) => total + unit.health, 0) / ships.length;
  const profile = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(state)];
  const healthThreshold = Math.max(0, profile.retreatHealthPercent - (faction.contract ? 10 : 0));
  if (averageHealth < healthThreshold) return true;

  const fleetStrength = ships.reduce(
    (total, unit) => total + UNIT_DEFINITIONS[unit.type].strength,
    0,
  );
  const hostileStrength = hostileWarships(state, pirateView(state, factionId))
    // straight-line: the warships close enough to the flagship to matter
    .filter(unit => mapDistance(state.map, leader.position, unit.position) <= PIRATE_LOCAL_RISK_RADIUS)
    .reduce((total, unit) => total + UNIT_DEFINITIONS[unit.type].strength, 0);
  const minimumRatio = faction.contract ? 0.45 : 0.7;
  return hostileStrength > 0 && fleetStrength < hostileStrength * minimumRatio;
}

function isPersistentPirateIntentValid(
  state: GameState,
  factionId: string,
  intent: PirateIntentState,
): boolean {
  const faction = state.pirates?.factions[factionId];
  if (!faction || intent.mode === 'withdraw') return false;
  const progressAnchor = intent.lastProgressRound ?? intent.plannedRound;
  if (!Number.isFinite(progressAnchor) || !Number.isFinite(state.turn) || state.turn - progressAnchor >= 3) return false;
  if (intent.targetCivId && !isEligibleVictim(state, factionId, intent.targetCivId)) return false;
  if (faction.contract && intent.targetCivId !== faction.contract.targetId) return false;
  if (!pirateIntentTargetPosition(state, intent)) return false;
  // A ship that has slipped out of the fleet's senses cannot be chased.
  if (intent.targetUnitId
    && !pirateView(state, factionId).foreignUnits.some(unit => unit.id === intent.targetUnitId)) return false;
  return hasPiratePathToIntent(state, factionId, intent);
}

export function choosePersistentPirateIntent(
  state: GameState,
  factionId: string,
): PirateIntentState | null {
  const faction = state.pirates?.factions[factionId];
  const leader = getPirateFleetLeader(state, factionId);
  if (!faction || !leader) return null;

  if (shouldPirateFleetWithdraw(state, factionId)) {
    return {
      kind: 'patrol',
      plannedRound: state.turn,
      lastProgressRound: state.turn,
      mode: 'withdraw',
      leaderUnitId: leader.id,
    };
  }
  const defense = headquartersDefenseIntent(state, factionId);
  if (defense) return defense;
  if (faction.intent && isPersistentPirateIntentValid(state, factionId, faction.intent)) {
    return { ...faction.intent, leaderUnitId: leader.id, mode: 'engage' };
  }
  const chosen = choosePirateIntent(state, factionId);
  const target = chosen ? pirateIntentTargetPosition(state, chosen) : null;
  return chosen ? {
    ...chosen,
    lastProgressRound: state.turn,
    lastTargetDistance: target ? mapDistance(state.map, leader.position, target) : undefined,
    mode: 'engage',
    leaderUnitId: leader.id,
  } : null;
}

function relocationAnchorRound(faction: NonNullable<GameState['pirates']>['factions'][string]): number {
  if (faction.headquarters.kind !== 'deep-sea-flotilla') return faction.spawnedRound;
  return faction.headquarters.relocation.lastRelocatedRound ?? faction.spawnedRound;
}

function stepCoord(state: GameState, coord: HexCoord, delta: HexCoord): HexCoord {
  return canonicalMapCoord(state.map, { q: coord.q + delta.q, r: coord.r + delta.r });
}

/** Known coastal cities within a fleet's reach of charts that it may raid. */
function raidablePorts(state: GameState, factionId: string, from: HexCoord): City[] {
  return Object.values(state.cities).filter(city =>
    mapDistance(state.map, from, city.position) <= PIRATE_BEHAVIOR_SEARCH_LIMITS.radius
    && isEligibleVictim(state, factionId, city.owner)
    && isCoastalCity(state, city.id));
}

/**
 * What water at `at` offers a fleet: nearness to ports and to sighted shipping, less nearness to warships, weighed
 * against the fleet's own strength.
 */
function laneRichness(state: GameState, view: PirateFactionView, ports: readonly City[], fleetStrength: number, at: HexCoord): number {
  // straight-line: a sailing estimate over open ocean, used only to compare destinations
  const near = (position: HexCoord): number => 1 / Math.max(1, mapDistance(state.map, at, position));
  const harbours = ports.reduce((sum, port) => sum + near(port.position), 0);
  return view.foreignUnits.reduce((sum, unit) => {
    if (isPrizeType(unit.type)) return sum + PIRATE_TARGET_VALUE.prize * near(unit.position);
    if (!isCombatNaval(unit) || !isAlwaysHostilePair(view.actorId, unit.owner)) return sum;
    return sum - PIRATE_TARGET_VALUE.prize * (UNIT_DEFINITIONS[unit.type].strength / fleetStrength) * near(unit.position);
  }, harbours);
}

export function planFlotillaRelocation(state: GameState, factionId: string): PirateRelocationPlan | null {
  const faction = state.pirates?.factions[factionId];
  if (!faction || faction.headquarters.kind !== 'deep-sea-flotilla') return null;
  if (faction.headquarters.relocation.planned) return null;
  const anchorRound = relocationAnchorRound(faction);
  if (!Number.isFinite(anchorRound) || !Number.isFinite(state.turn) || state.turn - anchorRound !== 3) return null;
  const flagship = state.units[faction.headquarters.flagshipUnitId];
  if (!flagship || !Number.isFinite(flagship.health) || flagship.health <= 0 || flagship.transportId || flagship.airBase) return null;

  const candidates: PirateRelocationPlan[] = [];
  for (const direction of DIRECTION_DELTAS) {
    const path: HexCoord[] = [];
    let current = flagship.position;
    for (let step = 0; step < 4; step++) {
      current = stepCoord(state, current, direction.delta);
      if (state.map.tiles[hexKey(current)]?.terrain !== 'ocean') break;
      path.push(current);
    }
    for (let length = 2; length <= path.length; length++) {
      candidates.push({
        plannedRound: state.turn,
        resolvesOnRound: state.turn + 1,
        direction: direction.name,
        path: path.slice(0, length),
      });
    }
  }
  if (candidates.length === 0) return null;
  // Lane seeking (#2311): toward ports and shipping, away from fleets it cannot face. With neither in mind, anywhere.
  const view = pirateView(state, factionId);
  const ports = raidablePorts(state, factionId, flagship.position);
  const fleetStrength = Math.max(1, pirateShips(state, faction)
    .reduce((sum, ship) => sum + UNIT_DEFINITIONS[ship.type].strength, 0));
  const worth = candidates.map(candidate => ({
    candidate,
    value: laneRichness(state, view, ports, fleetStrength, requireIndex(candidate.path, candidate.path.length - 1)),
  }));
  const richest = worth.reduce((max, entry) => Math.max(max, entry.value), Number.NEGATIVE_INFINITY);
  const equal = worth.filter(entry => entry.value >= richest - 1e-9);
  const rng = createRng(`pirate-relocation:${state.gameId ?? 'game'}:${state.turn}:${factionId}`);
  return requireIndex(equal, Math.floor(rng() * equal.length)).candidate;
}

function relocationResult(
  state: GameState,
  factionId: PirateFactionId,
  status: PirateMutationResult['facts']['relocation']['status'],
  reason?: PirateMutationResult['facts']['relocation']['reason'],
  movements: PirateMovementFact[] = [],
): PirateMutationResult {
  return { state, facts: { movements, relocation: { factionId, status, ...(reason ? { reason } : {}) } } };
}

function clearRelocationPlan(state: GameState, factionId: PirateFactionId): GameState {
  const faction = requireIndex(state.pirates!.factions, factionId);
  if (faction.headquarters.kind !== 'deep-sea-flotilla') return state;
  return {
    ...state,
    pirates: {
      ...state.pirates!,
      factions: {
        ...state.pirates!.factions,
        [factionId]: {
          ...faction,
          headquarters: {
            ...faction.headquarters,
            relocation: { ...faction.headquarters.relocation, planned: null },
          },
        },
      },
    },
  };
}

export function applyPlannedRelocation(state: GameState, factionId: string): PirateMutationResult {
  const typedFactionId = factionId as PirateFactionId;
  const faction = state.pirates?.factions[factionId];
  if (!faction) return relocationResult(state, typedFactionId, 'cancelled', 'missing-faction');
  if (faction.headquarters.kind !== 'deep-sea-flotilla') {
    return relocationResult(state, typedFactionId, 'cancelled', 'not-flotilla');
  }
  const plan = faction.headquarters.relocation.planned;
  if (!plan || state.turn < plan.resolvesOnRound) return relocationResult(state, typedFactionId, 'not-due');
  const cancel = (reason: NonNullable<PirateMutationResult['facts']['relocation']['reason']>) =>
    relocationResult(clearRelocationPlan(state, typedFactionId), typedFactionId, 'cancelled', reason);
  const flagship = state.units[faction.headquarters.flagshipUnitId];
  if (!flagship) return cancel('flagship-missing');
  if ((faction.transitionGuards.lastFlagshipAttackedRound ?? -1) >= plan.plannedRound) return cancel('attacked');
  if (Object.values(state.units).some(unit =>
    !unit.transportId
    && isCombatNaval(unit)
    && isAlwaysHostilePair(factionId, unit.owner)
    && mapDistance(state.map, flagship.position, unit.position) === 1,
  )) return cancel('hostile-adjacent');

  const direction = DIRECTION_DELTAS.find(candidate => candidate.name === plan.direction);
  if (!direction || plan.path.length < 2 || plan.path.length > 4) return cancel('invalid-path');
  let expected = flagship.position;
  for (const pathCoord of plan.path) {
    expected = stepCoord(state, expected, direction.delta);
    if (hexKey(expected) !== hexKey(canonicalMapCoord(state.map, pathCoord)) || state.map.tiles[hexKey(expected)]?.terrain !== 'ocean') {
      return cancel('invalid-path');
    }
  }

  const movingUnits = faction.shipIds
    .map(id => state.units[id])
    .filter((unit): unit is Unit => !!unit && mapDistance(state.map, flagship.position, unit.position) <= 2);
  if (!movingUnits.some(unit => unit.id === flagship.id)) return cancel('flagship-missing');
  const movingIds = new Set(movingUnits.map(unit => unit.id));
  const stationary = new Set(Object.values(state.units)
    .filter(unit => !unit.transportId && !unit.airBase && Number.isFinite(unit.health) && unit.health > 0 && !movingIds.has(unit.id))
    .map(unit => hexKey(canonicalMapCoord(state.map, unit.position))));
  const paths = new Map<string, HexCoord[]>();
  const relocatedUnits = new Map<string, Unit>();
  const finalKeys = new Set<string>();
  // The flagship must make the whole voyage; every other ship follows as far as it can (#2311).
  for (const unit of [flagship, ...movingUnits.filter(candidate => candidate.id !== flagship.id)]) {
    let moved = unit;
    const path: HexCoord[] = [];
    let arrived: { unit: Unit; path: HexCoord[] } | null = null;
    for (let step = 0; step < plan.path.length; step++) {
      const next = stepCoord(state, moved.position, direction.delta);
      const cost = getMovementStepCost(moved, state.map, moved.position, next);
      if (
        state.map.tiles[hexKey(next)]?.terrain !== 'ocean'
        || stationary.has(hexKey(next))
        || !Number.isFinite(cost)
        || !Number.isFinite(moved.movementPointsLeft)
        || moved.movementPointsLeft < cost
      ) {
        break;
      }
      // #1025: a pirate armada advances along a fixed ocean heading; the guard above
      // already rejects any non-'ocean' step, and ocean tiles never host a
      // `getBlockingMapEntityAt` entity. World-actor placement, not a move intent.
      const movement = moveUnitWithZoneOfControl(state, moved, next, cost); // movement-contract-exempt: world-actor ocean armada placement, no blockers on ocean
      moved = movement.unit;
      path.push(next);
      if (!finalKeys.has(hexKey(moved.position))) arrived = { unit: moved, path: [...path] };
      if (movement.stopped) break;
    }
    if (unit.id === flagship.id && arrived?.path.length !== plan.path.length) return cancel('placement-failed');
    const finalKey = hexKey((arrived?.unit ?? unit).position);
    if (finalKeys.has(finalKey)) return cancel('placement-failed');
    finalKeys.add(finalKey);
    if (!arrived) continue;
    paths.set(unit.id, arrived.path);
    relocatedUnits.set(unit.id, arrived.unit);
  }

  const units = { ...state.units };
  const movements: PirateMovementFact[] = [];
  for (const unit of movingUnits) {
    const path = paths.get(unit.id);
    const relocated = relocatedUnits.get(unit.id);
    if (!path || !relocated) continue;
    const to = relocated.position;
    units[unit.id] = { ...relocated, movementPointsLeft: 0, hasActed: true };
    movements.push({ unitId: unit.id, from: unit.position, to, path });
  }
  const nextFaction = {
    ...faction,
    headquarters: {
      ...faction.headquarters,
      relocation: { planned: null, lastRelocatedRound: state.turn },
    },
  };
  const nextState: GameState = {
    ...state,
    units,
    pirates: {
      ...state.pirates!,
      factions: { ...state.pirates!.factions, [factionId]: nextFaction },
    },
  };
  return relocationResult(nextState, typedFactionId, 'moved', undefined, movements);
}

export function derivePirateRaids(
  state: GameState,
  facts: PirateRoundFacts = { movements: [], attacks: [], transportKills: [] },
  grossGoldByCiv?: Readonly<Record<string, number>>,
): PirateRaid[] {
  const raids: PirateRaid[] = [];
  const remainingTreasury = new Map(Object.entries(state.civilizations).map(([id, civ]) => [
    id,
    Number.isFinite(civ.gold) ? Math.max(0, civ.gold) : 0,
  ]));
  for (const faction of Object.values(state.pirates?.factions ?? {}).sort((a, b) => a.id.localeCompare(b.id))) {
    const kill = facts.transportKills.find(entry =>
      entry.factionId === faction.id && isEligibleVictim(state, faction.id, entry.victimCivId));
    const adjacentCity = Object.values(state.cities)
      .filter(candidate => isEligibleVictim(state, faction.id, candidate.owner) && isCoastalCity(state, candidate.id))
      .filter(candidate => faction.shipIds.some(id => {
        const ship = state.units[id];
        return Boolean(ship)
          && !ship!.transportId
          && !ship!.airBase
          && Number.isFinite(ship!.health)
          && ship!.health > 0
          && mapDistance(state.map, ship!.position, candidate.position) === 1;
      }))
      .sort((a, b) => a.id.localeCompare(b.id))[0];
    const victimCivId = kill?.victimCivId ?? adjacentCity?.owner;
    if (!victimCivId) continue;
    const available = remainingTreasury.get(victimCivId) ?? 0;
    const amount = Math.min(getPiratePlunderCap(faction.maritimeStage, grossGoldByCiv?.[victimCivId] ?? 0), available);
    if (amount <= 0) continue;
    remainingTreasury.set(victimCivId, available - amount);
    raids.push({
      factionId: faction.id,
      victimCivId,
      amount,
      ...(kill ? { transportUnitId: kill.unitId } : { cityId: adjacentCity!.id }),
    });
  }
  return raids;
}

export function derivePirateBlockades(state: GameState): PirateBlockade[] {
  const blockades: PirateBlockade[] = [];
  for (const faction of Object.values(state.pirates?.factions ?? {}).sort((a, b) => a.id.localeCompare(b.id))) {
    // A besieging faction keeps producing the blockade its siege depends on (#522):
    // siege is derived FROM active blockades, so besieging must remain blockade-eligible.
    if ((faction.behavior !== 'blockading' && faction.behavior !== 'besieging') || faction.maritimeStage < 2) continue;
    const ships = faction.shipIds.map(id => state.units[id]).filter((unit): unit is Unit => Boolean(unit));
    for (const candidate of Object.values(state.cities).sort((a, b) => a.id.localeCompare(b.id))) {
      if (!isEligibleVictim(state, faction.id, candidate.owner) || !isCoastalCity(state, candidate.id)) continue;
      const nearby = ships.filter(ship => mapDistance(state.map, ship.position, candidate.position) <= 2);
      if (nearby.length < 2 || !nearby.some(ship => mapDistance(state.map, ship.position, candidate.position) === 1)) continue;
      blockades.push({ factionId: faction.id, cityId: candidate.id, victimCivId: candidate.owner });
    }
  }
  return blockades;
}

// Rebuild every faction's per-city blockade streak from the current round's blockade
// set (#522). A (faction, city) pair present this round increments; any pair absent
// resets to 0 (dropped) by simply not appearing in the rebuilt map. This single rebuild
// handles every reset cause in one place: ship leaves, city becomes garrisoned, faction
// de-escalates below blockading, or victim becomes ineligible — derivePirateBlockades
// already excludes all of those, so whatever it returns this round is authoritative.
export function applyBlockadeStreaks(state: GameState, blockades: PirateBlockade[]): GameState {
  if (!state.pirates) return state;
  const citiesByFaction = new Map<string, Set<string>>();
  for (const blockade of blockades) {
    if (!citiesByFaction.has(blockade.factionId)) citiesByFaction.set(blockade.factionId, new Set());
    citiesByFaction.get(blockade.factionId)!.add(blockade.cityId);
  }
  const factions: Record<string, PirateFactionState> = {};
  for (const [id, faction] of Object.entries(state.pirates.factions)) {
    const blockadedCities = citiesByFaction.get(id) ?? new Set<string>();
    const previousStreak = faction.blockadeStreakByCity ?? {}; // tolerate old saves missing the field
    const nextStreak: Record<string, number> = {};
    for (const cityId of blockadedCities) {
      nextStreak[cityId] = (previousStreak[cityId] ?? 0) + 1;
    }
    factions[id] = { ...faction, blockadeStreakByCity: nextStreak };
  }
  return { ...state, pirates: { ...state.pirates, factions } };
}

// A siege is an ACTIVE blockade (from derivePirateBlockades, this same round) that has
// reached the streak threshold under a besieging, high-stage faction (#522). Tying siege
// eligibility to the current round's blockade set — not just the streak counter — makes
// the blockade-first warning window structural: no active blockade this round means no
// siege this round, even if a stale streak value were somehow present.
export function derivePirateSieges(state: GameState, blockades: PirateBlockade[]): PirateSiege[] {
  const sieges: PirateSiege[] = [];
  for (const blockade of blockades) {
    const faction = state.pirates?.factions[blockade.factionId];
    if (!faction) continue;
    if (faction.behavior !== 'besieging') continue;
    if (faction.maritimeStage < PIRATE_SIEGE_MIN_STAGE) continue;
    const streak = (faction.blockadeStreakByCity ?? {})[blockade.cityId] ?? 0;
    if (streak < PIRATE_SIEGE_BLOCKADE_TURNS) continue;
    sieges.push({
      factionId: faction.id,
      cityId: blockade.cityId,
      victimCivId: blockade.victimCivId,
      rawDamage: PIRATE_SIEGE_DAMAGE[faction.maritimeStage],
    });
  }
  return sieges;
}

export function getRelocationDirectionForViewer(
  state: GameState,
  viewerCivId: string,
  factionId: string,
): PirateRelocationPlan['direction'] | null {
  if (state.civilizations[viewerCivId]?.isEliminated) return null;
  const intel = state.pirates?.intelByCiv[viewerCivId]?.[factionId];
  return intel?.level === 'tracked' ? intel.plannedRelocationDirection ?? null : null;
}

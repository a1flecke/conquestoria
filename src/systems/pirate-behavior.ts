import { requireIndex } from '@/systems/record-entry';
import type { CombatResult, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { perceiveLocally, type PirateFactionView } from './actor-perception';
import type {
  PirateFactionId,
  PirateFactionState,
  PirateIntentState,
  PirateRelocationPlan,
} from '@/core/pirate-state';
import { PIRATE_RELOCATION_DIRECTIONS } from '@/core/pirate-state';
import {
  OPPONENT_CHALLENGE_PROFILES,
  resolveOpponentChallenge,
} from '@/systems/opponent-challenge';
import { isAlwaysHostilePair } from '@/kernel/owner-kind';
import { mapDistance, hexKey, mapNeighbors, canonicalMapCoord } from '@/kernel/hex-utils';
import { createRng } from '@/kernel/deterministic-rng';
import {
  PIRATE_PLUNDER_CAP,
  PIRATE_SIEGE_BLOCKADE_TURNS,
  PIRATE_SIEGE_DAMAGE,
  PIRATE_SIEGE_MIN_STAGE,
} from './pirate-definitions';
import { UNIT_DEFINITIONS } from './unit-definitions';
import { isTradeUnitTypeInDomain } from './trade-role-targeting';
import { moveUnitWithZoneOfControl } from './unit-low-level-move';
import { getMovementStepCost } from './unit-movement-cost';
import { findPath } from './unit-pathfinding';
import { canTurnIndependentThreatOn } from './threat-pressure-system';
import { isPirateTributeInForce } from './pirate-lapse';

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

const PIRATE_BEHAVIOR_SEARCH_LIMITS = {
  radius: 20,
  cities: 12,
} as const;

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

function nearestByPosition<T extends { id: string; position: HexCoord }>(
  state: GameState,
  from: HexCoord,
  values: T[],
): T | undefined {
  // straight-line: callers pass only targets in water the fleet can sail to
  return [...values].sort((a, b) =>
    mapDistance(state.map, from, a.position) - mapDistance(state.map, from, b.position) || a.id.localeCompare(b.id),
  )[0];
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

function isTransportEscortedBy(state: GameState, transport: Unit, units: readonly Unit[]): boolean {
  if (!isTransport(transport)) return false;
  return units.some(candidate =>
    candidate.id !== transport.id
    && Number.isFinite(candidate.health)
    && candidate.health > 0
    && !candidate.transportId
    && !candidate.airBase
    && candidate.owner === transport.owner
    && isCombatNaval(candidate)
    && mapDistance(state.map, candidate.position, transport.position) <= 1,
  );
}

export function isTransportEscorted(state: GameState, transport: Unit): boolean {
  return isTransportEscortedBy(state, transport, Object.values(state.units));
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
  if (!faction || !from) return null;

  // One hex past the raid radius: a prize at its edge may have its escort just outside.
  const view = pirateView(state, factionId, from, PIRATE_BEHAVIOR_SEARCH_LIMITS.radius + 1);
  const transports: Unit[] = [];
  const merchantHulls: Unit[] = [];
  const combatNaval: Unit[] = [];
  const navalUnits: Unit[] = [];
  for (const unit of view.foreignUnits) {
    // Read the candidate's type once: a suspiciously cheap getter (or an expensively resolved unit)
    // must not be read twice per faction, and the end-to-end budget test pins that.
    const type = unit.type;
    const definition = UNIT_DEFINITIONS[type];
    if (definition.domain !== 'naval') continue;
    navalUnits.push(unit);
    // #1503 MR06: prizes are troop transports (cargo capacity) *and* merchant trade hulls. The
    // old set was derived from `cargoCapacity` alone, so the whole naval trader line was invisible
    // to pirates. The hull roster now comes from the shared trade-role query, so a new tier is
    // raided without editing this system.
    if (definition.cargoCapacity !== undefined) transports.push(unit);
    else if (isTradeUnitTypeInDomain(type, 'naval')) merchantHulls.push(unit);
    if (definition.strength > 0) combatNaval.push(unit);
  }
  const reachableWater = reachablePirateWaterKeys(state, from);
  if (reachableWater.size === 0) return null;
  /** Everything a pirate may take as a prize: an unescorted transport or merchant hull. */
  const prizes = [...transports, ...merchantHulls];
  const escortedPrizeIds = new Set(prizes.filter(prize => combatNaval.some(escort =>
    escort.owner === prize.owner
    && mapDistance(state.map, escort.position, prize.position) <= 1,
  )).map(prize => prize.id));
  const activeEscortIds = new Set(combatNaval.filter(escort => prizes.some(prize =>
    prize.owner === escort.owner
    && mapDistance(state.map, prize.position, escort.position) <= 1,
  )).map(escort => escort.id));
  // #1922: only a ship can be a pirate's target, and each pick below takes the nearest of one kind. The list used to be
  // every unit in range cut to the nearest 24, so a coast's land army, or a screen of warships, filled the cut and hid
  // every prize behind it.
  // #2251: restrict targets to the connected water basin reachable by this pirate fleet so pirates never lock onto
  // inland-lake ships or cities across an isthmus.
  const victimUnits = navalUnits.filter(unit =>
    mapDistance(state.map, from, unit.position) <= PIRATE_BEHAVIOR_SEARCH_LIMITS.radius
    && reachableWater.has(hexKey(unit.position))
    && isEligibleVictim(state, factionId, unit.owner)
    && isAlwaysHostilePair(factionId, unit.owner),
  );
  const unescortedPrize = nearestByPosition(state, from,
    victimUnits.filter(unit => prizes.includes(unit) && !escortedPrizeIds.has(unit.id)));
  if (unescortedPrize) {
    return { kind: 'raid', targetCivId: unescortedPrize.owner, targetUnitId: unescortedPrize.id, plannedRound: state.turn };
  }

  const eligibleCities = Object.values(state.cities).filter(city =>
    mapDistance(state.map, from, city.position) <= PIRATE_BEHAVIOR_SEARCH_LIMITS.radius
    && isEligibleVictim(state, factionId, city.owner)
    && isCoastalCity(state, city.id)
    && (reachableWater.has(hexKey(city.position))
      || mapNeighbors(state.map, city.position).some(neighbor => reachableWater.has(hexKey(neighbor)))),
  // straight-line: ranks cities already filtered to reachable water
  ).sort((a, b) => mapDistance(state.map, from, a.position) - mapDistance(state.map, from, b.position)
    || a.id.localeCompare(b.id))
    .slice(0, PIRATE_BEHAVIOR_SEARCH_LIMITS.cities);
  const targetCity = nearestByPosition(state, from, eligibleCities);
  if (targetCity) {
    return {
      // besieging shares blockading's 'blockade' intent kind (#522) -- both hold
      // position at the target city rather than treating it as a raid.
      kind: faction.behavior === 'blockading' || faction.behavior === 'besieging' ? 'blockade' : 'raid',
      targetCivId: targetCity.owner,
      targetCityId: targetCity.id,
      plannedRound: state.turn,
    };
  }

  const hostileNaval = nearestByPosition(state, from,
    victimUnits.filter(unit => combatNaval.includes(unit) && !prizes.includes(unit) && !activeEscortIds.has(unit.id)));
  if (hostileNaval) {
    return { kind: 'raid', targetCivId: hostileNaval.owner, targetUnitId: hostileNaval.id, plannedRound: state.turn };
  }

  if (faction.behavior === 'blockading' || faction.behavior === 'besieging') {
    const escortedPrize = nearestByPosition(state, from,
      victimUnits.filter(unit => prizes.includes(unit) && escortedPrizeIds.has(unit.id)));
    if (escortedPrize) {
      return { kind: 'raid', targetCivId: escortedPrize.owner, targetUnitId: escortedPrize.id, plannedRound: state.turn };
    }
  }
  return null;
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

const PIRATE_HEADQUARTERS_WATCH_RADIUS = 2;
const PIRATE_LOCAL_RISK_RADIUS = 7;

/** What a pirate faction perceives around `from`: every foreign unit on the map there (#2311 narrows it to its senses). */
function pirateView(state: GameState, factionId: string, from: HexCoord, radius: number): PirateFactionView {
  return perceiveLocally('pirate', state.map, Object.values(state.units), {
    actorId: factionId,
    origins: [from],
    radius,
    isOwn: owner => owner === factionId,
  });
}

function hostileWarships(state: GameState, view: PirateFactionView): Unit[] {
  return view.foreignUnits.filter(unit =>
    isCombatNaval(unit)
    && isEligibleVictim(state, view.actorId, unit.owner)
    && isAlwaysHostilePair(view.actorId, unit.owner));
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
  const threat = hostileWarships(state, pirateView(state, factionId, headquartersPosition, PIRATE_HEADQUARTERS_WATCH_RADIUS))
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
  const hostileStrength = hostileWarships(state, pirateView(state, factionId, leader.position, PIRATE_LOCAL_RISK_RADIUS))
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
  if (state.turn - (intent.lastProgressRound ?? intent.plannedRound) >= 3) return false;
  if (intent.targetCivId && !isEligibleVictim(state, factionId, intent.targetCivId)) return false;
  if (faction.contract && intent.targetCivId !== faction.contract.targetId) return false;
  if (!pirateIntentTargetPosition(state, intent)) return false;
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

export function planFlotillaRelocation(state: GameState, factionId: string): PirateRelocationPlan | null {
  const faction = state.pirates?.factions[factionId];
  if (!faction || faction.headquarters.kind !== 'deep-sea-flotilla') return null;
  if (faction.headquarters.relocation.planned) return null;
  if (state.turn - relocationAnchorRound(faction) !== 3) return null;
  const flagship = state.units[faction.headquarters.flagshipUnitId];
  if (!flagship) return null;

  const candidates: PirateRelocationPlan[] = [];
  for (const direction of DIRECTION_DELTAS) {
    const path: HexCoord[] = [];
    let current = flagship.position;
    for (let step = 0; step < 4; step++) {
      current = stepCoord(state, current, direction.delta);
      if (state.map.tiles[hexKey(current)]?.terrain !== 'ocean') break;
      path.push(current);
    }
    if (path.length < 2) continue;
    candidates.push({
      plannedRound: state.turn,
      resolvesOnRound: state.turn + 1,
      direction: direction.name,
      path,
    });
  }
  if (candidates.length === 0) return null;
  const rng = createRng(`pirate-relocation:${state.gameId ?? 'game'}:${state.turn}:${factionId}`);
  const candidate = requireIndex(candidates, Math.floor(rng() * candidates.length));
  const length = 2 + Math.floor(rng() * Math.min(3, candidate.path.length - 1));
  return { ...candidate, path: candidate.path.slice(0, length) };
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
    .filter(unit => !unit.transportId && !movingIds.has(unit.id))
    .map(unit => hexKey(canonicalMapCoord(state.map, unit.position))));
  const paths = new Map<string, HexCoord[]>();
  const relocatedUnits = new Map<string, Unit>();
  const finalKeys = new Set<string>();
  for (const unit of movingUnits) {
    let moved = unit;
    const path: HexCoord[] = [];
    for (let step = 0; step < plan.path.length; step++) {
      const next = stepCoord(state, moved.position, direction.delta);
      const cost = getMovementStepCost(moved, state.map, moved.position, next);
      if (
        state.map.tiles[hexKey(next)]?.terrain !== 'ocean'
        || stationary.has(hexKey(next))
        || !Number.isFinite(cost)
        || moved.movementPointsLeft < cost
      ) {
        return cancel('placement-failed');
      }
      // #1025: a pirate armada advances along a fixed ocean heading; the guard above
      // already rejects any non-'ocean' step, and ocean tiles never host a
      // `getBlockingMapEntityAt` entity. World-actor placement, not a move intent.
      const movement = moveUnitWithZoneOfControl(state, moved, next, cost); // movement-contract-exempt: world-actor ocean armada placement, no blockers on ocean
      if (movement.stopped && step < plan.path.length - 1) return cancel('placement-failed');
      moved = movement.unit;
      path.push(next);
    }
    const finalKey = hexKey(moved.position);
    if (stationary.has(finalKey) || finalKeys.has(finalKey)) return cancel('placement-failed');
    finalKeys.add(finalKey);
    paths.set(unit.id, path);
    relocatedUnits.set(unit.id, moved);
  }

  const units = { ...state.units };
  const movements: PirateMovementFact[] = [];
  for (const unit of movingUnits) {
    const path = paths.get(unit.id)!;
    const relocated = relocatedUnits.get(unit.id)!;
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
): PirateRaid[] {
  const raids: PirateRaid[] = [];
  const remainingTreasury = new Map(Object.entries(state.civilizations).map(([id, civ]) => [id, Math.max(0, civ.gold)]));
  for (const faction of Object.values(state.pirates?.factions ?? {}).sort((a, b) => a.id.localeCompare(b.id))) {
    const kill = facts.transportKills.find(entry =>
      entry.factionId === faction.id && isEligibleVictim(state, faction.id, entry.victimCivId));
    const adjacentCity = Object.values(state.cities)
      .filter(candidate => isEligibleVictim(state, faction.id, candidate.owner) && isCoastalCity(state, candidate.id))
      .filter(candidate => faction.shipIds.some(id => {
        return Object.hasOwn(state.units, id)
          && mapDistance(state.map, requireIndex(state.units, id).position, candidate.position) === 1;
      }))
      .sort((a, b) => a.id.localeCompare(b.id))[0];
    const victimCivId = kill?.victimCivId ?? adjacentCity?.owner;
    if (!victimCivId) continue;
    const available = remainingTreasury.get(victimCivId) ?? 0;
    const amount = Math.min(PIRATE_PLUNDER_CAP[faction.maritimeStage], available);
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
  const intel = state.pirates?.intelByCiv[viewerCivId]?.[factionId];
  return intel?.level === 'tracked' ? intel.plannedRelocationDirection ?? null : null;
}

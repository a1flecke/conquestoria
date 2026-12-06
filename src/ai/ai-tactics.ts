import type { GameMap, GameState, HexCoord, Unit, WorkerActionType } from '@/core/types';
import type { AIStrategicPlan } from '@/core/types/ai';
import {
  OPPONENT_CHALLENGE_PROFILES,
  resolveOpponentChallenge,
} from '@/core/opponent-challenge';
import { buildMajorCivPerception } from './ai-perception';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { getRestAvailability } from '@/systems/supply-combat';
import { getObservedUnitForViewer } from '@/systems/viewer-intel';
import {
  canAttackByProfileOnMap,
  getRangedAttackersThreateningUnit,
  getAttackTargets,
  resolveUnitVsUnitAttack,
  getUnitAttackProfile,
} from '@/systems/attack-targeting';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import {
  deterministicCombatSeed,
  resolveCombat,
  resolveCombatStrengths,
} from '@/systems/combat-system';
import { buildObservedCombatContext, getAmphibiousAssaultMultiplier } from '@/systems/combat-context';
import { canUnitOccupyCity, resolveMajorCityCapture } from '@/systems/city-capture-system';
import { calculateCityAssaultStrengths, getCityOwnerBonus } from '@/systems/city-siege-system';
import { resolveCityInteraction } from '@/systems/city-interaction';
import { collectUsedCityNames } from '@/systems/city-name-system';
import { isCityCoastal } from '@/systems/city-lifecycle';
import { getMajorCivBlockadeCityIds, MAJOR_CIV_BLOCKADE_RADIUS } from '@/systems/blockade-system';
import { foundCity } from '@/systems/city-system';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { getVisibility } from '@/systems/fog-of-war';
import {
  hexDistance,
  hexKey,
  wrappedHexDistance,
} from '@/systems/hex-utils';
import {
  getAvailableWorkerActions,
  getKnownTileResourceForWorkerAction,
} from '@/systems/improvement-system';
import { createRng } from '@/systems/map-generator';
import {
  canEstablishOutpost,
  performEstablishOutpost,
} from '@/systems/resource-acquisition-system';
import {
  canLoadUnitOntoTransport,
  detachCargoForEmbarkedAssault,
  getEmbarkedAssaultTarget,
  getEmbarkedAssaultTargets,
  getTransportCapacity,
  getTransportCargoUsed,
  getUnitCargoSize,
  getUnloadDestinations,
  isLandUnitCompatibleWithShip,
  loadUnitOntoTransport,
  syncTransportCargoPositions,
  unloadUnitFromTransport,
} from '@/systems/transport-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getBlockingMapEntityAt } from '@/systems/unit-movement-legality';
import { getMovementRangeDetails } from '@/systems/unit-movement-queries';
import { findPath } from '@/systems/unit-pathfinding';
import {
  buildUnitOccupancy,
  getUnitIdsAtCoord,
} from '@/systems/unit-occupancy';
import {
  applyWorkerAction,
  getWorkerChargesRemaining,
} from '@/systems/worker-action-system';
import { chooseRoadBuilderUnit } from '@/systems/road-network';
import { canBuildRoad } from '@/systems/road-system';
import { findFortificationCandidate } from '@/systems/fortification-system';
import { getAIStrategicRoles, hasAICombatRole } from './ai-unit-roles';
import { canAmphibiousForceAct } from './ai-amphibious-routing';
import { isAIHostileOwner, isAIHostileUnit } from './ai-hostility';
import { getNavalEnduranceStatus } from '@/systems/naval-endurance';
import { getNavalPorts } from '@/systems/naval-operations';
import { AIR_RECOVERY_PER_ROUND, getAirBaseSupport, getAirMissionDenial, getAirReadinessStatus } from '@/systems/air-readiness';
import { getObservedAirStrikeUnit, getLegalRebaseDestinations, predictAirStrikeCityDamage, resolveAirStrike, resolveReconMission, resolvePatrolMission, getLegalAirMissionTargets, rebaseAircraft, startIntercept, getAirBaseRoster } from '@/systems/air-operations-system';
import { getParadropTargets, executeParadrop, getAirAssaultLaunchState, getAirAssaultTargets, executeAirAssault } from '@/systems/airborne-system';
import { getKnownHostileAirDefenseThreat } from '@/systems/air-defense-system';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { previewUnitCityBombardment, resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { applyCampDestructionAtTarget } from '@/systems/barbarian-system';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { removeUnits } from '@/systems/unit-removal-system';
import {
  carryKnownPathMaps, createOperationalRouting, getKnownOperationalRange, getKnownPathMap, getOperationalRoute, getPickupShore,
  withKnownMapSession, type AIOperationalRouting,
} from './ai-operational-routing';
import { buildKnownPathMap } from './ai-path-knowledge';

export type AITacticalAction =
  | { kind: 'attack'; unitId: string; targetUnitId: string }
  | { kind: 'bombard-city'; unitId: string; cityId: string }
  | { kind: 'embarked-attack'; unitId: string; targetUnitId: string }
  | { kind: 'air-strike'; unitId: string; target: HexCoord }
  | { kind: 'air-recon'; unitId: string; target: HexCoord }
  | { kind: 'air-intercept'; unitId: string }
  | { kind: 'air-rebase'; unitId: string; base: import('@/core/types').AirBaseRef }
  | { kind: 'capture-city'; unitId: string; cityId: string }
  | { kind: 'assault-camp'; unitId: string; campId: string }
  | { kind: 'move'; unitId: string; destination: HexCoord }
  | { kind: 'withdraw'; unitId: string; destination: HexCoord }
  | { kind: 'found-city'; unitId: string; destination: HexCoord }
  | { kind: 'establish-outpost'; unitId: string }
  | { kind: 'worker-action'; unitId: string; action: WorkerActionType }
  | { kind: 'load'; unitId: string; transportId: string }
  | { kind: 'unload'; unitId: string; destination: HexCoord }
  | { kind: 'paradrop'; unitId: string; destination: HexCoord }
  | { kind: 'air-assault'; unitId: string; destination: HexCoord }
  | { kind: 'patrol'; unitId: string; center: HexCoord }
  | { kind: 'rest'; unitId: string }
  | { kind: 'hold'; unitId: string };

export interface AITacticalContext {
  state: GameState;
  actorId: string;
  plan: AIStrategicPlan;
  assignedUnitIds: readonly string[];
  allowOffensiveActions?: boolean;
  routing?: AIOperationalRouting;
  /**
   * #1934: where the shipping question gets the actor's known map for a state. A known map depends only on the
   * state and the actor, so it may be reused only while that state cannot change: within one ranking call, and
   * across a lookahead whose scratch states are never written after they are made (`chooseTacticalSequence`, which
   * reads the routing cache). Never reuse one for a state that is updated in place.
   */
  shippingKnownMap?: KnownMapSource;
}

type KnownMapSource = (state: GameState) => GameMap;

export interface RankedAITacticalAction {
  id: string;
  action: AITacticalAction;
  score: number;
  mandatory: boolean;
}

function distance(
  state: Pick<GameState, 'map'>,
  left: HexCoord,
  right: HexCoord,
): number {
  return state.map.wrapsHorizontally
    ? wrappedHexDistance(left, right, state.map.width)
    : hexDistance(left, right);
}

function targetPosition(plan: AIStrategicPlan): HexCoord {
  switch (plan.target.kind) {
    case 'city':
    case 'unit':
    case 'camp':
      return plan.target.lastKnownPosition;
    case 'resource':
      return plan.target.position;
    case 'region':
      return plan.target.anchor;
  }
}

function actionId(action: AITacticalAction): string {
  switch (action.kind) {
    case 'attack':
      return `attack:${action.unitId}:${action.targetUnitId}`;
    case 'bombard-city':
      return `bombard-city:${action.unitId}:${action.cityId}`;
    case 'embarked-attack':
      return `embarked-attack:${action.unitId}:${action.targetUnitId}`;
    case 'air-strike':
      return `air-strike:${action.unitId}:${hexKey(action.target)}`;
    case 'air-recon':
      return `air-recon:${action.unitId}:${hexKey(action.target)}`;
    case 'air-intercept':
      return `air-intercept:${action.unitId}`;
    case 'air-rebase':
      return `air-rebase:${action.unitId}:${action.base.kind === 'city' ? action.base.cityId : action.base.unitId}`;
    case 'capture-city':
      return `capture-city:${action.unitId}:${action.cityId}`;
    case 'assault-camp':
      return `assault-camp:${action.unitId}:${action.campId}`;
    case 'move':
    case 'withdraw':
    case 'found-city':
    case 'unload':
    case 'paradrop':
    case 'air-assault':
      return `${action.kind}:${action.unitId}:${hexKey(action.destination)}`;
    case 'patrol':
      return `patrol:${action.unitId}:${hexKey(action.center)}`;
    case 'worker-action':
      return `worker-action:${action.unitId}:${action.action}`;
    case 'load':
      return `load:${action.unitId}:${action.transportId}`;
    case 'establish-outpost':
    case 'rest':
    case 'hold':
      return `${action.kind}:${action.unitId}`;
  }
}

function ranked(
  action: AITacticalAction,
  score: number,
  mandatory = false,
): RankedAITacticalAction {
  return {
    id: actionId(action),
    action,
    score: Number.isFinite(score) ? score : -Number.MAX_VALUE,
    mandatory,
  };
}

function sortRanked(
  candidates: RankedAITacticalAction[],
): RankedAITacticalAction[] {
  return candidates.sort((left, right) =>
    Number(right.mandatory) - Number(left.mandatory)
    || right.score - left.score
    || left.id.localeCompare(right.id));
}

function hostileOwners(state: GameState, actorId: string): Set<string> {
  const atWar = new Set(state.civilizations[actorId]?.diplomacy.atWarWith ?? []);
  for (const unit of Object.values(state.units)) {
    if (isAIHostileOwner(state, actorId, unit.owner)) atWar.add(unit.owner);
  }
  return atWar;
}

function visibleThreatCount(
  context: AITacticalContext,
  unit: Unit,
  position: HexCoord,
): number {
  const visibleToActor = context.state.civilizations[context.actorId]?.visibility;
  const hostiles = hostileOwners(context.state, context.actorId);
  const predictedUnit = { ...unit, position };
  return Object.values(context.state.units).filter(candidate =>
    candidate.id !== unit.id
    && !candidate.transportId
    && hostiles.has(candidate.owner)
    && getVisibility(visibleToActor, candidate.position) === 'visible'
    && !isUnitConcealedFrom(context.state, candidate, context.actorId)
    && canAttackByProfileOnMap(candidate, predictedUnit, context.state.map)
  ).length;
}

function movementRange(state: GameState, _actorId: string, unit: Unit): HexCoord[] {
  const occupancy = buildUnitOccupancy(state.units);
  return getMovementRangeDetails(state, unit.id).reachable.filter(destination =>
    getUnitIdsAtCoord(occupancy, destination)
      .filter(unitId => unitId !== unit.id)
      .length === 0);
}

// #845: renamed from isForeignCityDestination and rebuilt on the shared getBlockingMapEntityAt
// predicate (originally #843, extended for camps in #845) instead of a city-only reimplementation
// -- movementRange() keeps a blocking entity's own tile "reachable" (for adjacent
// assault-action purposes, see unit-system.ts), so every ordinary-move candidate list in this
// file must still filter it back out here, the same way it always needed to for cities alone.
function isBlockedMoveDestination(
  state: GameState,
  unit: Unit,
  destination: HexCoord,
): boolean {
  return getBlockingMapEntityAt(state, unit, destination) !== null;
}

function supportRemainsCohesive(
  context: AITacticalContext,
  unit: Unit,
  destination: HexCoord,
): boolean {
  const supports = context.assignedUnitIds
    .filter(unitId => unitId !== unit.id)
    .map(unitId => context.state.units[unitId])
    .filter((candidate): candidate is Unit =>
      Boolean(candidate)
      && candidate.owner === context.actorId
      && !candidate.transportId
      && hasAICombatRole(candidate.type)
      // #1866: a unit waiting for a ship cannot follow anyone; holding the force back for it strands both.
      && !((context.plan.requiredRoles.transport ?? 0) > 0
        && unitNeedsShipping(context.state, context.actorId, context.plan, candidate, context.shippingKnownMap)));
  if (supports.length === 0) return true;
  return supports.some(support => {
    const movementPoints = Math.max(1, UNIT_DEFINITIONS[support.type].movementPoints);
    if (Math.ceil(distance(context.state, support.position, destination) / movementPoints) <= 1) return true;
    // In a single-file lane the leader must vacate its tile before the slow
    // support can follow. Permit only that coordinated step, with a legal
    // same-turn follower move and no visible threat at the leader's destination.
    return !support.hasActed && support.movementPointsLeft > 0
      && distance(context.state, support.position, unit.position) <= movementPoints
      && distance(context.state, unit.position, destination) <= movementPoints
      && visibleThreatCount(context, unit, destination) === 0
      && getMovementRangeDetails(context.state, support.id).reachable
        .some(coord => hexKey(coord) === hexKey(unit.position))
      && hexKey(getOperationalRoute(context.state, support, targetPosition(context.plan),
        context.routing ?? createOperationalRouting())?.[1] ?? support.position) === hexKey(unit.position);
  });
}

/** A separated rear unit rejoins a forward peer; the forward unit never chases it back. */
export function getOperationalRegroupingRoute(context: AITacticalContext, unit: Unit): HexCoord[] | null {
  if (!hasAICombatRole(unit.type) || unit.transportId
    || (UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') return null;
  const target = targetPosition(context.plan);
  const ownTargetDistance = distance(context.state, unit.position, target);
  const supports = context.assignedUnitIds.map(id => context.state.units[id])
    .filter((support): support is Unit => Boolean(support)
      && support.id !== unit.id && support.owner === context.actorId
      && !support.transportId && !support.airBase && hasAICombatRole(support.type)
      && (UNIT_DEFINITIONS[support.type].domain ?? 'land') === 'land'
      && distance(context.state, unit.position, support.position) > Math.max(1, UNIT_DEFINITIONS[support.type].movementPoints)
      && (distance(context.state, support.position, target) < ownTargetDistance
        || (distance(context.state, support.position, target) === ownTargetDistance && support.id.localeCompare(unit.id) < 0)))
    .sort((left, right) => distance(context.state, unit.position, left.position) - distance(context.state, unit.position, right.position)
      || left.id.localeCompare(right.id));
  for (const support of supports) {
    const route = getOperationalRoute(context.state, unit, support.position, context.routing ?? createOperationalRouting());
    if (route) return route;
  }
  return null;
}

export function isLastCitySoleDefender(
  state: GameState,
  plan: AIStrategicPlan,
  assignedUnitIds: readonly string[],
): boolean {
  const ownCities = Object.values(state.cities).filter(city => city.owner === plan.actorId);
  return plan.objective === 'defend'
    && plan.target.kind === 'city'
    && ownCities.length === 1
    && ownCities[0]?.id === plan.target.id
    && assignedUnitIds.map(unitId => state.units[unitId])
      .filter(candidate => candidate && candidate.owner === plan.actorId
        && candidate.health > 0 && hasAICombatRole(candidate.type)).length === 1;
}

function rankWithdrawals(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const profile = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(context.state)];
  // #544 MR5: a unit can need to fall back for two independent reasons --
  // low health (pre-existing) or severe overextension (out of supply, in
  // hostile territory long enough to be taking the -10%/-1-move combat
  // penalty). Both checks are difficulty-invariant in what they trigger on
  // (the mechanic: "severe supply state also withdraws" is identical at
  // every difficulty) -- only retreatHealthPercent itself was ever
  // difficulty-scaled, unchanged here.
  const healthTrigger = unit.health < profile.retreatHealthPercent;
  const supplyTrigger = unit.landSupply?.state === 'severe';
  // #883: a depleted fleet falls back to its own ports -- the AI reads the same canonical status
  // a human sees (own unit only; no enemy logistics are consulted).
  const navalTrigger = getNavalEnduranceStatus(unit) === 'depleted';
  if ((!healthTrigger && !supplyTrigger && !navalTrigger) || unit.hasActed) return [];
  const ownCities = Object.values(context.state.cities)
    .filter(city => city.owner === context.actorId);
  if (isLastCitySoleDefender(context.state, context.plan, context.assignedUnitIds)) return [];

  const isNavalUnit = UNIT_DEFINITIONS[unit.type].domain === 'naval';
  // Ships recover at sea-side ports, never on land tiles they cannot reach.
  const healingPositions = isNavalUnit
    ? getNavalPorts(context.state, context.actorId).map(port => port.position)
    : [
      ...ownCities.map(city => city.position),
      ...Object.values(context.state.map.tiles)
        .filter(tile => tile.owner === context.actorId)
        .map(tile => tile.coord),
    ];
  if (isNavalUnit && healingPositions.length === 0) return [];
  if (isNavalUnit) {
    const homeward = navalWithdrawalAlongRoute(context, unit, healingPositions);
    if (homeward) return [ranked(homeward, 1_100, true)];
  }
  if (healingPositions.length === 0) {
    return [ranked(withdrawalFallbackAction(unit), 1_100, true)];
  }

  const healingDistance = (position: HexCoord): number => {
    let best = Infinity;
    for (const healing of healingPositions) {
      const d = distance(context.state, position, healing);
      if (d < best) {
        best = d;
        if (best === 0) return 0;
      }
    }
    return best;
  };
  const currentDistance = healingDistance(unit.position);
  let destination: HexCoord | undefined;
  let bestHealDist = Infinity;
  let bestMoveDist = -Infinity;
  let bestKey = '';
  for (const coord of movementRange(context.state, context.actorId, unit)) {
    if (isBlockedMoveDestination(context.state, unit, coord)) continue;
    const healDist = healingDistance(coord);
    if (healDist >= currentDistance) continue;
    const moveDist = distance(context.state, unit.position, coord);
    const key = hexKey(coord);
    if (
      destination === undefined
      || healDist < bestHealDist
      || (healDist === bestHealDist && moveDist > bestMoveDist)
      || (healDist === bestHealDist && moveDist === bestMoveDist && key.localeCompare(bestKey) < 0)
    ) {
      destination = coord;
      bestHealDist = healDist;
      bestMoveDist = moveDist;
      bestKey = key;
    }
  }
  return destination
    ? [ranked({ kind: 'withdraw', unitId: unit.id, destination }, 1_100, true)]
    : [ranked(withdrawalFallbackAction(unit), 1_100, true)];
}

/** Ports a withdrawing ship weighs; each costs one shared operational route query. */
const NAVAL_WITHDRAWAL_PORT_ROUTES = 3;

/**
 * #1866: a ship goes home by water. The straight-line rule below stops wherever land lies between a ship and its port
 * (no reachable tile is nearer as the crow flies), and a ship resting at sea outside port range never recovers, so it
 * stayed depleted for good. Follow the shortest known water route to one of the nearest ports instead, as far as this
 * turn's movement reaches. `null` (no known route, or already home) leaves the straight-line rule to decide.
 */
function navalWithdrawalAlongRoute(
  context: AITacticalContext,
  unit: Unit,
  ports: readonly HexCoord[],
): AITacticalAction | null {
  return chooseNavalHomewardMove(context.state, unit, ports, context.routing ?? createOperationalRouting());
}

/**
 * #1866: a depleted ship no plan owns is sent home by the administrative turn. A plan never claims it (it cannot
 * fight until it recovers) and resting at sea recovers nothing, so without this it stays depleted wherever it ran dry.
 */
export function chooseIdleDepletedShipReturn(state: GameState, unitId: string): AITacticalAction | null {
  const unit = state.units[unitId];
  if (!unit || unit.hasActed || unit.movementPointsLeft <= 0 || unit.transportId
    || UNIT_DEFINITIONS[unit.type]?.domain !== 'naval' || getNavalEnduranceStatus(unit) !== 'depleted') return null;
  const ports = getNavalPorts(state, unit.owner).map(port => port.position);
  return chooseNavalHomewardMove(state, unit, ports, createOperationalRouting());
}

function chooseNavalHomewardMove(
  state: GameState,
  unit: Unit,
  ports: readonly HexCoord[],
  routing: AIOperationalRouting,
): AITacticalAction | null {
  if (ports.length === 0 || ports.some(port => hexKey(port) === hexKey(unit.position))) return null;
  const route = [...ports]
    .sort((left, right) => distance(state, unit.position, left) - distance(state, unit.position, right)
      || hexKey(left).localeCompare(hexKey(right)))
    .slice(0, NAVAL_WITHDRAWAL_PORT_ROUTES)
    .map(port => getOperationalRoute(state, unit, port, routing))
    .filter((candidate): candidate is HexCoord[] => candidate !== null && candidate.length > 1)
    .sort((left, right) => left.length - right.length)[0];
  if (!route) return null;
  const reachable = new Set(movementRange(state, unit.owner, unit)
    .filter(coord => !isBlockedMoveDestination(state, unit, coord))
    .map(hexKey));
  for (let index = route.length - 1; index > 0; index -= 1) {
    if (reachable.has(hexKey(route[index]!))) {
      return { kind: 'withdraw', unitId: unit.id, destination: { ...route[index]! } };
    }
  }
  return null;
}

/**
 * #544 "Rest UX": a wounded unit with nowhere to retreat rests only when its supply
 * allows recovery. An unsupported rest is a wasted action — the round-end heal loop
 * denies it — so the unit holds instead (same consumed action and movement, no false
 * rest promise). Supply is the only gate changed: the AI's long-standing ability to
 * rest a unit that has already moved is preserved, matching the executor's own check.
 */
function withdrawalFallbackAction(unit: Unit): { kind: 'rest' | 'hold'; unitId: string } {
  return getRestAvailability(unit.landSupply).canRest
    ? { kind: 'rest', unitId: unit.id }
    : { kind: 'hold', unitId: unit.id };
}

function isOnlyCaptureUnit(context: AITacticalContext, unit: Unit): boolean {
  if (!getAIStrategicRoles(unit.type).includes('capture')) return false;
  return context.assignedUnitIds
    .map(unitId => context.state.units[unitId])
    .filter((candidate): candidate is Unit =>
      Boolean(candidate)
      && candidate.owner === context.actorId
      && candidate.health > 0
      && getAIStrategicRoles(candidate.type).includes('capture'))
    .length === 1;
}

/**
 * #974: how far from a city a friendly capture-capable unit may be and still count as the
 * follow-up that makes bombarding worth doing.
 */
export const AI_BOMBARDMENT_FOLLOWUP_RADIUS = 3;

/**
 * The single best attack/bombard action for one unit, using the ordinary tactical
 * ranker over the caller's full plan context. Used by the Seize the Moment follow-up pass
 * (`processSeizedUnitActions`): a seized unit has no movement budget, so only the
 * offensive candidates can actually execute, and its target choice must stay the same
 * one the normal sequence would make. Returns null when no legal offensive target exists
 * (or the plan withholds offensive actions).
 */
export function chooseAttackActionForUnit(
  context: AITacticalContext,
  unitId: string,
): AITacticalAction | null {
  const unit = context.state.units[unitId];
  if (!unit || unit.owner !== context.actorId) return null;
  const ranked = rankAttacks(context, unit)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  return ranked[0]?.action ?? null;
}

/**
 * #974: scores a bombardment by the assault odds it BUYS, not by the damage it deals.
 *
 * Bombarding is only ever a means to an end -- it can never capture -- so the AI values it
 * mostly by how much easier it makes the eventual storm for the best capture-capable unit it
 * actually has nearby. Without that link the AI either never picks the action (leaving
 * bombardment a human-only advantage) or shells cities it cannot follow up on.
 *
 * A damage-proportional baseline remains when no follow-up is in reach, deliberately
 * matching rankCapture's convention directly above of never fully excluding an action:
 * wearing down a coastal city has standalone value, and a fleet with no landing force is
 * exactly the case the pre-#974 naval-only scoring already served.
 *
 * Deliberately no domain check: this replaces a `domain === 'naval'` gate that predated land
 * bombardment existing, and which is the same wrong guess the highlight layer carried.
 */
function rankBombardment(
  context: AITacticalContext,
  unit: Unit,
  city: GameState['cities'][string],
): number | null {
  const preview = previewUnitCityBombardment(context.state, unit, city);
  if (preview.hpLoss <= 0) return null;

  const techs = context.state.civilizations[city.owner]?.techState.completed ?? [];
  const damagedCity = { ...city, hp: Math.max(1, (city.hp ?? 100) - preview.hpLoss) };

  let bestGain = 0;
  for (const candidateId of context.state.civilizations[context.actorId]?.units ?? []) {
    const candidate = context.state.units[candidateId];
    if (!candidate || candidate.id === unit.id) continue;
    if (!canUnitOccupyCity(candidate)) continue;
    if (distance(context.state, candidate.position, city.position) > AI_BOMBARDMENT_FOLLOWUP_RADIUS) continue;

    const assaultOptions = { defenderBonus: getCityOwnerBonus(context.state, city) };
    const before = calculateCityAssaultStrengths(candidate, city, techs, context.state.map, assaultOptions).winProbability;
    const after = calculateCityAssaultStrengths(candidate, damagedCity, techs, context.state.map, assaultOptions).winProbability;
    bestGain = Math.max(bestGain, after - before);
  }
  // Baseline keeps a follow-up-less bombardment as a real but low-ranked candidate; the
  // odds-delta is what lifts it into competing with a direct attack.
  return Math.round(380 + preview.hpLoss * 2 + bestGain * 1200);
}

function observedDefender(state: GameState, actorId: string, unitId: string): Unit | undefined {
  const unit = state.units[unitId];
  return unit && getObservedUnitForViewer(state, actorId, unit);
}

function rankAttacks(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (context.allowOffensiveActions === false) return [];
  const attacks: RankedAITacticalAction[] = [];
  for (const target of getAttackTargets(context.state, unit, {
    viewerId: context.actorId,
    requireVisibility: true,
  })) {
    if (target.result.targetType === 'city') {
      const city = context.state.cities[target.result.cityId];
      // #1123: a unit that can legally capture THIS city right now must never also be
      // offered a non-capturing "attack the city" alternative for it -- see
      // canCaptureCityNow's doc comment. A different hostile city this same unit cannot
      // (yet) capture is unaffected.
      if (
        city
        && isAIHostileOwner(context.state, context.actorId, city.owner)
        && !canCaptureCityNow(context, unit, city)
      ) {
        const score = rankBombardment(context, unit, city);
        if (score !== null) {
          attacks.push(ranked({ kind: 'bombard-city', unitId: unit.id, cityId: city.id }, score));
        }
      }
      continue;
    }
    const defender = observedDefender(context.state, context.actorId, target.result.targetUnitId);
    if (!defender) continue;
    if (!isAIHostileUnit(context.state, context.actorId, defender)) {
      continue;
    }
    const combatContext = buildObservedCombatContext(context.state, context.actorId, unit, defender);
    const strengths = resolveCombatStrengths(unit, defender, context.state.map, combatContext, context.state);
    const defenderProfile = getUnitAttackProfile(defender.type);
    const safeRanged = target.result.range > defenderProfile.range;
    const action: AITacticalAction = {
      kind: 'attack',
      unitId: unit.id,
      targetUnitId: defender.id,
    };
    // attack-contract-exempt: preview: scored to rank candidates; the result is never applied to any state
    const preview = resolveCombat(
      unit,
      defender,
      context.state.map,
      combatSeed(context.state, unit.id, defender.id),
      combatContext,
      estimateCombatEraForViewer(context.state, context.actorId, defender.owner),
      context.state,
    );
    const expectedDamageRatio = Math.min(2, preview.defenderDamage / Math.max(1, defender.health));
    const deathRisk = Math.min(2, preview.attackerDamage / Math.max(1, unit.health));
    const likelyFinish = !preview.defenderSurvived;
    const focusFireBonus = likelyFinish ? 90 : Math.max(0, 100 - defender.health) * 0.4;
    const planProgress = context.plan.target.kind === 'unit'
      && context.plan.target.id === defender.id
      ? 1
      : distance(context.state, defender.position, targetPosition(context.plan)) <= 1
        ? 0.5
        : 0;
    const rolePreservationBonus = safeRanged ? 25 : 0;
    const blocksCaptureUnitPenalty = isOnlyCaptureUnit(context, unit) && !likelyFinish ? 45 : 0;
    const sequencePriority = context.plan.objective === 'defend'
      ? 1_000
      : safeRanged
        ? 800
        : likelyFinish
          ? 700
          : 500;
    const score = sequencePriority
      + planProgress * 30
      + expectedDamageRatio * 25
      + focusFireBonus
      + rolePreservationBonus
      - strengths.terrainDefenseBonus * 10
      - deathRisk * 40
      - blocksCaptureUnitPenalty;
    const lethalCityDefense = context.plan.objective === 'defend'
      && distance(
        context.state,
        defender.position,
        targetPosition(context.plan),
      ) <= 1
      && likelyFinish;
    attacks.push(ranked(action, score, lethalCityDefense));
  }
  return attacks;
}

function rankAirStrikes(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (context.allowOffensiveActions === false || !operation?.missions.includes('strike') || !unit.airBase || unit.hasActed) return [];
  // #884: the same readiness gate the player's target list and the executor use (own unit only).
  if (getAirMissionDenial(context.state, unit.id, 'strike')) return [];
  const observedUnits = Object.values(context.state.units)
    .filter(target => distance(context.state, unit.position, target.position) <= operation.operationalRange)
    .map(target => getObservedAirStrikeUnit(context.state, unit, target))
    .filter((target): target is Unit => target !== undefined)
    .sort((left, right) => UNIT_DEFINITIONS[right.type].productionCost - UNIT_DEFINITIONS[left.type].productionCost || left.id.localeCompare(right.id));
  const unitTargets = observedUnits
    .map(target => ranked({ kind: 'air-strike', unitId: unit.id, target: { ...target.position } }, 650 + UNIT_DEFINITIONS[target.type].productionCost / 10));

  const unitCoordKeys = new Set(observedUnits.map(target => hexKey(target.position)));
  const actorVisibility = context.state.civilizations[context.actorId]?.visibility;
  const cityTargets = Object.values(context.state.cities)
    .filter(city =>
      city.owner !== context.actorId
      && Boolean(context.state.civilizations[city.owner])
      && isAIHostileOwner(context.state, context.actorId, city.owner)
      && distance(context.state, unit.position, city.position) <= operation.operationalRange
      && getVisibility(actorVisibility, city.position) === 'visible'
      && !unitCoordKeys.has(hexKey(city.position)))
    .map(city => ({ city, predicted: predictAirStrikeCityDamage(context.state, unit, city) }))
    .filter(entry => entry.predicted.hpLost > 0)
    .sort((left, right) => right.predicted.hpLost - left.predicted.hpLost || left.city.id.localeCompare(right.city.id))
    .map(({ city, predicted }) => {
      const planBonus = context.plan.target.kind === 'city' && context.plan.target.id === city.id ? 60 : 0;
      return ranked(
        { kind: 'air-strike', unitId: unit.id, target: { ...city.position } },
        620 + predicted.hpLost * 2 + planBonus,
      );
    });

  return [...unitTargets, ...cityTargets];
}

function rankAirSupport(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (!operation || !unit.airBase || unit.hasActed) return [];
  const actions: RankedAITacticalAction[] = [];
  // #884: a non-ready wing recovers by idling at a supporting base. A spent aircraft stays on the
  // ground; a worn one only answers a real threat. If its base cannot restore it (damaged airfield,
  // depleted carrier) and a fully-supporting base is in ferry range, it rebases instead.
  const readiness = getAirReadinessStatus(unit);
  if (readiness !== 'ready' && getAirBaseSupport(context.state, unit).recoveryPerRound < AIR_RECOVERY_PER_ROUND) {
    const better = getLegalRebaseDestinations(context.state, unit.id)
      .find(base => getAirBaseSupport(context.state, { owner: unit.owner, airBase: base }).recoveryPerRound >= AIR_RECOVERY_PER_ROUND);
    if (better) return [ranked({ kind: 'air-rebase', unitId: unit.id, base: better }, 480)];
  }
  if (readiness === 'spent') return [];
  if (readiness === 'ready' && operation.missions.includes('recon')) {
    const target = targetPosition(context.plan);
    if (distance(context.state, unit.position, target) <= operation.operationalRange) {
      actions.push(ranked({ kind: 'air-recon', unitId: unit.id, target }, 420));
    }
  }
  if (operation.missions.includes('intercept')) {
    // Only react to hostile units the actor can actually observe (respects fog of war and concealment, #1830).
    const threatened = Object.values(context.state.units).some(candidate =>
      candidate.owner !== context.actorId
      && isAIHostileOwner(context.state, context.actorId, candidate.owner)
      && getObservedUnitForViewer(context.state, context.actorId, candidate) !== undefined
      && distance(context.state, candidate.position, unit.position) <= operation.operationalRange);
    if (threatened) actions.push(ranked({ kind: 'air-intercept', unitId: unit.id }, 460));
  }
  const destination = getLegalRebaseDestinations(context.state, unit.id)[0];
  if (destination && context.plan.objective === 'defend' && readiness === 'ready') {
    actions.push(ranked({ kind: 'air-rebase', unitId: unit.id, base: destination }, 300));
  }
  return actions;
}

function rankParadrop(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (!UNIT_DEFINITIONS[unit.type].paradrop || unit.hasActed) return [];
  const targets = getParadropTargets(context.state, unit.id);
  return targets.map(destination => {
    const threat = getKnownHostileAirDefenseThreat(context.state, unit, destination, context.actorId);
    const objectiveDistance = distance(context.state, destination, targetPosition(context.plan));
    // Base score below the mandatory-tier attack/capture actions elsewhere in
    // this file (those score 600+); paradrop is a repositioning tool, scored
    // like rankAirSupport's 300-460 band, discounted by known flak risk and
    // by distance from the current strategic objective so isolated drops with
    // no supporting plan don't outscore a normal advance.
    const riskDiscount = threat.flatDefenseModifier * 4;
    const objectiveBonus = Math.max(0, 40 - objectiveDistance * 5);
    return ranked({ kind: 'paradrop', unitId: unit.id, destination }, Math.max(0, 320 + objectiveBonus - riskDiscount));
  });
  // No canParadrop re-check here (unlike rankCapture's pattern this was
  // originally modeled on): getParadropTargets IS canParadrop's own source
  // of truth for every one of these tiles (canParadrop's cross-check calls
  // this exact function), so re-validating each candidate individually is
  // a provable no-op -- confirmed by the "parity with canParadrop" test --
  // that costs O(targets) extra full target-list rebuilds (each an
  // O(units in game) occupancy scan) in this AI hot path, called every
  // turn per eligible unit per AI civ. canParadrop itself still exists and
  // still guards the single-tile player/executor call sites.
}

function rankAirAssault(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (!UNIT_DEFINITIONS[unit.type].airAssaultPassengerEligible || unit.hasActed) return [];
  const launchState = getAirAssaultLaunchState(context.state, unit.id);
  if (!launchState.ok) return [];
  const targets = getAirAssaultTargets(context.state, unit.id);
  if (targets.length === 0) return [];

  // Opportunity-cost discount: Paradrop has no equivalent because a
  // Paratrooper's only job is the drop. This spends a real combat piece's
  // turn, so discount when it's the base's only available helicopter and
  // a known hostile armor unit sits within its own operational range
  // (i.e. something it could otherwise strike, or that threatens the
  // launch city it's defending by sitting there).
  const helicopter = context.state.units[launchState.helicopterId]!;
  const helicopterDef = UNIT_DEFINITIONS[helicopter.type];
  const roster = getAirBaseRoster(context.state, helicopter.airBase!);
  const isOnlyHelicopter = roster.filter(candidate => UNIT_DEFINITIONS[candidate.type].airAssault !== undefined).length <= 1;
  const range = helicopterDef.airOperation!.operationalRange;
  const actorVisibility = context.state.civilizations[context.actorId]?.visibility;
  // Visibility-scoped, matching every other AI threat-awareness scan in this
  // file (e.g. getKnownHostileAirDefenseThreat below) -- an unseen enemy
  // tank must never discount this score, or the AI would be reasoning from
  // information its civ doesn't actually have.
  const nearbyKnownArmorThreat = isOnlyHelicopter && Object.values(context.state.units).some(candidate =>
    UNIT_CLASS_BY_TYPE[candidate.type].includes('armor')
    && isAIHostileOwner(context.state, context.actorId, candidate.owner)
    && distance(context.state, candidate.position, helicopter.position) <= range
    && (!actorVisibility || getVisibility(actorVisibility, candidate.position) === 'visible'));
  const opportunityCostPenalty = nearbyKnownArmorThreat ? 150 : 0;

  return targets.map(destination => {
    const threat = getKnownHostileAirDefenseThreat(context.state, unit, destination, context.actorId);
    const objectiveDistance = distance(context.state, destination, targetPosition(context.plan));
    const riskDiscount = threat.flatDefenseModifier * 4;
    const objectiveBonus = Math.max(0, 40 - objectiveDistance * 5);
    return ranked({ kind: 'air-assault', unitId: unit.id, destination }, Math.max(0, 320 + objectiveBonus - riskDiscount - opportunityCostPenalty));
  });
  // No canAirAssault re-check here, same reasoning as rankParadrop's
  // comment above it: getAirAssaultTargets IS canAirAssault's own source
  // of truth for these tiles.
}

function rankPatrol(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const operation = UNIT_DEFINITIONS[unit.type].airOperation;
  if (!operation?.missions.includes('patrol') || !unit.airBase || unit.hasActed) return [];
  if (getAirReadinessStatus(unit) !== 'ready') return [];
  const legalTargets = getLegalAirMissionTargets(context.state, unit.id, 'patrol');
  if (legalTargets.length === 0) return [];
  const legalTargetKeys = new Set(legalTargets.map(hexKey));

  // Bounded candidate set, not one per legal tile -- avoids an O(legal
  // targets) scan on top of Paradrop/Air Assault's own (#543's own
  // performance lesson, explicitly re-checked per #582's review
  // instruction). Mirrors rankDestroyerEscortMoves' own
  // buildMajorCivPerception usage exactly -- same viewer-scoped,
  // decay-aware "remembered" pattern, not raw GameState positions.
  const perception = buildMajorCivPerception(context.state, context.actorId);
  const remembered = perception.units.find(candidate =>
    (candidate.type === 'submarine' || candidate.type === 'missile_submarine')
    && candidate.confidence !== 'rumored'
    && candidate.position !== null
    && legalTargetKeys.has(hexKey(candidate.position)));

  const candidateCenters = [remembered?.position, unit.position]
    .filter((coord): coord is HexCoord => coord != null && legalTargetKeys.has(hexKey(coord)));
  const uniqueCenters = [...new Map(candidateCenters.map(c => [hexKey(c), c])).values()];

  return uniqueCenters.map(center => {
    const objectiveDistance = distance(context.state, center, targetPosition(context.plan));
    const objectiveBonus = Math.max(0, 40 - objectiveDistance * 5);
    const submarineBonus = remembered && hexKey(center) === hexKey(remembered.position!) ? 80 : 0;
    return ranked({ kind: 'patrol', unitId: unit.id, center }, Math.max(0, 320 + objectiveBonus + submarineBonus));
  });
}

/**
 * #1123: legal-right-now capture eligibility, factored out of `rankCapture` so
 * `rankAttacks`'s bombard-city branch (below) can ask the identical question for the
 * same (unit, city) pair. A unit that can legally capture a city this instant should
 * never also be offered a non-capturing "attack the city" alternative for that same
 * city: capturing ends the operation outright, so chip damage from the same unit is
 * never better for that unit's OWN turn, and `rankBombardment`'s baseline floor was
 * calibrated for a unit that genuinely cannot capture (a pure siege/ranged/naval hull)
 * where standalone attrition value is all it has. See the `rankBombardment` doc comment
 * above `rankAttacks` for the case this leaves untouched: a real siege/ranged unit
 * supporting a *different* capture-capable teammate.
 */
function canCaptureCityNow(
  context: AITacticalContext,
  unit: Unit,
  city: GameState['cities'][string],
): boolean {
  if (
    context.allowOffensiveActions === false
    || !getAIStrategicRoles(unit.type).includes('capture')
    || unit.hasActed
    || unit.movementPointsLeft <= 0
    || city.owner === context.actorId
  ) {
    return false;
  }
  if (getVisibility(
    context.state.civilizations[context.actorId].visibility,
    city.position,
  ) !== 'visible') {
    return false;
  }
  const attackTarget = getAttackTargets(context.state, unit, {
    viewerId: context.actorId,
    requireVisibility: true,
  }).find(target =>
    target.result.targetType === 'city'
    && target.result.cityId === city.id);
  if (!attackTarget) return false;
  if (distance(context.state, unit.position, city.position) !== 1) return false;
  const occupancy = buildUnitOccupancy(context.state.units);
  if (getUnitIdsAtCoord(occupancy, city.position).some(unitId =>
    context.state.units[unitId]?.owner !== context.actorId)) {
    return false;
  }
  return movementRange(context.state, context.actorId, unit)
    .some(coord => hexKey(coord) === hexKey(city.position));
}

function rankCapture(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (context.plan.target.kind !== 'city') return [];
  const city = context.state.cities[context.plan.target.id];
  if (!city || !canCaptureCityNow(context, unit, city)) return [];

  // Score by win probability (#522) -- previously a flat 600 regardless of the city's
  // walls/population, because capture was unconditionally guaranteed. Left unweighted,
  // the AI would blindly send units to die against a heavily-defended city with no way
  // to tell that apart from a free capture. Never fully excludes the action (a 0% odds
  // city still appears as a low-scoring candidate) so a cornered AI with no better
  // option still attempts it.
  const ownerCiv = context.state.civilizations[city.owner];
  const winProbability = ownerCiv
    ? calculateCityAssaultStrengths(unit, city, ownerCiv.techState.completed ?? [], context.state.map, {
        defenderBonus: getCityOwnerBonus(context.state, city),
      }).winProbability
    : 1;
  return [ranked({ kind: 'capture-city', unitId: unit.id, cityId: city.id }, Math.round(winProbability * 600))];
}

// #845: the AI previously had no way to destroy an undefended barbarian camp at all -- only
// applyCampDestructionAtTarget's post-combat follow-up (ai-major-turn.ts) existed, which only
// fires when the AI kills a garrisoning unit first. An AI with `plan.target.kind === 'camp'`
// would move adjacent (via rankMoves, now correctly excluding the camp's own tile per
// isBlockedMoveDestination) and then have no action at all for an undefended camp, stalling the
// plan indefinitely. Mirrors rankCapture's structure; unlike a city there's no win-probability
// variance to score by (destroyCamp is a guaranteed flat-gold outcome), so this uses the same
// flat 600 rankCapture uses as its ceiling.
function rankCampAssault(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (
    context.allowOffensiveActions === false
    || context.plan.target.kind !== 'camp'
    || unit.hasActed
    || unit.movementPointsLeft <= 0
    || UNIT_DEFINITIONS[unit.type].strength <= 0
    || (UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land'
  ) {
    return [];
  }
  const camp = context.state.barbarianCamps[context.plan.target.id];
  if (!camp) return [];
  if (getVisibility(
    context.state.civilizations[context.actorId].visibility,
    camp.position,
  ) !== 'visible') {
    return [];
  }
  if (distance(context.state, unit.position, camp.position) !== 1) return [];
  const occupancy = buildUnitOccupancy(context.state.units);
  if (getUnitIdsAtCoord(occupancy, camp.position).some(unitId =>
    context.state.units[unitId]?.owner !== context.actorId)) {
    return [];
  }
  const reachable = movementRange(context.state, context.actorId, unit)
    .some(coord => hexKey(coord) === hexKey(camp.position));
  if (!reachable) return [];

  return [ranked({ kind: 'assault-camp', unitId: unit.id, campId: camp.id }, 600)];
}

/**
 * Can `unit` walk to the plan target from `from` over land it is allowed to enter? The same
 * route question `planNeedsTransport` always asked, parameterised on the start tile so an
 * unload destination can be judged too. A landed force with a land route no longer needs a
 * ship, whatever the plan's `transport` requirement says (#1434).
 */
function knownMapForContext(context: AITacticalContext) {
  if (context.routing) return getKnownPathMap(context.state, context.actorId, context.routing);
  return context.shippingKnownMap?.(context.state) ?? buildKnownPathMap(context.state, context.actorId);
}

function hasLandRouteToTarget(
  context: AITacticalContext,
  unit: Unit,
  from: HexCoord,
): boolean {
  const walker = { ...unit, position: { ...from }, transportId: undefined };
  return findPath(
    from,
    targetPosition(context.plan),
    knownMapForContext(context),
    UNIT_DEFINITIONS[unit.type].domain ?? 'land',
    {
      unit: walker,
      completedTechs: context.state.civilizations[context.actorId]?.techState.completed ?? [],
      // #871: the same denied set the executor uses, so "no land route" means the same thing.
      deniedOwnerIds: getDeniedTerritoryOwners(context.state, walker),
    },
  ) !== null;
}

/**
 * Whether shipping is still what this land unit needs to reach the plan target. The plan's
 * `transport` role says a ship was needed to form the operation; once the unit stands on
 * land connected to the target it is no longer a passenger, and reloading it is the
 * load/unload cycle of #1434.
 */
export function unitNeedsShipping(
  state: GameState,
  actorId: string,
  plan: AIStrategicPlan,
  unit: Unit,
  knownMap?: KnownMapSource,
): boolean {
  if ((UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') return false;
  return !hasLandRouteToTarget(
    { state, actorId, plan, assignedUnitIds: [], shippingKnownMap: knownMap },
    unit,
    unit.position,
  );
}

/**
 * #1866: where a unit of a plan that needs a ship should head instead of the target, or `null` to head for the
 * target as usual. A land unit with no land route to the target walks to its pickup shore (`getPickupShore`). An
 * assigned transport with nothing aboard sails beside the nearest such passenger it can carry, at that passenger's
 * own pickup shore, so the two meet. A loaded transport sails for the target once its cargo can carry out the
 * plan; until then it goes on collecting. Before this a passenger far from the sea never moved, an empty transport sailed
 * to the target and back without it, and one boarded passenger sent the ship off without the rest.
 */
export function getRendezvousGoal(context: AITacticalContext, unit: Unit): HexCoord | null {
  if ((context.plan.requiredRoles.transport ?? 0) <= 0 || unit.transportId) return null;
  const routing = context.routing ?? createOperationalRouting();
  const target = targetPosition(context.plan);
  const domain = UNIT_DEFINITIONS[unit.type].domain ?? 'land';
  if (domain === 'land') {
    return unitNeedsShipping(context.state, context.actorId, context.plan, unit, context.shippingKnownMap)
      ? getPickupShore(context.state, unit, target, routing)
      : null;
  }
  if (domain !== 'naval' || getTransportCapacity(unit) <= 0) return null;
  if ((unit.cargoUnitIds?.length ?? 0) > 0) {
    // Cargo that can carry out the plan with the troops already on the target's land sails now; otherwise the ship
    // goes on collecting, by the same definition the declaration gate uses (`canAmphibiousForceAct`).
    const force = [...new Set(context.assignedUnitIds)]
      .map(id => context.state.units[id])
      .filter((member): member is Unit => Boolean(member) && member.owner === context.actorId
        && (UNIT_DEFINITIONS[member.type].domain ?? 'land') === 'land'
        && (member.transportId === unit.id
          || (!member.transportId && !unitNeedsShipping(context.state, context.actorId, context.plan, member, context.shippingKnownMap))));
    if (canAmphibiousForceAct(context.plan, force)) return null;
  }
  const room = getTransportCapacity(unit) - getTransportCargoUsed(context.state, unit.id);
  if (room <= 0) return null;
  const pickups = [...new Set(context.assignedUnitIds)]
    .map(id => context.state.units[id])
    .filter((passenger): passenger is Unit => Boolean(passenger)
      && passenger.owner === context.actorId && !passenger.transportId
      && (UNIT_DEFINITIONS[passenger.type].domain ?? 'land') === 'land'
      && isLandUnitCompatibleWithShip(passenger, unit) && getUnitCargoSize(passenger) <= room
      && unitNeedsShipping(context.state, context.actorId, context.plan, passenger, context.shippingKnownMap))
    .map(passenger => getPickupShore(context.state, passenger, target, routing))
    .filter((shore): shore is HexCoord => shore !== null)
    .map(shore => ({ shore, distance: distance(context.state, unit.position, shore), key: hexKey(shore) }))
    .sort((a, b) => a.distance - b.distance || a.key.localeCompare(b.key));
  return pickups[0]?.shore ?? null;
}

/**
 * A garrison-free coastal city the cargo can take straight from its ship. Legality is the
 * human path's own (`getEmbarkedAssaultTarget`), the odds are `resolveCityInteraction`'s with
 * the shared amphibious multiplier, and the executor re-runs both.
 */
function rankEmbarkedCityAssault(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (context.allowOffensiveActions === false || context.plan.target.kind !== 'city') return [];
  const city = context.state.cities[context.plan.target.id];
  const transport = unit.transportId ? context.state.units[unit.transportId] : undefined;
  if (!city || !transport || city.owner === context.actorId || !getAIStrategicRoles(unit.type).includes('capture')) return [];
  const legality = getEmbarkedAssaultTarget(context.state, unit.id, city.position, { viewerId: context.actorId, requireVisibility: true });
  if (!legality.ok || legality.targetType !== 'city' || legality.cityId !== city.id) return [];
  const attacker = { ...unit, position: { ...transport.position }, transportId: undefined };
  const capture = resolveCityInteraction(context.state, attacker, city, {
    attackerMultiplier: getAmphibiousAssaultMultiplier(context.state, attacker, city.position),
  }).available.find(action => action.kind === 'capture');
  return capture?.kind === 'capture'
    ? [ranked({ kind: 'capture-city', unitId: unit.id, cityId: city.id }, Math.round(capture.winProbability * 600))]
    : [];
}

function rankCivilianAndTransportActions(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (unit.transportId) {
    const transport = context.state.units[unit.transportId];
    if (!transport) return [];
    const profile = OPPONENT_CHALLENGE_PROFILES[
      resolveOpponentChallenge(context.state)
    ];
    const endangered = transport.health < profile.retreatHealthPercent
      || visibleThreatCount(context, transport, transport.position) > 0;
    // A landing with no land route to the target only strands the unit: it would have to
    // re-embark next turn (#1434). An endangered ship may still evacuate anywhere.
    const planTarget = targetPosition(context.plan);
    const scoredDestinations = getUnloadDestinations(context.state, unit.transportId, unit.id)
      .filter(destination => endangered || hasLandRouteToTarget(context, unit, destination))
      .map(destination => ({
        destination,
        threats: visibleThreatCount(context, unit, destination),
        targetDist: distance(context.state, destination, planTarget),
        key: hexKey(destination),
      }))
      .sort((left, right) =>
        left.threats - right.threats
        || left.targetDist - right.targetDist
        || left.key.localeCompare(right.key));
    const hasSafeDestination = scoredDestinations.some(entry => entry.threats === 0);
    return scoredDestinations.length > 0
      ? scoredDestinations.map(({ destination, threats, targetDist }) => ranked({
          kind: 'unload',
          unitId: unit.id,
          destination,
        }, 650 - threats * 100 - targetDist, endangered && hasSafeDestination && threats === 0))
      : [];
  }

  if (unit.type === 'settler' && !unit.hasActed && unit.movementPointsLeft > 0) {
    // Legality still wins over belief: canFoundCityAt is the canonical rule, so a site
    // the civ merely BELIEVED legal is refused here rather than founded.
    if (canFoundCityAt(context.state, unit.position)) {
      return [ranked({ kind: 'found-city', unitId: unit.id, destination: unit.position }, 650)];
    }
    // #1064: MIN_CITY_CENTER_DISTANCE is 4, so a settler trained in a city can never
    // found where it spawns. Without this step it would idle forever.
    const completedTechs = context.state.civilizations[context.actorId]?.techState.completed ?? [];
    const path = findPath(
      unit.position,
      targetPosition(context.plan),
      knownMapForContext(context),
      'land',
      {
        unit,
        completedTechs,
        deniedOwnerIds: getDeniedTerritoryOwners(context.state, unit),
      },
    );
    if (path && path.length > 1) {
      const nextStep = path[1]!;
      const reachableKeys = new Set(movementRange(context.state, context.actorId, unit).map(hexKey));
      if (reachableKeys.has(hexKey(nextStep))) {
        return [ranked({ kind: 'move', unitId: unit.id, destination: nextStep }, 645)];
      }
    }
    // #1866: a settler with no land route to its site boards a ship like any other passenger (below). Returning
    // nothing here left an overseas settler standing beside its transport for the rest of the game.
  }
  if (
    unit.type === 'expedition'
    && !unit.hasActed
    && unit.movementPointsLeft > 0
    && canEstablishOutpost(context.state, unit.id)
  ) {
    return [ranked({ kind: 'establish-outpost', unitId: unit.id }, 650)];
  }
  if (
    unit.type === 'worker'
    && !unit.hasActed
    && unit.movementPointsLeft > 0
    && getWorkerChargesRemaining(unit) > 0
  ) {
    const tile = context.state.map.tiles[hexKey(unit.position)];
    const completedTechs = context.state.civilizations[context.actorId]?.techState.completed ?? [];
    const knownMap = knownMapForContext(context);
    const deniedOwnerIds = getDeniedTerritoryOwners(context.state, unit);
    const reachableKeys = new Set(movementRange(context.state, context.actorId, unit).map(hexKey));
    const isCityTile = Object.values(context.state.cities)
      .some(city => hexKey(city.position) === hexKey(unit.position));

    const roadBuilder = chooseRoadBuilderUnit(context.state, context.actorId);
    if (roadBuilder && roadBuilder.workerId === unit.id) {
      if (hexKey(unit.position) === hexKey(roadBuilder.targetCoord)) {
        if (canBuildRoad(tile, completedTechs, context.actorId, isCityTile)) {
          return [ranked({ kind: 'worker-action', unitId: unit.id, action: 'build_road' }, 640)];
        }
      } else if (unit.movementPointsLeft > 0) {
        const path = findPath(unit.position, roadBuilder.targetCoord, knownMap, 'land', {
          unit,
          completedTechs,
          deniedOwnerIds,
        });
        if (path && path.length > 1 && reachableKeys.has(hexKey(path[1]!))) {
          return [ranked({ kind: 'move', unitId: unit.id, destination: path[1]! }, 630)];
        }
      }
    }

    const fortCandidate = findFortificationCandidate(context.state, context.actorId);
    if (fortCandidate) {
      if (hexKey(unit.position) === hexKey(fortCandidate.coord)) {
        return [ranked({ kind: 'worker-action', unitId: unit.id, action: 'fort' }, 635)];
      }
      const path = findPath(unit.position, fortCandidate.coord, knownMap, 'land', {
        unit,
        completedTechs,
        deniedOwnerIds,
      });
      if (path && path.length > 1 && reachableKeys.has(hexKey(path[1]!))) {
        return [ranked({ kind: 'move', unitId: unit.id, destination: path[1]! }, 635)];
      }
    }

    const actions = getAvailableWorkerActions(
      tile,
      completedTechs,
      context.actorId,
      {
        isCityTile,
        knownResource: tile
          ? getKnownTileResourceForWorkerAction(tile, completedTechs)
          : null,
        currentTurn: context.state.turn,
        state: context.state,
      },
    );
    return actions.map((action, index) => ranked({
      kind: 'worker-action',
      unitId: unit.id,
      action,
    }, 620 - index));
  }

  const planNeedsTransport = unitNeedsShipping(context.state, context.actorId, context.plan, unit, context.shippingKnownMap);
  if (!planNeedsTransport || (UNIT_DEFINITIONS[unit.type].domain ?? 'land') !== 'land') {
    return [];
  }
  return Object.values(context.state.units)
    .filter(candidate =>
      candidate.owner === context.actorId
      && canLoadUnitOntoTransport(context.state, unit.id, candidate.id).ok)
    .map(transport => ranked({
      kind: 'load',
      unitId: unit.id,
      transportId: transport.id,
    }, 550));
}

function scorePostMovePositioning(
  context: AITacticalContext,
  unit: Unit,
  destination: HexCoord,
): number {
  const projectedUnit = { ...unit, position: destination };
  const projectedState: GameState = {
    ...context.state,
    units: { ...context.state.units, [unit.id]: projectedUnit },
  };
  return getAttackTargets(projectedState, projectedUnit, {
    viewerId: context.actorId,
    requireVisibility: true,
  }).reduce((bonus, target) => {
    if (target.result.targetType !== 'unit') return bonus;
    const defender = observedDefender(projectedState, context.actorId, target.result.targetUnitId);
    if (!defender || !isAIHostileUnit(projectedState, context.actorId, defender)) {
      return bonus;
    }
    const combatContext = buildObservedCombatContext(projectedState, context.actorId, projectedUnit, defender);
    return bonus + Math.round(((combatContext.attackerPositioningMultiplier ?? 1) - 1) * 100);
  }, 0);
}

const SUBMARINE_TACTICAL_TYPES = new Set(['submarine', 'missile_submarine']);

function isBlockadeWarship(unit: Unit): boolean {
  if (unit.transportId) return false;
  const definition = UNIT_DEFINITIONS[unit.type];
  return definition?.domain === 'naval' && definition.strength > 0;
}

/**
 * #1333: a bounded bonus for a warship holding station in a hostile coastal
 * city's blockade ring. Only cities the actor is at war with and can currently
 * see count, so the AI never gains hidden-city information.
 */
const BLOCKADE_STATION_BONUS = 120;

function blockadeStationBonus(context: AITacticalContext, unit: Unit, destination: HexCoord): number {
  if (!isBlockadeWarship(unit)) return 0;
  const state = context.state;
  const visibility = state.civilizations[context.actorId]?.visibility;
  for (const city of Object.values(state.cities)) {
    if (city.owner === context.actorId) continue;
    if (!isAIHostileOwner(state, context.actorId, city.owner)) continue;
    if (!isCityCoastal(city, state.map)) continue;
    if (getVisibility(visibility, city.position) !== 'visible') continue;
    if (distance(state, destination, city.position) <= MAJOR_CIV_BLOCKADE_RADIUS) {
      return BLOCKADE_STATION_BONUS;
    }
  }
  return 0;
}

const BLOCKADE_RELIEF_SCORE = 420;

/**
 * #1333: a warship moves to contest a hostile major-civ blockade of one of its
 * owner's cities. The owner legitimately knows its own city is blockaded; the
 * destination only uses the city's known position, never the enemy fleet.
 */
function rankBlockadeReliefMoves(context: AITacticalContext, unit: Unit): RankedAITacticalAction[] {
  if (!isBlockadeWarship(unit) || unit.hasActed || unit.movementPointsLeft <= 0) return [];
  const state = context.state;
  const blockaded = new Set(getMajorCivBlockadeCityIds(state));
  if (blockaded.size === 0) return [];
  const city = Object.values(state.cities)
    .filter(candidate => candidate.owner === context.actorId && blockaded.has(candidate.id))
    .sort((a, b) =>
      distance(state, unit.position, a.position) - distance(state, unit.position, b.position)
      || a.id.localeCompare(b.id))[0];
  if (!city) return [];
  const currentDistance = distance(state, unit.position, city.position);
  return movementRange(state, context.actorId, unit)
    .filter(destination =>
      distance(state, destination, city.position) < currentDistance
      && !isBlockedMoveDestination(state, unit, destination))
    .map(destination => ranked(
      { kind: 'move', unitId: unit.id, destination },
      BLOCKADE_RELIEF_SCORE + (currentDistance - distance(state, destination, city.position)) * 10,
    ));
}


/**
 * #542: AI-controlled submarines prefer a final position outside every hostile
 * civ's detection range, when reachable. Deliberately NOT applied inside
 * rankAttacks -- firing already reveals the submarine that turn via
 * revealedThisTurn (combat-reward-system.ts) regardless of final position, so a
 * stealth bonus there would be both meaningless and could wrongly suppress a good
 * attack's score. This is why "unless sacrificing a clearly better attack" falls
 * out for free: rankAttacks' own scoring is untouched, so a strong attack
 * naturally outranks this bonus's modest weight.
 */
function submarineStealthPositioningBonus(
  context: AITacticalContext,
  unit: Unit,
  destination: HexCoord,
): number {
  if (!SUBMARINE_TACTICAL_TYPES.has(unit.type)) return 0;
  const projected = { ...unit, position: destination };
  const remainsConcealedFromEveryHostile = [...hostileOwners(context.state, context.actorId)]
    .every(hostileCivId => isUnitConcealedFrom(context.state, projected, hostileCivId));
  return remainsConcealedFromEveryHostile ? 30 : 0;
}

function rankMoves(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (unit.hasActed || unit.movementPointsLeft <= 0 || unit.transportId) return [];
  const routing = context.routing ?? createOperationalRouting();
  const isLand = (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land';
  // #1866: a passenger heads for its pickup shore and an empty transport for its passenger. A ship that cannot
  // reach the meeting point keeps the straight-line approach to the target it always had.
  const goal = getRendezvousGoal(context, unit);
  const goalRoute = goal ? getOperationalRoute(context.state, unit, goal, routing) : null;
  const meeting = goal && (isLand || goalRoute) ? goal : null;
  const target = meeting ?? targetPosition(context.plan);
  const currentTargetDistance = distance(context.state, unit.position, target);
  const route = meeting
    ? goalRoute
    : isLand ? getOperationalRoute(context.state, unit, target, routing) : undefined;
  const progressByKey = new Map(route?.slice(1).map((coord, index) => [hexKey(coord), index + 1]));
  const progress = (destination: HexCoord) => route === undefined
    ? currentTargetDistance - distance(context.state, destination, target)
    : progressByKey.get(hexKey(destination)) ?? 0;
  const range = route === undefined ? movementRange(context.state, context.actorId, unit)
    : getKnownOperationalRange(context.state, unit, context.routing ?? createOperationalRouting());
  const candidates = range
    .filter(destination =>
      !(route !== undefined && hexKey(destination) === hexKey(targetPosition(context.plan))
        && (context.plan.target.kind === 'camp' || (context.plan.target.kind === 'city' && context.plan.objective === 'capture')))
      && (getVisibility(context.state.civilizations[context.actorId]?.visibility, destination) !== 'visible'
        || !isBlockedMoveDestination(context.state, unit, destination)));
  // Gathering at a pickup shore is itself the regrouping, so it is not held to the assembled-force envelope.
  const destinations = candidates.filter(destination => progress(destination) > 0
    && (meeting !== null || supportRemainsCohesive(context, unit, destination)));
  if (route !== undefined && destinations.length === 0) {
    // Cohesion is a destination constraint for an assembled force. A force
    // already split beyond that envelope must be allowed to close the gap.
    const regroupingRoute = getOperationalRegroupingRoute(context, unit);
    const regroupingProgress = new Map(regroupingRoute?.slice(1).map((coord, index) => [hexKey(coord), index + 1]));
    for (const destination of candidates) {
      const gain = regroupingProgress.get(hexKey(destination)) ?? 0;
      if (gain <= 0 || visibleThreatCount(context, unit, destination) > 0) continue;
      progressByKey.set(hexKey(destination), gain);
      destinations.push(destination);
    }
  }
  destinations
    .sort((left, right) =>
      progress(right) - progress(left)
      || distance(context.state, unit.position, right)
        - distance(context.state, unit.position, left)
      || hexKey(left).localeCompare(hexKey(right)));
  return destinations.map(destination => {
    const planProgress = progress(destination);
    const support = context.assignedUnitIds
      .filter(unitId => unitId !== unit.id)
      .map(unitId => context.state.units[unitId])
      .filter((candidate): candidate is Unit => Boolean(candidate) && hasAICombatRole(candidate.type));
    const cohesionBreakTurns = support.length === 0
      ? 0
      : Math.max(0, Math.min(...support.map(candidate =>
          Math.ceil(
            distance(context.state, candidate.position, destination)
            / Math.max(1, UNIT_DEFINITIONS[candidate.type].movementPoints),
          ))) - 1);
    const positioningBonus = scorePostMovePositioning(context, unit, destination);
    const stealthBonus = submarineStealthPositioningBonus(context, unit, destination);
    const blockadeBonus = blockadeStationBonus(context, unit, destination);
    return ranked({
      kind: 'move',
      unitId: unit.id,
      destination,
    }, 300 + planProgress * 30 - cohesionBreakTurns * 15 + positioningBonus + stealthBonus + blockadeBonus);
  });
}

function rankReactivePursuitMoves(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (
    unit.hasActed
    || unit.movementPointsLeft <= 0
    || unit.transportId
    || getUnitAttackProfile(unit.type).kind !== 'melee'
  ) return [];
  const threat = getRangedAttackersThreateningUnit(context.state, unit)
    .filter(candidate =>
      isAIHostileOwner(context.state, context.actorId, candidate.owner)
      && getVisibility(context.state.civilizations[context.actorId].visibility, candidate.position) === 'visible')
    .sort((left, right) =>
      distance(context.state, unit.position, left.position) - distance(context.state, unit.position, right.position)
      || left.id.localeCompare(right.id))[0];
  if (!threat) return [];
  const currentDistance = distance(context.state, unit.position, threat.position);
  return movementRange(context.state, context.actorId, unit)
    .filter(destination =>
      distance(context.state, destination, threat.position) < currentDistance
      && !isBlockedMoveDestination(context.state, unit, destination))
    .sort((left, right) =>
      distance(context.state, left, threat.position) - distance(context.state, right, threat.position)
      || hexKey(left).localeCompare(hexKey(right)))
    .map(destination => ranked(
      { kind: 'move', unitId: unit.id, destination },
      650 + (currentDistance - distance(context.state, destination, threat.position)) * 10,
    ));
}

function rankMobileAirDefenseEscortMoves(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const capability = UNIT_DEFINITIONS[unit.type].airDefenseProvider;
  if (!capability || unit.hasActed || unit.movementPointsLeft <= 0 || unit.transportId) return [];
  const visibleAircraft = Object.values(context.state.units).filter(candidate =>
    candidate.owner !== context.actorId
      && isAIHostileOwner(context.state, context.actorId, candidate.owner)
      && getVisibility(context.state.civilizations[context.actorId].visibility, candidate.position) === 'visible'
      && UNIT_DEFINITIONS[candidate.type].domain === 'air'
      && UNIT_DEFINITIONS[candidate.type].airOperation?.missions.includes('strike'));
  if (visibleAircraft.length === 0) return [];
  const targets = Object.values(context.state.units).filter(candidate => candidate.owner === context.actorId
    && !candidate.transportId && candidate.id !== unit.id
    && (capability.protectedDomains === undefined
      || capability.protectedDomains.includes(UNIT_DEFINITIONS[candidate.type].domain ?? 'land'))
    && visibleAircraft.some(aircraft => distance(context.state, aircraft.position, candidate.position)
      <= (UNIT_DEFINITIONS[aircraft.type].airOperation?.operationalRange ?? 0)));
  if (targets.length === 0) return [];
  return movementRange(context.state, context.actorId, unit).flatMap(destination => {
    const target = targets.filter(candidate => distance(context.state, destination, candidate.position) <= capability.radius)
      .sort((left, right) => UNIT_DEFINITIONS[right.type].productionCost - UNIT_DEFINITIONS[left.type].productionCost || left.id.localeCompare(right.id))[0];
    return target && !isBlockedMoveDestination(context.state, unit, destination)
      ? [ranked({ kind: 'move', unitId: unit.id, destination }, 550 + UNIT_DEFINITIONS[target.type].productionCost / 10)] : [];
  });
}

/**
 * #542: destroyer/autonomous_frigate escort routing. Structural analog of
 * rankMobileAirDefenseEscortMoves above -- a unit with an area capability
 * (detection, here, instead of airDefenseProvider) moves toward the highest-value
 * threatened friendly unit in range. Sourced from buildMajorCivPerception (whose
 * decay math already excludes fully-stale memories) rather than raw last-seen data,
 * so an occasional response to an aging-but-not-yet-decayed sighting is acceptable
 * AI imperfection, not a bug needing a new confidence threshold.
 */
function rankDestroyerEscortMoves(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  const capability = UNIT_DEFINITIONS[unit.type].detection;
  if (!capability || unit.hasActed || unit.movementPointsLeft <= 0 || unit.transportId) return [];
  const weight = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(context.state)].submarineEscortWeight;
  if (weight <= 0) return [];
  const perception = buildMajorCivPerception(context.state, context.actorId);
  const remembered = perception.units.filter(candidate =>
    (candidate.type === 'submarine' || candidate.type === 'missile_submarine')
    && candidate.confidence !== 'rumored'
    && candidate.position !== null);
  if (remembered.length === 0) return [];
  const vulnerableCivilians = Object.values(context.state.units).filter(candidate =>
    candidate.owner === context.actorId
    && candidate.id !== unit.id
    && !candidate.transportId
    && UNIT_DEFINITIONS[candidate.type].domain === 'naval'
    && UNIT_DEFINITIONS[candidate.type].strength === 0
    && remembered.some(sighting => distance(context.state, sighting.position!, candidate.position) <= 4));
  if (vulnerableCivilians.length === 0) return [];
  const nearestTarget = [...vulnerableCivilians]
    .sort((left, right) =>
      distance(context.state, unit.position, left.position) - distance(context.state, unit.position, right.position)
      || left.id.localeCompare(right.id))[0]!;
  const currentDist = distance(context.state, unit.position, nearestTarget.position);
  return movementRange(context.state, context.actorId, unit).flatMap(destination => {
    if (isBlockedMoveDestination(context.state, unit, destination)) return [];
    const destDist = distance(context.state, destination, nearestTarget.position);
    if (destDist >= currentDist && destDist > capability.concealedNavalRange) return [];
    const progressBonus = Math.max(0, currentDist - destDist) * 10;
    const screenBonus = destDist <= capability.concealedNavalRange ? 25 : 0;
    return [ranked({ kind: 'move', unitId: unit.id, destination }, 400 * weight + progressBonus + screenBonus)];
  });
}

export function rankUnitTacticalActions(
  context: AITacticalContext,
  unitId: string,
): RankedAITacticalAction[] {
  const routing = context.routing ?? createOperationalRouting();
  if (context.shippingKnownMap) return rankUnitTacticalActionsWith({ ...context, routing }, unitId);
  // #1934: one known map per state for the whole ranking call, shared by the shipping question and the routing
  // cache's misses, instead of one built for each.
  return withKnownMapSession(routing, context.actorId, shippingKnownMap =>
    rankUnitTacticalActionsWith({ ...context, routing, shippingKnownMap }, unitId));
}

function rankUnitTacticalActionsWith(
  context: AITacticalContext,
  unitId: string,
): RankedAITacticalAction[] {
  const unit = context.state.units[unitId];
  if (!unit || unit.owner !== context.actorId) {
    return [ranked({ kind: 'hold', unitId }, -1_000)];
  }
  if (unit.transportId) {
    return sortRanked([
      ...rankEmbarkedAttacks(context, unit),
      ...rankEmbarkedCityAssault(context, unit),
      ...rankCivilianAndTransportActions(context, unit),
      ranked({ kind: 'hold', unitId }, 0),
    ]);
  }
  const withdrawals = rankWithdrawals(context, unit);
  if (withdrawals.length > 0) return sortRanked(withdrawals);

  const candidates = [
    ...rankCivilianAndTransportActions(context, unit),
    ...rankAirStrikes(context, unit),
    ...rankAirSupport(context, unit),
    ...rankParadrop(context, unit),
    ...rankAirAssault(context, unit),
    ...rankPatrol(context, unit),
    ...rankAttacks(context, unit),
    ...rankCapture(context, unit),
    ...rankCampAssault(context, unit),
    ...rankMobileAirDefenseEscortMoves(context, unit),
    ...rankDestroyerEscortMoves(context, unit),
    ...rankReactivePursuitMoves(context, unit),
    ...rankBlockadeReliefMoves(context, unit),
    ...rankMoves(context, unit),
  ];
  // #544 "Rest UX": resting is worth an action only when the unit can actually recover —
  // the round-end heal loop denies unsupported units. Supply is the only gate added; the
  // AI may still rest a unit that has moved, as it always could.
  if (unit.health < 100 && !unit.hasActed && getRestAvailability(unit.landSupply).canRest) {
    candidates.push(ranked({ kind: 'rest', unitId }, 100));
  }
  candidates.push(ranked({ kind: 'hold', unitId }, 0));
  return sortRanked(candidates);
}

function rankEmbarkedAttacks(
  context: AITacticalContext,
  unit: Unit,
): RankedAITacticalAction[] {
  if (context.allowOffensiveActions === false) return [];
  return getEmbarkedAssaultTargets(context.state, unit.id, { viewerId: context.actorId, requireVisibility: true })
    .flatMap(target => {
      if (target.result.targetType !== 'unit') return [];
      const defender = observedDefender(context.state, context.actorId, target.result.targetUnitId);
      if (!defender || !isAIHostileOwner(context.state, context.actorId, defender.owner)) return [];
      const transport = unit.transportId ? context.state.units[unit.transportId] : undefined;
      if (!transport) return [];
      const attacker = { ...unit, position: { ...transport.position }, transportId: undefined };
      const combatContext = buildObservedCombatContext(context.state, context.actorId, attacker, defender, { amphibiousAssault: true });
      // attack-contract-exempt: preview: scored to rank embarked candidates; the result is never applied to any state
      const preview = resolveCombat(
        attacker,
        defender,
        context.state.map,
        combatSeed(context.state, attacker.id, defender.id),
        combatContext,
        estimateCombatEraForViewer(context.state, context.actorId, defender.owner),
        context.state,
      );
      return [ranked(
        { kind: 'embarked-attack', unitId: unit.id, targetUnitId: defender.id },
        500 + preview.defenderDamage - preview.attackerDamage * 0.5 + (!preview.defenderSurvived ? 120 : 0),
      )];
    });
}

function chooseRankedAction(
  context: AITacticalContext,
  unitId: string,
): RankedAITacticalAction {
  const actions = rankUnitTacticalActions(context, unitId);
  const best = actions[0]!;
  if (best.mandatory) return best;
  const profile = OPPONENT_CHALLENGE_PROFILES[resolveOpponentChallenge(context.state)];
  const nearBest = actions.filter(action =>
    action.score >= best.score - profile.seededMistakeScoreBand);
  const rng = createRng([
    context.state.gameId ?? 'legacy',
    context.state.turn,
    context.actorId,
    unitId,
    context.plan.id,
  ].join(':'));
  if (
    rng() < profile.seededSuboptimalChance
    && nearBest.length > 1
  ) {
    return nearBest[Math.min(nearBest.length, profile.tacticalTopK) - 1]!;
  }
  return best;
}

export function chooseUnitTacticalAction(
  context: AITacticalContext,
  unitId: string,
): AITacticalAction {
  return chooseRankedAction(context, unitId).action;
}

function combatSeed(
  state: GameState,
  attackerId: string,
  defenderId: string,
): number {
  return deterministicCombatSeed(state.gameId, state.turn, attackerId, defenderId);
}

type UnitRecordAction = Extract<AITacticalAction, { kind: 'move' | 'withdraw' | 'rest' | 'hold' }>;

/**
 * #1934: the actions that only replace unit records. They copy the unit table and share everything else with
 * `state` instead of cloning the whole world, which was most of the lookahead's cost. Nothing is written in place:
 * each changed unit gets a new record.
 */
function predictUnitRecordAction(state: GameState, action: UnitRecordAction): GameState {
  const units = { ...state.units };
  const next: GameState = { ...state, units };
  const unit = units[action.unitId];
  if (!unit) return next;
  switch (action.kind) {
    case 'move':
    case 'withdraw':
      units[unit.id] = {
        ...unit,
        position: { ...action.destination },
        hasMoved: true,
        movementPointsLeft: 0,
      };
      return unit.cargoUnitIds?.length
        ? syncTransportCargoPositions(next, unit.id)
        : next;
    case 'rest':
      units[unit.id] = {
        ...unit,
        isResting: true,
        hasActed: true,
        movementPointsLeft: 0,
      };
      return next;
    case 'hold':
      units[unit.id] = { ...unit, hasActed: true };
      return next;
  }
}

/**
 * The predicted unit-vs-unit attack, without a whole-state copy (#1934): legality, the roll and
 * `applyCombatOutcomeToState` all leave their input as it was, so the prediction shares unchanged parts with `state`.
 */
function predictUnitAttack(
  state: GameState,
  context: AITacticalContext,
  action: Extract<AITacticalAction, { kind: 'attack' }>,
): GameState {
  const unit = state.units[action.unitId];
  if (!unit) return state;
  const defender = observedDefender(state, context.actorId, action.targetUnitId);
  if (!defender) return state;
  if (!resolveUnitVsUnitAttack(state, unit, defender, { viewerId: context.actorId, requireVisibility: true }).ok) return state;
  const seed = combatSeed(state, unit.id, defender.id);
  const result = resolveCombat(
    unit,
    defender,
    state.map,
    seed,
    buildObservedCombatContext(state, context.actorId, unit, defender),
    estimateCombatEraForViewer(state, context.actorId, defender.owner),
    state,
  );
  return applyCombatOutcomeToState(state, result, seed).state;
}

/**
 * Applies one chosen action to a scratch state for lookahead scoring; it never touches authoritative state.
 * The result may share unchanged parts with `state` (#1934), so treat both as read-only.
 * The attack cases run the SAME legality the real executors run (ai-major-turn), so a prediction can never
 * resolve a fight the real turn would refuse (#1219): an illegal attack leaves the scratch state unchanged,
 * like every `ok:false` executor in this switch.
 */
export function applyPredictedAction(
  state: GameState,
  context: AITacticalContext,
  action: AITacticalAction,
): GameState {
  if (action.kind === 'move' || action.kind === 'withdraw' || action.kind === 'rest' || action.kind === 'hold') {
    return predictUnitRecordAction(state, action);
  }
  if (action.kind === 'attack') return predictUnitAttack(state, context, action);
  const next = structuredClone(state);
  const unit = next.units[action.unitId];
  if (!unit) return next;
  switch (action.kind) {
    case 'air-recon': {
      const result = resolveReconMission(next, action.unitId, action.target);
      return result.ok ? result.state : next;
    }
    case 'air-intercept': {
      const result = startIntercept(next, action.unitId);
      return result.ok ? result.state : next;
    }
    case 'air-rebase': {
      const result = rebaseAircraft(next, action.unitId, action.base);
      return result.ok ? result.state : next;
    }
    case 'air-strike': {
      const result = resolveAirStrike(next, action.unitId, action.target, 'predict-unintercepted');
      return result.ok ? result.state : next;
    }
    case 'bombard-city': {
      const result = resolveUnitCityBombardment(next, {
        attackerUnitId: action.unitId,
        cityId: action.cityId,
        source: 'ai',
      });
      return result.ok ? result.state : next;
    }
    case 'embarked-attack': {
      const defender = observedDefender(next, context.actorId, action.targetUnitId);
      if (!defender) return next;
      const embarked = getEmbarkedAssaultTarget(next, unit.id, defender.position, { viewerId: context.actorId, requireVisibility: true });
      if (!embarked.ok || embarked.targetType !== 'unit' || embarked.targetUnitId !== defender.id) return next;
      const detached = detachCargoForEmbarkedAssault(next, action.unitId);
      if (!detached.ok) return next;
      if (!resolveUnitVsUnitAttack(detached.state, detached.attacker, defender, { viewerId: context.actorId, requireVisibility: true }).ok) return next;
      const seed = combatSeed(detached.state, detached.attacker.id, defender.id);
      const result = resolveCombat(
        detached.attacker,
        defender,
        detached.state.map,
        seed,
        buildObservedCombatContext(detached.state, context.actorId, detached.attacker, defender, { amphibiousAssault: true }),
        estimateCombatEraForViewer(detached.state, context.actorId, defender.owner),
        detached.state,
      );
      return applyCombatOutcomeToState(detached.state, result, seed).state;
    }
    case 'capture-city': {
      const city = next.cities[action.cityId];
      if (!city) return next;
      if (unit.transportId) {
        const detached = detachCargoForEmbarkedAssault(next, unit.id);
        if (!detached.ok) return next;
        return applyPredictedAction(detached.state, context, action);
      }
      next.units[unit.id] = {
        ...unit,
        position: { ...city.position },
        hasMoved: true,
        hasActed: true,
        movementPointsLeft: 0,
      };
      return resolveMajorCityCapture(
        next,
        city.id,
        context.actorId,
        'occupy',
        next.turn,
      ).state;
    }
    case 'assault-camp': {
      const camp = next.barbarianCamps[action.campId];
      if (!camp) return next;
      next.units[unit.id] = { ...unit, hasMoved: true, hasActed: true, movementPointsLeft: 0 };
      return applyCampDestructionAtTarget(next, context.actorId, camp.position, next.turn).state;
    }
    case 'load': {
      const result = loadUnitOntoTransport(next, action.unitId, action.transportId);
      return result.ok ? result.state : next;
    }
    case 'unload': {
      const result = unloadUnitFromTransport(
        next,
        unit.transportId ?? '',
        action.unitId,
        action.destination,
      );
      return result.ok ? result.state : next;
    }
    case 'paradrop': {
      const result = executeParadrop(next, action.unitId, action.destination);
      return result.ok ? result.state : next;
    }
    case 'air-assault': {
      const result = executeAirAssault(next, action.unitId, action.destination);
      return result.ok ? result.state : next;
    }
    case 'patrol': {
      const result = resolvePatrolMission(next, action.unitId, action.center);
      return result.ok ? result.state : next;
    }
    case 'found-city': {
      const civ = next.civilizations[context.actorId];
      if (!civ || !canFoundCityAt(next, action.destination)) return next;
      const city = foundCity(
        context.actorId,
        action.destination,
        next.map,
        next.idCounters,
        {
          civType: civ.civType,
          civName: civ.name,
          usedNames: collectUsedCityNames(next),
          completedTechs: civ.techState.completed,
        },
      );
      next.cities[city.id] = city;
      next.civilizations[context.actorId] = {
        ...civ,
        cities: [...civ.cities, city.id],
      };
      for (const coord of city.ownedTiles) {
        const key = hexKey(coord);
        const tile = next.map.tiles[key];
        if (tile) next.map.tiles[key] = { ...tile, owner: context.actorId };
      }
      return removeUnits(next, [unit.id], { reason: 'consumed' }).state;
    }
    case 'establish-outpost':
      return performEstablishOutpost(next, unit.id);
    case 'worker-action': {
      const result = applyWorkerAction(next, unit.id, action.action);
      return result.ok ? result.state : next;
    }
  }
}

export function chooseTacticalSequence(
  context: AITacticalContext,
): AITacticalAction[] {
  // Scratch states are never written after they are made, so the routing cache's known map for a scratch state
  // serves the shipping question too.
  const routing = context.routing ?? createOperationalRouting();
  const actorId = context.actorId;
  context = {
    ...context,
    routing,
    shippingKnownMap: state => getKnownPathMap(state, actorId, routing),
  };
  // #1934: a new top-level object, not a clone. Ranking only reads (it also ranks the live state in the decision
  // trace), and `applyPredictedAction` never writes into its input, so the live state is never touched; the new
  // identity keeps the per-state caches (routing, shipping known maps) from reusing an entry for the live state.
  let scratch: GameState = { ...context.state };
  const remaining = new Set(
    context.assignedUnitIds
      .filter(unitId => scratch.units[unitId]?.owner === context.actorId && !scratch.units[unitId]?.hasActed),
  );
  const actions: AITacticalAction[] = [];
  while (remaining.size > 0) {
    const scratchContext = { ...context, state: scratch };
    const selected = [...remaining]
      .map(unitId => chooseRankedAction(scratchContext, unitId))
      .sort((left, right) =>
        Number(right.mandatory) - Number(left.mandatory)
        || right.score - left.score
        || left.id.localeCompare(right.id))[0];
    if (!selected) break;
    actions.push(selected.action);
    remaining.delete(selected.action.unitId);
    const next = applyPredictedAction(scratch, scratchContext, selected.action);
    carryKnownPathMaps(routing, scratch, next);
    scratch = next;
  }
  return actions;
}

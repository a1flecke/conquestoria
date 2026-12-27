import { requireIndex } from '@/kernel/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import {
  OPPONENT_CHALLENGE_PROFILES,
  resolveOpponentChallenge,
} from '@/systems/opponent-challenge';
import type { City, GameState, HexCoord, ResourceType, Unit } from '@/core/types';
import type { MajorCivPlanPortfolio } from '@/core/types/ai';
import { getCityAppeaseCost } from '@/systems/faction-commands';
import { calculateMaintenance } from '@/systems/economy-system';
import {
  TRAINABLE_UNITS,
  getCatalogProductionCost,
} from '@/systems/city-system';
import { getCivAvailableResources } from '@/systems/resource-acquisition-system';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { findPath, getPathMovementCost, minimumStepCost } from '@/systems/unit-pathfinding';
import { executeValidatedUnitMove, resolveUnitMoveIntent } from '@/systems/unit-movement-system';
import { createOperationalRouting, knownBlockedHexKeys, type AIOperationalRouting } from './ai-operational-routing';
import {
  applyUnitUpgradeToState,
  evaluateUnitUpgrade,
  getCanonicalUpgradeTarget,
} from '@/systems/unit-upgrade-system';
import { mapDistance } from '@/kernel/hex-utils';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { getAIStrategicRoles, hasAICombatRole } from '@/systems/unit-strategic-roles';
import { isAIHostileOwner } from './ai-hostility';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { draftOf } from '@/kernel/immutability';
import { withUnit } from '@/systems/unit-record';
import { requireMajorCiv } from '@/systems/civilization-liveness';

export interface ProcessAIUpgradesResult {
  state: GameState;
  upgradedUnitIds: string[];
  routedUnitIds: string[];
}

/**
 * A new upgrade trip is accepted only if it takes at most this many turns. #1864: turns are
 * judged in movement points (route cost / movement points), so 12 hill steps are 12 turns of a
 * 2-move unit's walking, not 6. A 1-move unit can force-march onto a 2-cost tile each turn, so
 * for it the cost overstates the turns; the rule errs towards a nearer city.
 */
const UPGRADE_TRIP_ACCEPT_MAX_ROUNDS = 6;
/**
 * #1865: an existing trip is followed only while its remaining route takes at most this many
 * turns, judged in movement points like the acceptance rule (#1864). 1.5x that rule, so a small detour does not make a committed unit change its
 * mind, while a route grown past it (a blocked road, closed borders) is dropped and the unit
 * re-plans this turn under the acceptance rule. Derived from the live route, so no saved state.
 */
const UPGRADE_TRIP_FOLLOW_MAX_ROUNDS = 9;

function movementPerRound(unit: Unit): number {
  return Math.max(1, UNIT_DEFINITIONS[unit.type].movementPoints);
}

function maxTripCost(unit: Unit, rounds: number): number {
  return rounds * movementPerRound(unit);
}

const NEVER_ROUTE_ROLES = new Set([
  'settlement',
  'worker',
  'resource-expedition',
  'trade',
  'transport',
]);

function safeCity(
  state: GameState,
  civId: string,
  city: City,
  prepared: PreparedMajorCivPlan,
): boolean {
  if (city.owner !== civId) return false;
  if (prepared.portfolio.defensePlansByCityId[city.id]) return false;
  return !prepared.perception.units.some(unit =>
    unit.owner !== civId
    && unit.position
    && isAIHostileOwner(state, civId, unit.owner)
    && mapDistance(state.map, city.position, unit.position) <= 2);
}

function assignedPlanIds(
  prepared: PreparedMajorCivPlan,
  unitId: string,
): string[] {
  return Object.entries(prepared.assignments.assignmentsByPlanId)
    .filter(([, unitIds]) => unitIds.includes(unitId))
    .map(([planId]) => planId);
}

function urgentDefenseAssignment(
  prepared: PreparedMajorCivPlan,
  unitId: string,
): boolean {
  const defensePlanIds = new Set(
    Object.values(prepared.portfolio.defensePlansByCityId).map(plan => plan.id),
  );
  return assignedPlanIds(prepared, unitId).some(planId => defensePlanIds.has(planId));
}

function eligibleForModernization(
  unit: Unit,
  completedTechs: readonly string[],
  availableResources: Set<ResourceType>,
): boolean {
  if (!getCanonicalUpgradeTarget(unit, completedTechs, undefined, availableResources)) return false;
  const roles = getAIStrategicRoles(unit.type);
  if (roles.includes('espionage')) return true;
  return !roles.some(role => NEVER_ROUTE_ROLES.has(role))
    && hasAICombatRole(unit.type);
}

function treasuryReserve(state: GameState, civId: string): number {
  const maintenance = calculateMaintenance(state, civId);
  const projectedTwoTurnMaintenance = 2
    * (maintenance.buildingUpkeep + maintenance.unitUpkeep);
  const cheapestEmergencyFrontlineCost = Math.min(
    ...TRAINABLE_UNITS
      .filter(unit => getAIStrategicRoles(unit.type).includes('frontline'))
      .map(unit => getCatalogProductionCost(unit.type, resolveCivilizationEra(state.civilizations[civId]?.techState.completed ?? []))),
  );
  const cityAppeasementReserve = Math.max(
    0,
    ...Object.values(state.cities)
      .filter(city => city.owner === civId && city.unrestLevel > 0)
      .map(getCityAppeaseCost),
  );
  return Math.max(
    projectedTwoTurnMaintenance,
    cheapestEmergencyFrontlineCost,
    cityAppeasementReserve,
  );
}

/**
 * What it costs to modernize the cheapest soldier standing in one of the civilization's cities, or 0 with none waiting.
 * Gold buys no new soldier while an old one could be made as good for less (#2309).
 */
export function getPendingUpgradeCost(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;
  const availableResources = getCivAvailableResources(state, civId);
  const costs = civ.units.flatMap(unitId => {
    const unit = state.units[unitId];
    if (!unit || !hasAICombatRole(unit.type) || !cityAtUnit(state, civId, unit)) return [];
    const target = getCanonicalUpgradeTarget(unit, civ.techState.completed, undefined, availableResources);
    return target ? [evaluateUnitUpgrade(state, unitId, target).cost] : [];
  });
  return costs.length > 0 ? Math.min(...costs) : 0;
}

function updatePortfolio(
  state: GameState,
  civId: string,
  portfolio: MajorCivPlanPortfolio,
): GameState {
  if (!state.opponentAI) return state;
  return {
    ...state,
    opponentAI: {
      ...state.opponentAI,
      majorCivs: {
        ...state.opponentAI.majorCivs,
        [civId]: portfolio,
      },
    },
  };
}

function cityAtUnit(
  state: GameState,
  civId: string,
  unit: Unit,
): City | undefined {
  return Object.values(state.cities)
    .filter(city => city.owner === civId)
    .sort((left, right) => left.id.localeCompare(right.id))
    .find(city =>
      city.position.q === unit.position.q
      && city.position.r === unit.position.r);
}

function routePath(
  state: GameState,
  unit: Unit,
  city: City,
  completedTechs: readonly string[],
  maxCost: number,
  routing: AIOperationalRouting,
) {
  return findPath(
    unit.position,
    city.position,
    state.map,
    UNIT_DEFINITIONS[unit.type].domain ?? 'land',
    { unit, completedTechs: [...completedTechs], deniedOwnerIds: getDeniedTerritoryOwners(state, unit),
      blockedHexKeys: knownBlockedHexKeys(state, unit, routing).keys, maxCost },
  );
}

function routeCost(
  state: GameState,
  unit: Unit,
  path: readonly { q: number; r: number }[],
  completedTechs: readonly string[],
): number {
  return getPathMovementCost(
    path,
    state.map,
    UNIT_DEFINITIONS[unit.type].domain ?? 'land',
    { unit, completedTechs: [...completedTechs] },
  );
}

/** The least a single step can cost this unit: a lower bound on a route's cost per hex. */
function minStepCost(unit: Unit, completedTechs: readonly string[]): number {
  return minimumStepCost(UNIT_DEFINITIONS[unit.type].domain ?? 'land', completedTechs);
}

/** Why a step this turn waits: fresh movement next turn clears it, so the trip stands. */
const STEP_WAITS_FOR_MOVEMENT: ReadonlySet<string> = new Set(['insufficient-movement', 'already-acted']);

/**
 * One step of an upgrade trip, asked before it is taken (#1934). A step the unit cannot afford this turn waits and
 * keeps the trip; it used to be tried, refused, and the trip dropped and planned again from nothing.
 */
function stepTowardUpgrade(
  state: GameState,
  unitId: string,
  step: HexCoord,
  civId: string,
  bus: EventBus,
): { outcome: 'moved'; state: GameState } | { outcome: 'waits' } | { outcome: 'refused' } {
  const resolution = resolveUnitMoveIntent(state, unitId, step, { actor: 'ai', civId, bus });
  if (!resolution.ok) return STEP_WAITS_FOR_MOVEMENT.has(resolution.reason) ? { outcome: 'waits' } : { outcome: 'refused' };
  const movement = executeValidatedUnitMove(state, resolution.command);
  return movement.ok ? { outcome: 'moved', state: movement.state } : { outcome: 'refused' };
}

export function processAIUpgrades(
  working: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  bus: EventBus,
  options: { excludedUnitIds?: ReadonlySet<string> } = {},
): ProcessAIUpgradesResult {
  const civ = working.civilizations[civId];
  if (!civ) return { state: working, upgradedUnitIds: [], routedUnitIds: [] };
  let portfolio = draftOf(
    working.opponentAI?.majorCivs[civId] ?? prepared.portfolio,
  );
  const upgradedUnitIds: string[] = [];
  const routedUnitIds: string[] = [];
  const routing = createOperationalRouting();
  const refused = new Set<string>();
  const excludedUnitIds = options.excludedUnitIds ?? new Set<string>();
  const availableResources = getCivAvailableResources(working, civId);
  const reserve = treasuryReserve(working, civId);
  const challenge = resolveOpponentChallenge(working);
  const profile = OPPONENT_CHALLENGE_PROFILES[challenge];
  let remainingCap = Math.max(
    1,
    Math.ceil(profile.maxPrimaryForce / 2) - 1,
  );

  for (const unitId of Object.keys(portfolio.upgradeRoutesByUnitId).sort()) {
    if (excludedUnitIds.has(unitId)) continue;
    const unit = working.units[unitId];
    const route = portfolio.upgradeRoutesByUnitId[unitId];
    const city = route ? working.cities[route.cityId] : undefined;
    if (
      !unit
      || unit.owner !== civId
      || !city
      || !eligibleForModernization(unit, civ.techState.completed, availableResources)
      || !safeCity(working, civId, city, prepared)
      || urgentDefenseAssignment(prepared, unitId)
    ) {
      delete portfolio.upgradeRoutesByUnitId[unitId];
      continue;
    }
    // Exploration can exhaust movement without setting hasActed. Keep a
    // committed trip for next turn instead of dropping and retrying it. A unit aboard a transport walks nowhere until
    // it lands (#1934).
    if (unit.hasActed || unit.movementPointsLeft <= 0 || unit.transportId) continue;
    const path = routePath(
      working,
      unit,
      city,
      civ.techState.completed,
      maxTripCost(unit, UPGRADE_TRIP_FOLLOW_MAX_ROUNDS),
      routing,
    );
    if (!path) {
      delete portfolio.upgradeRoutesByUnitId[unitId];
      continue;
    }
    if (path.length === 1) continue;
    const step = stepTowardUpgrade(working, unitId, requireIndex(path, 1), civId, bus);
    if (step.outcome === 'waits') continue;
    if (step.outcome === 'refused') {
      refused.add(unitId);
      delete portfolio.upgradeRoutesByUnitId[unitId];
      continue;
    }
    working = step.state;
    routedUnitIds.push(unitId);
  }

  const candidates = civ.units
    .map(unitId => working.units[unitId])
    .filter((unit): unit is Unit =>
      !!unit
      && unit.owner === civId
      && !refused.has(unit.id)
      && !excludedUnitIds.has(unit.id)
      && eligibleForModernization(unit, civ.techState.completed, availableResources))
    .sort((left, right) => {
      const leftCity = cityAtUnit(working, civId, left);
      const rightCity = cityAtUnit(working, civId, right);
      const leftSafe = leftCity && safeCity(working, civId, leftCity, prepared) ? 1 : 0;
      const rightSafe = rightCity && safeCity(working, civId, rightCity, prepared) ? 1 : 0;
      return rightSafe - leftSafe
        || right.experience - left.experience
        || left.id.localeCompare(right.id);
    });

  for (const unit of candidates) {
    const current = working.units[unit.id];
    if (!current || current.hasActed) continue;
    const targetType = getCanonicalUpgradeTarget(
      current,
      requireMajorCiv(working.civilizations, civId, 'processAIUpgrades').techState.completed,
      undefined,
      availableResources,
    );
    if (!targetType) continue;
    const evaluation = evaluateUnitUpgrade(working, current.id, targetType);
    const city = cityAtUnit(working, civId, current);
    if (city && safeCity(working, civId, city, prepared) && remainingCap > 0) {
      if (!evaluation.canUpgrade || requireMajorCiv(working.civilizations, civId, 'processAIUpgrades').gold - evaluation.cost < reserve) continue;
      const result = applyUnitUpgradeToState(
        working,
        current.id,
        targetType,
      );
      if (!result.upgraded) continue;
      working = result.state;
      upgradedUnitIds.push(current.id);
      remainingCap -= 1;
      delete portfolio.upgradeRoutesByUnitId[current.id];
      continue;
    }
    if (portfolio.upgradeRoutesByUnitId[current.id]) continue;
    // #1934: a unit aboard a transport cannot walk to a city; its first step was refused and the trip dropped.
    if (current.movementPointsLeft <= 0 || current.transportId) continue;
    if (assignedPlanIds(prepared, current.id).length > 0) continue;
    const onlyCombatUnit = civ.units
      .map(unitId => working.units[unitId])
      .filter(candidate => candidate && hasAICombatRole(candidate.type))
      .length === 1;
    if (
      onlyCombatUnit
      && Object.keys(prepared.portfolio.defensePlansByCityId).length > 0
    ) {
      continue;
    }
    const destinations = Object.values(working.cities)
      .filter(cityCandidate =>
        safeCity(working, civId, cityCandidate, prepared)
        && getCanonicalUpgradeTarget(current, civ.techState.completed, cityCandidate.buildings, availableResources))
      .flatMap(cityCandidate => {
        // #1069 / #1864: hex distance times the cheapest possible step is a lower bound on a
        // route's cost, so a city already beyond the acceptance cost by that bound is skipped
        // without a search. `findPath` takes the same cost as `maxCost`: it returns exactly the
        // cheapest route when that fits and `null` otherwise, so the bound changes no decision.
        // See docs/superpowers/specs/2026-09-15-issue-1069-ai-round-perf-design.md §3.
        const maxCost = maxTripCost(current, UPGRADE_TRIP_ACCEPT_MAX_ROUNDS);
        const distanceFloor = mapDistance(working.map, current.position, cityCandidate.position)
          * minStepCost(current, civ.techState.completed);
        if (distanceFloor > maxCost) return [];
        const path = routePath(
          working,
          current,
          cityCandidate,
          civ.techState.completed,
          maxCost,
          routing,
        );
        if (!path) return [];
        const cost = routeCost(working, current, path, civ.techState.completed);
        const rounds = Math.ceil(cost / movementPerRound(current));
        return [{ city: cityCandidate, path, cost, rounds }];
      })
      .sort((left, right) =>
        left.rounds - right.rounds
        || left.cost - right.cost
        || left.path.length - right.path.length
        || left.city.id.localeCompare(right.city.id));
    const destination = destinations[0];
    if (!destination) continue;
    portfolio.upgradeRoutesByUnitId[current.id] = {
      cityId: destination.city.id,
      createdTurn: working.turn,
    };
    const step = destination.path.length > 1
      ? stepTowardUpgrade(working, current.id, requireIndex(destination.path, 1), civId, bus)
      : null;
    if (step?.outcome === 'refused') {
      delete portfolio.upgradeRoutesByUnitId[current.id];
      continue;
    }
    if (step?.outcome === 'waits') continue;
    if (step) working = step.state;
    routedUnitIds.push(current.id);
  }

  portfolio = {
    ...portfolio,
    upgradeRoutesByUnitId: { ...portfolio.upgradeRoutesByUnitId },
  };
  working = updatePortfolio(working, civId, portfolio);
  // #1934: an exploring unit's standing order moves it again at the end of the round. Left on, it walked the unit back
  // off its trip every round, and the unit neither explored nor reached the city.
  for (const unitId of Object.keys(portfolio.upgradeRoutesByUnitId)) {
    const unit = working.units[unitId];
    if (unit?.automation?.mode !== 'auto-explore') continue;
    working = withUnit(working, { ...unit, automation: undefined });
  }
  return { state: working, upgradedUnitIds, routedUnitIds };
}

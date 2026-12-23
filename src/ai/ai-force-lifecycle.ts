import type { EventBus } from '@/core/event-bus';
import { majorCivWarOpponentIds } from '@/core/owner-kind';
import type { MajorCivPlanPortfolio } from '@/core/types/ai';
import { getOwnedCities, getOwnedCityCount } from '@/systems/city-ownership';
import { TRAINABLE_UNITS } from '@/systems/city-system';
import { isSpyUnitType } from '@/systems/espionage-system';
import { hexKey } from '@/systems/hex-utils';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { removePlayerUnitFromState } from '@/systems/unit-lifecycle-system';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';

type GameState = Parameters<typeof removePlayerUnitFromState>[0];
type Unit = NonNullable<GameState['units'][string]>;

export interface ForceLifecyclePlanInput {
  readonly portfolio: MajorCivPlanPortfolio;
  readonly assignments: {
    readonly assignmentsByPlanId: Readonly<Record<string, readonly string[]>>;
    readonly recoveryUnitIds: readonly string[];
  };
}

/**
 * #2254: Peacetime force-lifecycle closure.
 * Keeps peacetime armies within a sustainable soft envelope (`5 * cities + 4`, strictly below the
 * quality scorecard's `6 * cities + 6` excess bar) by withholding non-emergency military builds once
 * full and gradually retiring obsolete/weakest unassigned units while preserving city garrisons,
 * civilians, cargo/air wings, and active plan detachments.
 */
export const AI_PEACETIME_UNITS_PER_CITY = 5;
export const AI_PEACETIME_UNIT_BASE = 4;
const MAX_RETIREMENTS_PER_TURN = 2;

const OBSOLETED_BY_TECH = new Map(
  TRAINABLE_UNITS
    .filter((entry): entry is typeof entry & { obsoletedByTech: string } => Boolean(entry.obsoletedByTech))
    .map(entry => [entry.type, entry.obsoletedByTech]),
);

export function getPeacetimeArmySoftEnvelope(ownedCityCount: number): number {
  return AI_PEACETIME_UNITS_PER_CITY * Math.max(1, ownedCityCount) + AI_PEACETIME_UNIT_BASE;
}

function hasActiveMilitaryPortfolioPlan(state: GameState, civId: string, fallback?: ForceLifecyclePlanInput): boolean {
  const portfolio = state.opponentAI?.majorCivs[civId] ?? fallback?.portfolio;
  if (!portfolio) return false;
  if (Object.keys(portfolio.defensePlansByCityId).length > 0) return true;
  const activePlans = [portfolio.primaryPlan, ...(portfolio.secondaryPlans ?? [])];
  return activePlans.some(plan => Boolean(plan && ['capture', 'repel', 'raid'].includes(plan.objective)));
}

export function hasPeacetimeSurplusCapReached(state: GameState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return false;
  if (majorCivWarOpponentIds(civ.diplomacy.atWarWith).length > 0) return false;
  if (hasActiveMilitaryPortfolioPlan(state, civId)) return false;
  const ownedCityCount = getOwnedCityCount(state, civId);
  if (ownedCityCount === 0) return false;
  const ownedUnitCount = civ.units.filter(id => state.units[id]?.owner === civId).length;
  return ownedUnitCount >= getPeacetimeArmySoftEnvelope(ownedCityCount);
}

export function retirePeacetimeSurplusUnits(
  state: GameState,
  civId: string,
  prepared: ForceLifecyclePlanInput,
  bus?: EventBus,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return state;
  if (majorCivWarOpponentIds(civ.diplomacy.atWarWith).length > 0) return state;
  if (hasActiveMilitaryPortfolioPlan(state, civId, prepared)) return state;

  const ownedCities = getOwnedCities(state, civId);
  if (ownedCities.length === 0) return state;
  const softEnvelope = getPeacetimeArmySoftEnvelope(ownedCities.length);
  const ownedUnits = [...civ.units]
    .sort()
    .map(id => state.units[id])
    .filter((unit): unit is Unit => Boolean(unit && unit.owner === civId));
  if (ownedUnits.length <= softEnvelope) return state;

  const livePortfolio = state.opponentAI?.majorCivs[civId] ?? prepared.portfolio;
  const protectedIds = new Set<string>([
    ...Object.values(prepared.assignments.assignmentsByPlanId).flat(),
    ...prepared.assignments.recoveryUnitIds,
    ...Object.keys(livePortfolio.upgradeRoutesByUnitId),
  ]);
  for (const plan of [
    livePortfolio.primaryPlan,
    ...(livePortfolio.secondaryPlans ?? []),
    ...Object.values(livePortfolio.defensePlansByCityId),
  ]) {
    if (!plan) continue;
    for (const unitId of plan.assignedUnitIds) protectedIds.add(unitId);
  }

  // Protect one strongest land defender per owned city tile so no city is ever left ungarrisoned.
  for (const city of ownedCities) {
    const cityKey = hexKey(city.position);
    const bestGarrison = ownedUnits
      .filter(unit =>
        hexKey(unit.position) === cityKey
        && !unit.transportId
        && hasAICombatRole(unit.type)
        && (UNIT_DEFINITIONS[unit.type].domain ?? 'land') === 'land')
      .sort((left, right) =>
        UNIT_DEFINITIONS[right.type].strength - UNIT_DEFINITIONS[left.type].strength
        || right.experience - left.experience
        || left.id.localeCompare(right.id))[0];
    if (bestGarrison) protectedIds.add(bestGarrison.id);
  }

  // Protect settlers, active caravans, great generals, spies, transports/cargo, air wings, plus 1 worker & 1 scout.
  let keptWorker = false;
  let keptScout = false;
  for (const unit of ownedUnits) {
    const def = UNIT_DEFINITIONS[unit.type];
    if (
      def.canFoundCity
      || Boolean(unit.committedToRouteId)
      || unit.type === 'great_general'
      || isSpyUnitType(unit.type)
      || Boolean(unit.transportId)
      || (unit.cargoUnitIds?.length ?? 0) > 0
      || Boolean(unit.airBase)
    ) {
      protectedIds.add(unit.id);
      continue;
    }
    if (unit.type === 'worker' && !keptWorker) {
      protectedIds.add(unit.id);
      keptWorker = true;
    } else if (unit.type === 'scout' && !keptScout) {
      protectedIds.add(unit.id);
      keptScout = true;
    }
  }

  const isObsolete = (unit: Unit): number => {
    const obsoleteTech = OBSOLETED_BY_TECH.get(unit.type);
    return obsoleteTech && civ.techState.completed.includes(obsoleteTech) ? 1 : 0;
  };
  const retireable = ownedUnits
    .filter(unit => !protectedIds.has(unit.id))
    .sort((left, right) =>
      isObsolete(right) - isObsolete(left)
      || UNIT_DEFINITIONS[left.type].strength - UNIT_DEFINITIONS[right.type].strength
      || left.experience - right.experience
      || left.id.localeCompare(right.id));

  const retireLimit = Math.min(MAX_RETIREMENTS_PER_TURN, ownedUnits.length - softEnvelope, retireable.length);
  let next = state;
  for (let i = 0; i < retireLimit; i++) {
    const candidate = retireable[i];
    if (!candidate) break;
    next = removePlayerUnitFromState(next, civId, candidate.id, bus);
  }
  return next;
}

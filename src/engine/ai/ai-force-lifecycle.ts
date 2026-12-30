import type { EventBus } from '@/kernel/event-bus';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import type { MajorCivPlanPortfolio } from '@/core/types/ai';
import { getOwnedCities } from '@/domain/civs';
import { TRAINABLE_UNITS } from '@/domain/production';
import { getEconomyStatusForCiv } from '@/systems/economy-system';
import { isSpyUnitType } from '@/systems/espionage-system';
import { hexKey } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { dispatchEngineUnitAction } from '@/engine/commands';
import { hasAICombatRole } from '@/domain/units';
import { HOME_GUARD_ROAMERS } from './ai-home-guard';

type GameState = Parameters<typeof dispatchEngineUnitAction>[0];
type Unit = NonNullable<GameState['units'][string]>;
type City = ReturnType<typeof getOwnedCities>[number];
type TreasuryStrainLevel = ReturnType<typeof getEconomyStatusForCiv>['strainLevel'];

export interface ForceLifecyclePlanInput {
  readonly portfolio: MajorCivPlanPortfolio;
  readonly assignments: {
    readonly assignmentsByPlanId: Readonly<Record<string, readonly string[]>>;
    readonly recoveryUnitIds: readonly string[];
  };
}

/**
 * #2254, #2309: how many units a civilization keeps, at peace and at war. It is the sum of
 * - a garrison: one soldier per city and the one that roams;
 * - its civilians and specialists, who have caps of their own and are only counted here;
 * - its field army, which is larger while there is somebody to fight, unless the treasury cannot carry it.
 *
 * At war it stays below the quality scorecard's `6 * cities + 6` excess bar. At the envelope no soldier is trained but
 * for a city that stands empty in an emergency, and the units nobody has a use for are retired, two a turn.
 */
const CIVILIANS_PER_CITY = 2;
const CIVILIAN_BASE = 3;
const FIELD_ARMY_PER_CITY = 2;
const WAR_ARMY_PER_CITY = 3;
const WAR_ARMY_BASE = 1;
const MAX_RETIREMENTS_PER_TURN = 2;

const OBSOLETED_BY_TECH = new Map(
  TRAINABLE_UNITS
    .filter((entry): entry is typeof entry & { obsoletedByTech: string } => Boolean(entry.obsoletedByTech))
    .map(entry => [entry.type, entry.obsoletedByTech]),
);

export function forceEnvelope(situation: {
  cityCount: number;
  /** At war with another civilization, or with a plan to fight somebody. */
  fighting: boolean;
  /** The treasury does not cover upkeep. */
  strained: boolean;
}): number {
  const cities = Math.max(1, situation.cityCount);
  const garrison = cities + HOME_GUARD_ROAMERS;
  const civilians = CIVILIANS_PER_CITY * cities + CIVILIAN_BASE;
  const fieldArmy = situation.fighting && !situation.strained
    ? WAR_ARMY_PER_CITY * cities + WAR_ARMY_BASE
    : FIELD_ARMY_PER_CITY * cities;
  return garrison + civilians + fieldArmy;
}

function hasMilitaryPlan(portfolio: MajorCivPlanPortfolio | undefined): boolean {
  if (!portfolio) return false;
  if (Object.keys(portfolio.defensePlansByCityId).length > 0) return true;
  return [portfolio.primaryPlan, ...(portfolio.secondaryPlans ?? [])]
    .some(plan => Boolean(plan && ['capture', 'repel', 'raid'].includes(plan.objective)));
}

/** A Great General is earned, never trained and never retired, so it takes no soldier's place in the army (#2310). */
const takesAPlace = (unit: Unit): boolean => unit.type !== 'great_general';

/** The units over the envelope; below zero while there is room. The treasury is read only when it decides. */
function unitsOverEnvelope(
  state: GameState, civId: string, held: number, cityCount: number, portfolio: MajorCivPlanPortfolio | undefined,
  strain?: TreasuryStrainLevel,
): number {
  const fighting = majorCivWarOpponentIds(state.civilizations[civId]?.diplomacy.atWarWith ?? []).length > 0
    || hasMilitaryPlan(portfolio);
  const smallest = forceEnvelope({ cityCount, fighting, strained: true });
  if (held < smallest) return held - smallest;
  const largest = forceEnvelope({ cityCount, fighting, strained: false });
  if (largest === smallest) return held - smallest;
  const strainLevel = strain ?? getEconomyStatusForCiv(state, civId).strainLevel;
  return held - (strainLevel === 'high' || strainLevel === 'critical' ? smallest : largest);
}

const isIn = (unit: Unit, city: City): boolean => hexKey(unit.position) === hexKey(city.position);
/** A type that can hold a city. */
export const isLandSoldierType = (type: Unit['type']): boolean =>
  hasAICombatRole(type) && (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land';
const isLandSoldier = (unit: Unit): boolean => !unit.transportId && isLandSoldierType(unit.type);

/**
 * Whether the civilization has as many units, trained and in training, as it keeps (`forceEnvelope`). `strain` is the
 * treasury's, for a caller that has read it.
 */
export function isForceEnvelopeFull(state: GameState, civId: string, strain?: TreasuryStrainLevel): boolean {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return false;
  const cities = getOwnedCities(state, civId);
  if (cities.length === 0) return false;
  const owned = civ.units.filter(id => {
    const unit = state.units[id];
    return unit?.owner === civId && takesAPlace(unit);
  }).length;
  const inTraining = cities.filter(city => {
    const head = city.productionQueue[0];
    return head !== undefined && Object.hasOwn(UNIT_DEFINITIONS, head);
  }).length;
  return unitsOverEnvelope(state, civId, owned + inTraining, cities.length, state.opponentAI?.majorCivs[civId], strain) >= 0;
}

/** Whether nobody stands in the city who could hold it. */
export function isCityUnheld(state: GameState, city: City): boolean {
  return !(state.civilizations[city.owner]?.units ?? []).some(id => {
    const unit = state.units[id];
    return unit !== undefined && isLandSoldier(unit) && isIn(unit, city);
  });
}

/** A unit that did nothing all turn: at war, whoever marched, fought or scouted is in use, whatever plan it is on. */
const stoodIdle = (unit: Unit): boolean =>
  !unit.hasActed && unit.movementPointsLeft >= UNIT_DEFINITIONS[unit.type].movementPoints;

/** Runs at the end of the civilization's turn, when each unit has shown whether anybody had a use for it. */
export function retireSurplusUnits(
  state: GameState,
  civId: string,
  prepared: ForceLifecyclePlanInput,
  bus?: EventBus,
): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman) return state;

  const ownedCities = getOwnedCities(state, civId);
  if (ownedCities.length === 0) return state;
  const livePortfolio = state.opponentAI?.majorCivs[civId] ?? prepared.portfolio;
  const ownedUnits = [...civ.units]
    .sort()
    .map(id => state.units[id])
    .filter((unit): unit is Unit => Boolean(unit && unit.owner === civId));
  const surplus = unitsOverEnvelope(state, civId, ownedUnits.filter(takesAPlace).length, ownedCities.length, livePortfolio);
  if (surplus <= 0) return state;
  const atWar = majorCivWarOpponentIds(civ.diplomacy.atWarWith).length > 0;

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
    const bestGarrison = ownedUnits
      .filter(unit => isLandSoldier(unit) && isIn(unit, city))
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
      || (atWar && !stoodIdle(unit))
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

  const retireLimit = Math.min(MAX_RETIREMENTS_PER_TURN, surplus, retireable.length);
  let next = state;
  for (let i = 0; i < retireLimit; i++) {
    const candidate = retireable[i];
    if (!candidate) break;
    const disbanded = dispatchEngineUnitAction(next, {
      actor: { kind: next.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId },
      action: { kind: 'disband', unitId: candidate.id },
      bus,
    });
    if (disbanded.ok) next = disbanded.state;
  }
  return next;
}

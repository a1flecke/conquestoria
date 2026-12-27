import { hexKey } from '@/kernel/hex-utils';
import { foundCityInState } from '@/systems/city-founding-system';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { getCivilizationLiveness } from '@/domain/civs';
import { isFoundingSiteExposed, knownWarStrikers } from './ai-founding-safety';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { planSideSettlementOrder } from './ai-side-settlement';
import { startSideSettlerJourney } from './ai-standing-journeys';
import type { AITurn, GameState, Unit } from './ai-turn-agenda';

/** The settlers of a civilization with no city left, and the hulls they sit in: `processAIResettlement` moves them. */
export function resettlingUnitIds(state: GameState, civId: string): Set<string> {
  const recoveryUnitIds = new Set<string>();
  if (getCivilizationLiveness(state, civId).reason === 'settler') {
    for (const unit of Object.values(state.units)) {
      if (unit.owner !== civId || unit.type !== 'settler') continue;
      recoveryUnitIds.add(unit.id);
      if (unit.transportId) recoveryUnitIds.add(unit.transportId);
    }
  }
  return recoveryUnitIds;
}

/** Founds a city with every settler that has reached its place, and sends an idle one to the best site known. */
export function foundCities(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  let next = state;
  const recoveryUnitIds = units.heldBy('resettlement');
  // Strategic movement is plan-driven, while settlement remains a shared
  // administrative action using the canonical mutation helper.
  // Skip settlers that are assigned to an active expand plan or en route on a journey to a
  // planned site so they don't settle prematurely at the first legal tile 4 hexes from home (#1901).
  const expandPlans = [
    prepared.portfolio.primaryPlan,
    ...(prepared.portfolio.secondaryPlans ?? []),
  ].filter((plan): plan is NonNullable<typeof plan> => plan?.objective === 'expand');
  const settlers = Object.values(next.units)
    .filter((unit): unit is Unit => unit.owner === civId
      && unit.type === 'settler'
      && !unit.transportId
      && !recoveryUnitIds.has(unit.id));
  // #1866: a journey spends the turn's whole movement, so a settler reaches its site with none left. It founds next
  // turn where it stands; it is not idle, and must not be sent on to whatever site is best this round.
  const settlersWaitingToFound = new Set<string>();
  const warStrikers = knownWarStrikers(next, civId);
  for (const settler of settlers) {
    const enRouteJourney = settler.automation?.mode === 'journey'
      && hexKey(settler.position) !== hexKey(settler.automation.destination);
    const assignedExpandPlan = expandPlans.find(plan =>
      (prepared.assignments.assignmentsByPlanId[plan.id] ?? plan.assignedUnitIds).includes(settler.id));
    const assignedToExpand = assignedExpandPlan?.target.kind === 'region'
      && hexKey(settler.position) !== hexKey(assignedExpandPlan.target.anchor);
    if (enRouteJourney || assignedToExpand) continue;
    if (!canFoundCityAt(next, settler.position)) continue;
    // #2133: at war, not where an enemy in sight would strike the city before a defender stands in it.
    if (isFoundingSiteExposed(next, civId, settler.position, warStrikers)) continue;
    if (!settler.hasActed && settler.movementPointsLeft > 0) {
      next = foundCityInState(next, settler.id, bus).state;
    } else {
      settlersWaitingToFound.add(settler.id);
    }
  }
  units.hold(settlersWaitingToFound, 'founding');
  return sendIdleSettlerToSite(next, civId, prepared, units.heldBy('resettlement', 'founding'));
}

/** #1693: `planSideSettlementOrder` (ai-side-settlement.ts) as the `journey` standing order, walked in sight. */
function sendIdleSettlerToSite(
  state: GameState,
  civId: string,
  prepared: PreparedMajorCivPlan,
  recoveryUnitIds: ReadonlySet<string>,
): GameState {
  const order = planSideSettlementOrder(state, civId, prepared.settlementSite, new Set([
    ...Object.values(prepared.assignments.assignmentsByPlanId).flat(),
    ...prepared.assignments.recoveryUnitIds,
    ...recoveryUnitIds,
  ]));
  return startSideSettlerJourney(state, civId, order);
}

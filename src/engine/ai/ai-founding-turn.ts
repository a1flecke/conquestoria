import { hexKey } from '@/kernel/hex-utils';
import { dispatchEngineFoundCity } from '@/engine/commands';
import { canFoundCityAt } from '@/domain/cities';
import { getCivilizationLiveness } from '@/domain/civs';
import { isFoundingSiteExposed, knownWarStrikers } from './ai-founding-safety';
import { planSideSettlementOrder } from './ai-side-settlement';
import { startSideSettlerJourney, startStrandedSettlerExploration } from './ai-standing-journeys';
import type { AITurn, GameState, Unit } from './ai-turn-agenda';

/** The settlers of a civilization with no city left, and the hulls they sit in: `processAIResettlement` moves them. */
export function resettlingUnitIds(state: GameState, civId: string): Set<string> {
  const recoveryUnitIds = new Set<string>();
  if (getCivilizationLiveness(state, civId).reason === 'settler') {
    for (const unit of Object.values(state.units)) {
      if (unit.owner !== civId || unit.type !== 'settler' || !Number.isFinite(unit.health) || unit.health <= 0) continue;
      recoveryUnitIds.add(unit.id);
      if (unit.transportId) recoveryUnitIds.add(unit.transportId);
    }
  }
  return recoveryUnitIds;
}

/** Founds a city with every settler that has reached its place, and sends an idle one to the best site known. */
export function foundCities(state: GameState, { civId, bus, prepared, units }: AITurn): GameState {
  let next = state;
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
      && Number.isFinite(unit.health)
      && unit.health > 0
      && !unit.transportId
      && units.holderOf(unit.id) !== 'resettlement')
    .sort((left, right) => left.id.localeCompare(right.id));
  // #1866: a journey spends the turn's whole movement, so a settler reaches its site with none left. It founds next
  // turn where it stands; it is not idle, and must not be sent on to whatever site is best this round.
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
      const founded = dispatchEngineFoundCity(next, {
        actor: { kind: 'ai', civId },
        settlerId: settler.id,
        bus,
      });
      if (founded.ok) next = founded.state;
    } else {
      units.claim([settler.id], 'founding');
    }
  }
  const order = planSideSettlementOrder(next, civId, prepared.settlementSite, units.held());
  if (order) {
    units.claim([order.unitId], 'founding');
    // #1693: the `journey` standing order, walked in sight.
    return startSideSettlerJourney(next, civId, order);
  }
  const hasKnownExpandCandidate = prepared.traces.some(
    trace => trace.decision === 'objective' && trace.candidates.some(candidate => candidate.id.startsWith('expand:')),
  );
  if (!prepared.settlementSite && !hasKnownExpandCandidate) {
    const assignedToExpand = new Set(expandPlans.flatMap(plan =>
      prepared.assignments.assignmentsByPlanId[plan.id] ?? plan.assignedUnitIds));
    const stranded = settlers.find(settler =>
      next.units[settler.id] !== undefined
      && !units.held().has(settler.id)
      && !assignedToExpand.has(settler.id)
      && !settler.automation
      && !canFoundCityAt(next, settler.position));
    if (stranded) {
      const explored = startStrandedSettlerExploration(
        next,
        civId,
        stranded.id,
        coord => isFoundingSiteExposed(next, civId, coord, warStrikers),
      );
      if (explored.started) {
        units.claim([stranded.id], 'founding');
        return explored.state;
      }
    }
  }
  return next;
}

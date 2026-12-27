import { hasStandingSource } from './ai-demand-sources';
import { applyAIGrandContestDonations } from './ai-grand-contests';
import { blocksSpyProcurement } from './ai-prepared-turn';
import {
  applyAIFuelConservation,
  applyAIProductionWithReport,
  refillAIQueuesEmptiedByPurchaseWithReport,
  releaseAISpyQueueHeads,
} from './ai-production';
import { applyAIGoldSpending } from './ai-treasury';
import { ownCiv, type AITurn, type GameState } from './ai-turn-agenda';
import { createProductionTraces } from './ai-decision-trace';

/** Orders every city's production, then spends the treasury in its set order. */
export function runCityEconomies(state: GameState, { civId, bus, prepared, personality, findings }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  // An earlier actor can declare war after planning. Free any spy queue head
  // before choosing production or buying the current head.
  const deferSpies = blocksSpyProcurement(
    civ.diplomacy.atWarWith,
    prepared.portfolio.primaryPlan,
    prepared.nationalIntent.current,
  );
  if (deferSpies) next = releaseAISpyQueueHeads(next, civId);
  const productionDemands = prepared.forceDemands.filter(demand =>
    !(deferSpies && demand.role === 'espionage')
    && !(civ.diplomacy.atWarWith.length > 0
      && hasStandingSource(demand, 'naval-reconnaissance')));
  const ordered = applyAIProductionWithReport(next, civId, productionDemands, personality);
  next = ordered.state;
  const afterProduction = ownCiv(next, civId);
  // #1688: gold spending runs after production, and a purchase completes the queue's only item. Refill every
  // queue a purchase emptied in this same turn, or `processCity` discards that city's output for the round.
  const headsBeforeSpending = afterProduction.cities.flatMap(cityId => {
    const head = next.cities[cityId]?.productionQueue[0];
    return head ? [{ cityId, purchasedItemId: head }] : [];
  });
  next = applyAIGoldSpending(next, civId, bus);
  next = applyAIFuelConservation(next, civId);
  const spentState = next;
  const refilled = refillAIQueuesEmptiedByPurchaseWithReport(
    spentState,
    civId,
    headsBeforeSpending.filter(entry => spentState.cities[entry.cityId]?.productionQueue.length === 0),
    productionDemands,
    personality,
  );
  next = refilled.state;
  findings.traces.push(...createProductionTraces(civId, state.turn, [...ordered.report.enqueued, ...refilled.enqueued]));
  // #1693: a Grand Contest gift comes from gold left after purchases, never ahead of them: after this round's
  // purchases and after the refill, so the gift also keeps the price of each city's next head.
  return applyAIGrandContestDonations(next, civId, bus);
}

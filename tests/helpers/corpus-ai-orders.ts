import { mkdirSync, writeFileSync } from 'node:fs';
import {
  DEFENSE_OVERFLOW_SOURCE_PREFIX, DOMINATION_THREAT_SOURCE_PREFIX, PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
} from '@/ai/ai-demand-seeds';
import { prepareMajorCivStrategicPlan } from '@/ai/ai-prepared-turn';
import type { AIForceDemand } from '@/ai/ai-unit-assignment';
import type { GameState, UnitType } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { canUnitFulfillAIStrategicRole, isNavalReconnaissanceHull } from '@/systems/unit-strategic-roles';
import { giveEligibleShip, giveSpy } from './ai-order-boards';
import { fillUntilSatisfied, giveUnit } from './ai-order-fulfilment';

/** More than any standing order may take: the largest cap is `HOME_GUARD_SOFT_CAP`, and two sources may share a role. */
const MAX_FILLS = 8;

const UNIT_TYPES = Object.keys(UNIT_DEFINITIONS) as UnitType[];

const isStanding = (source: string): boolean => PLAN_AGNOSTIC_DEMAND_SOURCE_IDS.has(source)
  || source.startsWith(DEFENSE_OVERFLOW_SOURCE_PREFIX)
  || source.startsWith(DOMINATION_THREAT_SOURCE_PREFIX);

/** Give the civ one of what the order asks for, where production would have delivered it. */
export function fillStandingOrder(state: WorkingState, civId: string, order: AIForceDemand): void {
  if (order.role === 'espionage') return giveSpy(state, civId);
  if (order.eligibleUnitTypesByCity) return giveEligibleShip(state, civId, order);
  const matches = order.sourcePlanIds.includes('naval-reconnaissance')
    ? isNavalReconnaissanceHull
    : (type: UnitType) => canUnitFulfillAIStrategicRole(type, order.role);
  const home = state.cities[state.civilizations[civId]!.cities[0]!]!;
  giveUnit(state, civId, UNIT_TYPES.find(matches)!, home.position);
}

/**
 * #1934: the orders of every computer player here that go on after they are filled. `failures` are orders with only
 * standing sources. `reported` are those a war or defense plan shares: the plan may rightly want more than it was given.
 */
export function unfillableOrders(state: GameState, context: string): { failures: string[]; reported: string[] } {
  const failures: string[] = [];
  const reported: string[] = [];
  for (const civ of Object.values(state.civilizations)) {
    if (civ.isHuman || civ.isEliminated || civ.cities.length === 0) continue;
    const plan = prepareMajorCivStrategicPlan(structuredClone(state), civ.id);
    for (const order of plan.forceDemands) {
      if (order.missing <= 0) continue;
      const fill = (current: WorkingState, unmet: AIForceDemand) => fillStandingOrder(current, civ.id, unmet);
      const stuck = order.sourcePlanIds.filter(source =>
        fillUntilSatisfied(state, civ.id, source, fill, MAX_FILLS).stillAsking.length > 0);
      if (stuck.length === 0) continue;
      const line = `${context}: ${civ.id} ${order.role} ${stuck.join(', ')}`;
      (order.sourcePlanIds.every(isStanding) ? failures : reported).push(line);
    }
  }
  return { failures, reported };
}

/**
 * #1934: computer units with an errand that still explore. The standing order moves such a unit again at the end of the
 * round, so the errand and the order pull it back and forth and it never arrives.
 */
export function unitsWithTwoMasters(state: GameState, context: string): string[] {
  return Object.values(state.civilizations).filter(civ => !civ.isHuman).flatMap(civ => {
    const portfolio = state.opponentAI?.majorCivs[civ.id];
    if (!portfolio) return [];
    const errands = [
      ...Object.keys(portfolio.upgradeRoutesByUnitId),
      ...[portfolio.primaryPlan, ...Object.values(portfolio.defensePlansByCityId)].flatMap(plan => plan?.assignedUnitIds ?? []),
    ];
    return errands.filter(unitId => state.units[unitId]?.automation?.mode === 'auto-explore')
      .map(unitId => `${context}: ${civ.id} ${unitId}`);
  });
}

/** Leaves the plan orders that never stopped where a person can read them; they fail nothing. */
export function recordReportedOrders(seed: string, reported: readonly string[]): void {
  mkdirSync('.verification/ai-orders', { recursive: true });
  writeFileSync(`.verification/ai-orders/${seed}.json`, JSON.stringify(reported, null, 2) + '\n');
}

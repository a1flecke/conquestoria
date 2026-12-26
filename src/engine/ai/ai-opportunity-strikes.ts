/**
 * #2307: what a unit no plan owns does about an enemy already in its reach. Only planned units were ever offered an
 * attack, so the rest explored past helpless prey and sailed away from sinking ships, and corpus-rome's cannon stood at
 * full health beside one barbarian warrior for 28 rounds (#1934). It strikes when that is worth more than walking away.
 */
import type { GameState } from '@/core/types';
import type { EventBus } from '@/kernel/event-bus';
import { getAttackTargets } from '@/systems/attack-targeting';
import { entryOf } from '@/systems/record-entry';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';
import { isAIHostileUnit } from './ai-hostility';
import { createOperationalRouting } from './ai-operational-routing';
import { observedDefender } from './ai-tactics-prediction';
import { strikeWorth, withThreats, type ValueContext } from './ai-tactics-ranking';
import { executeAIUnitAttack } from './ai-unit-attack-execution';

/** The enemy unit in reach that `unitId` gains most by attacking, judged only on what its owner can see. */
function bestStrike(context: ValueContext, unitId: string): string | null {
  const { state, actorId } = context;
  const unit = entryOf(state.units, unitId);
  if (!unit || unit.airBase || unit.transportId || !hasAICombatRole(unit.type)) return null;
  const strikes = getAttackTargets(state, unit, { viewerId: actorId, requireVisibility: true }).flatMap(({ result }) => {
    const foe = result.targetType === 'unit' ? observedDefender(state, actorId, result.targetUnitId) : undefined;
    if (!foe || !isAIHostileUnit(state, actorId, foe)) return [];
    const { worth } = strikeWorth(context, unit, foe, result.range);
    return worth > 0 ? [{ id: foe.id, worth }] : [];
  });
  return strikes.sort((left, right) => right.worth - left.worth || left.id.localeCompare(right.id))[0]?.id ?? null;
}

/** Every unit outside `plannedUnitIds` takes the best fight it can reach, if one is worth having. */
export function strikeOpportunities(
  state: GameState,
  civId: string,
  plannedUnitIds: ReadonlySet<string>,
  bus: EventBus,
): GameState {
  let next = state;
  let context = withThreats({ state, actorId: civId, routing: createOperationalRouting() });
  for (const unitId of state.civilizations[civId]?.units ?? []) {
    if (plannedUnitIds.has(unitId)) continue;
    const foeId = bestStrike(context, unitId);
    if (foeId === null) continue;
    next = executeAIUnitAttack(next, unitId, foeId, civId, bus).state;
    context = { ...context, state: next };
  }
  return next;
}

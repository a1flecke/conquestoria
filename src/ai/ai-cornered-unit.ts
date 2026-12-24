import type { EventBus } from '@/kernel/event-bus';
import { getAttackTargets } from '@/systems/attack-targeting';
import { forecastCombat, type CombatForecast } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { entryOf } from '@/systems/record-entry';
import { isAIHostileUnit } from './ai-hostility';
import { startJourneyHome } from './ai-standing-journeys';
import { observedDefender } from './ai-tactics-prediction';
import { executeAIUnitAttack } from './ai-unit-attack-execution';

type GameState = Parameters<typeof executeAIUnitAttack>[0];

/** The outcomes, best first, a unit with no orders fights for. An even fight is one it walks away from. */
const WORTH_FIGHTING: readonly CombatForecast['band'][] = ['strong-advantage', 'advantage'];

/** The enemy unit in reach that `unitId` has the best odds against, judged only on what its owner can see. */
function goodFight(state: GameState, civId: string, unitId: string): string | null {
  const unit = entryOf(state.units, unitId);
  if (!unit) return null;
  return getAttackTargets(state, unit, { viewerId: civId, requireVisibility: true }).flatMap(({ result }) => {
    const foe = result.targetType === 'unit' ? observedDefender(state, civId, result.targetUnitId) : undefined;
    if (!foe || !isAIHostileUnit(state, civId, foe)) return [];
    const forecast = forecastCombat(unit, foe, state.map, buildObservedCombatContext(state, civId, unit, foe),
      estimateCombatEraForViewer(state, civId, foe.owner), state);
    const rank = WORTH_FIGHTING.indexOf(forecast.band);
    return rank < 0 ? [] : [{ id: foe.id, rank, edge: forecast.defenderDamage.expected - forecast.attackerDamage.expected }];
  }).sort((left, right) => left.rank - right.rank || right.edge - left.edge || left.id.localeCompare(right.id))[0]?.id ?? null;
}

/**
 * #1934: what a unit no plan owns does when exploring finds it no safe tile, which is when an enemy is close. Only
 * planned units were ever offered an attack, so it did nothing: corpus-rome's cannon stood at full health beside one
 * barbarian warrior for 28 rounds. It attacks when the odds are good and otherwise heads home.
 */
export function actWhenCornered(state: GameState, civId: string, unitId: string, bus: EventBus): GameState {
  const foeId = goodFight(state, civId, unitId);
  return foeId === null ? startJourneyHome(state, civId, unitId) : executeAIUnitAttack(state, unitId, foeId, civId, bus).state;
}

import type { AIStrategicRole } from '@/core/types/ai';
import type { GameState, HexCoord, UnitType } from './ai-perception';
import { forecastCombat } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { mapNeighbors } from '@/systems/hex-utils';
import { createUnit } from '@/systems/unit-lifecycle';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import { HEALTH_BAND_MIDPOINTS, type PerceivedCity, type PerceivedUnit } from '@/systems/viewer-military-intel';

const MIN_FRONTLINE = 2;
/** The force asked for is difficulty-invariant: priced at one retreat line and capped at the smallest tier's
 * `maxPrimaryForce`, so every tier can field it. Difficulty tunes timing and scores, never what a target needs. */
export const CAPTURE_FORCE_MAX_FRONTLINE = 4;
const CAPTURE_FORCE_RETREAT_HEALTH = 50;

export interface CaptureForceInput {
  state: GameState;
  civId: string;
  city: PerceivedCity & { position: HexCoord };
  /** The garrison this civ has seen in the city, if any. */
  garrison: PerceivedUnit | undefined;
  trainableTypes: readonly UnitType[];
}

/**
 * #1934: the force a capture needs, priced from what this civ has seen. Two frontline units was a fixed guess: in
 * lh-hotseat-medium two warriors besieged a city one warrior held for 240 rounds. Each attack cost the attacker about
 * 32 health for 17, so both fell to the retreat line long before the defender, which healed in its city between
 * rounds. The count is the attacks needed to wear the garrison down, divided by the attacks one unit survives before
 * it must withdraw, plus the captor, between 2 and `CAPTURE_FORCE_MAX_FRONTLINE`. It forecasts this civ's
 * strongest trainable frontline unit against the garrison as observed (its type and health band) through the observed
 * combat context, so nothing unseen is priced. With no seen garrison, or nothing to price, the old fixed force stands.
 */
export function captureForceRoles(input: CaptureForceInput): Partial<Record<AIStrategicRole, number>> {
  const { state, civId, city, garrison } = input;
  if (!garrison && city.defense === 'open') return { capture: 1 };
  const fixed = { frontline: MIN_FRONTLINE, capture: 1 };
  const attackerType = [...input.trainableTypes]
    .filter(type => (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land' && getAIStrategicRoles(type).includes('frontline'))
    .sort((left, right) => UNIT_DEFINITIONS[right].strength - UNIT_DEFINITIONS[left].strength || left.localeCompare(right))
    .at(0);
  const approach = mapNeighbors(state.map, city.position).at(0);
  if (!garrison?.type || !attackerType || !approach) return fixed;
  const counters = structuredClone(state.idCounters);
  const attacker = { ...createUnit(attackerType, civId, approach, counters), id: `capture-force:attacker:${city.id}` };
  const defender = {
    ...createUnit(garrison.type, city.owner, city.position, counters),
    id: `capture-force:garrison:${city.id}`,
    health: garrison.healthBand ? HEALTH_BAND_MIDPOINTS[garrison.healthBand] : 100,
  };
  const forecast = forecastCombat(attacker, defender, state.map,
    buildObservedCombatContext(state, civId, attacker, defender), estimateCombatEraForViewer(state, civId, city.owner), state);
  const attacksNeeded = Math.ceil(defender.health / Math.max(1, forecast.defenderDamage.expected));
  const attacksPerUnit = Math.max(1, Math.floor((100 - CAPTURE_FORCE_RETREAT_HEALTH) / Math.max(1, forecast.attackerDamage.expected)));
  const frontline = Math.ceil(attacksNeeded / attacksPerUnit) + 1;
  return { frontline: Math.max(MIN_FRONTLINE, Math.min(CAPTURE_FORCE_MAX_FRONTLINE, frontline)), capture: 1 };
}

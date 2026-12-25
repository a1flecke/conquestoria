import { draftOf } from '@/kernel/immutability';
import type { AIStrategicPlan } from '@/core/types/ai';
import type { GameState, HexCoord, UnitType } from './ai-perception';
import { forecastCombat } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { mapNeighbors } from '@/kernel/hex-utils';
import { COMBAT_FATIGUE_HEAL_MULTIPLIER, HEAL_IN_CITY } from '@/systems/unit-healing';
import { createUnit } from '@/systems/unit-lifecycle';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import type { PerceivedCity, PerceivedUnit } from '@/systems/actor-perception';
import { HEALTH_BAND_MIDPOINTS } from '@/systems/viewer-military-intel';
import { clamp } from '@/kernel/compare';

const MIN_FRONTLINE = 2;
/** The force asked for is difficulty-invariant: priced at one retreat line and capped at the smallest tier's
 * `maxPrimaryForce`, so every tier can field it. Difficulty tunes timing and scores, never what a target needs. */
export const CAPTURE_FORCE_MAX_FRONTLINE = 4;
const CAPTURE_FORCE_RETREAT_HEALTH = 50;

/** Ranged or siege units sent when infantry alone would never wear the garrison down. */
const STALLED_ASSAULT_SUPPORT = 2;

export interface CaptureForceInput {
  state: GameState;
  civId: string;
  city: PerceivedCity & { position: HexCoord };
  /** The garrison this civ has seen in the city, if any. */
  garrison: PerceivedUnit | undefined;
  trainableTypes: readonly UnitType[];
  /** The types of the units this civ owns, one entry for each unit. */
  ownTypes: readonly UnitType[];
}

export type CaptureForce = Pick<AIStrategicPlan, 'requiredRoles' | 'supportRoles'>;

const isLandType = (type: UnitType) => (UNIT_DEFINITIONS[type].domain ?? 'land') === 'land';

function strongestFrontline(types: readonly UnitType[]): UnitType[] {
  return types
    .filter(type => isLandType(type) && getAIStrategicRoles(type).includes('frontline'))
    .sort((left, right) => UNIT_DEFINITIONS[right].strength - UNIT_DEFINITIONS[left].strength || left.localeCompare(right));
}

/**
 * The infantry a capture needs, and the ranged or siege units that go with it.
 *
 * #1934: two frontline units was a fixed guess: in lh-hotseat-medium two warriors besieged a city one warrior held for
 * 240 rounds. The count is priced from the garrison as observed (its type and health band) through the observed combat
 * context, so nothing unseen is priced, and kept between 2 and `CAPTURE_FORCE_MAX_FRONTLINE`. With no seen garrison, or
 * nothing to price, the old fixed force stands.
 *
 * #2210: the price used the best unit the civ could train while the units it owned went, and left out that a garrison
 * heals in its city every round, so the same war stalled again with four warriors. When no force within the cap wears
 * the garrison down, ranged support goes too: it strikes from beyond the garrison's reach and keeps on striking.
 */
export function captureForce(input: CaptureForceInput): CaptureForce {
  const { city, garrison } = input;
  if (!garrison && city.defense === 'open') return { requiredRoles: { capture: 1 } };
  const infantry = infantryNeeded(input);
  const stalled = infantry !== null && infantry > CAPTURE_FORCE_MAX_FRONTLINE;
  const hardened = city.defense === 'fortified' && garrison !== undefined && city.hpBand === 'healthy';
  const trainable = (role: 'siege' | 'ranged') =>
    input.trainableTypes.some(type => isLandType(type) && getAIStrategicRoles(type).includes(role));
  const support = !stalled && !hardened ? undefined
    : hardened && trainable('siege') ? 'siege'
      : trainable('ranged') ? 'ranged'
        : trainable('siege') ? 'siege' : undefined;
  const frontline = clamp(infantry ?? MIN_FRONTLINE, MIN_FRONTLINE, CAPTURE_FORCE_MAX_FRONTLINE);
  return {
    requiredRoles: { frontline, capture: 1 },
    ...(support ? { supportRoles: { [support]: stalled ? STALLED_ASSAULT_SUPPORT : 1 } } : {}),
  };
}

/**
 * Frontline units needed to wear the seen garrison down, plus the captor; `Infinity` when they never would, `null` when
 * there is nothing to price. They arrive one behind another, so `count` units that each manage `attacksPerUnit` attacks
 * fight for `count + attacksPerUnit - 1` rounds, and the garrison heals between those rounds.
 */
function infantryNeeded({ state, civId, city, garrison, trainableTypes, ownTypes }: CaptureForceInput): number | null {
  // The assault is only as good as the weaker of its first two units; what is not owned yet is trained at its best.
  const attackerType = strongestFrontline(ownTypes).at(MIN_FRONTLINE - 1) ?? strongestFrontline(trainableTypes).at(0);
  const approach = mapNeighbors(state.map, city.position).at(0);
  if (!garrison?.type || !attackerType || !approach) return null;
  const counters = draftOf(state.idCounters);
  const attacker = { ...createUnit(attackerType, civId, approach, counters), id: `capture-force:attacker:${city.id}` };
  const defender = {
    ...createUnit(garrison.type, city.owner, city.position, counters),
    id: `capture-force:garrison:${city.id}`,
    health: garrison.healthBand ? HEALTH_BAND_MIDPOINTS[garrison.healthBand] : 100,
  };
  const forecast = forecastCombat(attacker, defender, state.map,
    buildObservedCombatContext(state, civId, attacker, defender), estimateCombatEraForViewer(state, civId, city.owner), state);
  const damage = Math.max(1, forecast.defenderDamage.expected);
  const attacksPerUnit = Math.max(1, Math.floor((100 - CAPTURE_FORCE_RETREAT_HEALTH) / Math.max(1, forecast.attackerDamage.expected)));
  for (let count = 1; count < CAPTURE_FORCE_MAX_FRONTLINE; count++) {
    // #2343: a garrison under attack every round heals at the slowed rate.
    const healed = Math.round(HEAL_IN_CITY * COMBAT_FATIGUE_HEAL_MULTIPLIER) * (count + attacksPerUnit - 2);
    if (count * attacksPerUnit * damage - healed >= defender.health) return count + 1;
  }
  return Infinity;
}

import type { GameState, Unit } from '@/core/types';
import type { CombatModifierFact } from '@/core/types/combat';
import { mapDistance } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from './unit-definitions';

export interface CombinedArmsResult {
  multiplier: number;
  provider?: Unit;
  fact?: CombatModifierFact;
}

export function resolveCombinedArms(state: GameState, unit: Unit): CombinedArmsResult {
  const requirement = UNIT_DEFINITIONS[unit.type].combinedArms?.requiresAdjacent;
  if (!requirement) return { multiplier: 1 };
  if (!Number.isFinite(unit.health) || unit.health <= 0 || unit.transportId || unit.airBase || state.civilizations[unit.owner]?.isEliminated) {
    return { multiplier: 1 };
  }

  const provider = Object.values(state.units)
    .filter(candidate => candidate.owner === unit.owner
      && Number.isFinite(candidate.health) && candidate.health > 0
      && !candidate.transportId && !candidate.airBase)
    .filter(candidate => UNIT_DEFINITIONS[candidate.type].combinedArms?.provides?.includes(requirement.providerTag))
    .filter(candidate => {
      const distance = mapDistance(state.map, candidate.position, unit.position);
      return distance === 1;
    })
    .sort((left, right) => left.id.localeCompare(right.id))[0];

  if (!provider) return { multiplier: 1 };
  return {
    multiplier: requirement.multiplier,
    provider,
    fact: {
      key: 'combined-arms',
      label: `${requirement.label} — adjacent ${UNIT_DEFINITIONS[provider.type].name}`,
      sourceVisibility: 'owner',
      operation: 'multiplier',
      value: requirement.multiplier,
      outcome: 'applied',
    },
  };
}

import type { GameState } from '@/core/types';
import type { UnitType } from '@/core/types/unit-type';
import type { LegendaryWonderDefinition, LegendaryWonderTacticalEffect } from '@/domain/production';
import { getUnitRoleDefinition } from '@/domain/roster';
import { getCompletedLegendaryWonderTacticalEffects } from './tactical-effects.queries';

export interface LegendaryWonderTrainingEffectInput {
  civId: string;
  unitType: UnitType;
  era: number;
  isEligibleLandCombatUnit: boolean;
  definitions?: readonly LegendaryWonderDefinition[];
}

export interface LegendaryWonderTrainingEffectResult {
  state: GameState;
  experienceBonus: number;
  grantedRole?: string;
}

/**
 * Claims all matching definition-driven role-training effects exactly once for a
 * newly trained eligible unit. This is intentionally called only from the city
 * production completion path; upgrades, captures, and spawned actors never reach it.
 */
export function applyLegendaryWonderTrainingEffects(
  state: GameState,
  input: LegendaryWonderTrainingEffectInput,
): LegendaryWonderTrainingEffectResult {
  if (!input.isEligibleLandCombatUnit) return { state, experienceBonus: 0 };

  const role = getUnitRoleDefinition(input.unitType)?.primaryRole;
  if (!role) return { state, experienceBonus: 0 };

  const matchingEffects = getCompletedLegendaryWonderTacticalEffects(state, input.civId, input.definitions)
    .filter((effect): effect is Extract<LegendaryWonderTacticalEffect, { kind: 'per-era-role-training-xp' }> =>
      effect.kind === 'per-era-role-training-xp' && effect.roles.includes(role));
  if (matchingEffects.length === 0) return { state, experienceBonus: 0 };

  const tacticalState = state.legendaryWonderTacticalEffects ?? {
    trainingGrantsByCiv: {},
    interceptionClaimTurnByCiv: {},
  };
  const previousGrant = tacticalState.trainingGrantsByCiv[input.civId];
  const grantedRoles = previousGrant?.era === input.era ? previousGrant.grantedRoles : [];
  const maxGrants = Math.min(...matchingEffects.map(effect => effect.maxGrantsPerEra));
  if (grantedRoles.includes(role) || grantedRoles.length >= maxGrants) {
    return { state, experienceBonus: 0 };
  }

  return {
    state: {
      ...state,
      legendaryWonderTacticalEffects: {
        ...tacticalState,
        trainingGrantsByCiv: {
          ...tacticalState.trainingGrantsByCiv,
          [input.civId]: { era: input.era, grantedRoles: [...grantedRoles, role] },
        },
      },
    },
    experienceBonus: matchingEffects.reduce((total, effect) => total + effect.experience, 0),
    grantedRole: role,
  };
}

export interface TacticalInterceptionClaimResult {
  state: GameState;
  multiplier: number;
}

export function claimTacticalFirstOwnerTurnInterception(
  state: GameState,
  civId: string,
  isEligible: boolean,
  definitions?: readonly LegendaryWonderDefinition[],
): TacticalInterceptionClaimResult {
  if (!isEligible || state.legendaryWonderTacticalEffects?.interceptionClaimTurnByCiv[civId] === state.turn) {
    return { state, multiplier: 1 };
  }
  const effects = getCompletedLegendaryWonderTacticalEffects(state, civId, definitions)
    .filter((effect): effect is Extract<LegendaryWonderTacticalEffect, { kind: 'first-owner-turn-interception-modifier' }> =>
      effect.kind === 'first-owner-turn-interception-modifier');
  if (effects.length === 0) return { state, multiplier: 1 };
  const multiplier = Math.max(...effects.map(effect => effect.multiplier));
  const tacticalState = state.legendaryWonderTacticalEffects ?? {
    trainingGrantsByCiv: {},
    interceptionClaimTurnByCiv: {},
  };
  return {
    state: {
      ...state,
      legendaryWonderTacticalEffects: {
        ...tacticalState,
        interceptionClaimTurnByCiv: {
          ...tacticalState.interceptionClaimTurnByCiv,
          [civId]: state.turn,
        },
      },
    },
    multiplier,
  };
}

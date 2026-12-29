import type { GameState } from '@/core/types';
import { getStrategicArsenal, getStrategicArsenalCapacity, getActiveArmsControlCap } from '@/systems/strategic-arsenal-system';
import { getEligibleStrategicLaunchPlatforms, type StrategicLaunchPlatform } from '@/systems/strategic-launch-system';

export interface StrategicArsenalSummaryPresentation {
  arsenalCount: number;
  arsenalCapacity: number;
  platforms: StrategicLaunchPlatform[];
  /** Every civ that has struck this civ with a strategic strike (MR4
   * retaliation-tracking field, surfaced directly -- no MR5 AI-doctrine or
   * MR9 visibility gating exists yet to filter this further). */
  strikesReceivedFromCivIds: readonly string[];
  // #545 MR6: the most-restrictive active arms-control pact cap, or null.
  activeArmsControlCap: number | null;
}

export function getStrategicArsenalSummaryPresentation(
  state: GameState,
  civId: string,
): StrategicArsenalSummaryPresentation {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) {
    return {
      arsenalCount: 0,
      arsenalCapacity: 0,
      platforms: [],
      strikesReceivedFromCivIds: [],
      activeArmsControlCap: null,
    };
  }
  return {
    arsenalCount: getStrategicArsenal(civ),
    arsenalCapacity: getStrategicArsenalCapacity(state, civId),
    platforms: getEligibleStrategicLaunchPlatforms(state, civId),
    strikesReceivedFromCivIds: civ.diplomacy.strategicStrikesReceivedFrom ?? [],
    activeArmsControlCap: getActiveArmsControlCap(state, civId),
  };
}

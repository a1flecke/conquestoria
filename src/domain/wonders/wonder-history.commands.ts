import type { GameState } from '@/core/types';
import type { LegendaryWonderDiscoverySiteType, LegendaryWonderHistory, LegendaryWonderMilitaryFact, LegendaryWonderNetworkPlanResolutionRecord } from './wonder.types';
import type { HexCoord } from '@/kernel/hex';
import type { WorkingState } from '@/core/working-state';

export function recordLegendaryWonderDiscoverySite(
  state: WorkingState,
  civId: string,
  siteId: string,
  siteType: LegendaryWonderDiscoverySiteType,
  position: HexCoord,
): void {
  const history: Partial<LegendaryWonderHistory> = state.legendaryWonderHistory ?? {};
  const discoveredSites = history.discoveredSites ?? [];

  const alreadyRecorded = discoveredSites.some(record =>
    record.civId === civId && record.siteId === siteId && record.siteType === siteType,
  );
  if (alreadyRecorded) {
    return;
  }

  state.legendaryWonderHistory = {
    destroyedStrongholds: [],
    ...history,
    discoveredSites: [...discoveredSites, { civId, siteId, siteType, position, turn: state.turn }],
  };
}

/** Appends facts emitted by the NetworkPlan owner-turn resolver; never scans plan state. */
export function appendLegendaryWonderNetworkPlanResolutions(
  state: GameState,
  resolutions: readonly LegendaryWonderNetworkPlanResolutionRecord[],
): GameState {
  if (resolutions.length === 0) return state;
  const records = state.legendaryWonderHistory?.networkPlanResolutions ?? [];
  const additions = resolutions.filter(resolution => !records.some(record =>
    record.civId === resolution.civId
      && record.planId === resolution.planId
      && record.turn === resolution.turn,
  ));
  if (additions.length === 0) return state;
  return {
    ...state,
    legendaryWonderHistory: {
      ...state.legendaryWonderHistory,
      destroyedStrongholds: state.legendaryWonderHistory?.destroyedStrongholds ?? [],
      discoveredSites: state.legendaryWonderHistory?.discoveredSites ?? [],
      networkPlanResolutions: [...records, ...additions],
    },
  };
}

/** Appends transition-owned military facts once; callers must not reconstruct them later. */
export function appendLegendaryWonderMilitaryFacts(
  state: GameState,
  facts: readonly LegendaryWonderMilitaryFact[],
): GameState {
  if (facts.length === 0) return state;
  const records = state.legendaryWonderHistory?.militaryFacts ?? [];
  const knownIds = new Set(records.map(record => record.id));
  const additions = facts.filter(fact => {
    if (knownIds.has(fact.id)) return false;
    knownIds.add(fact.id);
    return true;
  });
  if (additions.length === 0) return state;
  return {
    ...state,
    legendaryWonderHistory: {
      ...state.legendaryWonderHistory,
      destroyedStrongholds: state.legendaryWonderHistory?.destroyedStrongholds ?? [],
      discoveredSites: state.legendaryWonderHistory?.discoveredSites ?? [],
      militaryFacts: [...records, ...additions],
    },
  };
}

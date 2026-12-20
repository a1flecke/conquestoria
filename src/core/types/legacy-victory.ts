// Leaf types for the unified 3-stage Legacy Victory framework (#1125).
// Persisted via GameState.legacyVictory; shapes are save-stable and import-free.

export const LEGACY_PATH_IDS = ['economic', 'cultural', 'diplomatic'] as const;
export type LegacyPathId = (typeof LEGACY_PATH_IDS)[number];

/** 0 = not started, 1 = Rising, 2 = World Contender (triggers rival alerts), 3 = World Legacy (Victory). */
export type LegacyStage = 0 | 1 | 2 | 3;

export interface LegacyMilestoneRecord {
  readonly highestStage: LegacyStage;
  readonly stage1Turn?: number;
  readonly stage2Turn?: number;
  readonly stage3Turn?: number;
}

export interface LegacyVictoryState {
  /** Highest stage achieved per civ per path so stage celebrations & rival Stage-2 alerts fire once. */
  readonly milestonesByCiv: Readonly<Record<string, Readonly<Partial<Record<LegacyPathId, LegacyMilestoneRecord>>>>>;
}

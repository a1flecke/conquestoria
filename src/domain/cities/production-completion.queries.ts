/** #1426: the technology that turns forfeited stored production into gold, and the rate it pays. */
export const FORFEITED_PRODUCTION_GOLD_TECH = '3d-printing';

export const FORFEITED_PRODUCTION_GOLD_RATE = 0.25;

export interface CompletionCarry {
  /** Becomes the city's stored progress: the next item's start, whether it is queued now or chosen later. */
  kept: number;
  /** Leftover above the one-turn cap; it is lost (it can only be progress stored before this turn). */
  forfeited: number;
  /** `floor(forfeited × FORFEITED_PRODUCTION_GOLD_RATE)` with 3D Printing, else 0. */
  forfeitedGold: number;
}

/**
 * #1426: the one statement of what survives a completion, for every civilization. The leftover beyond the finished
 * item's cost becomes the next item's starting progress, capped at the city's production this turn (one turn's
 * worth), so stored production can never bank up across turns. A city still completes at most one item per turn.
 * Exported so the player-facing production preview reads the rule instead of restating it.
 */
export function resolveCompletionCarry(
  leftover: number,
  productionThisTurn: number,
  completedTechs: readonly string[] | undefined,
): CompletionCarry {
  const surplus = Math.max(0, leftover);
  const kept = Math.min(surplus, Math.max(0, productionThisTurn));
  const forfeited = surplus - kept;
  const forfeitedGold = completedTechs?.includes(FORFEITED_PRODUCTION_GOLD_TECH)
    ? Math.floor(forfeited * FORFEITED_PRODUCTION_GOLD_RATE)
    : 0;
  return { kept, forfeited, forfeitedGold };
}

import type { GameState } from '@/core/types';
import type { GrandContestId } from '@/core/types/grand-contests';
import { GRAND_CONTEST_DEFINITIONS, GRAND_CONTEST_RULES } from './grand-contest-definitions';
import { resolveCivilizationEra } from './tech-definitions';

export type GrandContestIneligibleReason = 'eliminated' | 'below-era' | 'missing-tech';

export type GrandContestEligibility =
  | { eligible: true }
  | { eligible: false; reason: GrandContestIneligibleReason; techId: string; minEra: number };

/**
 * #1693: a civ may enter a contest only when it has BOTH reached the shared era floor AND researched the contest's
 * own technology. When both are missing the technology is reported, because it names the concrete next step.
 * Only major civilizations compete; anything else reads as `eliminated`.
 */
export function getGrandContestEligibility(
  state: GameState,
  civId: string,
  contestId: GrandContestId,
): GrandContestEligibility {
  const techId = GRAND_CONTEST_DEFINITIONS[contestId].entryTechId;
  const minEra = GRAND_CONTEST_RULES.minEra;
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated === true) return { eligible: false, reason: 'eliminated', techId, minEra };
  const completed = civ.techState.completed;
  if (!completed.includes(techId)) return { eligible: false, reason: 'missing-tech', techId, minEra };
  if (resolveCivilizationEra(completed) < minEra) return { eligible: false, reason: 'below-era', techId, minEra };
  return { eligible: true };
}

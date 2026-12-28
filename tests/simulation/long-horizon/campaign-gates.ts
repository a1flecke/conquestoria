/**
 * #2313: what fails a long campaign.
 *
 * A campaign fails when the GAME is broken: a crash or a broken invariant (`runAICampaign` throws), an eliminated
 * civilization that comes back, a plan that never moves, an order issued again where it was refused, or a result that
 * differs on a repeat or after a save and reload. How WELL the AI plays is reported (findings, scorecard, arena) and
 * never fails a campaign: one seed takes another course after any unrelated change, so a gate on it breaks by chance.
 */
import type { AICampaignResult } from '../ai-playability-fixture';
import type { CampaignFinding, CampaignFindingCode } from './campaign-analysis';

const STRUCTURAL: ReadonlySet<CampaignFindingCode> = new Set(['eliminated-resurrection', 'plan-stuck']);

export function structuralFindings<F extends Pick<CampaignFinding, 'code'>>(findings: readonly F[]): F[] {
  return findings.filter(finding => STRUCTURAL.has(finding.code));
}

/** A campaign somebody wins has covered enough of its span once this share of it was played. */
const COVERAGE_FLOOR = 0.5;

/**
 * Why a campaign's end leaves its span uncovered, or null. Conquest ends a game for good, and a stronger AI does it
 * sooner (#2579), so a win in the second half is a result, not a failure. Before that the campaign covered too little.
 */
export function campaignEndProblem(
  scenario: { seed: string; turns: number },
  end: Pick<AICampaignResult['termination'], 'reason' | 'roundsCompleted' | 'gameOverReason'>,
): string | null {
  const played = `${end.roundsCompleted} of ${scenario.turns} rounds`;
  if (end.reason !== 'victory') {
    return end.roundsCompleted === scenario.turns ? null : `${scenario.seed} stopped after ${played} without a victory`;
  }
  if (end.roundsCompleted >= scenario.turns * COVERAGE_FLOOR) return null;
  return `${scenario.seed} ended after ${played} (${end.gameOverReason ?? 'no reason'}), before half its span: `
    + 'find out why, then fix that, hand the human seat to the AI (aiPlaysHumanSeats) or choose another map seed';
}

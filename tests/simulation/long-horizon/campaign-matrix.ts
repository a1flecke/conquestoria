import { resolve } from 'node:path';
import { calculateCivEconomy, getRushBuyQuote } from '@/systems/economy-system';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import { getAITreasuryReserve } from '@/engine/ai/ai-gold-budget';
import { captureAIUsage } from '../ai-action-usage';
import { campaignUsage } from '../ai-usage-policy';
import { expect, it } from 'vitest';
import { analyzeCampaign } from './campaign-analysis';
import { writeCampaignArtifacts, type ScenarioRun } from './campaign-report';
import { runScenario, scenarioBySeed, SCENARIO_TIMEOUT_MS } from './campaign-scenarios';

/**
 * #1005 — one campaign of the long-horizon matrix.
 *
 * EXPLICIT-RUN ONLY (`yarn test:ai-long`): `vite.config.ts` excludes this directory, and
 * `tests/scripts/ai-long-horizon-isolation.test.ts` guards that.
 *
 * #1934: each scenario has its own file under `matrix/`, because Vitest runs files side by side and the tests of one
 * file one after another; nine campaigns in one file took the sum of their times. The run writes a deterministic
 * artifact under `.verification/`, and once every campaign has passed `run-ai-long-horizon.sh` evaluates the two-way
 * known-gap ratchet over the artifacts (`campaign-artifact-ratchet.test.ts`).
 *
 * Returns the finished run, so another test of the file can compare against it without playing the campaign again; when
 * a `-t` filter left the campaign out, the run is played on demand.
 */
export const VERIFICATION_DIR = resolve(process.cwd(), '.verification');

export function testCampaign(seed: string): () => ScenarioRun {
  const scenario = scenarioBySeed(seed);
  let played: ScenarioRun | undefined;
  it(`${seed} completes a deterministic campaign within the invariant battery`, () => {
    const purchases = new Map<string, number>();
    const donations = new Map<string, number>();
    const options = new Map<string, Record<string, number>>();
    let totalCost = 0;
    const { result: run, usage } = captureAIUsage(() => runScenario(scenario, {
      observe(sample) {
        for (const civ of sample.civs) {
          civ.rushGoldSpent = purchases.get(civ.civId) ?? 0;
          civ.contestGoldSpent = donations.get(civ.civId) ?? 0;
          const counts = options.get(civ.civId);
          if (counts) civ.rushOptions = counts;
        }
        purchases.clear();
        donations.clear();
        options.clear();
      },
    }), (id, cost) => {
      purchases.set(id, (purchases.get(id) ?? 0) + cost);
      totalCost += cost;
    }, (state, id) => {
      const civ = state.civilizations[id]!;
      const status = calculateCivEconomy(state, id);
      const reserve = getAITreasuryReserve(state, id);
      const counts: Record<string, number> = {};
      for (const cityId of civ.cities) {
        const city = state.cities[cityId]!;
        const quote = getRushBuyQuote(state, id, cityId, status);
        let reason: string = quote.reason ?? 'useful';
        if (reason === 'no-active-production' && city.idleProduction) reason = 'convert-' + city.idleProduction;
        if (quote.available) {
          if (completesFromOwnProduction(state, id, cityId)) reason = 'finishes-this-turn';
          else if (civ.gold - quote.cost < reserve) reason = 'reserve';
        }
        counts[reason] = (counts[reason] ?? 0) + 1;
      }
      options.set(id, counts);
    }, (id, amount) => {
      donations.set(id, (donations.get(id) ?? 0) + amount);
    });
    expect(run.samples.flatMap(sample => sample.civs).reduce((n, civ) => n + (civ.rushGoldSpent ?? 0), 0))
      .toBe(totalCost);
    campaignUsage('long').record(seed, usage);
    played = run;
    const report = analyzeCampaign(run.samples);
    writeCampaignArtifacts(VERIFICATION_DIR, run);

    // Basic liveness of the RUN itself (not the AI): a campaign that produced
    // no samples, or terminated on turn 1, means the harness broke.
    expect(run.samples.length).toBeGreaterThan(10);
    expect(report.summary.rounds).toBe(run.samples.length);
    expect(report.summary.lastTurn).toBeGreaterThan(run.samples[0]!.turn);
    // stopOnGameOver campaigns either ran the cap or ended on a real victory.
    if (run.termination.reason === 'victory') {
      expect(run.termination.gameOverReason).toBeTruthy();
      expect(report.summary.terminated).toBe(true);
    } else {
      expect(run.termination.roundsCompleted).toBe(scenario.turns);
    }
    // A campaign that ends early stops covering the rest of its span without any finding.
    expect(
      run.termination.roundsCompleted,
      `${seed} ended after ${run.termination.roundsCompleted} of its minimum ${scenario.minRounds} rounds `
        + `(${run.termination.gameOverReason ?? run.termination.reason}). The rounds it skipped are no longer covered: `
        + 'find out why it ended, then fix that, hand the human seat to the AI (aiPlaysHumanSeats) or lower minRounds with a reason.',
    ).toBeGreaterThanOrEqual(scenario.minRounds);
    // #1934: an order the executor refuses is never issued again where it was refused.
    expect(run.repeatedJourneyRefusals, `${seed}: journeys refused again where they were refused the round before`)
      .toEqual([]);
    // At least one AI must still be a living actor at the end — a matrix
    // scenario where every AI is dead is not exercising the AI.
    const livingAi = report.perCiv.filter(c => !c.isHuman && c.living);
    expect(livingAi.length).toBeGreaterThan(0);
    if (seed === 'lh-late-era-medium') {
      expect(livingAi.some(civ =>
        Object.keys(run.finalState.espionage?.[civ.civId]?.spies ?? {}).length > 0,
      ), 'a living AI should have fielded a spy by the end of the late-era campaign').toBe(true);
    }
  }, SCENARIO_TIMEOUT_MS);
  return () => played ?? runScenario(scenario);
}

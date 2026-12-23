import { resolve } from 'node:path';
import { calculateCivEconomy, getRushBuyQuote } from '@/systems/economy-system';
import { completesFromOwnProduction } from '@/systems/rush-buy-system';
import { getAITreasuryReserve } from '@/ai/ai-treasury';
import { captureAIUsage } from '../ai-action-usage';
import { campaignUsage } from '../ai-usage-policy';
import { afterAll, describe, expect, it } from 'vitest';
import { analyzeCampaign, type CampaignFinding } from './campaign-analysis';
import { writeCampaignArtifacts } from './campaign-report';
import {
  LONG_HORIZON_SCENARIOS,
  runScenario,
  SCENARIO_TIMEOUT_MS,
} from './campaign-scenarios';
import { evaluateGapRatchet, findInvalidGapRegistrations } from './known-campaign-gaps';

/**
 * #1005 — the long-horizon deterministic AI campaign matrix.
 *
 * EXPLICIT-RUN ONLY (`yarn test:ai-long`). This file lives under
 * `tests/simulation/long-horizon/`, which `vite.config.ts` excludes
 * unconditionally; only `vitest.long-horizon.config.ts` re-includes it.
 * `tests/scripts/ai-long-horizon-isolation.test.ts` guards that.
 *
 * Every scenario runs a 250-500 turn campaign with the full per-round invariant
 * battery, writes a deterministic report artifact under `.verification/`, and
 * feeds its findings into the two-way known-gap ratchet in `afterAll`:
 *   - a finding not covered by `KNOWN_CAMPAIGN_GAPS` fails the run;
 *   - a declared gap that no longer reproduces fails the run.
 */

const VERIFICATION_DIR = resolve(process.cwd(), '.verification');

const findingsByScenario = new Map<string, CampaignFinding[]>();
const matrix = campaignUsage('long');

describe('long-horizon campaign matrix', () => {
  it.each(LONG_HORIZON_SCENARIOS.map(scenario => [scenario.seed, scenario] as const))(
    '%s completes a deterministic campaign within the invariant battery',
    (seed, scenario) => {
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
      matrix.record(seed, usage);
      const report = analyzeCampaign(run.samples);
      writeCampaignArtifacts(VERIFICATION_DIR, run);
      findingsByScenario.set(seed, report.findings);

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
    },
    SCENARIO_TIMEOUT_MS,
  );
});

afterAll(() => {
  // Only enforce the ratchet if every scenario actually ran (a filtered `-t`
  // invocation legitimately runs a subset — don't fail its `afterAll`).
  if (findingsByScenario.size !== LONG_HORIZON_SCENARIOS.length) return;

  expect(findInvalidGapRegistrations(), 'KNOWN_CAMPAIGN_GAPS is malformed').toEqual([]);
  const { unknownFindings, staleGaps, staleOccurrences } = evaluateGapRatchet(findingsByScenario);

  expect(
    unknownFindings,
    `Long-horizon campaigns produced findings with no KNOWN_CAMPAIGN_GAPS entry.\n`
      + `Either this is a NEW regression to fix, or add a register entry citing a follow-up issue:\n`
      + unknownFindings.map(f => `  - [${f.scenario}] ${f.code} (${f.reason}): ${f.detail}`).join('\n'),
  ).toEqual([]);

  expect(
    staleGaps,
    `KNOWN_CAMPAIGN_GAPS entries no longer reproduce in any of their scenarios.\n`
      + `The underlying bug is fixed — DELETE these entries:\n`
      + staleGaps.map(g => `  - ${g.code} (${g.issue}): ${g.why}`).join('\n'),
  ).toEqual([]);

  expect(
    staleOccurrences,
    `Accepted KNOWN_CAMPAIGN_GAPS occurrences no longer reproduce.\n`
      + `The specific accepted failure is gone — DELETE these occurrences:\n`
      + staleOccurrences.map(s => `  - ${s.gap.code} (${s.gap.issue}) [${s.occurrence.scenario}${s.occurrence.civId ? `/${s.occurrence.civId}` : ''}]`).join('\n'),
  ).toEqual([]);
});

afterAll(() => {
  expect(matrix.failures(LONG_HORIZON_SCENARIOS.length)).toEqual([]);
});

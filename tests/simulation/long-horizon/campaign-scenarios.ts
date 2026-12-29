/**
 * #1005, #2313: the long-horizon sentinel, four fixed-seed campaigns and their runner.
 *
 * Between them they cover all three challenge tiers, every AI personality, small to large maps, an idle human
 * seat, an early and an Era-9 start, and a hot seat. `runScenario` is reproducible, and the artifact it feeds is
 * byte-stable per commit. How well the AI plays is judged on many seeds, by the arenas and the paired-seeds comparison.
 */
import type { AICampaignOptions, AIPersonality, AISimulationOptions } from '../ai-playability-fixture';
import { runAICampaign } from '../ai-playability-fixture';
import type { OpponentChallenge } from '@/core/types';
import type { CampaignRoundSample } from '../campaign-sample';
import type { LongHorizonScenario, ScenarioRun } from './campaign-report';
import { PAIRED_ONLY_SCENARIOS } from './paired-scenarios';

export const LONG_HORIZON_SCENARIOS: readonly LongHorizonScenario[] = [
  // The AI plays the human seat: Explorer gives an idle human no grace from attack, so a real seat falls early.
  {
    seed: 'lh-explorer-small', challenge: 'explorer', mapSize: 'small',
    humanCount: 1, aiCount: 2, turns: 300,
    personalities: ['aggressive', 'diplomatic'], lateEra: false, stopOnGameOver: true, aiPlaysHumanSeats: true,
  },
  // The human seat is real and idle, so a computer player's dealings with a one-city human stay covered.
  {
    seed: 'lh-standard-large', challenge: 'standard', mapSize: 'large',
    humanCount: 1, aiCount: 4, turns: 300,
    personalities: ['aggressive', 'diplomatic', 'expansionist', 'trader'],
    lateEra: false, stopOnGameOver: true,
  },
  // The scale and performance stress: six AI civilizations for 500 rounds. By far the slowest.
  {
    seed: 'lh-veteran-large', challenge: 'veteran', mapSize: 'large',
    humanCount: 1, aiCount: 5, turns: 500,
    personalities: ['aggressive', 'diplomatic', 'expansionist', 'trader', 'aggressive'],
    lateEra: false, stopOnGameOver: true, aiPlaysHumanSeats: true,
  },
  // Aircraft, landings and combined arms from an Era-9 start, with two human seats that the AI plays. #1107 chose the
  // map seed: a coastal start without a coastal city, on a landmass large enough to recover from it.
  {
    seed: 'lh-late-era-hotseat', mapSeed: 'lh-1107-search-0',
    challenge: 'standard', mapSize: 'medium',
    humanCount: 2, aiCount: 2, turns: 250,
    personalities: ['aggressive', 'trader'], lateEra: true, stopOnGameOver: true,
    aiPlaysHumanSeats: true,
  },
] as const;

export function scenarioBySeed(seed: string): LongHorizonScenario {
  const scenario = [...LONG_HORIZON_SCENARIOS, ...PAIRED_ONLY_SCENARIOS].find(s => s.seed === seed);
  if (!scenario) throw new Error(`unknown long-horizon scenario: ${seed}`);
  return scenario;
}

export function toCampaignOptions(
  scenario: LongHorizonScenario,
  extra: Partial<AICampaignOptions> = {},
): AICampaignOptions {
  const base: AISimulationOptions = {
    seed: scenario.mapSeed ?? scenario.seed,
    challenge: scenario.challenge as OpponentChallenge,
    turns: scenario.turns,
    mapSize: scenario.mapSize as AISimulationOptions['mapSize'],
    humanCount: scenario.humanCount,
    aiCount: scenario.aiCount,
    personalitySet: [...scenario.personalities] as AIPersonality[],
  };
  return {
    ...base,
    lateEra: scenario.lateEra,
    // The long-horizon Era-9 scenario is a campaign-observability run, not the
    // 20-turn force-composition probe: its analysis detectors watch the AI, so
    // the probe's terminal hard-throw assertions must not fire (no-op for every
    // non-lateEra scenario). See `AICampaignOptions.lateEraForceAssertions`.
    lateEraForceAssertions: false,
    stopOnGameOver: scenario.stopOnGameOver,
    aiPlaysHumanSeats: scenario.aiPlaysHumanSeats ?? false,
    // A Legacy or Science win leaves the other AIs playing; covering the rest of the span is the point of a scenario
    // (#1934: two campaigns ended at rounds 317 and 116 once #1125 added Legacy wins).
    playOnAfterVictory: true,
    ...extra,
  };
}

/** Run one scenario end to end, collecting its plain-data sample series. */
export function runScenario(
  scenario: LongHorizonScenario,
  extra: Partial<AICampaignOptions> = {},
): ScenarioRun {
  const samples: CampaignRoundSample[] = [];
  const result = runAICampaign(toCampaignOptions(scenario, {
    ...extra,
    observe: sample => {
      samples.push(sample);
      extra.observe?.(sample);
    },
  }));
  return {
    scenario,
    samples,
    termination: result.termination,
    saveReloadRounds: result.saveReloadRounds,
    timings: {
      roundDurationsMs: result.metrics.roundDurationsMs,
      gameRoundDurationsMs: result.metrics.gameRoundDurationsMs,
      majorAIDurationsMs: result.metrics.majorAIDurationsMs,
      worldDurationsMs: result.metrics.worldDurationsMs,
      otherGameDurationsMs: result.metrics.otherGameDurationsMs,
      fixtureChecksDurationsMs: result.metrics.fixtureChecksDurationsMs,
      observerDurationsMs: result.metrics.observerDurationsMs,
      saveReloadDurationsMs: result.metrics.saveReloadDurationsMs,
      worldgenMs: result.metrics.worldgenMs,
      snapshotRestoreMs: result.metrics.snapshotRestoreMs,
      fixtureSetupMs: result.metrics.fixtureSetupMs,
      postLoopChecksMs: result.metrics.postLoopChecksMs,
      totalCampaignWallMs: result.metrics.totalCampaignWallMs,
      roundUnitCounts: result.metrics.roundUnitCounts,
      roundCityCounts: result.metrics.roundCityCounts,
      roundRange: result.metrics.roundRange,
      inGameInstrumentationActive: result.metrics.inGameInstrumentationActive,
      elapsedMs: result.metrics.elapsedMs,
    },
    repeatedJourneyRefusals: result.metrics.repeatedJourneyRefusals,
    finalState: result.finalState,
  };
}

/** The slowest campaign (`lh-veteran-large`) on a slow, busy host: 45 minutes were measured on an Apple M4 beside other jobs. */
export const SCENARIO_TIMEOUT_MS = 4_800_000;

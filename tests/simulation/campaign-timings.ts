/**
 * #1934 Phase 0: wall-clock summary of long-horizon campaign runs.
 *
 * Each `.verification/ai-long-horizon/<seed>.timings.json` records, per round, the time spent in four nested spans:
 * the fixture round (game plus the harness's own checks), the game round alone (`runCompletedRound`), and inside it the
 * major civilizations' AI (`processNonHumanMajorRound`) and the world turn (`processTurn`). This module rolls those
 * into median / p95 / total per scenario and over the whole matrix.
 *
 * Wall-clock is machine-dependent and is never asserted on or used as a gate. #1934 compares a later revision's
 * `matrix.majorAI.median` against the Phase 0 baseline, measured on the same host with nothing else running.
 */

export interface CampaignTimingsInput {
  scenario: string;
  elapsedMs: number;
  roundDurationsMs: readonly number[];
  gameRoundDurationsMs: readonly number[];
  majorAIDurationsMs: readonly number[];
  worldDurationsMs: readonly number[];
}

export interface TimingStats {
  /** Nearest-rank percentiles over the rounds, in milliseconds. */
  median: number;
  p95: number;
  max: number;
  total: number;
}

export interface ScenarioTimingSummary {
  scenario: string;
  rounds: number;
  elapsedMs: number;
  majorAI: TimingStats;
  world: TimingStats;
  gameRound: TimingStats;
  fixtureRound: TimingStats;
  /** Share of fixture-round time spent outside the game round: the harness's own per-round checks. */
  harnessShare: number;
}

export interface CampaignTimingSummary {
  /** Every round of every scenario pooled, so a longer campaign weighs more. */
  matrix: Omit<ScenarioTimingSummary, 'scenario'>;
  byScenario: ScenarioTimingSummary[];
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))]!;
}

export function timingStats(values: readonly number[]): TimingStats {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    median: round1(percentile(sorted, 0.5)),
    p95: round1(percentile(sorted, 0.95)),
    max: round1(sorted.at(-1) ?? 0),
    total: round1(sorted.reduce((sum, value) => sum + value, 0)),
  };
}

function summarizeSeries(
  input: Omit<CampaignTimingsInput, 'scenario'>,
): Omit<ScenarioTimingSummary, 'scenario'> {
  const rounds = input.roundDurationsMs.length;
  for (const [name, series] of [
    ['gameRoundDurationsMs', input.gameRoundDurationsMs],
    ['majorAIDurationsMs', input.majorAIDurationsMs],
    ['worldDurationsMs', input.worldDurationsMs],
  ] as const) {
    if (series.length !== rounds) {
      throw new Error(`campaign timings: ${name} has ${series.length} rounds, roundDurationsMs has ${rounds}`);
    }
  }
  const fixtureRound = timingStats(input.roundDurationsMs);
  const gameRound = timingStats(input.gameRoundDurationsMs);
  return {
    rounds,
    elapsedMs: round1(input.elapsedMs),
    majorAI: timingStats(input.majorAIDurationsMs),
    world: timingStats(input.worldDurationsMs),
    gameRound,
    fixtureRound,
    harnessShare: fixtureRound.total > 0 ? round3(1 - gameRound.total / fixtureRound.total) : 0,
  };
}

export function summarizeCampaignTimings(entries: readonly CampaignTimingsInput[]): CampaignTimingSummary {
  const byScenario = entries.map(entry => ({ scenario: entry.scenario, ...summarizeSeries(entry) }));
  const matrix = summarizeSeries({
    elapsedMs: entries.reduce((sum, entry) => sum + entry.elapsedMs, 0),
    roundDurationsMs: entries.flatMap(entry => entry.roundDurationsMs),
    gameRoundDurationsMs: entries.flatMap(entry => entry.gameRoundDurationsMs),
    majorAIDurationsMs: entries.flatMap(entry => entry.majorAIDurationsMs),
    worldDurationsMs: entries.flatMap(entry => entry.worldDurationsMs),
  });
  return { matrix, byScenario };
}

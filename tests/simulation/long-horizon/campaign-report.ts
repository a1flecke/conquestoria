/**
 * #1005 — build and write the campaign report artifacts.
 *
 * Two files per scenario, under the gitignored `.verification/` tree:
 *
 *  - `.verification/ai-long-horizon/<seed>.json` — DETERMINISTIC. Config,
 *    analysis report, and a decimated sample series. Sorted keys, trailing
 *    newline, and — enforced by `campaign-report.test.ts` — no wall-clock value,
 *    date, or filesystem path anywhere in it. Same seed ⇒ byte-identical file,
 *    so "did this change move the AI?" is answerable by diffing.
 *  - `.verification/ai-long-horizon/<seed>.timings.json` — machine-specific
 *    (`roundDurationsMs`, the #1934 per-round spans `gameRoundDurationsMs` /
 *    `majorAIDurationsMs` / `worldDurationsMs`, `elapsedMs`, node version, cpu
 *    count). NEVER asserted on; for local investigation and the #1934 baseline
 *    (`campaign-timings-summary.test.ts`) only.
 *
 * `buildDeterministicArtifact` is pure (no IO) so the determinism test can
 * compare two runs' artifact objects without going near the disk.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import type { GameState } from '@/core/types';
import type { CampaignRoundSample } from '../campaign-sample';
import type { AICampaignResult } from '../ai-playability-fixture';
import { scoreAIQuality, type AIQualityScorecard } from '../ai-quality-scorecard';
import { analyzeCampaign, type CampaignAnalysisConfig, type CampaignReport } from './campaign-analysis';

export interface LongHorizonScenario {
  seed: string;
  /**
   * #1107 -- when set, this is the literal RNG seed passed to map generation
   * instead of `seed`. `seed` stays the scenario's stable display/tracking
   * label (artifact filename); `mapSeed` lets that
   * label survive a seed swap done to fix a degenerate map-generation outlier
   * (see docs/superpowers/specs/2026-09-14-issue-1107-coastal-city-recovery-design.md).
   */
  mapSeed?: string;
  challenge: string;
  mapSize: string;
  humanCount: number;
  aiCount: number;
  turns: number;
  personalities: readonly string[];
  lateEra: boolean;
  stopOnGameOver: boolean;
  /** The AI plays the human seat too (`AICampaignOptions.aiPlaysHumanSeats`). */
  aiPlaysHumanSeats?: boolean;
}

export interface ScenarioRun {
  scenario: LongHorizonScenario;
  samples: readonly CampaignRoundSample[];
  termination: AICampaignResult['termination'];
  saveReloadRounds: readonly number[];
  timings: {
    roundDurationsMs: readonly number[];
    gameRoundDurationsMs: readonly number[];
    majorAIDurationsMs: readonly number[];
    worldDurationsMs: readonly number[];
    otherGameDurationsMs?: readonly number[];
    fixtureChecksDurationsMs?: readonly number[];
    observerDurationsMs?: readonly number[];
    saveReloadDurationsMs?: readonly number[];
    worldgenMs?: number;
    snapshotRestoreMs?: number;
    fixtureSetupMs?: number;
    postLoopChecksMs?: number;
    totalCampaignWallMs?: number;
    reportingMs?: number;
    queueWaitMs?: number;
    roundUnitCounts?: readonly number[];
    roundCityCounts?: readonly number[];
    roundRange?: { start: number; end: number };
    inGameInstrumentationActive?: boolean;
    elapsedMs: number;
  };
  /** #1934: journeys refused where they were refused the round before (`AISimulationMetrics.repeatedJourneyRefusals`). */
  repeatedJourneyRefusals: readonly string[];
  /** Final `GameState` — continuity tests only; never serialized into an artifact. */
  finalState: GameState;
}

interface DecimatedCivSample {
  civId: string;
  living: boolean;
  cities: number;
  population: number;
  units: number;
  completedTechs: number;
  civEra: number;
  gold: number;
  atWarWith: string[];
}

interface DecimatedSample {
  round: number;
  turn: number;
  era: number;
  gameOver: boolean;
  totalUnits: number;
  totalCities: number;
  civs: DecimatedCivSample[];
}

export interface DeterministicArtifact {
  scenario: LongHorizonScenario & { saveReloadRounds: number[] };
  termination: {
    reason: string;
    roundsCompleted: number;
    winner: string | null;
    gameOverReason: string | null;
    /** #1934: the first victory the campaign played past (`playOnAfterVictory`), or `null`. */
    playedOnAfterVictory: { round: number; winner: string | null; gameOverReason: string } | null;
  };
  report: CampaignReport;
  /** Successful purchases can be invisible in end-of-round balances. */
  rushSpending: Array<{ round: number; civId: string; gold: number }>;
  /** #1934: AI Quality Scorecard over every round (not just the decimated series). */
  scorecard: AIQualityScorecard;
  sampleSeries: DecimatedSample[];
}

/** Every 10th round plus the final round (deduplicated). */
export function decimateSamples(samples: readonly CampaignRoundSample[]): DecimatedSample[] {
  const chosen = new Map<number, CampaignRoundSample>();
  for (let i = 0; i < samples.length; i += 1) {
    if (i % 10 === 0 || i === samples.length - 1) chosen.set(i, samples[i]!);
  }
  return [...chosen.values()].map(sample => ({
    round: sample.round,
    turn: sample.turn,
    era: sample.era,
    gameOver: sample.gameOver,
    totalUnits: sample.totalUnits,
    totalCities: sample.totalCities,
    civs: sample.civs.map(civ => ({
      civId: civ.civId,
      living: civ.living,
      cities: civ.cities,
      population: civ.population,
      units: civ.units,
      completedTechs: civ.completedTechs,
      civEra: civ.civEra,
      gold: civ.gold,
      atWarWith: civ.atWarWith,
    })),
  }));
}

export function buildDeterministicArtifact(
  run: ScenarioRun,
  config?: CampaignAnalysisConfig,
): DeterministicArtifact {
  return {
    scenario: {
      ...run.scenario,
      personalities: [...run.scenario.personalities],
      saveReloadRounds: [...run.saveReloadRounds],
    },
    termination: {
      reason: run.termination.reason,
      roundsCompleted: run.termination.roundsCompleted,
      winner: run.termination.winner,
      gameOverReason: run.termination.gameOverReason,
      playedOnAfterVictory: run.termination.playedOnAfterVictory,
    },
    report: analyzeCampaign(run.samples, config),
    rushSpending: run.samples.flatMap(sample => sample.civs.flatMap(civ => civ.rushGoldSpent
      ? [{ round: sample.round, civId: civ.civId, gold: civ.rushGoldSpent }] : [])),
    scorecard: scoreAIQuality(run.samples),
    sampleSeries: decimateSamples(run.samples),
  };
}

/** Recursively sort object keys so the serialization is stable across runs. */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map(key => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

export function serializeDeterministicArtifact(artifact: DeterministicArtifact): string {
  return `${JSON.stringify(sortKeys(artifact), null, 2)}\n`;
}

export function writeCampaignArtifacts(
  verificationDir: string,
  run: ScenarioRun,
  config?: CampaignAnalysisConfig,
): { deterministicPath: string; timingsPath: string } {
  const dir = join(verificationDir, 'ai-long-horizon');
  mkdirSync(dir, { recursive: true });

  const reportStart = performance.now();
  const deterministicPath = join(dir, `${run.scenario.seed}.json`);
  writeFileSync(
    deterministicPath,
    serializeDeterministicArtifact(buildDeterministicArtifact(run, config)),
  );
  const writeArtifactMs = performance.now() - reportStart;
  const reportingMs = (run.timings.reportingMs ?? 0) + writeArtifactMs;

  const round1 = (ms: number): number => Math.round(ms * 10) / 10;
  const roundRange = run.timings.roundRange
    ?? (run.timings.roundDurationsMs.length > 0 ? { start: 1, end: run.timings.roundDurationsMs.length } : { start: 0, end: 0 });
  const load = loadavg();

  const timingsPath = join(dir, `${run.scenario.seed}.timings.json`);
  writeFileSync(
    timingsPath,
    `${JSON.stringify({
      seed: run.scenario.seed,
      ...(run.scenario.mapSeed ? { mapSeed: run.scenario.mapSeed } : {}),
      challenge: run.scenario.challenge,
      mapSize: run.scenario.mapSize,
      roundRange,
      node: process.version,
      cpuCount: cpus().length,
      loadAvg1m: Math.round(load[0]! * 100) / 100,
      loadAvg5m: Math.round(load[1]! * 100) / 100,
      inGameInstrumentationActive: run.timings.inGameInstrumentationActive ?? false,
      queueWaitMs: round1(run.timings.queueWaitMs ?? 0),
      worldgenMs: round1(run.timings.worldgenMs ?? 0),
      snapshotRestoreMs: round1(run.timings.snapshotRestoreMs ?? 0),
      fixtureSetupMs: round1(run.timings.fixtureSetupMs ?? 0),
      postLoopChecksMs: round1(run.timings.postLoopChecksMs ?? 0),
      reportingMs: round1(reportingMs),
      elapsedMs: Math.round(run.timings.elapsedMs),
      ...(run.timings.totalCampaignWallMs !== undefined
        ? { totalCampaignWallMs: round1(run.timings.totalCampaignWallMs) }
        : {}),
      roundDurationsMs: run.timings.roundDurationsMs.map(ms => Math.round(ms)),
      // #1934 / #2444: the spans inside each round, to 0.1 ms (early AI rounds take only a few milliseconds).
      gameRoundDurationsMs: run.timings.gameRoundDurationsMs.map(round1),
      majorAIDurationsMs: run.timings.majorAIDurationsMs.map(round1),
      worldDurationsMs: run.timings.worldDurationsMs.map(round1),
      ...(run.timings.otherGameDurationsMs
        ? { otherGameDurationsMs: run.timings.otherGameDurationsMs.map(round1) }
        : {}),
      ...(run.timings.fixtureChecksDurationsMs
        ? { fixtureChecksDurationsMs: run.timings.fixtureChecksDurationsMs.map(round1) }
        : {}),
      ...(run.timings.observerDurationsMs
        ? { observerDurationsMs: run.timings.observerDurationsMs.map(round1) }
        : {}),
      ...(run.timings.saveReloadDurationsMs
        ? { saveReloadDurationsMs: run.timings.saveReloadDurationsMs.map(round1) }
        : {}),
      ...(run.timings.roundUnitCounts ? { roundUnitCounts: [...run.timings.roundUnitCounts] } : {}),
      ...(run.timings.roundCityCounts ? { roundCityCounts: [...run.timings.roundCityCounts] } : {}),
    }, null, 2)}\n`,
  );

  return { deterministicPath, timingsPath };
}

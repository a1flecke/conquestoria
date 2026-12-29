/**
 * #2445: Early, middle and late campaign window replay harness.
 *
 * Captures independent boundary snapshots after rounds 45, 145 and 295 of one uninterrupted campaign
 * (`tests/simulation/ai-playability-fixture.ts` + `tests/simulation/long-horizon/campaign-scenarios.ts`),
 * then replays the 5-round windows (46-50, 146-150, 296-300) independently or in any order with full
 * invariant checks, deterministic state/trace/ordered-event digests, and #2444 disjoint phase timings.
 *
 * Partial-evidence rule: a window replay is a fast local diagnostic ONLY. It never satisfies a full
 * campaign gate and never proves that intervening rounds (1-45, 51-145, 151-295) behaved correctly.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { GameState } from '@/core/types';
import type { AIDecisionTrace } from '@/engine/ai/ai-decision-trace';
import type { ProcessNonHumanRoundOptions } from '@/engine/ai/ai-round-scheduler';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-schema-version';
import { isValidSimulationRngState } from '@/kernel/simulation-rng';
import { SIMULATION_EQUIVALENCE_EXCLUSIONS } from '../helpers/deterministic-state';
import { computeCorpusFingerprint, listCorpusFingerprintFiles } from '../helpers/state-corpus';
import {
  runAICampaign,
  type CampaignBoundaryCapture,
  type CampaignReplayContext,
  type OrderedCampaignEvent,
} from './ai-playability-fixture';
import {
  summarizeCampaignTimings,
  type CampaignTimingSummary,
  type CampaignTimingsInput,
  type ScenarioTimingSummary,
} from './campaign-timings';
import type { LongHorizonScenario } from './long-horizon/campaign-report';
import { scenarioBySeed, toCampaignOptions } from './long-horizon/campaign-scenarios';

export const CAMPAIGN_WINDOW_FORMAT_VERSION = 1;
export const CAMPAIGN_WINDOW_HARNESS_VERSION = 1;

/**
 * Active 300-round small-map sentinel in `LONG_HORIZON_SCENARIOS` (#2313, #2444).
 * Using the canonical scenario keeps window replays aligned with the post-#2313 matrix.
 */
export const DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED = 'lh-explorer-small';

export const DEFAULT_CAMPAIGN_WINDOW_CACHE_DIR = '.vite/campaign-windows';

export interface CampaignWindowSpec {
  readonly id: string;
  /** 1-based completed round count after which the boundary snapshot is captured (e.g. 45 => replay starts at round 46). */
  readonly afterRound: number;
  /** Number of rounds to replay in this window (e.g. 5 => rounds 46..50). */
  readonly rounds: number;
}

export const DEFAULT_CAMPAIGN_WINDOWS: readonly CampaignWindowSpec[] = [
  { id: 'early', afterRound: 45, rounds: 5 },
  { id: 'mid', afterRound: 145, rounds: 5 },
  { id: 'late', afterRound: 295, rounds: 5 },
] as const;

export type CampaignWindowReplayMode = 'reproduce-baseline' | 'compare-changed-code';

export type CampaignWindowReplayErrorCode =
  | 'MISSING_PACK'
  | 'CORRUPT_MANIFEST'
  | 'CORRUPT_PAYLOAD'
  | 'CHECKSUM_MISMATCH'
  | 'INCOMPATIBLE_SCHEMA'
  | 'INCOMPATIBLE_HARNESS'
  | 'INCOMPATIBLE_V8'
  | 'STALE_FINGERPRINT'
  | 'STALE_REVISION'
  | 'SCENARIO_MISMATCH'
  | 'MISSING_WINDOW'
  | 'PARITY_MISMATCH';

export class CampaignWindowReplayError extends Error {
  readonly code: CampaignWindowReplayErrorCode;

  constructor(code: CampaignWindowReplayErrorCode, message: string, options?: { cause?: unknown }) {
    super(`[${code}] ${message}`, options);
    this.name = 'CampaignWindowReplayError';
    this.code = code;
  }
}

export interface ExpectedWindowRoundDigest {
  /** 1-based campaign round number (e.g. 46..50). */
  readonly round: number;
  readonly turn: number;
  readonly unitCount: number;
  readonly cityCount: number;
  readonly stateDigest: string;
  readonly tracesDigest: string;
  readonly eventsDigest: string;
  readonly traceCount: number;
  readonly eventCount: number;
}

export interface CampaignWindowManifestEntry {
  readonly id: string;
  readonly afterRound: number;
  readonly rounds: number;
  readonly roundRange: { readonly start: number; readonly end: number };
  readonly boundaryTurn: number;
  readonly boundaryUnits: number;
  readonly boundaryCities: number;
  readonly rngStateVersion: number;
  readonly payloadFile: string;
  readonly payloadBytes: number;
  readonly payloadSha256: string;
  readonly expectedRounds: readonly ExpectedWindowRoundDigest[];
}

export interface CampaignWindowGenerationCost {
  readonly totalMs: number;
  readonly worldgenMs: number;
  readonly simulationMs: number;
  readonly snapshotWriteMs: number;
  readonly roundsSimulated: number;
}

export interface CampaignWindowPackManifest {
  readonly formatVersion: number;
  readonly harnessVersion: number;
  readonly saveSchemaVersion: number;
  readonly v8Version: string;
  readonly sourceRevision: string;
  readonly fingerprint: string;
  readonly scenario: LongHorizonScenario;
  readonly windows: readonly CampaignWindowManifestEntry[];
  readonly generation: CampaignWindowGenerationCost;
}

interface StoredWindowPayload {
  readonly formatVersion: number;
  readonly windowId: string;
  readonly afterRound: number;
  readonly state: GameState;
  readonly context: CampaignReplayContext;
}

export interface LoadedCampaignWindow {
  readonly entry: CampaignWindowManifestEntry;
  readonly state: GameState;
  readonly context: CampaignReplayContext;
  readonly restoreMs: number;
}

export interface LoadedCampaignWindowPack {
  readonly packDir: string;
  readonly manifest: CampaignWindowPackManifest;
  readonly windows: readonly LoadedCampaignWindow[];
  readonly staleBaseline: boolean;
  readonly warnings: readonly string[];
}

export interface WindowRoundParityMismatch {
  readonly round: number;
  readonly field: 'turn' | 'stateDigest' | 'tracesDigest' | 'eventsDigest' | 'roundCount';
  readonly expected: string | number;
  readonly actual: string | number;
}

export interface PartialReplayEvidence {
  readonly partialEvidence: true;
  readonly satisfiesFullCampaignGate: false;
  readonly interveningRoundsVerified: false;
  readonly mode: CampaignWindowReplayMode;
  readonly staleBaseline: boolean;
  readonly warnings: readonly string[];
  readonly disclaimer: string;
}

export interface WindowRoundDetails {
  readonly round: number;
  readonly state: GameState;
  readonly traces: readonly AIDecisionTrace[];
  readonly events: readonly OrderedCampaignEvent[];
}

export interface ReplayedCampaignWindowResult {
  readonly windowId: string;
  readonly afterRound: number;
  readonly roundRange: { readonly start: number; readonly end: number };
  readonly mode: CampaignWindowReplayMode;
  readonly restoreMs: number;
  readonly replayWallMs: number;
  readonly assertionMs: number;
  readonly rounds: readonly ExpectedWindowRoundDigest[];
  readonly parity: {
    readonly matched: boolean;
    readonly mismatches: readonly WindowRoundParityMismatch[];
  };
  readonly timings: ScenarioTimingSummary;
  readonly rawTimingsInput: CampaignTimingsInput;
  readonly finalState?: GameState;
  readonly roundDetails?: readonly WindowRoundDetails[];
  readonly evidence: PartialReplayEvidence;
}

export interface CampaignWindowReplayReport {
  readonly packDir: string;
  readonly scenario: LongHorizonScenario;
  readonly mode: CampaignWindowReplayMode;
  readonly cacheHit: boolean;
  /** Separated from replay time: 0 on a warm cache hit; full capture wall time on generation. */
  readonly generationMs: number;
  readonly manifestGenerationCost: CampaignWindowGenerationCost;
  readonly totalRestoreMs: number;
  readonly totalReplayWallMs: number;
  readonly totalAssertionMs: number;
  readonly windows: readonly ReplayedCampaignWindowResult[];
  readonly timingSummary: CampaignTimingSummary;
  readonly evidence: PartialReplayEvidence;
}

const HARNESS_FINGERPRINT_FILES = [
  'tests/simulation/ai-playability-fixture.ts',
  'tests/simulation/campaign-sample.ts',
  'tests/simulation/long-horizon/campaign-scenarios.ts',
  'tests/simulation/long-horizon/paired-scenarios.ts',
  'tests/simulation/campaign-window-replay.ts',
] as const;

const EXCLUSION_SET = new Set<string>(SIMULATION_EQUIVALENCE_EXCLUSIONS);
const PARTIAL_EVIDENCE_DISCLAIMER =
  'Partial window replay diagnostic only (#2445): cannot satisfy a full campaign gate or prove intervening rounds behaved correctly.';

const round1 = (value: number): number => Math.round(value * 10) / 10;

let cachedDefaultFingerprint: string | undefined;
let cachedSourceRevision: string | undefined;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function encodeCanonical(value: unknown, path: string, stripRootExclusions: boolean): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`campaign-window-replay: non-finite number at "${path || '(root)'}"`);
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (Array.isArray(value)) {
    const items = new Array<string>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const elem = value[i];
      items[i] = elem === undefined ? 'null' : encodeCanonical(elem, path ? `${path}.${i}` : String(i), false);
    }
    return `[${items.join(',')}]`;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (stripRootExclusions && EXCLUSION_SET.has(key)) continue;
      const prop = value[key];
      if (prop === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${encodeCanonical(prop, path ? `${path}.${key}` : key, false)}`);
    }
    return `{${parts.join(',')}}`;
  }
  const ctor = (value as object).constructor?.name ?? kind;
  throw new Error(`campaign-window-replay: non-serializable value (${ctor}) at "${path || '(root)'}"`);
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export function digestSimulationState(state: Readonly<GameState>): string {
  return sha256(encodeCanonical(state, '', true));
}

export function digestRoundTraces(traces: readonly AIDecisionTrace[]): string {
  return sha256(encodeCanonical(traces, '', false));
}

export function digestRoundEvents(events: readonly OrderedCampaignEvent[]): string {
  return sha256(encodeCanonical(events, '', false));
}

export function computeCampaignWindowFingerprint(
  options: {
    readonly readContent?: (file: string) => Buffer | string;
    readonly extraFiles?: readonly string[];
    readonly harnessVersion?: number;
    readonly saveSchemaVersion?: number;
  } = {},
): string {
  const useDefaultCache =
    !options.readContent
    && !options.extraFiles
    && options.harnessVersion === undefined
    && options.saveSchemaVersion === undefined;
  if (useDefaultCache && cachedDefaultFingerprint) return cachedDefaultFingerprint;

  const reader = options.readContent ?? ((file: string) => readFileSync(file));
  const files = [
    ...new Set([
      ...listCorpusFingerprintFiles(),
      ...HARNESS_FINGERPRINT_FILES,
      ...(options.extraFiles ?? []),
    ]),
  ].sort();
  const base = computeCorpusFingerprint(files, reader);
  const digest = sha256(
    `${base}|harness=${options.harnessVersion ?? CAMPAIGN_WINDOW_HARNESS_VERSION}|schema=${options.saveSchemaVersion ?? CURRENT_SAVE_SCHEMA_VERSION}`,
  );
  if (useDefaultCache) cachedDefaultFingerprint = digest;
  return digest;
}

export function readCurrentSourceRevision(): string {
  if (cachedSourceRevision) return cachedSourceRevision;
  try {
    cachedSourceRevision = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    cachedSourceRevision = 'unknown';
  }
  return cachedSourceRevision;
}

function validateWindowSpecs(
  windows: readonly CampaignWindowSpec[],
  scenario: LongHorizonScenario,
): readonly CampaignWindowSpec[] {
  if (windows.length === 0) {
    throw new Error('campaign-window-replay: at least one window specification is required');
  }
  const seen = new Set<string>();
  for (const win of windows) {
    if (!win.id || !/^[a-zA-Z0-9_-]+$/.test(win.id)) {
      throw new Error(`campaign-window-replay: invalid window id "${win.id}"`);
    }
    if (seen.has(win.id)) {
      throw new Error(`campaign-window-replay: duplicate window id "${win.id}"`);
    }
    seen.add(win.id);
    if (!Number.isInteger(win.afterRound) || win.afterRound < 1) {
      throw new Error(`campaign-window-replay: window "${win.id}" afterRound must be >= 1, got ${win.afterRound}`);
    }
    if (!Number.isInteger(win.rounds) || win.rounds < 1) {
      throw new Error(`campaign-window-replay: window "${win.id}" rounds must be >= 1, got ${win.rounds}`);
    }
    if (win.afterRound + win.rounds > scenario.turns) {
      throw new Error(
        `campaign-window-replay: window "${win.id}" (${win.afterRound + 1}..${win.afterRound + win.rounds}) exceeds scenario turns (${scenario.turns})`,
      );
    }
  }
  return windows;
}

function writeAtomic(targetPath: string, data: string | Buffer): void {
  const tempPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tempPath, data);
  renameSync(tempPath, targetPath);
}

function scenariosEqual(a: LongHorizonScenario, b: LongHorizonScenario): boolean {
  return a.seed === b.seed
    && (a.mapSeed ?? undefined) === (b.mapSeed ?? undefined)
    && a.challenge === b.challenge
    && a.mapSize === b.mapSize
    && a.humanCount === b.humanCount
    && a.aiCount === b.aiCount
    && a.turns === b.turns
    && a.lateEra === b.lateEra
    && a.stopOnGameOver === b.stopOnGameOver
    && (a.aiPlaysHumanSeats ?? false) === (b.aiPlaysHumanSeats ?? false)
    && a.personalities.length === b.personalities.length
    && a.personalities.every((value, idx) => value === b.personalities[idx]);
}

export function resolveCampaignWindowPackDir(
  scenarioSeed: string = DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED,
  cacheDir: string = DEFAULT_CAMPAIGN_WINDOW_CACHE_DIR,
): string {
  return resolve(cacheDir, scenarioSeed);
}

export interface CaptureCampaignWindowPackOptions {
  readonly scenario?: LongHorizonScenario;
  readonly windows?: readonly CampaignWindowSpec[];
  readonly cacheDir?: string;
  readonly packDir?: string;
  readonly sourceRevision?: string;
  readonly fingerprint?: string;
  readonly collectRoundDetails?: boolean;
}

export interface CaptureCampaignWindowPackResult {
  readonly packDir: string;
  readonly manifest: CampaignWindowPackManifest;
  readonly generationMs: number;
  readonly fullCampaignTimings: ScenarioTimingSummary;
  readonly roundDetailsByRound?: ReadonlyMap<number, WindowRoundDetails>;
}

export function captureCampaignWindowPack(
  options: CaptureCampaignWindowPackOptions = {},
): CaptureCampaignWindowPackResult {
  const captureStart = performance.now();
  const scenario = options.scenario ?? scenarioBySeed(DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED);
  const windows = validateWindowSpecs(options.windows ?? DEFAULT_CAMPAIGN_WINDOWS, scenario);
  const packDir = options.packDir ?? resolveCampaignWindowPackDir(scenario.seed, options.cacheDir);
  mkdirSync(packDir, { recursive: true });

  const maxRoundNeeded = Math.max(...windows.map(win => win.afterRound + win.rounds));
  const captureAfterRounds = [...new Set(windows.map(win => win.afterRound))].sort((a, b) => a - b);

  // Track which 1-based rounds belong to any requested window so non-window rounds pay zero digest cost.
  const watchedRounds = new Set<number>();
  for (const win of windows) {
    for (let r = win.afterRound + 1; r <= win.afterRound + win.rounds; r += 1) {
      watchedRounds.add(r);
    }
  }

  const boundariesByAfterRound = new Map<number, CampaignBoundaryCapture>();
  const tracesByRound = new Map<number, readonly AIDecisionTrace[]>();
  const eventsByRound = new Map<number, readonly OrderedCampaignEvent[]>();
  const digestsByRound = new Map<number, ExpectedWindowRoundDigest>();
  const detailsByRound = options.collectRoundDetails ? new Map<number, WindowRoundDetails>() : undefined;

  const result = runAICampaign(toCampaignOptions(scenario, {
    turns: maxRoundNeeded,
    captureAfterRounds,
    onRoundTraces: (zeroBasedRound, traces) => {
      const round = zeroBasedRound + 1;
      if (watchedRounds.has(round)) tracesByRound.set(round, structuredClone(traces));
    },
    onRoundEvents: (zeroBasedRound, events) => {
      const round = zeroBasedRound + 1;
      if (watchedRounds.has(round)) eventsByRound.set(round, events);
    },
    onRoundState: (zeroBasedRound, state) => {
      const round = zeroBasedRound + 1;
      if (!watchedRounds.has(round)) return;
      const traces = tracesByRound.get(round) ?? [];
      const events = eventsByRound.get(round) ?? [];
      digestsByRound.set(round, {
        round,
        turn: state.turn,
        unitCount: Object.keys(state.units).length,
        cityCount: Object.keys(state.cities).length,
        stateDigest: digestSimulationState(state),
        tracesDigest: digestRoundTraces(traces),
        eventsDigest: digestRoundEvents(events),
        traceCount: traces.length,
        eventCount: events.length,
      });
      if (detailsByRound) {
        detailsByRound.set(round, {
          round,
          state: structuredClone(state),
          traces,
          events,
        });
      }
      tracesByRound.delete(round);
      eventsByRound.delete(round);
    },
    onRoundBoundary: boundary => {
      boundariesByAfterRound.set(boundary.afterRound, boundary);
    },
  }));

  const snapshotWriteStart = performance.now();
  const windowEntries: CampaignWindowManifestEntry[] = [];
  for (const win of windows) {
    const boundary = boundariesByAfterRound.get(win.afterRound);
    if (!boundary) {
      throw new Error(
        `campaign-window-replay: campaign terminated at round ${result.termination.roundsCompleted} (${result.termination.reason}) before reaching window "${win.id}" boundary after round ${win.afterRound}`,
      );
    }
    if (!isValidSimulationRngState(boundary.state.rngState)) {
      throw new Error(`campaign-window-replay: boundary after round ${win.afterRound} has invalid rngState`);
    }
    const expectedRounds: ExpectedWindowRoundDigest[] = [];
    for (let r = win.afterRound + 1; r <= win.afterRound + win.rounds; r += 1) {
      const digest = digestsByRound.get(r);
      if (!digest) {
        throw new Error(
          `campaign-window-replay: campaign ended before window "${win.id}" completed round ${r}`,
        );
      }
      expectedRounds.push(digest);
    }

    const payloadFile = `${win.id}-after-${win.afterRound}.v8`;
    const payload: StoredWindowPayload = {
      formatVersion: CAMPAIGN_WINDOW_FORMAT_VERSION,
      windowId: win.id,
      afterRound: win.afterRound,
      state: boundary.state,
      context: boundary.context,
    };
    const encoded = serialize(payload);
    const payloadSha256 = sha256(encoded);
    writeAtomic(join(packDir, payloadFile), encoded);

    windowEntries.push({
      id: win.id,
      afterRound: win.afterRound,
      rounds: win.rounds,
      roundRange: { start: win.afterRound + 1, end: win.afterRound + win.rounds },
      boundaryTurn: boundary.state.turn,
      boundaryUnits: Object.keys(boundary.state.units).length,
      boundaryCities: Object.keys(boundary.state.cities).length,
      rngStateVersion: boundary.state.rngState.version,
      payloadFile,
      payloadBytes: encoded.byteLength,
      payloadSha256,
      expectedRounds,
    });
  }

  const snapshotWriteMs = round1(performance.now() - snapshotWriteStart);
  const totalMs = round1(performance.now() - captureStart);
  const manifest: CampaignWindowPackManifest = {
    formatVersion: CAMPAIGN_WINDOW_FORMAT_VERSION,
    harnessVersion: CAMPAIGN_WINDOW_HARNESS_VERSION,
    saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
    v8Version: process.versions.v8,
    sourceRevision: options.sourceRevision ?? readCurrentSourceRevision(),
    fingerprint: options.fingerprint ?? computeCampaignWindowFingerprint(),
    scenario: {
      ...scenario,
      personalities: [...scenario.personalities],
    },
    windows: windowEntries,
    generation: {
      totalMs,
      worldgenMs: round1(result.metrics.worldgenMs),
      simulationMs: round1(result.metrics.elapsedMs),
      snapshotWriteMs,
      roundsSimulated: result.metrics.turns,
    },
  };
  writeAtomic(join(packDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const fullSummary = summarizeCampaignTimings([{
    scenario: scenario.seed,
    mapSeed: scenario.mapSeed,
    challenge: scenario.challenge,
    mapSize: scenario.mapSize,
    roundRange: result.metrics.roundRange,
    elapsedMs: result.metrics.elapsedMs,
    worldgenMs: result.metrics.worldgenMs,
    snapshotRestoreMs: 0,
    fixtureSetupMs: result.metrics.fixtureSetupMs,
    postLoopChecksMs: result.metrics.postLoopChecksMs,
    reportingMs: snapshotWriteMs,
    inGameInstrumentationActive: result.metrics.inGameInstrumentationActive,
    roundDurationsMs: result.metrics.roundDurationsMs,
    gameRoundDurationsMs: result.metrics.gameRoundDurationsMs,
    majorAIDurationsMs: result.metrics.majorAIDurationsMs,
    worldDurationsMs: result.metrics.worldDurationsMs,
    otherGameDurationsMs: result.metrics.otherGameDurationsMs,
    fixtureChecksDurationsMs: result.metrics.fixtureChecksDurationsMs,
    observerDurationsMs: result.metrics.observerDurationsMs,
    saveReloadDurationsMs: result.metrics.saveReloadDurationsMs,
    roundUnitCounts: result.metrics.roundUnitCounts,
    roundCityCounts: result.metrics.roundCityCounts,
  }]);

  return {
    packDir,
    manifest,
    generationMs: totalMs,
    fullCampaignTimings: fullSummary.byScenario[0]!,
    roundDetailsByRound: detailsByRound,
  };
}

export interface LoadCampaignWindowPackOptions {
  readonly mode?: CampaignWindowReplayMode;
  readonly expectedScenario?: LongHorizonScenario;
  readonly windowIds?: readonly string[];
  readonly expectedFingerprint?: string;
  readonly expectedSourceRevision?: string;
  readonly expectedSaveSchemaVersion?: number;
  readonly expectedHarnessVersion?: number;
  readonly expectedV8Version?: string;
}

function parseManifest(raw: string, manifestPath: string): CampaignWindowPackManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CampaignWindowReplayError('CORRUPT_MANIFEST', `${manifestPath}: invalid JSON`, { cause: error });
  }
  if (!isPlainRecord(parsed)) {
    throw new CampaignWindowReplayError('CORRUPT_MANIFEST', `${manifestPath}: manifest root must be an object`);
  }
  const required = [
    'formatVersion',
    'harnessVersion',
    'saveSchemaVersion',
    'v8Version',
    'sourceRevision',
    'fingerprint',
    'scenario',
    'windows',
    'generation',
  ];
  for (const key of required) {
    if (!(key in parsed)) {
      throw new CampaignWindowReplayError('CORRUPT_MANIFEST', `${manifestPath}: missing required field "${key}"`);
    }
  }
  if (!Array.isArray(parsed.windows) || parsed.windows.length === 0) {
    throw new CampaignWindowReplayError('CORRUPT_MANIFEST', `${manifestPath}: windows must be a non-empty array`);
  }
  if (!isPlainRecord(parsed.scenario)) {
    throw new CampaignWindowReplayError('CORRUPT_MANIFEST', `${manifestPath}: scenario must be an object`);
  }
  return parsed as unknown as CampaignWindowPackManifest;
}

export function loadCampaignWindowPack(
  packDir: string,
  options: LoadCampaignWindowPackOptions = {},
): LoadedCampaignWindowPack {
  const mode = options.mode ?? 'reproduce-baseline';
  const manifestPath = join(packDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new CampaignWindowReplayError(
      'MISSING_PACK',
      `No campaign window snapshot pack at ${manifestPath}. Generate it explicitly before replaying.`,
    );
  }

  const manifest = parseManifest(readFileSync(manifestPath, 'utf8'), manifestPath);
  if (manifest.formatVersion !== CAMPAIGN_WINDOW_FORMAT_VERSION) {
    throw new CampaignWindowReplayError(
      'INCOMPATIBLE_HARNESS',
      `Snapshot formatVersion ${manifest.formatVersion} != expected ${CAMPAIGN_WINDOW_FORMAT_VERSION}. Regenerate the campaign window pack.`,
    );
  }

  const expectedHarness = options.expectedHarnessVersion ?? CAMPAIGN_WINDOW_HARNESS_VERSION;
  if (manifest.harnessVersion !== expectedHarness) {
    throw new CampaignWindowReplayError(
      'INCOMPATIBLE_HARNESS',
      `Snapshot harnessVersion ${manifest.harnessVersion} != current ${expectedHarness}. Regenerate the campaign window pack.`,
    );
  }

  const expectedSchema = options.expectedSaveSchemaVersion ?? CURRENT_SAVE_SCHEMA_VERSION;
  if (manifest.saveSchemaVersion !== expectedSchema) {
    throw new CampaignWindowReplayError(
      'INCOMPATIBLE_SCHEMA',
      `Snapshot saveSchemaVersion ${manifest.saveSchemaVersion} != current ${expectedSchema}. Regenerate the campaign window pack.`,
    );
  }

  const expectedV8 = options.expectedV8Version ?? process.versions.v8;
  if (manifest.v8Version !== expectedV8) {
    throw new CampaignWindowReplayError(
      'INCOMPATIBLE_V8',
      `Snapshot v8Version "${manifest.v8Version}" != runtime "${expectedV8}". Regenerate the campaign window pack on this Node version.`,
    );
  }

  if (options.expectedScenario && !scenariosEqual(manifest.scenario, options.expectedScenario)) {
    throw new CampaignWindowReplayError(
      'SCENARIO_MISMATCH',
      `Snapshot scenario (${manifest.scenario.seed}, ${manifest.scenario.challenge}/${manifest.scenario.mapSize}) does not match requested scenario (${options.expectedScenario.seed}, ${options.expectedScenario.challenge}/${options.expectedScenario.mapSize}).`,
    );
  }

  const expectedFingerprint = options.expectedFingerprint ?? computeCampaignWindowFingerprint();
  const expectedRevision = options.expectedSourceRevision ?? readCurrentSourceRevision();
  const fingerprintDiffers = manifest.fingerprint !== expectedFingerprint;
  const revisionDiffers = manifest.sourceRevision !== expectedRevision;
  const warnings: string[] = [];

  if (mode === 'reproduce-baseline') {
    if (revisionDiffers) {
      throw new CampaignWindowReplayError(
        'STALE_REVISION',
        `Snapshot sourceRevision "${manifest.sourceRevision}" != current "${expectedRevision}". Regenerate the pack to reproduce this revision, or switch to mode="compare-changed-code" to compare changed code against a frozen baseline.`,
      );
    }
    if (fingerprintDiffers) {
      throw new CampaignWindowReplayError(
        'STALE_FINGERPRINT',
        `Snapshot fingerprint "${manifest.fingerprint.slice(0, 12)}" != current "${expectedFingerprint.slice(0, 12)}". Source or harness files changed since capture; regenerate to reproduce the campaign or use mode="compare-changed-code".`,
      );
    }
  } else {
    if (revisionDiffers || fingerprintDiffers) {
      warnings.push(
        'Replaying frozen boundary states against modified code/revision: changes to map setup, economy/tech pacing, or earlier-round decisions require regenerating a fresh full campaign.',
      );
    }
  }

  const entriesById = new Map(manifest.windows.map(entry => [entry.id, entry]));
  const requestedIds = options.windowIds ?? manifest.windows.map(entry => entry.id);
  const loadedWindows: LoadedCampaignWindow[] = [];

  for (const id of requestedIds) {
    const entry = entriesById.get(id);
    if (!entry) {
      throw new CampaignWindowReplayError(
        'MISSING_WINDOW',
        `Requested window "${id}" is not present in ${manifestPath} (available: ${manifest.windows.map(w => w.id).join(', ')}).`,
      );
    }
    const restoreStart = performance.now();
    const payloadPath = join(packDir, entry.payloadFile);
    if (!existsSync(payloadPath)) {
      throw new CampaignWindowReplayError('CORRUPT_PAYLOAD', `Missing window payload file ${payloadPath}`);
    }
    const rawBytes = readFileSync(payloadPath);
    const actualSha = sha256(rawBytes);
    if (actualSha !== entry.payloadSha256) {
      throw new CampaignWindowReplayError(
        'CHECKSUM_MISMATCH',
        `Window "${id}" payload checksum mismatch (${actualSha.slice(0, 12)} != ${entry.payloadSha256.slice(0, 12)}).`,
      );
    }
    let decoded: unknown;
    try {
      decoded = deserialize(rawBytes);
    } catch (error) {
      throw new CampaignWindowReplayError(
        'CORRUPT_PAYLOAD',
        `Window "${id}" payload failed v8 deserialization`,
        { cause: error },
      );
    }
    if (
      !isPlainRecord(decoded)
      || decoded.formatVersion !== CAMPAIGN_WINDOW_FORMAT_VERSION
      || decoded.windowId !== entry.id
      || decoded.afterRound !== entry.afterRound
      || !isPlainRecord(decoded.state)
      || !isPlainRecord(decoded.context)
    ) {
      throw new CampaignWindowReplayError(
        'CORRUPT_PAYLOAD',
        `Window "${id}" payload structure does not match manifest metadata`,
      );
    }
    const state = decoded.state as unknown as GameState;
    if (!isValidSimulationRngState(state.rngState)) {
      throw new CampaignWindowReplayError(
        'CORRUPT_PAYLOAD',
        `Window "${id}" boundary state lacks a valid versioned rngState`,
      );
    }
    if (state.turn !== entry.boundaryTurn) {
      throw new CampaignWindowReplayError(
        'CORRUPT_PAYLOAD',
        `Window "${id}" boundary turn ${state.turn} != manifest boundaryTurn ${entry.boundaryTurn}`,
      );
    }
    const restoreMs = round1(performance.now() - restoreStart);
    loadedWindows.push({
      entry,
      state,
      context: decoded.context as unknown as CampaignReplayContext,
      restoreMs,
    });
  }

  return {
    packDir,
    manifest,
    windows: loadedWindows,
    staleBaseline: fingerprintDiffers || revisionDiffers,
    warnings,
  };
}

export interface ReplayCampaignWindowOptions {
  readonly scenario: LongHorizonScenario;
  readonly mode: CampaignWindowReplayMode;
  readonly staleBaseline: boolean;
  readonly warnings: readonly string[];
  readonly strictParity?: boolean;
  readonly majorRoundOptions?: ProcessNonHumanRoundOptions;
  readonly collectRoundDetails?: boolean;
}

export function replayCampaignWindow(
  loaded: LoadedCampaignWindow,
  options: ReplayCampaignWindowOptions,
): ReplayedCampaignWindowResult {
  const replayStart = performance.now();
  const tracesByRound = new Map<number, readonly AIDecisionTrace[]>();
  const eventsByRound = new Map<number, readonly OrderedCampaignEvent[]>();
  const actualRounds: ExpectedWindowRoundDigest[] = [];
  const roundDetails: WindowRoundDetails[] | undefined = options.collectRoundDetails ? [] : undefined;

  // Deep-clone before passing in so caller can safely replay the same LoadedCampaignWindow multiple times.
  const result = runAICampaign(toCampaignOptions(options.scenario, {
    turns: loaded.entry.rounds,
    initialState: structuredClone(loaded.state),
    startRound: loaded.entry.afterRound,
    initialContext: structuredClone(loaded.context),
    snapshotRestoreMs: loaded.restoreMs,
    majorRoundOptions: options.majorRoundOptions,
    onRoundTraces: (zeroBasedRound, traces) => {
      tracesByRound.set(zeroBasedRound + 1, structuredClone(traces));
    },
    onRoundEvents: (zeroBasedRound, events) => {
      eventsByRound.set(zeroBasedRound + 1, events);
    },
    onRoundState: (zeroBasedRound, state) => {
      const round = zeroBasedRound + 1;
      const traces = tracesByRound.get(round) ?? [];
      const events = eventsByRound.get(round) ?? [];
      actualRounds.push({
        round,
        turn: state.turn,
        unitCount: Object.keys(state.units).length,
        cityCount: Object.keys(state.cities).length,
        stateDigest: digestSimulationState(state),
        tracesDigest: digestRoundTraces(traces),
        eventsDigest: digestRoundEvents(events),
        traceCount: traces.length,
        eventCount: events.length,
      });
      if (roundDetails) {
        roundDetails.push({
          round,
          state: structuredClone(state),
          traces,
          events,
        });
      }
      tracesByRound.delete(round);
      eventsByRound.delete(round);
    },
  }));
  const replayWallMs = round1(performance.now() - replayStart);

  const assertStart = performance.now();
  const mismatches: WindowRoundParityMismatch[] = [];
  const expected = loaded.entry.expectedRounds;
  if (actualRounds.length !== expected.length) {
    mismatches.push({
      round: loaded.entry.roundRange.start,
      field: 'roundCount',
      expected: expected.length,
      actual: actualRounds.length,
    });
  }
  const count = Math.min(actualRounds.length, expected.length);
  for (let i = 0; i < count; i += 1) {
    const exp = expected[i]!;
    const act = actualRounds[i]!;
    if (act.turn !== exp.turn) {
      mismatches.push({ round: exp.round, field: 'turn', expected: exp.turn, actual: act.turn });
    }
    if (act.stateDigest !== exp.stateDigest) {
      mismatches.push({ round: exp.round, field: 'stateDigest', expected: exp.stateDigest, actual: act.stateDigest });
    }
    if (act.tracesDigest !== exp.tracesDigest) {
      mismatches.push({ round: exp.round, field: 'tracesDigest', expected: exp.tracesDigest, actual: act.tracesDigest });
    }
    if (act.eventsDigest !== exp.eventsDigest) {
      mismatches.push({ round: exp.round, field: 'eventsDigest', expected: exp.eventsDigest, actual: act.eventsDigest });
    }
  }
  const assertionMs = round1(performance.now() - assertStart);

  const strictParity = options.strictParity ?? (options.mode === 'reproduce-baseline');
  if (strictParity && mismatches.length > 0) {
    const first = mismatches[0]!;
    throw new CampaignWindowReplayError(
      'PARITY_MISMATCH',
      `Window "${loaded.entry.id}" diverged at round ${first.round} (${first.field}: expected ${first.expected}, got ${first.actual}; ${mismatches.length} mismatch(es) total).`,
    );
  }

  const rawTimingsInput: CampaignTimingsInput = {
    scenario: `${options.scenario.seed}:${loaded.entry.id}`,
    mapSeed: options.scenario.mapSeed,
    challenge: options.scenario.challenge,
    mapSize: options.scenario.mapSize,
    roundRange: result.metrics.roundRange,
    elapsedMs: result.metrics.elapsedMs,
    worldgenMs: result.metrics.worldgenMs,
    snapshotRestoreMs: loaded.restoreMs,
    fixtureSetupMs: result.metrics.fixtureSetupMs,
    postLoopChecksMs: result.metrics.postLoopChecksMs,
    reportingMs: assertionMs,
    inGameInstrumentationActive: result.metrics.inGameInstrumentationActive,
    roundDurationsMs: result.metrics.roundDurationsMs,
    gameRoundDurationsMs: result.metrics.gameRoundDurationsMs,
    majorAIDurationsMs: result.metrics.majorAIDurationsMs,
    worldDurationsMs: result.metrics.worldDurationsMs,
    otherGameDurationsMs: result.metrics.otherGameDurationsMs,
    fixtureChecksDurationsMs: result.metrics.fixtureChecksDurationsMs,
    observerDurationsMs: result.metrics.observerDurationsMs,
    saveReloadDurationsMs: result.metrics.saveReloadDurationsMs,
    roundUnitCounts: result.metrics.roundUnitCounts,
    roundCityCounts: result.metrics.roundCityCounts,
  };
  const timings = summarizeCampaignTimings([rawTimingsInput]).byScenario[0]!;

  return {
    windowId: loaded.entry.id,
    afterRound: loaded.entry.afterRound,
    roundRange: loaded.entry.roundRange,
    mode: options.mode,
    restoreMs: loaded.restoreMs,
    replayWallMs,
    assertionMs,
    rounds: actualRounds,
    parity: {
      matched: mismatches.length === 0,
      mismatches,
    },
    timings,
    rawTimingsInput,
    finalState: options.collectRoundDetails ? result.finalState : undefined,
    roundDetails,
    evidence: {
      partialEvidence: true,
      satisfiesFullCampaignGate: false,
      interveningRoundsVerified: false,
      mode: options.mode,
      staleBaseline: options.staleBaseline,
      warnings: [...options.warnings],
      disclaimer: PARTIAL_EVIDENCE_DISCLAIMER,
    },
  };
}

export interface ReplayCampaignWindowPackOptions extends LoadCampaignWindowPackOptions {
  readonly scenario?: LongHorizonScenario;
  readonly windows?: readonly CampaignWindowSpec[];
  readonly cacheDir?: string;
  readonly packDir?: string;
  readonly generateIfMissing?: boolean;
  readonly forceCapture?: boolean;
  readonly strictParity?: boolean;
  readonly majorRoundOptions?: ProcessNonHumanRoundOptions;
  readonly collectRoundDetails?: boolean;
}

export function replayCampaignWindowPack(
  options: ReplayCampaignWindowPackOptions = {},
): CampaignWindowReplayReport {
  const scenario = options.scenario ?? scenarioBySeed(DEFAULT_CAMPAIGN_WINDOW_SCENARIO_SEED);
  const mode = options.mode ?? 'reproduce-baseline';
  const packDir = options.packDir ?? resolveCampaignWindowPackDir(scenario.seed, options.cacheDir);
  const manifestPath = join(packDir, 'manifest.json');

  let cacheHit = true;
  let generationMs = 0;
  if (options.forceCapture || (!existsSync(manifestPath) && options.generateIfMissing)) {
    cacheHit = false;
    const captured = captureCampaignWindowPack({
      scenario,
      windows: options.windows,
      packDir,
      sourceRevision: options.expectedSourceRevision,
      fingerprint: options.expectedFingerprint,
    });
    generationMs = captured.generationMs;
  }

  const loaded = loadCampaignWindowPack(packDir, {
    mode,
    expectedScenario: options.expectedScenario ?? scenario,
    windowIds: options.windowIds,
    expectedFingerprint: options.expectedFingerprint,
    expectedSourceRevision: options.expectedSourceRevision,
    expectedSaveSchemaVersion: options.expectedSaveSchemaVersion,
    expectedHarnessVersion: options.expectedHarnessVersion,
    expectedV8Version: options.expectedV8Version,
  });

  const replayed = loaded.windows.map(win => replayCampaignWindow(win, {
    scenario: loaded.manifest.scenario,
    mode,
    staleBaseline: loaded.staleBaseline,
    warnings: loaded.warnings,
    strictParity: options.strictParity,
    majorRoundOptions: options.majorRoundOptions,
    collectRoundDetails: options.collectRoundDetails,
  }));

  const timingSummary = summarizeCampaignTimings(replayed.map(win => win.rawTimingsInput));
  const totalRestoreMs = round1(replayed.reduce((sum, win) => sum + win.restoreMs, 0));
  const totalReplayWallMs = round1(replayed.reduce((sum, win) => sum + win.replayWallMs, 0));
  const totalAssertionMs = round1(replayed.reduce((sum, win) => sum + win.assertionMs, 0));

  return {
    packDir,
    scenario: loaded.manifest.scenario,
    mode,
    cacheHit,
    generationMs,
    manifestGenerationCost: loaded.manifest.generation,
    totalRestoreMs,
    totalReplayWallMs,
    totalAssertionMs,
    windows: replayed,
    timingSummary,
    evidence: {
      partialEvidence: true,
      satisfiesFullCampaignGate: false,
      interveningRoundsVerified: false,
      mode,
      staleBaseline: loaded.staleBaseline,
      warnings: [...loaded.warnings],
      disclaimer: PARTIAL_EVIDENCE_DISCLAIMER,
    },
  };
}

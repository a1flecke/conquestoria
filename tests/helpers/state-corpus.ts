import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { EventBus, published } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { runFuzzSession } from './state-machine-fuzzer';
import { DEEP_SWEEPS } from './deep-sweeps';

export const corpusCases = [
  { seed: 'corpus-rome', hotSeat: false, mapScript: 'procedural', enabled: true },
  { seed: 'corpus-nile', hotSeat: true, mapScript: 'old-world', enabled: true },
  { seed: 'corpus-tiber', hotSeat: false, mapScript: 'old-world', enabled: false },
  { seed: 'corpus-delta', hotSeat: true, mapScript: 'procedural', enabled: false },
] as const;

type Scenario = typeof corpusCases[number];

/**
 * The rounds swept, and at which of them the seeded airfield and airborne openings are tried. CI sweeps the same four
 * worlds at round 40 only (#2305, #2313); `DEEP_SWEEPS` also sweeps the opening and goes on to round 160.
 */
export const corpusPlan: Readonly<{ rounds: readonly number[]; airfield: readonly number[]; airborne: readonly number[] }> =
  DEEP_SWEEPS
    ? { rounds: [1, 25, 80, 160], airfield: [25, 80, 160], airborne: [80, 160] }
    : { rounds: [40], airfield: [40], airborne: [40] };

function initialState({ seed, hotSeat, mapScript, enabled }: Scenario) {
  const toggle: 'on' | 'off' = enabled ? 'on' : 'off';
  const setup = {
    mapSize: 'small' as const, mapScript,
    settingsOverrides: { superweapons: toggle, cityStateGraduation: toggle },
  };
  const game = hotSeat ? createHotSeatGame({
    ...setup, playerCount: 3,
    players: [
      { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
      { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
      { slotId: 'player-3', name: 'Carol', civType: 'greece', isHuman: false },
    ],
  }, seed) : createNewGame({ ...setup, seed, gameTitle: seed, civType: 'rome', opponentCount: 2 });
  return runFuzzSession(game, seed, { steps: 4 }).finalState;
}

const CORPUS_FINGERPRINT_GLOBS = [
  'src/core/**/*.{ts,json}',
  'src/engine/**/*.{ts,json}',
  'src/domain/**/*.{ts,json}',
  'src/systems/**/*.{ts,json}',
  'src/engine/ai/**/*.{ts,json}',
  'src/adapters/storage/**/*.{ts,json}',
  'src/adapters/devtools/**/*.{ts,json}',
  'tests/helpers/state-corpus.ts',
  'tests/helpers/state-machine-fuzzer.ts',
  'tests/helpers/fixture-value.ts',
  'tests/helpers/game-state-invariants.ts',
  'tests/helpers/deterministic-state.ts',
  'yarn.lock',
] as const;

export function listCorpusFingerprintFiles(globs: readonly string[] = CORPUS_FINGERPRINT_GLOBS): string[] {
  return [...new Set(globSync([...globs]))].sort();
}

export function computeCorpusFingerprint(
  files: readonly string[] = listCorpusFingerprintFiles(),
  readContent: (file: string) => Buffer | string = file => readFileSync(file),
): string {
  const hash = createHash('sha256').update(process.versions.v8);
  for (const file of files) {
    hash.update(file).update(readContent(file));
  }
  return hash.digest('hex');
}

function fingerprint(): string {
  return computeCorpusFingerprint();
}

/** One completed round of the corpus campaign: improvements, every non-human major, then the world turn. */
export function runCorpusRound(state: GameState): GameState {
  const result = runCompletedRound(state, new EventBus(), {
    improvements: (current, bus) => published(bus, processImprovementTurns(current)),
    majors: (current, bus) => processNonHumanMajorRound(current, bus).state,
    world: (current, bus) => processTurn(current, bus),
  });
  if (!result.ok) throw result.error;
  return result.state;
}

let version: string | undefined;

// Keep undefined keys intact. JSON belongs at the load boundary being tested.
// `yarn test:profile:default` (CI_SHARD_PROFILE=1) never loads a saved round: CI has none, so a profile that did would
// record campaign times CI never sees.
export function* corpusSnapshots(scenario: Scenario, cacheRoot = '.vite/corpus', rounds = corpusPlan.rounds) {
  const dir = cacheRoot + '/' + (version ??= fingerprint());
  mkdirSync(dir, { recursive: true });
  const reuseSaved = process.env.CI_SHARD_PROFILE !== '1';
  let state: GameState | undefined;
  let previous = 0;
  for (const round of rounds) {
    const path = dir + '/' + scenario.seed + '-' + round;
    if (reuseSaved && existsSync(path)) {
      state = deserialize(readFileSync(path)) as GameState;
    } else {
      state ??= initialState(scenario);
      for (let step = previous; step < round; step++) state = runCorpusRound(state);
      const temp = path + '.' + process.pid;
      writeFileSync(temp, serialize(state));
      renameSync(temp, path);
    }
    previous = round;
    yield { round, state: structuredClone(state) };
  }
}

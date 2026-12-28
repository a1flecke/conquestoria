/**
 * #1934, #2313: the full arena's games. The current AI plays the frozen AI for 150 rounds on medium maps, two civs a side.
 * Every seed is played twice with the seats swapped, and each such pair has its own file under `full/`, so that they run
 * side by side. `arena.test.ts` merges the results into one report. `ARENA_ROUNDS=<n>` shortens every game for a quick
 * look; the checked-in matrix is the measure. `ARENA_MODE=epoch` (#2254) plays 25-round Era 1, 5 and 9 probes instead.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { fixtureValue } from '../../helpers/fixture-value';
import { simTimeout } from '../../helpers/sim-timeout';
import { runArenaGame, type ArenaGameConfig, type ArenaGameResult } from '../arena-match';
import { CURRENT_AI, loadBaselineAI } from './frozen-ai';

const EPOCH_MODE = process.env.ARENA_MODE === 'epoch';
export const ARENA_ROUNDS = Number(process.env.ARENA_ROUNDS ?? (EPOCH_MODE ? 25 : 150));
/** Results of the pairs, read back by the report. */
export const FULL_ARENA_DIR = resolve(process.cwd(), '.verification/arena/full');

function seedEraTechs(targetEra: number): ((state: GameState) => GameState) | undefined {
  if (targetEra <= 1) return undefined;
  const prerequisiteTechIds = Object.values(TECH_TREE)
    .filter(tech => tech.era < targetEra)
    .map(tech => tech.id);
  return state => {
    const civilizations = Object.fromEntries(
      Object.entries(state.civilizations).map(([civId, civ]) => [
        civId,
        {
          ...civ,
          gold: civ.gold + (targetEra - 1) * 150,
          techState: {
            ...civ.techState,
            completed: [...new Set([...civ.techState.completed, ...prerequisiteTechIds])],
          },
        },
      ]),
    );
    return { ...state, civilizations };
  };
}

const BOARD = {
  mapSize: 'medium' as const,
  civCount: 4,
  rounds: ARENA_ROUNDS,
  personalities: ['aggressive', 'expansionist', 'trader'] as ArenaGameConfig['personalities'],
};

export const ARENA_MATRIX: readonly ArenaGameConfig[] = EPOCH_MODE
  ? (['standard', 'veteran'] as const).flatMap(challenge => ([1, 5, 9] as const).map(era => (
    { ...BOARD, seed: `epoch-era${era}-${challenge}`, challenge, prepareState: seedEraTechs(era) })))
  : (['explorer', 'standard', 'veteran'] as const).flatMap(challenge => ['a', 'b', 'c', 'd'].map(seed => (
    { ...BOARD, seed: `arena-${seed}-${challenge}`, challenge })));

export interface ArenaPairResult {
  baseline: { ref: string; sha: string };
  games: ArenaGameResult[];
}

export function arenaPairFile(seed: string): string {
  return resolve(FULL_ARENA_DIR, `${seed}.json`);
}

// Measured (2026-12-28, Apple M4 beside other jobs): 93 s a game. 5.8 minutes were measured on a four-core host with an
// ai-long run beside it (2026-12-05), so 6 minutes is a generous solo worst case.
const GAME_TIMEOUT_MS = simTimeout(6 * 60_000);

/** One seed's two games. `ARENA_MODE=epoch` has fewer seeds than there are files, so some files have nothing to play. */
export function describeArenaPair(index: number): void {
  const config = ARENA_MATRIX[index];
  describe(`AI arena, seed ${index + 1}: current vs frozen (#1934)`, () => {
    if (!config) {
      it('has no seed to play in this mode', () => expect(index).toBeGreaterThanOrEqual(ARENA_MATRIX.length));
      return;
    }
    const games: ArenaGameResult[] = [];
    let frozen: Awaited<ReturnType<typeof loadBaselineAI>> | undefined;
    // Importing a whole frozen src/ tree took 6.8 s at load average 63 (#608).
    beforeAll(async () => { frozen = await loadBaselineAI(); }, simTimeout(7_000));
    afterAll(() => {
      if (!frozen || games.length !== 2) return;
      mkdirSync(FULL_ARENA_DIR, { recursive: true });
      writeFileSync(arenaPairFile(config.seed), JSON.stringify({ baseline: frozen.baseline, games } satisfies ArenaPairResult));
    });

    for (const swapped of [false, true]) {
      it(`${config.seed}${swapped ? ' (seats swapped)' : ''}`, () => {
        const game = runArenaGame(config, { current: CURRENT_AI, baseline: fixtureValue(frozen).ai }, swapped);
        expect(game.sides.current.civIds).toHaveLength(config.civCount / 2);
        expect(game.sides.baseline.civIds).toHaveLength(config.civCount / 2);
        games.push(game);
      }, GAME_TIMEOUT_MS);
    }
  });
}

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { treeDigest } from '../../helpers/tree-digest';
import { summarizeArena, type ArenaGameResult } from '../arena-match';
import { wilsonInterval } from '../arena-statistics';
import { BASELINE_DIR } from './frozen-ai';
import { ARENA_MATRIX, ARENA_ROUNDS, arenaPairFile, type ArenaPairResult } from './full-arena';

/**
 * #1934, #2313: the full arena's report. Explicit-run only: `scripts/run-ai-arena.sh` plays the games
 * (`full/pair-*.test.ts`), then runs this.
 *
 *   ./scripts/prepare-arena-baseline.sh <ref>   # freeze the opponent, e.g. the Phase 0 baseline commit
 *   ./scripts/run-with-mise.sh yarn test:arena
 *
 * Writes `.verification/arena/report.json`: every game (both seat orders per seed), each side's cities, population,
 * techs, captures and scorecard, and the summary whose `currentWinRate` is #1934's win-rate measure. Deterministic for a
 * given pair of trees: games are in matrix order, and there is no wall-clock, date or path in the report.
 */

function readPairs(): ArenaPairResult[] {
  return ARENA_MATRIX.map(({ seed }) => {
    const file = arenaPairFile(seed);
    if (!existsSync(file)) throw new Error(`arena: no result of ${seed}; run \`yarn test:arena\``);
    return JSON.parse(readFileSync(file, 'utf8')) as ArenaPairResult;
  });
}

function winRate(games: readonly ArenaGameResult[]): string {
  const { current, draws } = {
    current: games.filter(game => game.winner === 'current').length,
    draws: games.filter(game => game.winner === 'draw').length,
  };
  const { low, high } = wilsonInterval(current + draws / 2, games.length);
  const percent = (value: number): string => `${Math.round(value * 1000) / 10}%`;
  return `${current} won, ${draws} drawn of ${games.length}: ${percent((current + draws / 2) / games.length)} `
    + `(95% interval ${percent(low)} to ${percent(high)})`;
}

describe('AI arena report (#1934)', () => {
  it('has a file for every seed', () => {
    const files = readdirSync(resolve(import.meta.dirname, 'full')).filter(name => name.startsWith('pair-'));
    expect(files.length).toBeGreaterThanOrEqual(ARENA_MATRIX.length);
  });

  it('merges every pair into one report', () => {
    const pairs = readPairs();
    const { baseline } = pairs[0]!;
    for (const pair of pairs) expect(pair.baseline, 'the pairs met different frozen AIs').toEqual(baseline);
    const games = pairs.flatMap(pair => pair.games);
    expect(games).toHaveLength(ARENA_MATRIX.length * 2);
    const report = { baseline, rounds: ARENA_ROUNDS, summary: summarizeArena(games), games };
    writeFileSync(resolve(process.cwd(), '.verification/arena/report.json'), `${JSON.stringify(report, null, 2)}\n`);
    console.log([
      `AI arena against ${baseline.ref}, ${ARENA_ROUNDS} rounds`,
      `all games: ${winRate(games)}`,
      ...[...new Set(ARENA_MATRIX.map(({ challenge }) => challenge))]
        .map(challenge => `${challenge}: ${winRate(games.filter(game => game.challenge === challenge))}`),
      `standard and veteran: ${winRate(games.filter(game => game.challenge !== 'explorer'))}`,
    ].join('\n'));
  });

  // The harness's own control: two copies of one tree are one AI, so swapping seats must swap the results exactly.
  // Run the arena once with `prepare-arena-baseline.sh HEAD` on a clean tree to exercise it.
  it('a frozen copy of this same tree mirrors itself in every seat-swapped pair', ({ skip }) => {
    if (treeDigest(resolve(BASELINE_DIR, 'src')) !== treeDigest(resolve(process.cwd(), 'src'))) {
      skip('the frozen AI is a different tree');
    }
    for (const { games } of readPairs()) {
      const [game, mirror] = games as [ArenaGameResult, ArenaGameResult];
      expect(mirror.roundsCompleted, game.seed).toBe(game.roundsCompleted);
      expect({ ...mirror.sides.current, civIds: [] }, game.seed).toEqual({ ...game.sides.baseline, civIds: [] });
      expect({ ...mirror.sides.baseline, civIds: [] }, game.seed).toEqual({ ...game.sides.current, civIds: [] });
    }
  });
});

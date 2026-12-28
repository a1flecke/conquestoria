/**
 * #2306: the Micro-Arena report. `yarn test:ai-micro-arena` plays the games (`micro/*.test.ts`) and then runs this,
 * which reads their results, prints the win rate with its 95% interval, the per-archetype sign tests, Scorecard v2 and
 * the Explorer gentleness pair, and saves it all to `.verification/arena/micro-arena-report.json`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COMPETENCE_CATEGORY_IDS,
  NPC_HEALTH_IDS,
  SCORECARD_CATEGORY_IDS,
  poolRates,
  type RateScore,
} from '../ai-quality-scorecard';
import type { ArenaSide } from '../arena-match';
import { holmAdjust, signTestPValue, wilsonInterval } from '../arena-statistics';
import { GENTLENESS_FILE, MICRO_DIR, MICRO_GAMES, type GentlenessPair, type MicroGame } from './micro-arena';
import { ARENA_SNAPSHOTS } from './micro-arena-boards';

/** Explorer does at most this share of the harm Standard does. A beginner should feel the difference. */
const GENTLE_SHARE = 0.6;

const ARCHETYPES = [...new Set(ARENA_SNAPSHOTS.map(snapshot => snapshot.archetype))];

function read<T>(file: string): T {
  try {
    return JSON.parse(readFileSync(resolve(MICRO_DIR, file), 'utf8')) as T;
  } catch (cause) {
    throw new Error(`micro arena: no result ${file}; run \`yarn test:ai-micro-arena\``, { cause });
  }
}

function record(games: readonly MicroGame[]): { games: number; wins: number; losses: number; draws: number; winRate: number; low: number; high: number } {
  const wins = games.filter(game => game.winner === 'current').length;
  const losses = games.filter(game => game.winner === 'baseline').length;
  const draws = games.length - wins - losses;
  const { low, high } = wilsonInterval(wins + draws / 2, games.length);
  const round = (value: number): number => Math.round(value * 1000) / 1000;
  return { games: games.length, wins, losses, draws, winRate: round((wins + draws / 2) / games.length), low: round(low), high: round(high) };
}

function mistakeIndex(games: readonly MicroGame[], side: ArenaSide): number {
  return Math.round(SCORECARD_CATEGORY_IDS.reduce((sum, category) => {
    const mistakes = games.reduce((total, game) => total + game.mistakes[side][category].mistakes, 0);
    const opportunities = games.reduce((total, game) => total + game.mistakes[side][category].opportunities, 0);
    return opportunities === 0 ? sum : sum + (100 * mistakes) / opportunities;
  }, 0) * 100) / 100;
}

const scores = (card: Record<string, RateScore>): string => Object.entries(card)
  .map(([id, { score, hits, opportunities }]) => `  ${id}: ${score ?? 'n/a'} (${hits}/${opportunities})`).join('\n');

describe('micro arena report (#2306)', () => {
  it('covers sixty paired games against one frozen AI and a gentle Explorer', () => {
    const shards = ARCHETYPES.map(archetype => read<{ baseline: { sha: string }; games: MicroGame[] }>(`${archetype}.json`));
    const games = shards.flatMap(shard => shard.games);
    const pair = read<GentlenessPair>(GENTLENESS_FILE);
    const overall = record(games);
    const byArchetype = ARCHETYPES.map(archetype => ({ archetype, ...record(games.filter(game => game.archetype === archetype)) }));
    const adjusted = holmAdjust(byArchetype.map(row => signTestPValue(row.wins, row.losses)));
    const competence = poolRates(COMPETENCE_CATEGORY_IDS, games.map(game => game.competence));
    // #2311: the paired boards hold no lair and no fleet; `micro/npc-health.test.ts` plays those.
    const actors = read<{ cards: MicroGame['npcHealth'][] }>('npc-health.json');
    const npcHealth = poolRates(NPC_HEALTH_IDS, [...games.map(game => game.npcHealth), ...actors.cards]);
    const mistakes = { current: mistakeIndex(games, 'current'), baseline: mistakeIndex(games, 'baseline') };
    const report = {
      baseline: shards[0]!.baseline,
      overall,
      byArchetype: byArchetype.map((row, index) => ({ ...row, holmAdjustedP: Math.round(adjusted[index]! * 1000) / 1000 })),
      mistakeIndex: mistakes,
      competence,
      npcHealth,
      gentleness: pair,
      games,
    };
    writeFileSync(resolve(MICRO_DIR, '..', 'micro-arena-report.json'), `${JSON.stringify(report, null, 2)}\n`);

    console.log([
      `Micro-Arena against ${report.baseline.sha.slice(0, 7)}: ${overall.wins} won, ${overall.losses} lost, ${overall.draws} drawn of ${overall.games}; `
        + `win rate ${overall.winRate} (95% Wilson ${overall.low} to ${overall.high})`,
      ...report.byArchetype.map(row => `  ${row.archetype}: ${row.wins}-${row.losses}-${row.draws}, `
        + `Holm-adjusted p ${row.holmAdjustedP}${row.holmAdjustedP < 0.05 ? ' (significant)' : ''}`),
      `Scorecard v2: mistake index current ${mistakes.current}, baseline ${mistakes.baseline}`,
      'Competence (current AI, 0 to 100):',
      scores(competence),
      'World actors (0 to 100):',
      scores(npcHealth),
      `Explorer gentleness: standard ${JSON.stringify(pair.standard)}, explorer ${JSON.stringify(pair.explorer)}`,
    ].join('\n'));

    expect(games).toHaveLength(MICRO_GAMES);
    expect(new Set(shards.map(shard => shard.baseline.sha)).size).toBe(1);
    expect(pair.explorer.attacks, 'Explorer still plays').toBeGreaterThan(0);
    expect(pair.explorer.harm).toBeLessThanOrEqual(GENTLE_SHARE * pair.standard.harm);
    expect(pair.explorer.captures).toBeLessThanOrEqual(pair.standard.captures);
    expect(pair.explorer.stalls).toBe(0);
  });
});

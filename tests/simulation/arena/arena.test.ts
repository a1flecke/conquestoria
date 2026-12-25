import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { simTimeout } from '../../helpers/sim-timeout';
import { treeDigest } from '../../helpers/tree-digest';
import { runAICampaign } from '../ai-playability-fixture';
import {
  arenaRoundOptions,
  assignArenaSeats,
  runArenaGame,
  speakingOlderDemands,
  summarizeArena,
  type ArenaAI,
  type ArenaGameConfig,
  type ArenaGameResult,
} from '../arena-match';

/**
 * #1934 Phase 0: the current AI against a frozen earlier AI. Explicit-run only (`yarn test:arena`).
 *
 *   ./scripts/prepare-arena-baseline.sh <ref>   # freeze the opponent, e.g. the Phase 0 baseline commit
 *   ./scripts/run-with-mise.sh yarn test:arena
 *
 * Writes `.verification/arena/report.json`: every game (both seat orders per seed), each side's cities, population,
 * techs, captures and scorecard, and the summary whose `currentWinRate` is #1934's "wins at least 80%" measure.
 * Deterministic for a given pair of trees: no wall-clock, date or path in the report.
 *
 * `ARENA_ROUNDS=<n>` shortens every game for a quick look; the checked-in matrix below is the measure.
 */

import type { GameState } from '@/core/types';
import { TECH_TREE } from '@/systems/tech-definitions';

const ROOT = process.cwd();
const BASELINE_DIR = resolve(ROOT, '.verification/arena-baseline');
const REPORT_DIR = resolve(ROOT, '.verification/arena');
const EPOCH_MODE = process.env.ARENA_MODE === 'epoch';
const ROUNDS = Number(process.env.ARENA_ROUNDS ?? (EPOCH_MODE ? 25 : 150));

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

/**
 * Default: medium maps, four civs (two a side), 150 rounds.
 * `ARENA_MODE=epoch` (#2254): 25-round Era 1, Era 5, and Era 9 fast Epoch Arena probes across standard & veteran.
 */
const ARENA_MATRIX: ArenaGameConfig[] = EPOCH_MODE
  ? (['standard', 'veteran'] as const).flatMap(challenge =>
    ([1, 5, 9] as const).map(era => ({
      seed: `epoch-era${era}-${challenge}`,
      challenge,
      mapSize: 'medium' as const,
      civCount: 4,
      rounds: ROUNDS,
      personalities: ['aggressive', 'expansionist', 'trader'] as ArenaGameConfig['personalities'],
      prepareState: seedEraTechs(era),
    })))
  : (['explorer', 'standard', 'veteran'] as const).flatMap(challenge =>
    ['arena-a', 'arena-b'].map(seed => ({
      seed: `${seed}-${challenge}`,
      challenge,
      mapSize: 'medium' as const,
      civCount: 4,
      rounds: ROUNDS,
      personalities: ['aggressive', 'expansionist', 'trader'] as ArenaGameConfig['personalities'],
    })));

// Measured (2026-12-05): 12 games of 150 rounds, four civs, medium map, averaged 5.8 minutes each (4168 s) with an
// ai-long run sharing the host, so 6 minutes is a generous solo worst case.
const GAME_TIMEOUT_MS = simTimeout(6 * 60_000);

const CURRENT_AI: ArenaAI = { prepare: prepareMajorCivStrategicPlan, executePrepared: processPreparedAITurn };

async function loadBaselineAI(): Promise<{ ai: ArenaAI; baseline: { ref: string; sha: string } }> {
  const manifestPath = resolve(BASELINE_DIR, 'baseline.json');
  if (!existsSync(manifestPath)) {
    throw new Error('arena: no frozen AI. Run ./scripts/prepare-arena-baseline.sh <ref> first.');
  }
  const baseline = JSON.parse(readFileSync(manifestPath, 'utf8')) as { ref: string; sha: string };
  const prepared = await import(resolve(BASELINE_DIR, 'src/engine/ai/ai-prepared-turn.ts')) as {
    prepareMajorCivStrategicPlan: ArenaAI['prepare'];
  };
  const turn = await import(resolve(BASELINE_DIR, 'src/engine/ai/basic-ai.ts')) as {
    processPreparedAITurn: ArenaAI['executePrepared'];
  };
  if (prepared.prepareMajorCivStrategicPlan === CURRENT_AI.prepare) {
    throw new Error('arena: the frozen AI resolved to the current tree; check vitest.arena.config.ts');
  }
  return {
    ai: speakingOlderDemands({
      prepare: prepared.prepareMajorCivStrategicPlan, executePrepared: turn.processPreparedAITurn,
    }),
    baseline,
  };
}

describe('AI arena: current vs frozen (#1934)', () => {
  const games: ArenaGameResult[] = [];
  let frozen: Awaited<ReturnType<typeof loadBaselineAI>> | null = null;

  afterAll(() => {
    if (!frozen || games.length === 0) return;
    mkdirSync(REPORT_DIR, { recursive: true });
    const report = { baseline: frozen.baseline, rounds: ROUNDS, summary: summarizeArena(games), games };
    writeFileSync(resolve(REPORT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  });

  // Transforming and importing a whole frozen src/ tree: 6.8 s at load average 63 (#608), so the 5 s default
  // failed it, and with it every game below.
  it('loads the frozen AI from its own tree', async () => {
    frozen = await loadBaselineAI();
    expect(frozen.ai.prepare).not.toBe(CURRENT_AI.prepare);
  }, simTimeout(7_000));

  it('routing every civ through the arena dispatcher with the current AI changes nothing', () => {
    const base = {
      seed: 'arena-mirror', challenge: 'standard' as const, turns: 12, mapSize: 'medium' as const,
      humanCount: 1, aiCount: 3, personalitySet: ARENA_MATRIX[0]!.personalities, aiPlaysHumanSeats: true,
    };
    let seats: Record<string, 'current' | 'baseline'> = {};
    const plain = runAICampaign(base);
    const routed = runAICampaign({
      ...base,
      prepareState: state => {
        seats = assignArenaSeats(Object.keys(state.civilizations), false);
        return state;
      },
      majorRoundOptions: arenaRoundOptions(() => seats, { current: CURRENT_AI, baseline: CURRENT_AI }),
    });
    expect(Object.values(seats)).toContain('baseline');
    assertSimulationEquivalent(routed.finalState, plain.finalState, 'arena dispatcher');
  }, simTimeout(30_000));

  for (const config of ARENA_MATRIX) {
    for (const swapped of [false, true]) {
      it(`${config.seed}${swapped ? ' (seats swapped)' : ''}`, () => {
        if (!frozen) throw new Error('arena: the frozen AI did not load');
        const game = runArenaGame(config, { current: CURRENT_AI, baseline: frozen.ai }, swapped);
        games.push(game);
        expect(game.sides.current.civIds).toHaveLength(config.civCount / 2);
        expect(game.sides.baseline.civIds).toHaveLength(config.civCount / 2);
      }, GAME_TIMEOUT_MS);
    }
  }

  // The harness's own control: two copies of one tree are one AI, so swapping seats must swap the results exactly.
  // Run the arena once with `prepare-arena-baseline.sh HEAD` on a clean tree to exercise it.
  it('a frozen copy of this same tree mirrors itself in every seat-swapped pair', ({ skip }) => {
    if (!frozen || treeDigest(resolve(BASELINE_DIR, 'src')) !== treeDigest(resolve(ROOT, 'src'))) {
      skip('the frozen AI is a different tree');
    }
    for (const game of games.filter(candidate => !candidate.swapped)) {
      const mirror = games.find(candidate => candidate.swapped && candidate.seed === game.seed);
      if (!mirror) continue;
      expect(mirror.roundsCompleted, game.seed).toBe(game.roundsCompleted);
      expect({ ...mirror.sides.current, civIds: [] }, game.seed).toEqual({ ...game.sides.baseline, civIds: [] });
      expect({ ...mirror.sides.baseline, civIds: [] }, game.seed).toEqual({ ...game.sides.current, civIds: [] });
    }
  });
});

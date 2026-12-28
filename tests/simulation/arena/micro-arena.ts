/**
 * #2306: the Micro-Arena. The current AI plays the frozen AI on fifteen small, point-symmetric boards
 * (`micro-arena-boards.ts`), each with two seeds and with the seats swapped: sixty paired games. Each archetype is one
 * test file under `micro/`, so they run side by side; `micro-arena.test.ts` reads their results and reports.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import type { GameState } from '@/core/types';
import type { OpponentChallenge } from '@/core/types/ai';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { fixtureValue } from '../../helpers/fixture-value';
import { simTimeout } from '../../helpers/sim-timeout';
import { captureAIUsage, type Family } from '../ai-action-usage';
import {
  SCORECARD_CATEGORY_IDS,
  SCORECARD_V2_CONFIG,
  scoreAIQuality,
  scoreCompetence,
  scoreNpcHealth,
  type CompetenceCategoryId,
  type CompetenceRound,
  type NpcHealthId,
  type RateScore,
  type ScorecardCategoryId,
  type ScorecardCount,
} from '../ai-quality-scorecard';
import { AI_ACTION_FAMILIES } from '../ai-usage-policy';
import { arenaRoundOptions, type ArenaAI, type ArenaSide } from '../arena-match';
import { buildCampaignRoundSample, emptyCivCounters, type CampaignRoundSample } from '../campaign-sample';
import { observeCompetenceRound, watchCompetenceEvents } from '../competence-observer';
import { CURRENT_AI, loadBaselineAI } from './frozen-ai';
import { ARENA_CIVS, ARENA_SNAPSHOTS, type ArenaArchetype, type ArenaSnapshot } from './micro-arena-boards';

export const MICRO_DIR = resolve(process.cwd(), '.verification/arena/micro');
/** The seeds a result is quoted on. `MICRO_ARENA_SEEDS=c,d` plays others, to check a value on games it was not tuned on. */
const MICRO_SEEDS: readonly string[] = process.env.MICRO_ARENA_SEEDS?.split(',').map(seed => `micro-${seed}`) ?? ['micro-a', 'micro-b'];
export const MICRO_GAMES = ARENA_SNAPSHOTS.length * MICRO_SEEDS.length * 2;

/** A margin this small a share of the two sides' combined material is a draw. */
const DRAW_MARGIN = 0.01;

export interface MicroGame {
  snapshot: string;
  archetype: ArenaArchetype;
  seed: string;
  swapped: boolean;
  winner: ArenaSide | 'draw';
  /** (current - baseline) / (current + baseline) material at the end. */
  margin: number;
  rounds: number;
  /** The game ended before its round count, because one side won it. */
  over: boolean;
  combats: number;
  captures: number;
  competence: Record<CompetenceCategoryId, RateScore>;
  npcHealth: Record<NpcHealthId, RateScore>;
  mistakes: Record<ArenaSide, Record<ScorecardCategoryId, ScorecardCount>>;
}

/** What a side owns at the end: cities first, then people, soldiers, knowledge and coin. */
function material(state: GameState, civId: string): number {
  const civ = fixtureValue(state.civilizations[civId]);
  const cities = Object.values(state.cities).filter(city => city.owner === civId);
  const army = Object.values(state.units).filter(unit => unit.owner === civId).reduce((sum, unit) => {
    const cost = TRAINABLE_UNITS.find(entry => entry.type === unit.type)?.cost ?? 0;
    return sum + (cost * unit.health) / 100;
  }, 0);
  return cities.length * 1000 + cities.reduce((sum, city) => sum + city.population, 0) * 50
    + army + civ.techState.completed.length * 20 + civ.gold / 10;
}

function playMicroGame(
  snapshot: ArenaSnapshot,
  seed: string,
  seats: Readonly<Record<string, ArenaSide>>,
  ais: Readonly<Record<ArenaSide, ArenaAI>>,
  challenge: OpponentChallenge = 'standard',
  /** A seat left to a human who gives no orders, for the gentleness pair. */
  humanCiv?: string,
): Omit<MicroGame, 'swapped' | 'winner' | 'margin'> & { final: GameState; harmToHuman: number } {
  const bus = new EventBus();
  const watched = watchCompetenceEvents(bus);
  const counters = new Map(ARENA_CIVS.map(civId => [civId as string, emptyCivCounters()]));
  const options = arenaRoundOptions(() => seats, ais);
  const samples: CampaignRoundSample[] = [];
  const rounds: CompetenceRound[] = [];
  const board = snapshot.build(`${seed} ${snapshot.id}`, challenge);
  if (humanCiv !== undefined) {
    board.civilizations[humanCiv] = { ...fixtureValue(board.civilizations[humanCiv]), isHuman: true };
  }
  let state: GameState = board;
  let harmToHuman = 0;
  let combats = 0;
  let captures = 0;

  const { usage } = captureAIUsage(() => {
    for (let round = 0; round < snapshot.rounds && !state.gameOver; round++) {
      const before = state;
      state = processNonHumanMajorRound(state, bus, options).state;
      state = processTurn(state, bus);
      const events = watched.take();
      combats += events.combats.length;
      captures += events.captures.filter(({ newOwner }) => counters.has(newOwner)).length;
      for (const event of events.captures) {
        const taker = counters.get(event.newOwner);
        if (taker) taker.capturesMade += 1;
      }
      for (const event of events.combats) {
        const attacker = counters.get(event.attackerOwnerId);
        // What barbarians and beasts do to the human says nothing about this AI.
        if (!attacker) continue;
        if (event.defenderOwnerId === humanCiv) harmToHuman += event.result.defenderDamage;
        attacker.attacksMade = (attacker.attacksMade ?? 0) + 1;
        if (!event.result.attackerSurvived && event.result.defenderSurvived) {
          attacker.attacksLost = (attacker.attacksLost ?? 0) + 1;
        }
      }
      rounds.push(observeCompetenceRound(before, state, events));
      samples.push(buildCampaignRoundSample(round, state, 0, 0, counters));
    }
  });

  const card = scoreAIQuality(samples, SCORECARD_V2_CONFIG);
  const mistakes = Object.fromEntries((['current', 'baseline'] as const).map(side => [side, Object.fromEntries(
    SCORECARD_CATEGORY_IDS.map(id => {
      const rows = card.perCiv.filter(row => seats[row.civId] === side);
      return [id, {
        mistakes: rows.reduce((sum, row) => sum + row.categories[id].mistakes, 0),
        opportunities: rows.reduce((sum, row) => sum + row.categories[id].opportunities, 0),
      }];
    }),
  )])) as MicroGame['mistakes'];
  // The executor spies see only this tree's modules, so family coverage is the current AI's.
  const used = (Object.keys(usage) as Family[]).filter(family => usage[family].successes > 0);
  return {
    snapshot: snapshot.id,
    archetype: snapshot.archetype,
    seed,
    rounds: rounds.length,
    over: state.gameOver,
    combats,
    captures,
    competence: scoreCompetence(rounds, used, AI_ACTION_FAMILIES, ARENA_CIVS.filter(civId => seats[civId] === 'current')),
    npcHealth: scoreNpcHealth(rounds),
    mistakes,
    final: state,
    harmToHuman,
  };
}

function seatsFor(swapped: boolean): Record<string, ArenaSide> {
  return { [ARENA_CIVS[0]]: swapped ? 'baseline' : 'current', [ARENA_CIVS[1]]: swapped ? 'current' : 'baseline' };
}

function pairedGame(snapshot: ArenaSnapshot, seed: string, swapped: boolean, baseline: ArenaAI): MicroGame {
  const seats = seatsFor(swapped);
  const { final, harmToHuman: _harm, ...played } = playMicroGame(snapshot, seed, seats, { current: CURRENT_AI, baseline });
  const value = (side: ArenaSide): number => ARENA_CIVS
    .filter(civId => seats[civId] === side).reduce((sum, civId) => sum + material(final, civId), 0);
  const margin = (value('current') - value('baseline')) / Math.max(1, value('current') + value('baseline'));
  const winner = margin > DRAW_MARGIN ? 'current' : margin < -DRAW_MARGIN ? 'baseline' : 'draw';
  return { ...played, swapped, winner, margin: Math.round(margin * 10000) / 10000 };
}

/** One archetype's twelve games, saved for the report. */
export function describeMicroShard(archetype: ArenaArchetype): void {
  describe(`micro arena: ${archetype}`, () => {
    const games: MicroGame[] = [];
    let frozen: Awaited<ReturnType<typeof loadBaselineAI>>;
    beforeAll(async () => { frozen = await loadBaselineAI(); }, simTimeout(7_000));
    afterAll(() => {
      mkdirSync(MICRO_DIR, { recursive: true });
      writeFileSync(resolve(MICRO_DIR, `${archetype}.json`), JSON.stringify({ baseline: frozen.baseline, games }));
    });

    for (const snapshot of ARENA_SNAPSHOTS.filter(candidate => candidate.archetype === archetype)) {
      for (const seed of MICRO_SEEDS) {
        for (const swapped of [false, true]) {
          // Measured (2026-12-25, four-core cloud host): 2 to 7 s a game.
          it(`${snapshot.id} ${seed}${swapped ? ' (seats swapped)' : ''}`, () => {
            const game = pairedGame(snapshot, seed, swapped, frozen.ai);
            games.push(game);
            expect(game.rounds === snapshot.rounds || game.over).toBe(true);
          }, simTimeout(20_000));
        }
      }
    }
  });
}

/** What one tier did to a human seat that gives no orders, over the gentleness boards. */
export interface TierConduct {
  attacks: number;
  /** Health taken off the human's units. */
  harm: number;
  captures: number;
  /** Plans with no progress for long enough to count as stuck: gentle must not mean frozen. */
  stalls: number;
}

export type GentlenessPair = Record<'standard' | 'explorer', TierConduct>;

/** Boards where both sides start at war within reach of each other. */
const GENTLENESS_SNAPSHOTS = ['early-skirmish-era2', 'early-skirmish-era3', 'hill-siege-era3'];
/** Two seeds are too few: in most games against a human who does not move, a handful of blows is all there is. */
const GENTLENESS_SEEDS = [...'cdefghijklmnopqr'].map(seed => `micro-${seed}`);

export const GENTLENESS_FILE = 'gentleness.json';

/** The same boards and seeds at Standard and at Explorer. */
export function describeGentlenessPair(): void {
  describe('micro arena: explorer gentleness pair', () => {
    const none = (): TierConduct => ({ attacks: 0, harm: 0, captures: 0, stalls: 0 });
    const pair: GentlenessPair = { standard: none(), explorer: none() };
    afterAll(() => {
      mkdirSync(MICRO_DIR, { recursive: true });
      writeFileSync(resolve(MICRO_DIR, GENTLENESS_FILE), JSON.stringify(pair));
    });
    const [human, ai] = ARENA_CIVS;
    const seats: Record<string, ArenaSide> = { [human]: 'baseline', [ai]: 'current' };

    for (const challenge of ['standard', 'explorer'] as const) {
      for (const id of GENTLENESS_SNAPSHOTS) {
        for (const seed of GENTLENESS_SEEDS) {
          it(`${id} ${seed} at ${challenge}`, () => {
            const snapshot = fixtureValue(ARENA_SNAPSHOTS.find(candidate => candidate.id === id));
            const game = playMicroGame(
              snapshot, seed, seats, { current: CURRENT_AI, baseline: CURRENT_AI }, challenge, human,
            );
            pair[challenge].attacks += game.mistakes.current['losing-attack'].opportunities;
            pair[challenge].harm += game.harmToHuman;
            pair[challenge].captures += game.captures;
            pair[challenge].stalls += game.mistakes.current['plan-stuck'].mistakes;
            expect(game.rounds === snapshot.rounds || game.over).toBe(true);
          }, simTimeout(20_000));
        }
      }
    }
  });
}

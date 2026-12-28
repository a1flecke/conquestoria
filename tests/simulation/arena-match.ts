import type { WorkingState } from '@/core/working-state';
/**
 * #1934 Phase 0: the arena. The current AI plays a frozen earlier AI in the same game.
 *
 * Each arena game is an ordinary AI campaign (`runAICampaign`, every seat played by the AI) in which the round
 * scheduler's planner and turn executor are chosen per civilization: civs on the `current` side use this tree's
 * `prepareMajorCivStrategicPlan` / `processPreparedAITurn`, civs on the `baseline` side use the frozen tree's
 * (loaded by `vitest.arena.config.ts`). Every seed is played twice with the sides swapped, so starting positions,
 * civilization bonuses and turn order cancel out.
 *
 * What is frozen, and what is not: the frozen side's planning and its whole turn (research, production,
 * diplomacy, tactics, settling) run the earlier code. The round shell around them (intel refresh, network
 * intents, propagandists, General commands, plan revalidation) and the world (`processTurn`) run the current code
 * for both sides. Both trees must share a save shape: a frozen tree whose plan or state shape the current code
 * cannot read fails loudly in the round. Two shapes are translated between them (`speakingOlderDemands`): a frozen
 * tree's unit orders from before #2299, and its turns from before #2310, which give no reasons.
 *
 * Plain data in, plain data out: this module never keeps a `GameState` past the campaign call.
 */
import type { ProcessNonHumanRoundOptions } from '@/engine/ai/ai-round-scheduler';
import type { ExecutePreparedMajorCivPlan, PrepareMajorCivPlan } from '@/engine/ai/ai-prepared-turn';
import { demandSourceKeys, planSource, STANDING_DEMANDS, standingSource } from '@/engine/ai/ai-demand-sources';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import type { GameState, OpponentChallenge } from '@/core/types';
import type { DemandSource, StandingDemandId } from '@/core/types/ai';
import { runAICampaign, type AIPersonality } from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';
import {
  SCORECARD_CATEGORY_IDS,
  scoreAIQuality,
  type ScorecardCategoryId,
  type ScorecardCount,
} from './ai-quality-scorecard';

export type ArenaSide = 'current' | 'baseline';

/** A civilization founded mid-game (a breakaway, a graduated city-state) belongs to neither side. */
export type ArenaSeat = ArenaSide | 'neutral';

export interface ArenaAI {
  prepare: PrepareMajorCivPlan;
  executePrepared: ExecutePreparedMajorCivPlan;
}

/** A unit order as trees before #2299 wrote it: its sources were bare strings. */
type OlderForceDemand = AIForceDemand & { readonly sourcePlanIds?: readonly string[] };

/** A turn as trees before #2310 report it: they do not say why they did what they did. */
type TurnResult = ReturnType<ExecutePreparedMajorCivPlan>;
type OlderTurnResult = Omit<TurnResult, 'traces'> & Partial<Pick<TurnResult, 'traces'>>;

const DEFENSE_OVERFLOW_PREFIX = 'defense-overflow:';
const DOMINATION_THREAT_PREFIX = 'domination-threat:';

const isStandingDemandId = (id: string): id is StandingDemandId => Object.hasOwn(STANDING_DEMANDS, id);

function readOlderSource(id: string): DemandSource {
  if (id.startsWith(DEFENSE_OVERFLOW_PREFIX)) {
    return { kind: 'defense-overflow', cityId: id.slice(DEFENSE_OVERFLOW_PREFIX.length) };
  }
  if (id.startsWith(DOMINATION_THREAT_PREFIX)) {
    return { kind: 'domination-threat', contenderId: id.slice(DOMINATION_THREAT_PREFIX.length) };
  }
  return isStandingDemandId(id) ? standingSource(id) : planSource(id);
}

/**
 * Lets a frozen AI from before #2299 play under the current scheduler, which drops an order once its source is gone.
 * The order is read into today's shape for that check, then handed back with the string sources that survived it.
 * An AI that already writes today's shape is passed through untouched. One from before #2310 gives no reasons for its
 * turn, which the scheduler collects; it is reported as having given none.
 */
export function speakingOlderDemands(ai: ArenaAI): ArenaAI {
  return {
    prepare: (snapshot, civId) => {
      const prepared = ai.prepare(snapshot, civId);
      return {
        ...prepared,
        forceDemands: prepared.forceDemands.map((demand: OlderForceDemand) => demand.sourcePlanIds === undefined
          ? demand
          : {
            ...demand,
            shortfallBySource: demand.sourcePlanIds.map(id => ({
              source: readOlderSource(id), cause: 'role' as const, missing: demand.missing,
            })),
          }),
      };
    },
    executePrepared: (state, prepared, bus) => {
      const forceDemands = prepared.forceDemands.map((demand: OlderForceDemand) => {
        if (demand.sourcePlanIds === undefined) return demand;
        const surviving = new Set(demandSourceKeys(demand));
        return { ...demand, sourcePlanIds: demand.sourcePlanIds.filter(id => surviving.has(id)) };
      });
      const executed: OlderTurnResult = ai.executePrepared(state, {
        ...prepared, forceDemands, assignments: { ...prepared.assignments, forceDemands },
      }, bus);
      return { ...executed, traces: executed.traces ?? [] };
    },
  };
}

export interface ArenaGameConfig {
  seed: string;
  challenge: OpponentChallenge;
  mapSize: 'small' | 'medium' | 'large';
  /** Total civilizations, all played by the AI. Must be even, so each side holds the same number. */
  civCount: number;
  rounds: number;
  /** One personality per non-first seat (`civCount - 1` entries); the first seat is Rome. */
  personalities: AIPersonality[];
  /** Optional #2254 Epoch-Arena hook to seed starting tech era/state identically across all seated civs. */
  prepareState?: (state: WorkingState) => GameState;
}

export interface ArenaSideResult {
  civIds: string[];
  livingCivs: number;
  cities: number;
  population: number;
  completedTechs: number;
  capturesMade: number;
  mistakeIndex: number;
  categories: Record<ScorecardCategoryId, ScorecardCount>;
}

export interface ArenaGameResult {
  seed: string;
  challenge: OpponentChallenge;
  /** `false`: civs at even sorted positions play the current AI. `true`: the sides are swapped. */
  swapped: boolean;
  roundsCompleted: number;
  winner: ArenaSide | 'draw';
  sides: Record<ArenaSide, ArenaSideResult>;
  neutralCivIds: string[];
}

/**
 * Seats by sorted civ id, alternating: even positions to `current`, odd to `baseline`, or the reverse when swapped.
 * Alternating (rather than halves) keeps turn rotation and map quadrants mixed on both sides.
 */
export function assignArenaSeats(civIds: readonly string[], swapped: boolean): Record<string, ArenaSide> {
  const sorted = [...civIds].sort();
  if (sorted.length === 0 || sorted.length % 2 !== 0) {
    throw new Error(`arena: needs an even number of civilizations, got ${sorted.length}`);
  }
  return Object.fromEntries(sorted.map((civId, index) => {
    const even = index % 2 === 0;
    return [civId, even !== swapped ? 'current' : 'baseline'];
  }));
}

export function seatOf(seats: Readonly<Record<string, ArenaSide>>, civId: string): ArenaSeat {
  return seats[civId] ?? 'neutral';
}

/**
 * The scheduler options that play each civ with its side's AI. Neutral civs play the current AI. Seats are read on
 * every call because they are assigned once the campaign has built its state.
 */
export function arenaRoundOptions(
  seats: () => Readonly<Record<string, ArenaSide>>,
  ais: Readonly<Record<ArenaSide, ArenaAI>>,
): ProcessNonHumanRoundOptions {
  const aiFor = (civId: string): ArenaAI => ais[seatOf(seats(), civId) === 'baseline' ? 'baseline' : 'current'];
  return {
    prepare: (snapshot, civId) => aiFor(civId).prepare(snapshot, civId),
    executePrepared: (state, prepared, bus) => aiFor(prepared.civId).executePrepared(state, prepared, bus),
  };
}

/** Lexicographic: more cities wins; then population; then completed techs. Equal on all three is a draw. */
export function decideArenaWinner(sides: Readonly<Record<ArenaSide, ArenaSideResult>>): ArenaSide | 'draw' {
  const key = (side: ArenaSideResult): number[] => [side.cities, side.population, side.completedTechs];
  const current = key(sides.current);
  const baseline = key(sides.baseline);
  for (let index = 0; index < current.length; index++) {
    if (current[index]! > baseline[index]!) return 'current';
    if (current[index]! < baseline[index]!) return 'baseline';
  }
  return 'draw';
}

function emptyCategories(): Record<ScorecardCategoryId, ScorecardCount> {
  return Object.fromEntries(SCORECARD_CATEGORY_IDS.map(id => [id, { mistakes: 0, opportunities: 0 }])) as
    Record<ScorecardCategoryId, ScorecardCount>;
}

/** Sum of per-category mistake rates per 100 opportunities, as `scoreAIQuality` defines `mistakeIndex`. */
function mistakeIndexOf(categories: Readonly<Record<ScorecardCategoryId, ScorecardCount>>): number {
  let index = 0;
  for (const id of SCORECARD_CATEGORY_IDS) {
    const { mistakes, opportunities } = categories[id];
    if (opportunities > 0) index += (100 * mistakes) / opportunities;
  }
  return Math.round(index * 1000) / 1000;
}

interface FinalCivFacts {
  living: boolean;
  cities: number;
  population: number;
  completedTechs: number;
}

function finalCivFacts(state: GameState): Map<string, FinalCivFacts> {
  const facts = new Map<string, FinalCivFacts>();
  for (const civ of Object.values(state.civilizations)) {
    const cities = civ.cities.map(id => state.cities[id]).filter(city => city?.owner === civ.id);
    facts.set(civ.id, {
      living: !civ.isEliminated,
      cities: cities.length,
      population: cities.reduce((sum, city) => sum + (city?.population ?? 0), 0),
      completedTechs: civ.techState.completed.length,
    });
  }
  return facts;
}

function summarizeArenaSides(
  seats: Readonly<Record<string, ArenaSide>>,
  facts: ReadonlyMap<string, FinalCivFacts>,
  samples: readonly CampaignRoundSample[],
): Record<ArenaSide, ArenaSideResult> {
  const card = scoreAIQuality(samples);
  const lastRound = samples.at(-1);
  const sides = {} as Record<ArenaSide, ArenaSideResult>;
  for (const side of ['current', 'baseline'] as const) {
    const civIds = Object.keys(seats).filter(civId => seats[civId] === side).sort();
    const categories = emptyCategories();
    for (const row of card.perCiv) {
      if (seats[row.civId] !== side) continue;
      for (const id of SCORECARD_CATEGORY_IDS) {
        categories[id].mistakes += row.categories[id].mistakes;
        categories[id].opportunities += row.categories[id].opportunities;
      }
    }
    const civFacts = civIds.map(civId => facts.get(civId));
    sides[side] = {
      civIds,
      livingCivs: civFacts.filter(fact => fact?.living).length,
      cities: civFacts.reduce((sum, fact) => sum + (fact?.cities ?? 0), 0),
      population: civFacts.reduce((sum, fact) => sum + (fact?.population ?? 0), 0),
      completedTechs: civFacts.reduce((sum, fact) => sum + (fact?.completedTechs ?? 0), 0),
      capturesMade: civIds.reduce(
        (sum, civId) => sum + (lastRound?.civs.find(civ => civ.civId === civId)?.capturesMade ?? 0), 0),
      mistakeIndex: mistakeIndexOf(categories),
      categories,
    };
  }
  return sides;
}

export function runArenaGame(
  config: ArenaGameConfig,
  ais: Readonly<Record<ArenaSide, ArenaAI>>,
  swapped: boolean,
): ArenaGameResult {
  if (config.personalities.length !== config.civCount - 1) {
    throw new Error(`arena ${config.seed}: needs ${config.civCount - 1} personalities, got ${config.personalities.length}`);
  }
  let seats: Record<string, ArenaSide> = {};
  const samples: CampaignRoundSample[] = [];
  const result = runAICampaign({
    seed: config.seed,
    challenge: config.challenge,
    turns: config.rounds,
    mapSize: config.mapSize,
    humanCount: 1,
    aiCount: config.civCount - 1,
    personalitySet: config.personalities,
    aiPlaysHumanSeats: true,
    stopOnGameOver: true,
    prepareState: state => {
      const next = config.prepareState ? config.prepareState(state) : state;
      const civIds = Object.keys(next.civilizations);
      if (civIds.length !== config.civCount) {
        throw new Error(`arena ${config.seed}: a ${config.mapSize} map seated ${civIds.length} civs, not ${config.civCount}`);
      }
      seats = assignArenaSeats(civIds, swapped);
      return next;
    },
    majorRoundOptions: arenaRoundOptions(() => seats, ais),
    observe: sample => samples.push(sample),
  });
  const sides = summarizeArenaSides(seats, finalCivFacts(result.finalState), samples);
  return {
    seed: config.seed,
    challenge: config.challenge,
    swapped,
    roundsCompleted: result.termination.roundsCompleted,
    winner: decideArenaWinner(sides),
    sides,
    neutralCivIds: Object.keys(result.finalState.civilizations).filter(civId => !(civId in seats)).sort(),
  };
}

export interface ArenaSummary {
  games: number;
  currentWins: number;
  baselineWins: number;
  draws: number;
  /** Current AI wins plus half the draws, over all games. #1934's target is at least 0.8. */
  currentWinRate: number;
  byChallenge: Record<string, { games: number; currentWins: number; baselineWins: number; draws: number }>;
  mistakeIndex: Record<ArenaSide, number>;
}

export function summarizeArena(games: readonly ArenaGameResult[]): ArenaSummary {
  const byChallenge: ArenaSummary['byChallenge'] = {};
  const pooled: Record<ArenaSide, Record<ScorecardCategoryId, ScorecardCount>> = {
    current: emptyCategories(),
    baseline: emptyCategories(),
  };
  let currentWins = 0;
  let baselineWins = 0;
  let draws = 0;
  for (const game of games) {
    const tier = (byChallenge[game.challenge] ??= { games: 0, currentWins: 0, baselineWins: 0, draws: 0 });
    tier.games++;
    if (game.winner === 'current') { currentWins++; tier.currentWins++; }
    else if (game.winner === 'baseline') { baselineWins++; tier.baselineWins++; }
    else { draws++; tier.draws++; }
    for (const side of ['current', 'baseline'] as const) {
      for (const id of SCORECARD_CATEGORY_IDS) {
        pooled[side][id].mistakes += game.sides[side].categories[id].mistakes;
        pooled[side][id].opportunities += game.sides[side].categories[id].opportunities;
      }
    }
  }
  return {
    games: games.length,
    currentWins,
    baselineWins,
    draws,
    currentWinRate: games.length === 0 ? 0 : Math.round(((currentWins + draws / 2) / games.length) * 1000) / 1000,
    byChallenge,
    mistakeIndex: { current: mistakeIndexOf(pooled.current), baseline: mistakeIndexOf(pooled.baseline) },
  };
}

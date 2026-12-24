/**
 * AI Quality Scorecard (#1934 Phase 0).
 *
 * Counts measurable AI decision mistakes in a campaign. The #1934 target ("5x better decisions") is a 5x drop in
 * `mistakeIndex` across the long-horizon matrix, together with an arena win rate against the frozen baseline AI.
 *
 * Each category has its own denominator, its "opportunities": city-rounds for city mistakes, attacks made for losing
 * attacks, and so on. A category's rate is mistakes per 100 opportunities, and the index is the sum of the rates
 * (each category weighs the same, 0 to 100). Because of the per-category denominators, an AI cannot improve its score
 * by doing less: founding fewer cities does not reduce the idle-city rate, and attacking less does not reduce the
 * losing-attack rate.
 *
 * Like `campaign-analysis.ts` and `strategic-health.ts`, this is pure analysis of plain-data samples: no `GameState`,
 * clock, RNG or filesystem, so identical samples always give an identical card. It is a DIAGNOSTIC, never a merge gate
 * or a ratchet input. Thresholds sit in `DEFAULT_SCORECARD_CONFIG`; changing one changes what the index means, so a
 * comparison across revisions must use the same config.
 *
 * Human seats are never scored. Opportunities count only rounds in which an AI civ is living and not eliminated.
 */
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { noUsefulRush, type CampaignCivSample, type CampaignRoundSample } from './campaign-sample';

export const SCORECARD_CATEGORY_IDS = [
  'idle-settler',
  'idle-city',
  'undefended-city-at-war',
  'gold-hoard',
  'research-stall',
  'unit-excess',
  'losing-attack',
  'plan-stuck',
  'weak-civ-ignored',
] as const;

export type ScorecardCategoryId = typeof SCORECARD_CATEGORY_IDS[number];

export interface ScorecardCount {
  mistakes: number;
  opportunities: number;
}

export interface ScorecardCategory extends ScorecardCount {
  /** mistakes per 100 opportunities, rounded to 3 decimals; 0 with no opportunities */
  ratePer100: number;
}

export interface ScorecardConfig {
  /** Rounds a settler may exist before each further round counts as an idle-settler mistake. */
  settlerGraceRounds: number;
  /** A treasury above max(floor, perCityPerEra x civ era x cities) counts as hoarded. */
  goldHoardFloor: number;
  goldHoardPerCityPerEra: number;
  /** Rounds without a completed tech, while research is available, before each further round is a stall. */
  researchGapRounds: number;
  /** An army above unitsPerCity x cities + base counts as excess. */
  unitsPerCity: number;
  unitExcessBase: number;
  /** A plan whose no-progress span exceeds this counts as stuck that round. */
  planStuckRounds: number;
  /** Weak civilizations are judged only from this round on (early game everyone is small). */
  weakCivGraceRounds: number;
  /** A living civ with at most this many cities AND at most this many units is weak. */
  weakCivMaxCities: number;
  weakCivMaxUnits: number;
  /** Optional #2254 diagnostic: flags paper wars that stall past paperWarStallRounds with zero attacks or captures. */
  requireActivePressureForWeakCiv?: boolean;
  paperWarStallRounds?: number;
}

export const DEFAULT_SCORECARD_CONFIG: ScorecardConfig = {
  // A settler normally founds within a handful of rounds of being built; 10 allows for a long walk to a good site.
  settlerGraceRounds: 10,
  // 500 gold buys an early unit or building outright. The per-city-per-era term keeps a large, advanced empire's
  // working treasury from counting: 6 cities in era 8 may hold 7,200.
  goldHoardFloor: 500,
  goldHoardPerCityPerEra: 150,
  // `campaign-analysis.ts` flags a 70-round freeze as a stall finding; the scorecard starts counting at 30.
  researchGapRounds: 30,
  // 6 units per city plus 6 covers a home guard, an expansion escort and a field army at war.
  unitsPerCity: 6,
  unitExcessBase: 6,
  // Same threshold as the `plan-stuck` finding in `campaign-analysis.ts`.
  planStuckRounds: 20,
  // By round 60 every AI that is going to expand has had time to; a 1-city, 2-unit civ after that is prey.
  weakCivGraceRounds: 60,
  weakCivMaxCities: 1,
  weakCivMaxUnits: 2,
};

export interface AIQualityScorecard {
  /** Sum of category rates: lower is better, 0 means no measured mistakes. */
  mistakeIndex: number;
  categories: Record<ScorecardCategoryId, ScorecardCategory>;
  /** Raw counts per AI civ, sorted by civ id (`weak-civ-ignored` is game-level and always 0 here). */
  perCiv: Array<{ civId: string; categories: Record<ScorecardCategoryId, ScorecardCount> }>;
  outcomes: {
    aiCivRounds: number;
    aiCivsAtEnd: number;
    aiCivsEliminated: number;
    meanAiCitiesAtEnd: number;
    meanAiCompletedTechsAtEnd: number;
    aiCapturesMade: number;
    aiCapturesSuffered: number;
  };
}

function emptyCounts(): Record<ScorecardCategoryId, ScorecardCount> {
  return Object.fromEntries(SCORECARD_CATEGORY_IDS.map(id => [id, { mistakes: 0, opportunities: 0 }])) as Record<
    ScorecardCategoryId,
    ScorecardCount
  >;
}

function activeAi(row: CampaignCivSample): boolean {
  return !row.isHuman && row.living && !row.isEliminated;
}

function isWeak(row: CampaignCivSample, config: ScorecardConfig): boolean {
  return row.living && !row.isEliminated
    && row.cities <= config.weakCivMaxCities && row.units <= config.weakCivMaxUnits;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Per-civ running state carried from one round to the next. */
interface CivTrack {
  counts: Record<ScorecardCategoryId, ScorecardCount>;
  settlerAge: Map<string, number>;
  previous: CampaignCivSample | null;
  lastTechChangeRound: number | null;
}

function scoreCivRound(track: CivTrack, row: CampaignCivSample, roundIndex: number, config: ScorecardConfig): void {
  const { counts, previous } = track;
  const bump = (id: ScorecardCategoryId, mistakes: number, opportunities: number): void => {
    counts[id].mistakes += mistakes;
    counts[id].opportunities += opportunities;
  };

  // Settlers: a city-less civ still counts, since a settler it never plants is exactly the failure.
  const ages = new Map<string, number>();
  for (const id of row.settlerUnitIds ?? []) {
    const age = (track.settlerAge.get(id) ?? 0) + 1;
    ages.set(id, age);
    bump('idle-settler', age > config.settlerGraceRounds ? 1 : 0, 1);
  }
  track.settlerAge = ages;

  // Combat outcome counters are cumulative; score this round's delta.
  const attacks = (row.attacksMade ?? 0) - (previous?.attacksMade ?? 0);
  const lost = (row.attacksLost ?? 0) - (previous?.attacksLost ?? 0);
  bump('losing-attack', Math.max(0, lost), Math.max(0, attacks));

  const completedThisRound = previous !== null && row.completedTechs !== previous.completedTechs;
  if (track.lastTechChangeRound === null || completedThisRound) track.lastTechChangeRound = roundIndex;

  if (row.cities === 0) return;

  const converting = new Set(row.convertingCityIds ?? []);
  const discardedOutput = row.production === undefined || row.production.discarded > 0;
  const idleCities = discardedOutput ? (row.emptyQueueCityIds ?? []).filter(id => !converting.has(id)).length : 0;
  bump('idle-city', idleCities, row.cities);

  if (majorCivWarOpponentIds(row.atWarWith).length > 0) {
    bump('undefended-city-at-war', (row.undefendedCityIds ?? []).length, row.cities);
  }

  const hoardLine = Math.max(config.goldHoardFloor, config.goldHoardPerCityPerEra * row.civEra * Math.max(1, row.cities));
  bump('gold-hoard', row.gold > hoardLine && !row.rushGoldSpent && !noUsefulRush(row) ? 1 : 0, 1);

  if (row.availableTechCount > 0 || row.hasCurrentResearch) {
    const noChoice = !row.hasCurrentResearch && row.availableTechCount > 0 && !completedThisRound;
    const gap = roundIndex - track.lastTechChangeRound >= config.researchGapRounds;
    bump('research-stall', noChoice || gap ? 1 : 0, 1);
  }

  const armyCap = config.unitsPerCity * Math.max(1, row.cities) + config.unitExcessBase;
  bump('unit-excess', row.units > armyCap ? 1 : 0, 1);

  if (row.activePlanCount > 0) {
    bump('plan-stuck', row.maxPlanNoProgressRounds > config.planStuckRounds ? 1 : 0, 1);
  }
}

/**
 * `weak-civ-ignored`: after the grace period, each weak civ that a strong AI could take is one opportunity per round,
 * and a mistake when no living AI is at war with it or collects tribute from it. Game-level, not attributed to any one AI.
 */
function scoreWeakCivs(
  sample: CampaignRoundSample,
  previousSample: CampaignRoundSample | null,
  roundIndex: number,
  config: ScorecardConfig,
  stalledWarRoundsByHunter: Map<string, number>,
  total: ScorecardCount,
): void {
  const prevByCiv = new Map((previousSample?.civs ?? []).map(c => [c.civId, c]));
  for (const hunter of sample.civs) {
    if (!activeAi(hunter)) continue;
    const prev = prevByCiv.get(hunter.civId);
    const madeProgress = prev !== undefined
      && ((hunter.attacksMade ?? 0) > (prev.attacksMade ?? 0) || hunter.capturesMade > prev.capturesMade);
    if (majorCivWarOpponentIds(hunter.atWarWith).length === 0 || madeProgress) {
      stalledWarRoundsByHunter.set(hunter.civId, 0);
    } else {
      stalledWarRoundsByHunter.set(hunter.civId, (stalledWarRoundsByHunter.get(hunter.civId) ?? 0) + 1);
    }
  }
  if (roundIndex < config.weakCivGraceRounds) return;
  const maxStall = config.paperWarStallRounds ?? 15;
  for (const target of sample.civs) {
    if (!isWeak(target, config)) continue;
    const hunters = sample.civs.filter(c => c.civId !== target.civId && activeAi(c) && !isWeak(c, config));
    if (hunters.length === 0) continue;
    total.opportunities += 1;
    // At war with it, or collecting tribute from it: either way an AI is pressing the weak civ (#1934).
    const pressed = sample.civs.some(c => {
      if (!activeAi(c)) return false;
      if ((target.paysTributeTo ?? []).includes(c.civId)) return true;
      if (!c.atWarWith.includes(target.civId)) return false;
      if (!config.requireActivePressureForWeakCiv) return true;
      return (stalledWarRoundsByHunter.get(c.civId) ?? 0) <= maxStall;
    });
    if (!pressed) total.mistakes += 1;
  }
}

export function scoreAIQuality(
  samples: readonly CampaignRoundSample[],
  config: ScorecardConfig = DEFAULT_SCORECARD_CONFIG,
): AIQualityScorecard {
  const tracks = new Map<string, CivTrack>();
  const weak: ScorecardCount = { mistakes: 0, opportunities: 0 };
  const stalledWarRoundsByHunter = new Map<string, number>();
  let previousSample: CampaignRoundSample | null = null;
  let aiCivRounds = 0;

  samples.forEach((sample, roundIndex) => {
    for (const row of sample.civs) {
      if (row.isHuman) continue;
      let track = tracks.get(row.civId);
      if (!track) {
        track = { counts: emptyCounts(), settlerAge: new Map(), previous: null, lastTechChangeRound: null };
        tracks.set(row.civId, track);
      }
      if (activeAi(row)) {
        aiCivRounds += 1;
        scoreCivRound(track, row, roundIndex, config);
      }
      track.previous = row;
    }
    scoreWeakCivs(sample, previousSample, roundIndex, config, stalledWarRoundsByHunter, weak);
    previousSample = sample;
  });

  const totals = emptyCounts();
  for (const track of tracks.values()) {
    for (const id of SCORECARD_CATEGORY_IDS) {
      totals[id].mistakes += track.counts[id].mistakes;
      totals[id].opportunities += track.counts[id].opportunities;
    }
  }
  totals['weak-civ-ignored'] = weak;

  const categories = Object.fromEntries(SCORECARD_CATEGORY_IDS.map(id => {
    const { mistakes, opportunities } = totals[id];
    return [id, { mistakes, opportunities, ratePer100: opportunities === 0 ? 0 : round3((100 * mistakes) / opportunities) }];
  })) as Record<ScorecardCategoryId, ScorecardCategory>;

  const lastAi = (samples[samples.length - 1]?.civs ?? []).filter(c => !c.isHuman);
  const mean = (values: number[]): number => (values.length === 0 ? 0 : round3(values.reduce((a, b) => a + b, 0) / values.length));

  return {
    mistakeIndex: round3(SCORECARD_CATEGORY_IDS.reduce((sum, id) => sum + categories[id].ratePer100, 0)),
    categories,
    perCiv: [...tracks.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([civId, track]) => ({ civId, categories: track.counts })),
    outcomes: {
      aiCivRounds,
      aiCivsAtEnd: lastAi.length,
      aiCivsEliminated: lastAi.filter(c => c.isEliminated).length,
      meanAiCitiesAtEnd: mean(lastAi.map(c => c.cities)),
      meanAiCompletedTechsAtEnd: mean(lastAi.map(c => c.completedTechs)),
      aiCapturesMade: lastAi.reduce((sum, c) => sum + c.capturesMade, 0),
      aiCapturesSuffered: lastAi.reduce((sum, c) => sum + c.capturesSuffered, 0),
    },
  };
}

export interface ScorecardSummaryEntry {
  scenario: string;
  challenge: string;
  scorecard: AIQualityScorecard;
}

export interface PooledScorecard {
  mistakeIndex: number;
  categories: Record<ScorecardCategoryId, ScorecardCategory>;
}

export interface ScorecardSummary {
  /** Every scenario pooled: mistakes and opportunities summed per category before rates are taken. */
  matrix: PooledScorecard;
  /** The same pooling per challenge tier, so Explorer's deliberate gentleness is read on its own. */
  byChallenge: Record<string, PooledScorecard>;
  byScenario: Array<{ scenario: string; challenge: string; mistakeIndex: number }>;
}

function pool(cards: readonly AIQualityScorecard[]): PooledScorecard {
  const categories = Object.fromEntries(SCORECARD_CATEGORY_IDS.map(id => {
    const mistakes = cards.reduce((sum, card) => sum + card.categories[id].mistakes, 0);
    const opportunities = cards.reduce((sum, card) => sum + card.categories[id].opportunities, 0);
    return [id, { mistakes, opportunities, ratePer100: opportunities === 0 ? 0 : round3((100 * mistakes) / opportunities) }];
  })) as Record<ScorecardCategoryId, ScorecardCategory>;
  return {
    mistakeIndex: round3(SCORECARD_CATEGORY_IDS.reduce((sum, id) => sum + categories[id].ratePer100, 0)),
    categories,
  };
}

/**
 * Roll per-scenario cards up to the matrix. Pooling sums raw counts, so a long scenario weighs more than a short one,
 * exactly as its extra rounds give the AI more chances to err. The #1934 "5x" comparison reads `matrix.mistakeIndex`.
 */
export function summarizeScorecards(entries: readonly ScorecardSummaryEntry[]): ScorecardSummary {
  const sorted = [...entries].sort((a, b) => a.scenario.localeCompare(b.scenario));
  const challenges = [...new Set(sorted.map(e => e.challenge))].sort();
  return {
    matrix: pool(sorted.map(e => e.scorecard)),
    byChallenge: Object.fromEntries(challenges.map(challenge =>
      [challenge, pool(sorted.filter(e => e.challenge === challenge).map(e => e.scorecard))])),
    byScenario: sorted.map(e => ({ scenario: e.scenario, challenge: e.challenge, mistakeIndex: e.scorecard.mistakeIndex })),
  };
}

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

// --- Scorecard v2 (#2306): what the AI does well, and how the other world actors behave ---

/** v1's categories, with a war nobody fights no longer counting as pressure on a weak civilization. */
export const SCORECARD_V2_CONFIG: ScorecardConfig = {
  ...DEFAULT_SCORECARD_CONFIG,
  requireActivePressureForWeakCiv: true,
  paperWarStallRounds: 15,
};

export type ActorKind = 'barbarian' | 'beast' | 'pirate' | 'city-state' | 'rebel';

/** One non-major unit through one round. Distances are to its camp, lair or city; null when it has none. */
export interface ActorUnitRound {
  id: string;
  kind: ActorKind;
  ownerId: string;
  healthBefore: number;
  healthAfter: number;
  moved: boolean;
  attacked: boolean;
  /** #2312: a rebel band that burned something, or ends the round beside a city. */
  pressing?: boolean;
  homeDistanceBefore: number | null;
  homeDistanceAfter: number | null;
}

/** One round's competence facts, as plain data (`competence-observer.ts` reads them off two states and the events). */
export interface CompetenceRound {
  civs: Array<{ civId: string; living: boolean; rivalsLiving: boolean; rivalInSight: boolean; cities: number; completedTechs: number }>;
  /** Enemy cities a civilization has at least two soldiers close to. */
  sieges: Array<{ civId: string; cityId: string }>;
  captures: Array<{ civId: string; cityId: string }>;
  attacks: Array<{ civId: string; defenderId: string; killed: boolean }>;
  actorUnits: ActorUnitRound[];
  cityStates: Array<{ id: string; garrisoned: boolean }>;
  camps: Array<{ campId: string; archetype: string; objective: string }>;
}

export const COMPETENCE_CATEGORY_IDS = [
  'siegeConversionRate', 'reconContactRate', 'focusFireKillEfficiency', 'victoryMomentum', 'actionFamilyCoverage',
] as const;

export const NPC_HEALTH_IDS = [
  'beastRegenRetreatRate', 'pirateRaidAndRelocationRate', 'barbarianZeroStrayFreezeRate', 'archetypeDivergence',
  'minorCivGarrisonIntegrity', 'rebelActiveEngagementRate',
] as const;

export type CompetenceCategoryId = typeof COMPETENCE_CATEGORY_IDS[number];
export type NpcHealthId = typeof NPC_HEALTH_IDS[number];

export interface RateScore {
  hits: number;
  opportunities: number;
  /** 0 to 100, higher is better; null when nothing gave the chance, which is not the same as failing it. */
  score: number | null;
}

/** Rounds in one momentum window. */
const MOMENTUM_WINDOW = 10;
/** A wounded beast is one below this health. */
const BEAST_WOUNDED_HEALTH = 60;
/** A barbarian this far from every camp, still for this many rounds without fighting, is frozen. */
const STRAY_DISTANCE = 3;
const FROZEN_ROUNDS = 5;
/** A pirate faction should raid or move at least once in each window of this many rounds. */
const PIRATE_WINDOW = 10;

function rate(hits: number, opportunities: number): RateScore {
  return { hits, opportunities, score: opportunities === 0 ? null : round3((100 * hits) / opportunities) };
}

/** Pooled counts from any number of games: add the hits and opportunities, then take the rate. */
export function poolRates<K extends string>(ids: readonly K[], cards: ReadonlyArray<Record<K, RateScore>>): Record<K, RateScore> {
  return Object.fromEntries(ids.map(id => [id, rate(
    round3(cards.reduce((sum, card) => sum + card[id].hits, 0)),
    cards.reduce((sum, card) => sum + card[id].opportunities, 0),
  )])) as Record<K, RateScore>;
}

export function scoreCompetence(
  rounds: readonly CompetenceRound[],
  usedFamilies: readonly string[],
  allFamilies: readonly string[],
  civIds?: readonly string[],
): Record<CompetenceCategoryId, RateScore> {
  const scored = (civId: string): boolean => civIds === undefined || civIds.includes(civId);
  const sieges = new Set<string>();
  const taken = new Set<string>();
  const attacked = new Set<string>();
  const killed = new Set<string>();
  let sightRounds = 0;
  let sighted = 0;
  for (const round of rounds) {
    for (const { civId, cityId } of round.sieges) if (scored(civId)) sieges.add(`${civId} ${cityId}`);
    for (const { civId, cityId } of round.captures) {
      if (!scored(civId)) continue;
      sieges.add(`${civId} ${cityId}`);
      taken.add(`${civId} ${cityId}`);
    }
    for (const attack of round.attacks) {
      if (!scored(attack.civId)) continue;
      attacked.add(`${attack.civId} ${attack.defenderId}`);
      if (attack.killed) killed.add(`${attack.civId} ${attack.defenderId}`);
    }
    for (const civ of round.civs) {
      if (!scored(civ.civId) || !civ.living || !civ.rivalsLiving) continue;
      sightRounds += 1;
      if (civ.rivalInSight) sighted += 1;
    }
  }

  let windows = 0;
  let progressed = 0;
  for (let start = 0; start + MOMENTUM_WINDOW < rounds.length; start += MOMENTUM_WINDOW) {
    const end = start + MOMENTUM_WINDOW;
    for (const before of rounds[start]!.civs) {
      if (!scored(before.civId) || !before.living) continue;
      const after = rounds[end]!.civs.find(civ => civ.civId === before.civId);
      windows += 1;
      const captured = rounds.slice(start + 1, end + 1).some(round => round.captures.some(c => c.civId === before.civId));
      if (after && (captured || after.cities > before.cities || after.completedTechs > before.completedTechs)) progressed += 1;
    }
  }

  return {
    siegeConversionRate: rate(taken.size, sieges.size),
    reconContactRate: rate(sighted, sightRounds),
    focusFireKillEfficiency: rate(killed.size, attacked.size),
    victoryMomentum: rate(progressed, windows),
    actionFamilyCoverage: rate(allFamilies.filter(family => usedFamilies.includes(family)).length, allFamilies.length),
  };
}

/** Mean total-variation distance between each pair of camp archetypes' objective mixes: 0 alike, 100 disjoint. */
function archetypeDivergence(rounds: readonly CompetenceRound[]): RateScore {
  const mixes = new Map<string, Map<string, number>>();
  for (const round of rounds) {
    for (const camp of round.camps) {
      const mix = mixes.get(camp.archetype) ?? new Map<string, number>();
      mix.set(camp.objective, (mix.get(camp.objective) ?? 0) + 1);
      mixes.set(camp.archetype, mix);
    }
  }
  const shares = [...mixes.values()].map(mix => {
    const total = [...mix.values()].reduce((sum, count) => sum + count, 0);
    return new Map([...mix].map(([objective, count]) => [objective, count / total]));
  });
  let distance = 0;
  let pairs = 0;
  shares.forEach((left, index) => {
    for (const right of shares.slice(index + 1)) {
      const objectives = new Set([...left.keys(), ...right.keys()]);
      distance += [...objectives].reduce((sum, o) => sum + Math.abs((left.get(o) ?? 0) - (right.get(o) ?? 0)), 0) / 2;
      pairs += 1;
    }
  });
  return rate(round3(distance), pairs);
}

export function scoreNpcHealth(rounds: readonly CompetenceRound[]): Record<NpcHealthId, RateScore> {
  const empty = () => ({ hits: 0, opportunities: 0 });
  const tally = { beast: empty(), barbarian: empty(), cityState: empty(), rebel: empty() };
  const note = (key: keyof typeof tally, hit: boolean): void => {
    tally[key].opportunities += 1;
    if (hit) tally[key].hits += 1;
  };
  const still = new Map<string, number>();
  const pirateWindows = new Map<string, boolean>();

  rounds.forEach((round, index) => {
    for (const cityState of round.cityStates) note('cityState', cityState.garrisoned);
    for (const unit of round.actorUnits) {
      const active = unit.moved || unit.attacked;
      // One killed before it did anything had no turn to judge (#2311); one that died attacking chose to.
      if (unit.kind === 'beast' && unit.healthBefore < BEAST_WOUNDED_HEALTH && (unit.healthAfter > 0 || unit.attacked)) {
        const homeward = unit.homeDistanceBefore !== null && unit.homeDistanceAfter !== null
          && (unit.homeDistanceAfter < unit.homeDistanceBefore || unit.homeDistanceBefore === 0);
        note('beast', unit.healthAfter > unit.healthBefore || homeward);
      }
      if (unit.kind === 'barbarian') {
        const stray = !active && (unit.homeDistanceAfter ?? Number.POSITIVE_INFINITY) > STRAY_DISTANCE;
        const streak = stray ? (still.get(unit.id) ?? 0) + 1 : 0;
        still.set(unit.id, streak);
        note('barbarian', streak < FROZEN_ROUNDS);
      }
      if (unit.kind === 'rebel') note('rebel', active || unit.pressing === true);
      if (unit.kind === 'pirate') {
        const window = `${unit.ownerId} ${Math.floor(index / PIRATE_WINDOW)}`;
        pirateWindows.set(window, (pirateWindows.get(window) ?? false) || active);
      }
    }
  });

  return {
    beastRegenRetreatRate: rate(tally.beast.hits, tally.beast.opportunities),
    pirateRaidAndRelocationRate: rate([...pirateWindows.values()].filter(Boolean).length, pirateWindows.size),
    barbarianZeroStrayFreezeRate: rate(tally.barbarian.hits, tally.barbarian.opportunities),
    archetypeDivergence: archetypeDivergence(rounds),
    minorCivGarrisonIntegrity: rate(tally.cityState.hits, tally.cityState.opportunities),
    rebelActiveEngagementRate: rate(tally.rebel.hits, tally.rebel.opportunities),
  };
}

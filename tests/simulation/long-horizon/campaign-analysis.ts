/**
 * #1005 — pure analysis of a long-horizon campaign.
 *
 * `analyzeCampaign` takes the plain-data `CampaignRoundSample[]` a campaign
 * produced and returns liveness / progress / envelope findings. It reads NOTHING
 * but the samples — no `GameState`, no clock, no filesystem — so:
 *
 *  - the same samples always yield the same report (the deterministic artifact
 *    is built from this), and
 *  - every detector can be unit-tested against a hand-built synthetic series,
 *    which is how the "an injected stall is detected" regression works without a
 *    single test-only hook in production code.
 *
 * Thresholds live in `DEFAULT_CAMPAIGN_ANALYSIS_CONFIG`. Each was measured
 * against `main`'s own campaign output and then given headroom — the measured
 * value and the multiplier are in the comment beside it. A detector that would
 * need a *different* threshold per challenge tier is a wrong detector: fix the
 * detector, never fork the threshold.
 */
import { noUsefulRush, type CampaignRoundSample, type CampaignCivSample } from '../campaign-sample';
import { classifyProductionIdleState } from '../ai-production-continuity';

export { classifyProductionIdleState, type ProductionIdleState } from '../ai-production-continuity';

export type CampaignFindingCode =
  | 'no-research-choice'
  | 'production-idle'
  | 'tech-frozen'
  | 'expansion-frozen'
  | 'gold-hoard'
  | 'unit-count-runaway'
  | 'plan-stuck'
  | 'stagnant-war'
  | 'eliminated-resurrection';

export interface CampaignFinding {
  code: CampaignFindingCode;
  civId?: string;
  detail: string;
  firstRound: number;
  lastRound: number;
}

export interface CampaignObservation {
  code: string;
  detail: string;
}

export interface CampaignAnalysisConfig {
  /** consecutive rounds a living AI civ may sit with no research selected while techs are available */
  noResearchChoiceRounds: number;
  /** consecutive rounds every one of a living AI civ's cities may hold an empty production queue */
  productionIdleRounds: number;
  /** consecutive rounds a living AI civ may complete no technology while research is available */
  techFrozenRounds: number;
  /** consecutive non-decreasing gold balances without a recorded purchase tolerated... */
  goldHoardRounds: number;
  /** ...if gold also rose by at least this much across that window (both conditions required) */
  goldHoardAbsoluteRise: number;
  /** end-of-campaign unit-count growth (over first living round) that counts as a runaway force, when city count never grew */
  unitRunawayGrowthWithFlatCities: number;
  unitRunawayFlatCityMinRounds: number;
  /** a single round's max plan-no-progress span that counts as a wedged plan */
  planStuckRounds: number;
  /** consecutive rounds of an unchanged non-empty war set with no capture and no peace event */
  stagnantWarRounds: number;
  /** super-linear round-work growth ratio worth an (informational) observation */
  roundWorkGrowthObservationRatio: number;
}

export const DEFAULT_CAMPAIGN_ANALYSIS_CONFIG: CampaignAnalysisConfig = {
  // Measured on main: a healthy AI never sits >1 round with no active research AND no technology completed
  // that round, once it has a city. 6 = generous (should be structurally impossible past turn ~3). Rounds in
  // which a technology completes do not count (#1479: late-game single-round completions sample as "no active
  // research" and are the opposite of a stall).
  noResearchChoiceRounds: 6,
  // Measured over the full 9-scenario matrix on main: a plan-driven AI's
  // all-cities-idle streak stays in the low single digits; 12 = comfortable
  // headroom. (The F1-stalled AI on main idles 67-172 rounds — this fires on it.)
  productionIdleRounds: 12,
  // Measured over the full matrix: the longest gap between completed techs for a
  // living AI with research available was under 45 rounds. 70 keeps a real
  // headroom while still catching a permanent research halt. Never fired on main.
  techFrozenRounds: 70,
  // Measured on main F1 case: gold rose from 22 to ~2900 across ~240 rounds,
  // never decreasing. A healthy AI's gold oscillates as it buys. 60 consecutive
  // non-decreasing rounds AND a >600 rise together is a strong "not spending".
  goldHoardRounds: 60,
  goldHoardAbsoluteRise: 600,
  // Measured over the full matrix: an F1-stalled AI on small/medium/large keeps
  // 1-2 units all game (Δ ~1). Only `lh-late-era-medium` runs away — every Era-9
  // AI ends 30-77 units above its first living round while never founding a 2nd
  // city (F3). 25 sits far above the healthy Δ and far below the runaway Δ.
  unitRunawayGrowthWithFlatCities: 25,
  // #1693: the shortest flat-city stretch judged for runaway growth (the old whole-campaign rule's 40-round floor).
  unitRunawayFlatCityMinRounds: 40,
  // The fixture's own assertPlanInvariants already throws past expiry+1; a
  // 20-round no-progress span is well inside that and still clearly wedged.
  planStuckRounds: 20,
  // A 40-round war with zero captures either way, an unchanged war set and no
  // peace-requested/peace-made event is stagnation, not a legitimate long war.
  stagnantWarRounds: 40,
  // Informational only — #1007 owns real budgets. Flag >3x work growth for a 2x
  // entity growth.
  roundWorkGrowthObservationRatio: 3,
};

export interface CampaignReport {
  summary: {
    rounds: number;
    firstTurn: number;
    lastTurn: number;
    lastEra: number;
    terminated: boolean;
    winner: string | null;
    gameOverReason: string | null;
    livingCivIdsAtEnd: string[];
    eliminatedCivIdsAtEnd: string[];
    /** #419: campaign-level espionage activity, summed across the run. */
    espionage: {
      spyMissionsStarted: number;
      spyMissionMix: Record<string, number>;
      operationsLanded: number;
      operationMix: Record<string, number>;
      operationsSuffered: number;
      incidentsTraced: number;
      wentPublic: number;
      spiesCaptured: number;
      spiesTurned: number;
      spiesExpelled: number;
      spiesExecuted: number;
      /** Event-type counts are a deterministic proxy for espionage notification volume. */
      eventsByType: Record<string, number>;
    };
  };
  // Per-civ END state (the whole block is "at end", so no `AtEnd` suffixes).
  perCiv: Array<{
    civId: string;
    isHuman: boolean;
    living: boolean;
    eliminated: boolean;
    cities: number;
    population: number;
    units: number;
    completedTechs: number;
    civEra: number;
    gold: number;
    capturesMade: number;
    capturesSuffered: number;
    peaceEventsInvolvingCiv: number;
    warDeclarationsInvolvingCiv: number;
    maxPlanNoProgressRounds: number;
    // #419: cumulative espionage activity for this civ.
    spyMissionsStarted: number;
    operationsLanded: number;
    operationsSuffered: number;
    incidentsTraced: number;
    wentPublic: number;
    spiesCaptured: number;
    spiesTurned: number;
    spiesExpelled: number;
    spiesExecuted: number;
    spies: number;
    maxSpies: number;
    spyStatusCounts: Record<string, number>;
  }>;
  findings: CampaignFinding[];
  observations: CampaignObservation[];
}

type CivSeries = { civId: string; isHuman: boolean; rows: CampaignCivSample[]; rounds: number[] };

function perCivSeries(samples: readonly CampaignRoundSample[]): CivSeries[] {
  const byCiv = new Map<string, CivSeries>();
  for (const sample of samples) {
    for (const civ of sample.civs) {
      let series = byCiv.get(civ.civId);
      if (!series) {
        series = { civId: civ.civId, isHuman: civ.isHuman, rows: [], rounds: [] };
        byCiv.set(civ.civId, series);
      }
      series.rows.push(civ);
      series.rounds.push(sample.round);
    }
  }
  return [...byCiv.values()].sort((a, b) => a.civId.localeCompare(b.civId));
}

/**
 * Longest run of consecutive indices `[i, j]` where `predicate(row)` holds for
 * every row in the run. Returns `null` if no run reaches `minLength`.
 */
function longestRun(
  series: CivSeries,
  minLength: number,
  predicate: (row: CampaignCivSample, index: number) => boolean,
): { firstRound: number; lastRound: number; length: number } | null {
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let i = 0; i < series.rows.length; i += 1) {
    if (predicate(series.rows[i]!, i)) {
      if (runStart === -1) runStart = i;
      const len = i - runStart + 1;
      if (len > bestLen) {
        bestLen = len;
        bestStart = runStart;
      }
    } else {
      runStart = -1;
    }
  }
  if (bestLen < minLength) return null;
  return {
    firstRound: series.rounds[bestStart]!,
    lastRound: series.rounds[bestStart + bestLen - 1]!,
    length: bestLen,
  };
}

function activeAiRow(row: CampaignCivSample): boolean {
  return !row.isHuman && row.living && !row.isEliminated;
}

/**
 * `no-research-choice`: a living AI civ ends consecutive rounds with no active technology, a technology available,
 * and **no technology completed in that round** (#1479).
 *
 * `hasCurrentResearch: false` is not by itself evidence that the AI chose nothing. The only writers of
 * `TechState.currentResearch` are `processResearch` — which promotes the queued successor, or leaves `null` when it
 * has just completed the active technology — and `createTechState`; nothing else clears it. A civ that starts a
 * technology at the top of the round and finishes it in the same round therefore samples as `null` with techs still
 * available, and `getAvailableTechs` is read AFTER the round (so it also counts whatever that completion unlocked).
 * That is the normal late-game shape once science exceeds a remaining technology's cost: on deterministic
 * `lh-veteran-large` (main `3962a5ff`), ai-3 was flagged for rounds 490-496 while completing ELEVEN technologies
 * (246 -> 257). `applyAIResearch` started a new one in rounds 491-496, round 490 already had an active technology
 * whose completion made the #1413 overflow guard queue its successor, and every one of those rounds finished at
 * least one technology. The old predicate reported that as a 7-round stall.
 *
 * `completedTechs` is cumulative in the sample, so "rose since the previous round" is exactly "a technology completed
 * in this round". A round with a completion proves the civ had research running — either chosen this round or carried
 * in — so it cannot be a round in which the civ had a choice and made none. A round with no completion and no active
 * research is the only shape this detector exists to catch.
 */
function detectNoResearchChoice(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    const run = longestRun(civ, config.noResearchChoiceRounds, (row, index) =>
      // The first sample has no previous round to compare a cumulative count against; it can never anchor a run.
      index > 0
      && row.completedTechs === civ.rows[index - 1]!.completedTechs
      && activeAiRow(row) && row.cities > 0 && !row.hasCurrentResearch && row.availableTechCount > 0);
    if (run) {
      findings.push({
        code: 'no-research-choice',
        civId: civ.civId,
        detail: `no research selected for ${run.length} consecutive rounds with techs available`,
        firstRound: run.firstRound,
        lastRound: run.lastRound,
      });
    }
  }
  return findings;
}

/**
 * `production-idle`: every city of a living AI civ has an empty queue AND none converts its output through
 * `City.idleProduction` (#1406) -- i.e. output is suspected to be thrown away. A queue-empty city that converts
 * to gold/science is the intended fallback, not waste, so all-converting and mixed streaks do not fire (#1407).
 * Without per-round accounting this is a snapshot-based suspicion; when a sample carries `production` the round must
 * also have discarded output (exact, measured at the source).
 */
function detectProductionIdle(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    const run = longestRun(civ, config.productionIdleRounds, row =>
      activeAiRow(row) && classifyProductionIdleState(row) === 'all-unconverted-empty'
        // Exact accounting (#1407 phase 3) beats the end-of-round snapshot: a queue emptied by a one-turn completion
        // discarded nothing. A sample without accounting stays a suspicion, as before.
        && (row.production === undefined || row.production.discarded > 0));
    if (run) {
      findings.push({
        code: 'production-idle',
        civId: civ.civId,
        detail: `every city idle and unconverted for ${run.length} consecutive rounds`,
        firstRound: run.firstRound,
        lastRound: run.lastRound,
      });
    }
  }
  return findings;
}

/**
 * `tech-frozen`: a living AI civ completes NO technology for a long run while it
 * still has research available. Deliberately NOT a `population-frozen` twin — a
 * one-city city legitimately sits at its population ceiling for a long time, and
 * there is no sample-derivable "this civ has room to grow" gate, so a frozen
 * population is not on its own a bug. `availableTechCount > 0` is exactly that
 * gate for research.
 */
function detectTechFrozen(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    let anchorIndex = -1;
    let anchorValue = Number.NaN;
    let bestStart = -1;
    let bestLen = 0;
    for (let i = 0; i < civ.rows.length; i += 1) {
      const row = civ.rows[i]!;
      const hasRoomToTech = row.availableTechCount > 0 || row.hasCurrentResearch;
      if (!activeAiRow(row) || !hasRoomToTech) {
        anchorIndex = -1;
        continue;
      }
      if (anchorIndex === -1 || row.completedTechs !== anchorValue) {
        anchorIndex = i;
        anchorValue = row.completedTechs;
        continue;
      }
      const len = i - anchorIndex + 1;
      if (len > bestLen) {
        bestLen = len;
        bestStart = anchorIndex;
      }
    }
    if (bestLen >= config.techFrozenRounds) {
      findings.push({
        code: 'tech-frozen',
        civId: civ.civId,
        detail: `completed-tech count held at ${civ.rows[bestStart]!.completedTechs} for ${bestLen} rounds`,
        firstRound: civ.rounds[bestStart]!,
        lastRound: civ.rounds[bestStart + bestLen - 1]!,
      });
    }
  }
  return findings;
}

function detectExpansionFrozen(series: CivSeries[]): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    const activeRows = civ.rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => activeAiRow(row));
    if (activeRows.length < 2) continue;
    const startCities = activeRows[0]!.row.cities;
    const everGrew = activeRows.some(({ row }) => row.cities > startCities);
    // Only a signal if the civ actually survived a long stretch — a civ wiped
    // out early legitimately never expanded.
    if (!everGrew && activeRows.length >= 40) {
      findings.push({
        code: 'expansion-frozen',
        civId: civ.civId,
        detail: `city count never rose above ${startCities} across ${activeRows.length} living rounds`,
        firstRound: civ.rounds[activeRows[0]!.index]!,
        lastRound: civ.rounds[activeRows[activeRows.length - 1]!.index]!,
      });
    }
  }
  return findings;
}

/**
 * `unit-count-runaway`: a living AI civ whose unit count balloons over a long stretch in which its city count never
 * changed. A sane civ's army scales with its cities/economy; a 30-80 unit stack it never expanded to support is a
 * spawn/economy bug (late-game work blowup, `#1005`'s stated target). Distinct from `expansion-frozen` (which is
 * about cities not growing) — a civ can be expansion-frozen with 1 unit.
 *
 * #1693: this used to require that the city count NEVER grew in the whole campaign, so a civ that founded its
 * cities early and then piled up units for 170 rounds (28 to 330 units at 4 cities: stranded expeditions and
 * transports) was invisible to it. It now judges the stretch since the city count last changed, when that stretch
 * is at least `unitRunawayFlatCityMinRounds` long: growth from its first to its last round, against
 * `unitRunawayGrowthWithFlatCities` per city. A transient spike that resolves, and an army still growing with an
 * expanding empire, do not fire.
 */
function detectUnitCountRunaway(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    const activeRows = civ.rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => activeAiRow(row));
    if (activeRows.length < config.unitRunawayFlatCityMinRounds) continue;
    const last = activeRows[activeRows.length - 1]!;
    let start = activeRows.length - 1;
    while (start > 0 && activeRows[start - 1]!.row.cities === last.row.cities) start -= 1;
    if (activeRows.length - start < config.unitRunawayFlatCityMinRounds) continue;
    const first = activeRows[start]!;
    const unitGrowth = last.row.units - first.row.units;
    // Per city: a one-city civ keeps the original 25-unit bound; a mature empire may field an army that scales with it.
    if (unitGrowth >= config.unitRunawayGrowthWithFlatCities * Math.max(1, first.row.cities)) {
      findings.push({
        code: 'unit-count-runaway',
        civId: civ.civId,
        detail: `units grew from ${first.row.units} to ${last.row.units} `
          + `while city count stayed at ${first.row.cities}`,
        firstRound: civ.rounds[first.index]!,
        lastRound: civ.rounds[last.index]!,
      });
    }
  }
  return findings;
}

function detectGoldHoard(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
  observations: CampaignObservation[],
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    let start = 0;
    let bestStart = -1;
    let bestLen = 0;
    for (let i = 1; i <= civ.rows.length; i += 1) {
      const row = civ.rows[i];
      const prev = civ.rows[i - 1]!;
      if (row && activeAiRow(row) && activeAiRow(prev)
        && row.gold >= prev.gold
        && (row.rushGoldSpent ?? 0) === 0
        && (row.contestGoldSpent ?? 0) === 0) continue;

      // Close the whole streak before comparing lengths. A longer flat or fully
      // explained run must not mask a shorter run containing a missed purchase.
      const first = start;
      start = i;
      const len = i - first;
      const rise = prev.gold - civ.rows[first]!.gold;
      if (len < config.goldHoardRounds || rise < config.goldHoardAbsoluteRise) continue;

      // The first balance is the baseline. Check every decision AFTER that balance.
      const decisions = civ.rows.slice(first + 1, i);
      if (decisions.every(noUsefulRush)) {
        const skips: Record<string, number> = {};
        for (const decision of decisions) addCounts(skips, decision.rushOptions);
        observations.push({
          code: 'gold-surplus',
          detail: `${civ.civId} rounds ${civ.rounds[first]}–${civ.rounds[i - 1]} gained ${rise} with no useful rush purchase. ${JSON.stringify(skips)}`,
        });
      } else if (len > bestLen) {
        bestLen = len;
        bestStart = first;
      }
    }
    if (bestLen >= config.goldHoardRounds) {
      const rise = civ.rows[bestStart + bestLen - 1]!.gold - civ.rows[bestStart]!.gold;
      findings.push({
        code: 'gold-hoard',
        civId: civ.civId,
        detail: `gold never fell across ${bestLen} rounds and rose by ${rise}`,
        firstRound: civ.rounds[bestStart]!,
        lastRound: civ.rounds[bestStart + bestLen - 1]!,
      });
    }
  }
  return findings;
}

function detectPlanStuck(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    let firstRound = -1;
    let lastRound = -1;
    let worst = 0;
    for (let i = 0; i < civ.rows.length; i += 1) {
      const row = civ.rows[i]!;
      if (activeAiRow(row) && row.maxPlanNoProgressRounds > config.planStuckRounds) {
        if (firstRound === -1) firstRound = civ.rounds[i]!;
        lastRound = civ.rounds[i]!;
        worst = Math.max(worst, row.maxPlanNoProgressRounds);
      }
    }
    if (firstRound !== -1) {
      findings.push({
        code: 'plan-stuck',
        civId: civ.civId,
        detail: `a plan sat ${worst} rounds without progress`,
        firstRound,
        lastRound,
      });
    }
  }
  return findings;
}

function detectStagnantWar(
  series: CivSeries[],
  config: CampaignAnalysisConfig,
): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    if (civ.isHuman) continue;
    let runStart = -1;
    let bestStart = -1;
    let bestLen = 0;
    let bestKey = '';
    for (let i = 0; i < civ.rows.length; i += 1) {
      const row = civ.rows[i]!;
      const start = runStart === -1 ? null : civ.rows[runStart]!;
      const continues = activeAiRow(row)
        && row.atWarWith.length > 0
        && start !== null
        && row.atWarWith.join(',') === start.atWarWith.join(',')
        && row.capturesMade === start.capturesMade
        && row.capturesSuffered === start.capturesSuffered
        && row.peaceEventsInvolvingCiv === start.peaceEventsInvolvingCiv;
      if (runStart !== -1 && continues) {
        const len = i - runStart + 1;
        if (len > bestLen) {
          bestLen = len;
          bestStart = runStart;
          bestKey = start!.atWarWith.join(', ');
        }
      } else if (activeAiRow(row) && row.atWarWith.length > 0) {
        runStart = i;
      } else {
        runStart = -1;
      }
    }
    if (bestLen >= config.stagnantWarRounds) {
      findings.push({
        code: 'stagnant-war',
        civId: civ.civId,
        detail: `at war with ${bestKey} for ${bestLen} rounds with no capture, no war-set change and no peace event`,
        firstRound: civ.rounds[bestStart]!,
        lastRound: civ.rounds[bestStart + bestLen - 1]!,
      });
    }
  }
  return findings;
}

function detectEliminatedResurrection(series: CivSeries[]): CampaignFinding[] {
  const findings: CampaignFinding[] = [];
  for (const civ of series) {
    let eliminatedAt = -1;
    for (let i = 0; i < civ.rows.length; i += 1) {
      const row = civ.rows[i]!;
      if (row.isEliminated && eliminatedAt === -1) eliminatedAt = i;
      if (eliminatedAt !== -1 && (row.cities > 0 || row.units > 0)) {
        findings.push({
          code: 'eliminated-resurrection',
          civId: civ.civId,
          detail: `regained ${row.cities} cities / ${row.units} units after elimination`,
          firstRound: civ.rounds[eliminatedAt]!,
          lastRound: civ.rounds[i]!,
        });
        break;
      }
    }
  }
  return findings;
}

function roundWorkObservations(
  samples: readonly CampaignRoundSample[],
  config: CampaignAnalysisConfig,
): CampaignObservation[] {
  if (samples.length < 20) return [];
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const entityGrowth = (last.totalUnits + last.totalCities)
    / Math.max(1, first.totalUnits + first.totalCities);
  const byteGrowth = last.stateBytesBeforeRound / Math.max(1, first.stateBytesBeforeRound);
  const observations: CampaignObservation[] = [
    {
      code: 'round-work-growth',
      detail: `entities x${entityGrowth.toFixed(2)}, state bytes x${byteGrowth.toFixed(2)} `
        + `over ${samples.length} samples`,
    },
  ];
  // Divide by max(entityGrowth, 1): if entities did not grow at all, a ballooning
  // state is the worst case, not an excused one.
  if (byteGrowth / Math.max(entityGrowth, 1) > config.roundWorkGrowthObservationRatio) {
    observations.push({
      code: 'round-work-blowup',
      detail: `state grew x${byteGrowth.toFixed(2)} for only x${entityGrowth.toFixed(2)} entities `
        + '— investigate for #1007',
    });
  }
  return observations;
}

function addCounts(target: Record<string, number>, source: Record<string, number> | undefined): void {
  for (const [key, count] of Object.entries(source ?? {})) {
    target[key] = (target[key] ?? 0) + count;
  }
}

function espionageSummary(samples: readonly CampaignRoundSample[]): CampaignReport['summary']['espionage'] {
  const last = samples[samples.length - 1]!;
  const summary: CampaignReport['summary']['espionage'] = {
    spyMissionsStarted: 0,
    spyMissionMix: {},
    operationsLanded: 0,
    operationMix: {},
    operationsSuffered: 0,
    incidentsTraced: 0,
    wentPublic: 0,
    spiesCaptured: 0,
    spiesTurned: 0,
    spiesExpelled: 0,
    spiesExecuted: 0,
    eventsByType: {},
  };
  for (const civ of last.civs) {
    summary.spyMissionsStarted += civ.spyMissionsStarted ?? 0;
    summary.operationsLanded += civ.operationsLanded ?? 0;
    summary.operationsSuffered += civ.operationsSuffered ?? 0;
    summary.incidentsTraced += civ.incidentsTraced ?? 0;
    summary.wentPublic += civ.wentPublic ?? 0;
    summary.spiesCaptured += civ.spiesCaptured ?? 0;
    summary.spiesTurned += civ.spiesTurned ?? 0;
    summary.spiesExpelled += civ.spiesExpelled ?? 0;
    summary.spiesExecuted += civ.spiesExecuted ?? 0;
    addCounts(summary.spyMissionMix, civ.spyMissionsStartedByType);
    addCounts(summary.operationMix, civ.operationsLandedByType);
  }
  for (const sample of samples) addCounts(summary.eventsByType, sample.espionageEventCounts);
  return summary;
}

export function analyzeCampaign(
  samples: readonly CampaignRoundSample[],
  config: CampaignAnalysisConfig = DEFAULT_CAMPAIGN_ANALYSIS_CONFIG,
): CampaignReport {
  if (samples.length === 0) {
    throw new Error('analyzeCampaign: no samples');
  }
  const series = perCivSeries(samples);
  const last = samples[samples.length - 1]!;
  const first = samples[0]!;

  const observations = roundWorkObservations(samples, config);
  const findings: CampaignFinding[] = [
    ...detectNoResearchChoice(series, config),
    ...detectProductionIdle(series, config),
    ...detectTechFrozen(series, config),
    ...detectExpansionFrozen(series),
    ...detectGoldHoard(series, config, observations),
    ...detectUnitCountRunaway(series, config),
    ...detectPlanStuck(series, config),
    ...detectStagnantWar(series, config),
    ...detectEliminatedResurrection(series),
  ].sort((a, b) =>
    a.code.localeCompare(b.code)
    || (a.civId ?? '').localeCompare(b.civId ?? '')
    || a.firstRound - b.firstRound);

  return {
    summary: {
      rounds: samples.length,
      firstTurn: first.turn,
      lastTurn: last.turn,
      lastEra: last.era,
      terminated: last.gameOver,
      winner: last.winner,
      gameOverReason: last.gameOverReason,
      livingCivIdsAtEnd: last.civs.filter(c => c.living).map(c => c.civId).sort(),
      eliminatedCivIdsAtEnd: last.civs.filter(c => c.isEliminated).map(c => c.civId).sort(),
      espionage: espionageSummary(samples),
    },
    perCiv: last.civs.map(civ => ({
      civId: civ.civId,
      isHuman: civ.isHuman,
      living: civ.living,
      eliminated: civ.isEliminated,
      cities: civ.cities,
      population: civ.population,
      units: civ.units,
      completedTechs: civ.completedTechs,
      civEra: civ.civEra,
      gold: civ.gold,
      capturesMade: civ.capturesMade,
      capturesSuffered: civ.capturesSuffered,
      peaceEventsInvolvingCiv: civ.peaceEventsInvolvingCiv,
      warDeclarationsInvolvingCiv: civ.warDeclarationsInvolvingCiv,
      maxPlanNoProgressRounds: civ.maxPlanNoProgressRounds,
      spyMissionsStarted: civ.spyMissionsStarted ?? 0,
      operationsLanded: civ.operationsLanded ?? 0,
      operationsSuffered: civ.operationsSuffered ?? 0,
      incidentsTraced: civ.incidentsTraced ?? 0,
      wentPublic: civ.wentPublic ?? 0,
      spiesCaptured: civ.spiesCaptured ?? 0,
      spiesTurned: civ.spiesTurned ?? 0,
      spiesExpelled: civ.spiesExpelled ?? 0,
      spiesExecuted: civ.spiesExecuted ?? 0,
      spies: civ.spies ?? 0,
      maxSpies: civ.maxSpies ?? 0,
      spyStatusCounts: { ...(civ.spyStatusCounts ?? {}) },
    })).sort((a, b) => a.civId.localeCompare(b.civId)),
    findings,
    observations,
  };
}

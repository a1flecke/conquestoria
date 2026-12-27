import type { PendingEvent, CommandOutcome } from '@/kernel/event-bus';
import { requireIndex } from '@/systems/record-entry';
// Unified 3-stage Legacy Victory evaluation, milestone tracking, rewards, and resolution (#1125).
import type { Draft } from '@/kernel/immutability';
import {
  LEGACY_PATH_IDS,
  type LegacyMilestoneRecord,
  type LegacyPathId,
  type LegacyStage,
  type LegacyVictoryState,
} from '@/core/types/legacy-victory';
import { isMajorCivOwner, majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { getEconomyStatusForCiv } from './economy-system';
type GameState = Parameters<typeof getEconomyStatusForCiv>[0];
import { getLegendaryWonderDefinition } from './legendary-wonder-definitions';
import { hasAllianceTreaty, hasTreatyBetween, isAtWar } from './diplomacy-queries';
import { getLeagueForCiv } from './diplomacy-leagues';
import { computeLegacyThresholds, getLegacyPathDefinition, type LegacyThresholds } from './legacy-victory-definitions';
import { compareIds } from '@/kernel/compare';
import { getRecordedStage, hasCompetitiveFoundingRecords } from '@/systems/legacy-victory-rewards';
export {
  getLegacyTradeGoldMultiplier,
  getLegacyExtraTradeRouteCap,
  getLegacyTradeCityProductionMultiplier,
  getLegacyWonderProductionMultiplier,
  getLegacyCityGrowthMultiplier,
  getLegacyDiplomaticGainMultiplier,
  getLegacyAccordDefenseMultiplier,
} from './legacy-victory-rewards';

export interface LegacyCriterionStatus {
  readonly id: string;
  readonly label: string;
  readonly currentText: string;
  readonly met: boolean;
}

export interface LegacyPathEvaluation {
  readonly pathId: LegacyPathId;
  /** Highest stage currently satisfied by live world state (0..3). */
  readonly liveStage: LegacyStage;
  /** Highest stage ever reached by this civ on this path (persisted milestone). */
  readonly highestReachedStage: LegacyStage;
  /** Effective stage for UI display (liveStage; Stage 3 victory requires liveStage === 3). */
  readonly nextStage: 1 | 2 | 3 | null;
  /** Criteria for the next uncompleted stage (or Stage 3 criteria when won). */
  readonly criteria: readonly LegacyCriterionStatus[];
  /** Fractional completion (0..1) toward the next stage for progress bars & AI scoring. */
  readonly nextStageProgress: number;
  /** Overall 0..1 progress across all 3 stages. */
  readonly overallProgress: number;
}

export interface LegacyResolutionResult {
  readonly winnerId: string;
  readonly winners: readonly string[];
  readonly pathId: LegacyPathId;
}

function getLivingOtherMajors(state: GameState, civId: string): string[] {
  return Object.entries(state.civilizations)
    .filter(([id, civ]) => id !== civId && isMajorCivOwner(id) && !civ.isEliminated)
    .map(([id]) => id)
    .sort(compareIds);
}

function getLivingMinorIds(state: GameState): string[] {
  return Object.entries(state.minorCivs)
    .filter(([, mc]) => !mc.isDestroyed)
    .map(([id]) => id)
    .sort(compareIds);
}

function getActiveRoutesForCiv(state: GameState, civId: string) {
  if (state.civilizations[civId]?.isEliminated) return [];
  return (state.marketplace?.tradeRoutes ?? []).filter(route => {
    if (route.paused || route.cancelPending || route.endpointLost) return false;
    const fromCity = state.cities[route.fromCityId];
    return fromCity?.owner === civId;
  });
}

function countAggressiveMajorWars(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return 0;
  const majorOpponents = majorCivWarOpponentIds(civ.diplomacy.atWarWith);
  let aggressive = 0;
  for (const oppId of majorOpponents) {
    const opp = state.civilizations[oppId];
    if (!opp || opp.isEliminated) continue;
    const activeRecord = Object.values(state.wars ?? {}).find(
      war => war.endTurn === undefined
        && ((war.originalAggressorId === civId && war.originalDefenderId === oppId)
          || (war.originalAggressorId === oppId && war.originalDefenderId === civId)),
    );
    if (activeRecord) {
      if (activeRecord.originalAggressorId === civId && civ.diplomacy.warGoals?.[oppId]?.kind !== 'liberate_city') {
        aggressive += 1;
      }
    } else if (civ.diplomacy.warGoals?.[oppId]?.kind !== 'liberate_city') {
      aggressive += 1;
    }
  }
  return aggressive;
}

function evaluateEconomicPath(
  state: GameState,
  civId: string,
  livingOtherMajors: readonly string[],
  thresholds: LegacyThresholds['economic'],
): LegacyPathEvaluation {
  const civ = state.civilizations[civId];
  const highestReachedStage = getRecordedStage(state, civId, 'economic');
  if (!civ || civ.isEliminated) {
    return {
      pathId: 'economic',
      liveStage: 0,
      highestReachedStage,
      nextStage: 1,
      criteria: [],
      nextStageProgress: 0,
      overallProgress: 0,
    };
  }

  const activeRoutes = getActiveRoutesForCiv(state, civId);
  const foreignPartners = new Set<string>();
  const majorForeignPartners = new Set<string>();
  const livingMajorSet = new Set(livingOtherMajors);

  for (const route of activeRoutes) {
    const partnerId = route.foreignCivId ?? state.cities[route.toCityId]?.owner;
    if (!partnerId || partnerId === civId) continue;
    if (state.civilizations[partnerId]?.isEliminated || state.minorCivs[partnerId]?.isDestroyed) continue;
    foreignPartners.add(partnerId);
    if (livingMajorSet.has(partnerId)) {
      majorForeignPartners.add(partnerId);
    }
  }

  const rawNetGold = getEconomyStatusForCiv(state, civId).netGoldPerTurn;
  const netGold = Number.isFinite(rawNetGold) ? rawNetGold : 0;
  const treasury = Number.isFinite(civ.gold) ? civ.gold : 0;
  const ownedCitiesCount = Object.values(state.cities).filter(c => c.owner === civId).length;
  const tradeAgreements = civ.diplomacy.treaties.filter(t => {
    if (t.type !== 'trade_agreement') return false;
    if (t.turnsRemaining !== -1 && !(Number.isFinite(t.turnsRemaining) && t.turnsRemaining > 0)) return false;
    if (t.civA !== civId && t.civB !== civId) return false;
    const partnerId = t.civA === civId ? t.civB : t.civA;
    if (partnerId === civId) return false;
    const partner = state.civilizations[partnerId];
    return Boolean(partner) && !partner?.isEliminated;
  }).length;

  const s1Met = activeRoutes.length >= thresholds.stage1Routes
    && foreignPartners.size >= 1
    && netGold >= thresholds.stage1NetGold;

  const s2Met = s1Met
    && foreignPartners.size >= thresholds.stage2ForeignPartners
    && netGold >= thresholds.stage2NetGold
    && (treasury >= thresholds.stage2Treasury || tradeAgreements >= 2);

  const s3Met = s2Met
    && majorForeignPartners.size >= thresholds.stage3ForeignPartners
    && netGold >= thresholds.stage3NetGold
    && treasury >= thresholds.stage3Treasury
    && ownedCitiesCount >= thresholds.stage3Cities;

  const liveStage: LegacyStage = s3Met ? 3 : s2Met ? 2 : s1Met ? 1 : 0;
  const targetStage: 1 | 2 | 3 = liveStage === 0 ? 1 : liveStage === 1 ? 2 : 3;

  let criteria: LegacyCriterionStatus[];
  if (targetStage === 1) {
    criteria = [
      {
        id: 'routes',
        label: 'Active trade routes',
        currentText: `${activeRoutes.length} / ${thresholds.stage1Routes}`,
        met: activeRoutes.length >= thresholds.stage1Routes,
      },
      {
        id: 'foreign-route',
        label: 'Foreign trade partner',
        currentText: `${foreignPartners.size} / 1`,
        met: foreignPartners.size >= 1,
      },
      {
        id: 'net-gold',
        label: 'Net gold per turn',
        currentText: `+${netGold} / +${thresholds.stage1NetGold}`,
        met: netGold >= thresholds.stage1NetGold,
      },
    ];
  } else if (targetStage === 2) {
    criteria = [
      {
        id: 'foreign-partners',
        label: 'Foreign trade partners',
        currentText: `${foreignPartners.size} / ${thresholds.stage2ForeignPartners}`,
        met: foreignPartners.size >= thresholds.stage2ForeignPartners,
      },
      {
        id: 'net-gold',
        label: 'Net gold per turn',
        currentText: `+${netGold} / +${thresholds.stage2NetGold}`,
        met: netGold >= thresholds.stage2NetGold,
      },
      {
        id: 'reserve-or-agreements',
        label: `Treasury (${thresholds.stage2Treasury}g) or 2 Trade Agreements`,
        currentText: `${treasury}g / ${tradeAgreements} agreements`,
        met: treasury >= thresholds.stage2Treasury || tradeAgreements >= 2,
      },
    ];
  } else {
    criteria = [
      {
        id: 'major-partners',
        label: 'Active trade with major empires',
        currentText: `${majorForeignPartners.size} / ${thresholds.stage3ForeignPartners}`,
        met: majorForeignPartners.size >= thresholds.stage3ForeignPartners,
      },
      {
        id: 'net-gold',
        label: 'Net gold per turn',
        currentText: `+${netGold} / +${thresholds.stage3NetGold}`,
        met: netGold >= thresholds.stage3NetGold,
      },
      {
        id: 'treasury',
        label: 'Gold treasury reserve',
        currentText: `${treasury} / ${thresholds.stage3Treasury}`,
        met: treasury >= thresholds.stage3Treasury,
      },
      {
        id: 'cities',
        label: 'Developed cities',
        currentText: `${ownedCitiesCount} / ${thresholds.stage3Cities}`,
        met: ownedCitiesCount >= thresholds.stage3Cities,
      },
    ];
  }

  const metFraction = criteria.length > 0
    ? criteria.filter(c => c.met).length / criteria.length
    : 0;

  return {
    pathId: 'economic',
    liveStage,
    highestReachedStage,
    nextStage: liveStage === 3 ? null : targetStage,
    criteria,
    nextStageProgress: liveStage === 3 ? 1 : metFraction,
    overallProgress: liveStage === 3 ? 1 : (liveStage + metFraction) / 3,
  };
}

function evaluateCulturalPath(
  state: GameState,
  civId: string,
  livingOtherMajors: readonly string[],
  thresholds: LegacyThresholds['cultural'],
): LegacyPathEvaluation {
  const civ = state.civilizations[civId];
  const highestReachedStage = getRecordedStage(state, civId, 'cultural');
  if (!civ || civ.isEliminated) {
    return {
      pathId: 'cultural',
      liveStage: 0,
      highestReachedStage,
      nextStage: 1,
      criteria: [],
      nextStageProgress: 0,
      overallProgress: 0,
    };
  }

  const completedWonders = Object.entries(state.completedLegendaryWonders ?? {})
    .filter(([, record]) => record.ownerId === civId);
  const wonderEras = new Set<number>();
  for (const [wonderId] of completedWonders) {
    const def = getLegendaryWonderDefinition(wonderId);
    if (def) wonderEras.add(def.era);
  }

  const naturalWondersDiscovered = Object.values(state.wonderDiscoverers)
    .filter(discoverers => discoverers.includes(civId)).length;

  const ownedCities = Object.values(state.cities).filter(c => c.owner === civId);
  const inUnrestCount = ownedCities.filter(c => c.unrestLevel > 0).length;
  const inRevoltCount = ownedCities.filter(c => c.unrestLevel >= 2).length;
  const avgPop = ownedCities.length > 0
    ? ownedCities.reduce((sum, c) => sum + (Number.isFinite(c.population) ? Math.max(0, c.population) : 0), 0) / ownedCities.length
    : 0;

  let peacefulMajorTies = 0;
  for (const otherId of livingOtherMajors) {
    if (isAtWar(civ.diplomacy, otherId)) continue;
    if (
      hasTreatyBetween(state, civId, otherId, 'open_borders')
      || hasTreatyBetween(state, civId, otherId, 'trade_agreement')
      || hasAllianceTreaty(state, civId, otherId)
    ) {
      peacefulMajorTies += 1;
    }
  }

  const s1Met = (completedWonders.length >= thresholds.stage1Wonders || naturalWondersDiscovered >= thresholds.stage1NaturalWondersAlt)
    && ownedCities.length >= thresholds.stage1Cities
    && inUnrestCount === 0;

  const s2Met = completedWonders.length >= thresholds.stage2Wonders
    && wonderEras.size >= thresholds.stage2Eras
    && inRevoltCount === 0
    && peacefulMajorTies >= thresholds.stage2PeacefulMajors;

  const s3Met = s2Met
    && completedWonders.length >= thresholds.stage3Wonders
    && wonderEras.size >= thresholds.stage3Eras
    && ownedCities.length >= thresholds.stage3Cities
    && avgPop >= thresholds.stage3AvgPop
    && peacefulMajorTies >= thresholds.stage3PeacefulMajors;

  const liveStage: LegacyStage = s3Met ? 3 : s2Met ? 2 : s1Met ? 1 : 0;
  const targetStage: 1 | 2 | 3 = liveStage === 0 ? 1 : liveStage === 1 ? 2 : 3;

  let criteria: LegacyCriterionStatus[];
  if (targetStage === 1) {
    criteria = [
      {
        id: 'wonder-or-natural',
        label: `1 Legendary Wonder or ${thresholds.stage1NaturalWondersAlt} Natural Wonders`,
        currentText: `${completedWonders.length} Legendary / ${naturalWondersDiscovered} Natural`,
        met: completedWonders.length >= thresholds.stage1Wonders || naturalWondersDiscovered >= thresholds.stage1NaturalWondersAlt,
      },
      {
        id: 'cities',
        label: 'Thriving cities',
        currentText: `${ownedCities.length} / ${thresholds.stage1Cities}`,
        met: ownedCities.length >= thresholds.stage1Cities,
      },
      {
        id: 'stability',
        label: 'Zero cities in unrest',
        currentText: inUnrestCount === 0 ? 'All stable' : `${inUnrestCount} in unrest`,
        met: inUnrestCount === 0,
      },
    ];
  } else if (targetStage === 2) {
    criteria = [
      {
        id: 'wonders',
        label: 'Completed Legendary Wonders',
        currentText: `${completedWonders.length} / ${thresholds.stage2Wonders}`,
        met: completedWonders.length >= thresholds.stage2Wonders,
      },
      {
        id: 'eras',
        label: 'Wonders spanning distinct eras',
        currentText: `${wonderEras.size} / ${thresholds.stage2Eras}`,
        met: wonderEras.size >= thresholds.stage2Eras,
      },
      {
        id: 'peaceful-ties',
        label: 'Open peaceful ties with major empires',
        currentText: `${peacefulMajorTies} / ${thresholds.stage2PeacefulMajors}`,
        met: peacefulMajorTies >= thresholds.stage2PeacefulMajors,
      },
      {
        id: 'no-revolt',
        label: 'Zero cities in revolt',
        currentText: inRevoltCount === 0 ? 'Stable' : `${inRevoltCount} in revolt`,
        met: inRevoltCount === 0,
      },
    ];
  } else {
    criteria = [
      {
        id: 'wonders',
        label: 'Completed Legendary Wonders',
        currentText: `${completedWonders.length} / ${thresholds.stage3Wonders}`,
        met: completedWonders.length >= thresholds.stage3Wonders,
      },
      {
        id: 'eras',
        label: 'Wonders spanning distinct eras',
        currentText: `${wonderEras.size} / ${thresholds.stage3Eras}`,
        met: wonderEras.size >= thresholds.stage3Eras,
      },
      {
        id: 'thriving-cities',
        label: `Cities (${thresholds.stage3Cities}+) & avg pop (${thresholds.stage3AvgPop}+)`,
        currentText: `${ownedCities.length} cities, avg pop ${avgPop.toFixed(1)}`,
        met: ownedCities.length >= thresholds.stage3Cities && avgPop >= thresholds.stage3AvgPop && inRevoltCount === 0,
      },
      {
        id: 'peaceful-ties',
        label: 'Open peaceful ties with major empires',
        currentText: `${peacefulMajorTies} / ${thresholds.stage3PeacefulMajors}`,
        met: peacefulMajorTies >= thresholds.stage3PeacefulMajors,
      },
    ];
  }

  const metFraction = criteria.length > 0
    ? criteria.filter(c => c.met).length / criteria.length
    : 0;

  return {
    pathId: 'cultural',
    liveStage,
    highestReachedStage,
    nextStage: liveStage === 3 ? null : targetStage,
    criteria,
    nextStageProgress: liveStage === 3 ? 1 : metFraction,
    overallProgress: liveStage === 3 ? 1 : (liveStage + metFraction) / 3,
  };
}

function evaluateDiplomaticPath(
  state: GameState,
  civId: string,
  livingOtherMajors: readonly string[],
  livingMinors: readonly string[],
  thresholds: LegacyThresholds['diplomatic'],
): LegacyPathEvaluation {
  const civ = state.civilizations[civId];
  const highestReachedStage = getRecordedStage(state, civId, 'diplomatic');
  if (!civ || civ.isEliminated) {
    return {
      pathId: 'diplomatic',
      liveStage: 0,
      highestReachedStage,
      nextStage: 1,
      criteria: [],
      nextStageProgress: 0,
      overallProgress: 0,
    };
  }

  const trustworthy = civ.diplomacy.treacheryScore <= 0;
  const aggressiveWars = countAggressiveMajorWars(state, civId);
  const livingMinorSet = new Set(livingMinors);
  const atWarWithMinor = civ.diplomacy.atWarWith.some(id => livingMinorSet.has(id));

  const league = getLeagueForCiv(state.defensiveLeagues, civId);
  const leagueMembers = new Set(league?.members ?? []);

  let majorAccordPartners = 0;
  for (const otherId of livingOtherMajors) {
    if (isAtWar(civ.diplomacy, otherId)) continue;
    if (
      hasAllianceTreaty(state, civId, otherId)
      || leagueMembers.has(otherId)
    ) {
      majorAccordPartners += 1;
    }
  }

  let alliedMinors = 0;
  for (const minorId of livingMinors) {
    const minor = state.minorCivs[minorId];
    if (minor?.chainStatusByCiv[civId]?.status === 'allied') {
      alliedMinors += 1;
    }
  }

  // Liberating a city grants +1 goodwill credit toward major accord partners (capped at 1).
  const hasLiberated = Object.values(state.wars ?? {}).some(war =>
    war.events.some(event => event.type === 'goal-declared' && event.civId === civId && event.kind === 'liberate_city')
    && war.outcome !== undefined);
  const effectiveMajorPartners = Math.min(livingOtherMajors.length, majorAccordPartners + (hasLiberated ? 1 : 0));

  const s1Met = trustworthy && !atWarWithMinor && (majorAccordPartners + alliedMinors >= thresholds.stage1Partners);
  const s2Met = trustworthy
    && !atWarWithMinor
    && aggressiveWars === 0
    && (effectiveMajorPartners >= thresholds.stage2MajorAllies
      || (effectiveMajorPartners >= 1 && alliedMinors >= thresholds.stage2MinorAlliesAlt && thresholds.stage2MinorAlliesAlt > 0));
  const s3Met = trustworthy
    && !atWarWithMinor
    && aggressiveWars === 0
    && effectiveMajorPartners >= thresholds.stage3MajorAllies
    && alliedMinors >= thresholds.stage3MinorAllies;

  const liveStage: LegacyStage = s3Met ? 3 : s2Met ? 2 : s1Met ? 1 : 0;
  const targetStage: 1 | 2 | 3 = liveStage === 0 ? 1 : liveStage === 1 ? 2 : 3;

  let criteria: LegacyCriterionStatus[];
  if (targetStage === 1) {
    criteria = [
      {
        id: 'partners',
        label: 'Allied empire, League, or Minor Kingdom',
        currentText: `${majorAccordPartners + alliedMinors} / ${thresholds.stage1Partners}`,
        met: majorAccordPartners + alliedMinors >= thresholds.stage1Partners,
      },
      {
        id: 'trust',
        label: 'Trustworthy reputation (zero treachery)',
        currentText: trustworthy ? 'Trusted' : `Treachery ${civ.diplomacy.treacheryScore}`,
        met: trustworthy,
      },
      {
        id: 'minor-peace',
        label: 'At peace with all minor kingdoms',
        currentText: atWarWithMinor ? 'At war with a minor kingdom' : 'At peace',
        met: !atWarWithMinor,
      },
    ];
  } else if (targetStage === 2) {
    criteria = [
      {
        id: 'major-partners',
        label: `Allied/League empires (or 1 empire + ${thresholds.stage2MinorAlliesAlt} minor allies)`,
        currentText: `${effectiveMajorPartners} empires, ${alliedMinors} minor allies`,
        met: effectiveMajorPartners >= thresholds.stage2MajorAllies
          || (effectiveMajorPartners >= 1 && alliedMinors >= thresholds.stage2MinorAlliesAlt && thresholds.stage2MinorAlliesAlt > 0),
      },
      {
        id: 'peaceful-conduct',
        label: 'Zero aggressive wars & trustworthy',
        currentText: trustworthy && aggressiveWars === 0 && !atWarWithMinor ? 'Peacekeeper' : 'Blocked by war or treachery',
        met: trustworthy && aggressiveWars === 0 && !atWarWithMinor,
      },
    ];
  } else {
    criteria = [
      {
        id: 'major-accord',
        label: 'Allied or League major empires',
        currentText: `${effectiveMajorPartners} / ${thresholds.stage3MajorAllies}`,
        met: effectiveMajorPartners >= thresholds.stage3MajorAllies,
      },
      ...(thresholds.stage3MinorAllies > 0 ? [{
        id: 'minor-protector',
        label: 'Allied minor kingdoms',
        currentText: `${alliedMinors} / ${thresholds.stage3MinorAllies}`,
        met: alliedMinors >= thresholds.stage3MinorAllies,
      }] : []),
      {
        id: 'peaceful-conduct',
        label: 'Trustworthy & zero aggressive wars',
        currentText: trustworthy && aggressiveWars === 0 && !atWarWithMinor ? 'Honored' : 'Blocked by war or treachery',
        met: trustworthy && aggressiveWars === 0 && !atWarWithMinor,
      },
    ];
  }

  const metFraction = criteria.length > 0
    ? criteria.filter(c => c.met).length / criteria.length
    : 0;

  return {
    pathId: 'diplomatic',
    liveStage,
    highestReachedStage,
    nextStage: liveStage === 3 ? null : targetStage,
    criteria,
    nextStageProgress: liveStage === 3 ? 1 : metFraction,
    overallProgress: liveStage === 3 ? 1 : (liveStage + metFraction) / 3,
  };
}

export function evaluateLegacyPath(
  state: GameState,
  civId: string,
  pathId: LegacyPathId,
): LegacyPathEvaluation {
  const livingOtherMajors = getLivingOtherMajors(state, civId);
  const livingMinors = getLivingMinorIds(state);
  const thresholds = computeLegacyThresholds(livingOtherMajors.length, livingMinors.length);

  switch (pathId) {
    case 'economic':
      return evaluateEconomicPath(state, civId, livingOtherMajors, thresholds.economic);
    case 'cultural':
      return evaluateCulturalPath(state, civId, livingOtherMajors, thresholds.cultural);
    case 'diplomatic':
      return evaluateDiplomaticPath(state, civId, livingOtherMajors, livingMinors, thresholds.diplomatic);
  }
}

/**
 * #1693: the treasury an economic legacy civ must hold for stage 3. Grand Contests warn a donor that would drop below
 * it, and an AI pursuing the economic path keeps it in reserve.
 */
export function getEconomicStage3TreasuryThreshold(state: GameState, civId: string): number {
  return computeLegacyThresholds(getLivingOtherMajors(state, civId).length, getLivingMinorIds(state).length)
    .economic.stage3Treasury;
}

function evaluateAllLegacyPaths(
  state: GameState,
  civId: string,
): Record<LegacyPathId, LegacyPathEvaluation> {
  return {
    economic: evaluateLegacyPath(state, civId, 'economic'),
    cultural: evaluateLegacyPath(state, civId, 'cultural'),
    diplomatic: evaluateLegacyPath(state, civId, 'diplomatic'),
  };
}

/** Highest persisted stage achieved by `civId` across all Legacy paths. */
function getHighestLegacyStageAnyPath(state: GameState, civId: string): LegacyStage {
  const civRecord = state.legacyVictory?.milestonesByCiv[civId];
  let best: LegacyStage = 0;
  for (const pathId of LEGACY_PATH_IDS) {
    const stage = civRecord?.[pathId]?.highestStage ?? 0;
    if (stage > best) best = stage;
  }
  return best;
}

/**
 * Updates persisted Legacy milestones for all living major civs and emits
 * `'legacy:stage-reached'` exactly once per (civId, pathId, stage) transition.
 */
export function updateLegacyMilestones(state: GameState): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (state.gameOver || !hasCompetitiveFoundingRecords(state)) return { state: state, events };

  const livingMajors = Object.entries(state.civilizations)
    .filter(([id, civ]) => isMajorCivOwner(id) && !civ.isEliminated)
    .map(([id]) => id)
    .sort(compareIds);

  let changed = false;
  let nextMilestonesByCiv: Draft<LegacyVictoryState['milestonesByCiv']> | null = null;

  for (const civId of livingMajors) {
    const evals = evaluateAllLegacyPaths(state, civId);
    for (const pathId of LEGACY_PATH_IDS) {
      const evaluation = evals[pathId];
      if (evaluation.liveStage <= evaluation.highestReachedStage) continue;

      if (!nextMilestonesByCiv) {
        nextMilestonesByCiv = { ...(state.legacyVictory?.milestonesByCiv ?? {}) };
      }
      const existingCiv = { ...(nextMilestonesByCiv[civId] ?? {}) };
      const prev: LegacyMilestoneRecord = existingCiv[pathId] ?? { highestStage: 0 };
      const updated: LegacyMilestoneRecord = {
        ...prev,
        highestStage: evaluation.liveStage,
        ...(evaluation.liveStage >= 1 && prev.stage1Turn === undefined ? { stage1Turn: state.turn } : {}),
        ...(evaluation.liveStage >= 2 && prev.stage2Turn === undefined ? { stage2Turn: state.turn } : {}),
        ...(evaluation.liveStage >= 3 && prev.stage3Turn === undefined ? { stage3Turn: state.turn } : {}),
      };
      existingCiv[pathId] = updated;
      nextMilestonesByCiv[civId] = existingCiv;
      changed = true;

      // Emit transition event for the newly reached stage (1, 2, or 3).
      const reachedStage = evaluation.liveStage;
      if (reachedStage !== 0) {
        events.push({ type: 'legacy:stage-reached', data: {
          civId,
          pathId,
          stage: reachedStage,
          turn: state.turn,
        } });
      }
    }
  }

  if (!changed || !nextMilestonesByCiv) return { state: state, events };
  return { state: {
    ...state,
    legacyVictory: {
      milestonesByCiv: nextMilestonesByCiv,
    },
  }, events };
}

/**
 * Checks whether any living major civ currently holds Stage 3 on a Legacy path
 * and resolves solo or Legacy Pact co-winners deterministically.
 */
export function checkLegacyVictory(state: GameState): LegacyResolutionResult | null {
  if (!hasCompetitiveFoundingRecords(state)) return null;

  const livingMajors = Object.entries(state.civilizations)
    .filter(([id, civ]) => isMajorCivOwner(id) && !civ.isEliminated)
    .map(([id]) => id)
    .sort(compareIds);

  const candidates: Array<{ civId: string; pathId: LegacyPathId }> = [];
  for (const civId of livingMajors) {
    for (const pathId of LEGACY_PATH_IDS) {
      const evaluation = evaluateLegacyPath(state, civId, pathId);
      if (evaluation.liveStage === 3) {
        candidates.push({ civId, pathId });
        break;
      }
    }
  }

  if (candidates.length === 0) return null;

  // Deterministic selection: first candidate by sorted civId (then pathId order).
  const lead = requireIndex(candidates, 0);
  const winners = new Set<string>([lead.civId]);

  // Include any simultaneous Stage-3 finishers who have a Legacy Pact with the lead,
  // OR any living Legacy Pact partner who has reached at least Stage 2 on any Legacy path.
  for (const partnerId of livingMajors) {
    if (partnerId === lead.civId) continue;
    if (!hasTreatyBetween(state, lead.civId, partnerId, 'legacy_pact')) continue;
    if (!hasAllianceTreaty(state, lead.civId, partnerId)) continue;

    const partnerLiveBest = Math.max(
      ...LEGACY_PATH_IDS.map(pathId => evaluateLegacyPath(state, partnerId, pathId).liveStage),
    );
    const partnerRecordedBest = getHighestLegacyStageAnyPath(state, partnerId);
    if (Math.max(partnerLiveBest, partnerRecordedBest) >= 2) {
      winners.add(partnerId);
    }
  }

  const orderedWinners = [
    lead.civId,
    ...[...winners].filter(id => id !== lead.civId).sort(compareIds),
  ];

  return {
    winnerId: lead.civId,
    winners: orderedWinners,
    pathId: lead.pathId,
  };
}

export function getLegacyVictoryTitle(pathId: LegacyPathId): string {
  return `${getLegacyPathDefinition(pathId).title} Victory`;
}

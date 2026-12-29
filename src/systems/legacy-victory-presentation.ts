import { requireIndex } from '@/kernel/record-entry';
// Viewer-safe projections for the unified 5-path Goals Hub and Legacy Victory outcome screen (#1125).
import { LEGACY_PATH_IDS, type LegacyPathId, type LegacyStage } from '@/core/types/legacy-victory';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { hasMetCivilization } from '@/domain/visibility';
import { hasAllianceTreaty, hasTreatyBetween } from '@/domain/civs';
import { getWorldRacePresentationForViewer } from '@/systems/world-race-presentation';
import { getLegacyPathDefinition, type LegacyActionRoute } from './legacy-victory-definitions';
import {
  evaluateLegacyPath, getEconomicStage3TreasuryThreshold, getLegacyVictoryTitle, type LegacyCriterionStatus,
} from './legacy-victory-system';
import { compareIds } from '@/kernel/compare';

type GameState = Parameters<typeof evaluateLegacyPath>[0];
type GameOverReason = GameState['gameOverReason'];

export function isLegacyVictoryReason(reason: GameOverReason | undefined): reason is LegacyPathId {
  return reason === 'economic' || reason === 'cultural' || reason === 'diplomatic';
}

export interface LegacyVictoryOutcomePresentation {
  readonly sharedResult: boolean;
  readonly winnerName: string;
  readonly victoryType: string;
  readonly outcome: 'victory' | 'defeat';
  readonly summary: string;
  readonly standings: string[];
}

export function projectLegacyVictoryOutcome(
  state: GameState,
  viewerId: string | null,
): LegacyVictoryOutcomePresentation {
  const pathId: LegacyPathId = isLegacyVictoryReason(state.gameOverReason)
    ? state.gameOverReason
    : 'economic';
  const def = getLegacyPathDefinition(pathId);
  const victoryType = getLegacyVictoryTitle(pathId);
  const allWinnerIds = state.winners && state.winners.length > 0
    ? state.winners
    : state.winner
      ? [state.winner]
      : [];
  const winnerSet = new Set(allWinnerIds);
  const isCoVictory = allWinnerIds.length > 1;

  if (state.hotSeat) {
    const humans = state.hotSeat.players.filter(player => player.isHuman);
    const winningHumans = humans.filter(player => winnerSet.has(player.slotId));
    const winnerHeadline = winningHumans.length > 1
      ? `${winningHumans.map(p => p.name).join(' & ')} achieved a Shared ${victoryType}!`
      : winningHumans.length === 1
        ? `${requireIndex(winningHumans, 0).name} achieved a ${victoryType}!`
        : `A rival empire achieved a ${victoryType}.`;
    return {
      sharedResult: true,
      winnerName: winnerHeadline,
      victoryType: isCoVictory ? `Shared ${victoryType}` : victoryType,
      outcome: winningHumans.length > 0 ? 'victory' : 'defeat',
      summary: def.victoryRuleSummary,
      standings: humans.map(player =>
        `${player.name}: ${winnerSet.has(player.slotId) ? (isCoVictory ? 'Co-Winner' : 'Winner') : 'Not winner'}`),
    };
  }

  const observerId = viewerId ?? state.currentPlayer;
  const won = winnerSet.has(observerId);
  const describeCiv = (civId: string): string => {
    if (civId === observerId) return state.civilizations[observerId]?.name ?? 'Your empire';
    return hasMetCivilization(state, observerId, civId)
      ? state.civilizations[civId]?.name ?? 'A rival empire'
      : 'A civilization you have not yet met';
  };
  const winnerNames = allWinnerIds.map(describeCiv);
  const winnerName = winnerNames.length > 1
    ? winnerNames.join(' & ')
    : winnerNames[0] ?? 'A rival empire';

  const summary = won && isCoVictory
    ? `Together with your Legacy Pact ally, ${winnerName} achieved a Shared ${victoryType}!`
    : won
      ? `Your empire achieved a ${victoryType}! ${def.tagline}`
      : `${winnerName} achieved a ${victoryType}.`;

  return {
    sharedResult: false,
    winnerName,
    victoryType: isCoVictory ? `Shared ${victoryType}` : victoryType,
    outcome: won ? 'victory' : 'defeat',
    summary,
    standings: [],
  };
}

export interface LegacyContenderAlert {
  readonly civId: string;
  readonly civName: string;
  readonly stage: LegacyStage;
}

export interface LegacyPathCardModel {
  readonly pathId: LegacyPathId;
  readonly icon: string;
  readonly title: string;
  readonly tagline: string;
  readonly liveStage: LegacyStage;
  readonly highestReachedStage: LegacyStage;
  readonly currentStageName: string;
  readonly nextStageName: string | null;
  readonly activeRewards: readonly { title: string; summary: string }[];
  readonly nextReward: { title: string; summary: string } | null;
  readonly criteria: readonly LegacyCriterionStatus[];
  readonly nextStageProgress: number;
  readonly actionLabel: string;
  readonly actionRoute: LegacyActionRoute;
  /** Viewer-safe: includes ONLY rivals the viewer has met who reached Stage 2+. */
  readonly knownRivalContenders: readonly LegacyContenderAlert[];
}

export interface SciencePathCardModel {
  readonly title: string;
  readonly icon: string;
  readonly tagline: string;
  readonly unlocked: boolean;
  readonly statusText: string;
  readonly knownRivalWarning: string | null;
}

export interface LegacyVictoryHubModel {
  readonly legacyPaths: readonly LegacyPathCardModel[];
  readonly sciencePath: SciencePathCardModel;
  /** Known living allies currently sharing an active Legacy Pact with the viewer. */
  readonly legacyPactPartners: readonly { civId: string; civName: string; bestStage: LegacyStage }[];
}

export function projectLegacyVictoryHubForViewer(
  state: GameState,
  viewerId: string,
): LegacyVictoryHubModel {
  const livingOtherMajors = Object.entries(state.civilizations)
    .filter(([id, civ]) => id !== viewerId && isMajorCivOwner(id) && !civ.isEliminated)
    .map(([id]) => id)
    .sort(compareIds);

  const legacyPaths: LegacyPathCardModel[] = LEGACY_PATH_IDS.map(pathId => {
    const def = getLegacyPathDefinition(pathId);
    const evaluation = evaluateLegacyPath(state, viewerId, pathId);

    const activeRewards: Array<{ title: string; summary: string }> = [];
    if (evaluation.highestReachedStage >= 1) {
      activeRewards.push({
        title: def.stages[0].rewardTitle,
        summary: def.stages[0].rewardSummary,
      });
    }
    if (evaluation.highestReachedStage >= 2) {
      activeRewards.push({
        title: def.stages[1].rewardTitle,
        summary: def.stages[1].rewardSummary,
      });
    }

    const nextStageMeta = evaluation.nextStage ? def.stages[evaluation.nextStage - 1] : null;
    const currentStageName = evaluation.liveStage === 0
      ? 'Getting Started'
      : requireIndex(def.stages, evaluation.liveStage - 1).name;

    // Viewer-safe rival alerts: strictly check hasMetCivilization; never expose unmet civs.
    const knownRivalContenders: LegacyContenderAlert[] = [];
    for (const rivalId of livingOtherMajors) {
      if (!hasMetCivilization(state, viewerId, rivalId)) continue;
      const recordedStage = state.legacyVictory?.milestonesByCiv[rivalId]?.[pathId]?.highestStage ?? 0;
      if (recordedStage < 2) continue;
      const rivalName = state.civilizations[rivalId]?.name ?? rivalId;
      knownRivalContenders.push({
        civId: rivalId,
        civName: rivalName,
        stage: recordedStage,
      });
    }

    return {
      pathId,
      icon: def.icon,
      title: def.title,
      tagline: def.tagline,
      liveStage: evaluation.liveStage,
      highestReachedStage: evaluation.highestReachedStage,
      currentStageName,
      nextStageName: nextStageMeta?.name ?? null,
      activeRewards,
      nextReward: nextStageMeta
        ? { title: nextStageMeta.rewardTitle, summary: nextStageMeta.rewardSummary }
        : null,
      criteria: evaluation.criteria,
      nextStageProgress: evaluation.nextStageProgress,
      actionLabel: def.actionLabel,
      actionRoute: def.actionRoute,
      knownRivalContenders,
    };
  });

  const scienceRace = getWorldRacePresentationForViewer(state, viewerId, 'interstellar-colony');
  let scienceStatus: string;
  if (!scienceRace.unlocked) {
    scienceStatus = 'Unlock Mars Mission Architecture in the Tech Tree to begin the Interstellar Colony race.';
  } else if (scienceRace.own.launchQueued && scienceRace.own.launchCost > 0) {
    const pct = Math.round((scienceRace.own.launchProgress / scienceRace.own.launchCost) * 100);
    scienceStatus = `${scienceRace.own.hostCityName ?? 'A city'} is ${pct}% through the Interstellar Launch Program.`;
  } else if (scienceRace.own.componentBuilt) {
    scienceStatus = 'Mars Robotics Initiative complete — queue the Interstellar Launch Program in a city with Uranium.';
  } else {
    scienceStatus = 'Build the Mars Robotics Initiative national project, then complete the Interstellar Launch Program.';
  }
  const launchingRival = scienceRace.knownRivals.find(r => r.launchQueued);
  const sciencePath: SciencePathCardModel = {
    title: 'Science — Interstellar Colony',
    icon: '🚀',
    tagline: 'Lead humanity to the stars by completing the first interstellar colony mission.',
    unlocked: scienceRace.unlocked,
    statusText: scienceStatus,
    knownRivalWarning: launchingRival
      ? `${launchingRival.civName} is building the Interstellar Launch Program!`
      : null,
  };

  const legacyPactPartners: Array<{ civId: string; civName: string; bestStage: LegacyStage }> = [];
  for (const otherId of livingOtherMajors) {
    if (!hasMetCivilization(state, viewerId, otherId)) continue;
    if (!hasTreatyBetween(state, viewerId, otherId, 'legacy_pact')) continue;
    if (!hasAllianceTreaty(state, viewerId, otherId)) continue;
    const otherMilestones = state.legacyVictory?.milestonesByCiv[otherId];
    let bestStage: LegacyStage = 0;
    for (const pathId of LEGACY_PATH_IDS) {
      const s = otherMilestones?.[pathId]?.highestStage ?? 0;
      if (s > bestStage) bestStage = s;
    }
    legacyPactPartners.push({
      civId: otherId,
      civName: state.civilizations[otherId]?.name ?? otherId,
      bestStage,
    });
  }

  return {
    legacyPaths,
    sciencePath,
    legacyPactPartners,
  };
}

/**
 * #1693: the Economic stage-3 treasury target the viewer's own Goals Hub shows, or null while it does not show it
 * (the treasury criterion appears once the viewer's Economic path reaches stage 2). The Grand Contest donation warning
 * and the AI's contest reserve both read it, so neither knows more than the player's own hub.
 */
export function getShownEconomicTreasuryTargetForViewer(state: GameState, viewerId: string): number | null {
  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) return null;
  if (evaluateLegacyPath(state, viewerId, 'economic').liveStage < 2) return null;
  return getEconomicStage3TreasuryThreshold(state, viewerId);
}

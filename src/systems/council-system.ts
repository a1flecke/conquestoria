import type { GameState } from '@/core/types';
import type {
  CouncilAgenda,
  CouncilCard,
  CouncilCardAction,
  CouncilInterrupt,
  CouncilTalkLevel,
} from '@/core/types/council';
import { getMinorCivQuestPresentationForPlayer } from '@/systems/quest-presentation';
import { getMinorCivPresentationForPlayer } from '@/systems/minor-civ-presentation';
import { hasExploredCoord } from '@/domain/visibility';
import { STRATEGIC_CONSTRAINT_PRESENTATION } from '@/systems/strategic-constraint-presentation';
import { isDiplomaticRequestLive, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/systems/diplomacy-requests';
import { isTributeContractLive } from '@/systems/diplomacy-tribute';
import { mapNeighbors } from '@/kernel/hex-utils';
import { findReadyScoutUnitId } from '@/systems/scout-readiness';
import {
  buildStrategicAssessment,
  type StrategicAssessment,
  type StrategicConstraint,
} from '@/systems/strategic-assessment';
import { STRATEGIC_OPPORTUNITY_PRESENTATION, type StrategicOpportunity } from '@/systems/strategic-opportunity-presentation';
import { getLegendaryWonderDefinition } from '@/domain/production';
import {
  getReachableLegendaryWonderProjects,
  initializeLegendaryWonderProjectsForAllCities,
} from '@/systems/legendary-wonder-system';
import { getEventChainDramaCards } from '@/systems/event-chain-presentation';
import { getAllWorldRaceKinds } from '@/systems/world-race-definitions';
import { getWorldRacePresentationForViewer } from '@/systems/world-race-presentation';
import { countLabel } from '@/kernel/text';


function getFoodRecommendation(city: GameState['cities'][string]): string {
  if (!city.buildings.includes('herbalist')) {
    return 'Queue a Herbalist for a quick food boost.';
  }
  if (!city.buildings.includes('granary')) {
    return 'Queue a Granary next to steady food growth.';
  }
  return 'Work better farmland or build another food source before growth stalls.';
}

function getWonderRecommendationCards(state: GameState, civId: string): CouncilCard[] {
  const seededState = initializeLegendaryWonderProjectsForAllCities(state);
  const cityNames = seededState.civilizations[civId]?.cities.reduce<Record<string, string>>((acc, cityId) => {
    const city = seededState.cities[cityId];
    if (city) {
      acc[cityId] = city.name;
    }
    return acc;
  }, {}) ?? {};
  const reachableProjects = seededState.civilizations[civId]?.cities.flatMap(cityId =>
    getReachableLegendaryWonderProjects(seededState, civId, cityId),
  ) ?? [];
  const bestProjectByWonder = new Map<string, typeof reachableProjects[number]>();

  for (const project of reachableProjects) {
    const definition = getLegendaryWonderDefinition(project.wonderId);
    const completedSteps = project.questSteps.filter(step => step.completed).length;
    const totalSteps = project.questSteps.length;
    const phaseBonus = project.phase === 'ready_to_build' ? 100 : 45;
    const progressBonus = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 30) : 20;
    const costPenalty = Math.floor((definition?.productionCost ?? 300) / 40);
    const priority = phaseBonus + progressBonus - costPenalty;
    const existing = bestProjectByWonder.get(project.wonderId);

    if (!existing) {
      bestProjectByWonder.set(project.wonderId, project);
      continue;
    }

    const existingDefinition = getLegendaryWonderDefinition(existing.wonderId);
    const existingCompleted = existing.questSteps.filter(step => step.completed).length;
    const existingTotal = existing.questSteps.length;
    const existingPhaseBonus = existing.phase === 'ready_to_build' ? 100 : 45;
    const existingProgressBonus = existingTotal > 0 ? Math.round((existingCompleted / existingTotal) * 30) : 20;
    const existingCostPenalty = Math.floor((existingDefinition?.productionCost ?? 300) / 40);
    const existingPriority = existingPhaseBonus + existingProgressBonus - existingCostPenalty;

    if (priority > existingPriority) {
      bestProjectByWonder.set(project.wonderId, project);
    }
  }

  return [...bestProjectByWonder.values()]
    .map(project => {
      const definition = getLegendaryWonderDefinition(project.wonderId);
      const completedSteps = project.questSteps.filter(step => step.completed).length;
      const totalSteps = project.questSteps.length;
      const phaseBonus = project.phase === 'ready_to_build' ? 100 : 45;
      const progressBonus = totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 30) : 20;
      const costPenalty = Math.floor((definition?.productionCost ?? 300) / 40);
      const priority = phaseBonus + progressBonus - costPenalty;
      const cityName = cityNames[project.cityId] ?? project.cityId;
      const isReady = project.phase === 'ready_to_build';

      return {
        id: `wonder-${project.cityId}-${project.wonderId}`,
        advisor: 'artisan' as const,
        bucket: 'to-win' as const,
        cardType: 'wonder' as const,
        title: `Legendary Wonder: ${definition?.name ?? project.wonderId}`,
        summary: isReady
          ? `${cityName} can begin it now. A glorious vanity project with actual upside.`
          : `${cityName} is ${completedSteps}/${totalSteps} steps in. Close enough to feel tantalizing, not overwhelming.`,
        why: `${definition?.reward.summary ?? 'A major empire bonus.'} Keep the Council pointed at one grand story at a time.`,
        priority,
        actionLabel: isReady ? 'Build wonder' : 'Track quest',
        action: { kind: 'open-wonder' as const, cityId: project.cityId, wonderId: project.wonderId },
      };
    })
    .sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id))
    .slice(0, 3);
}

/** #992: the council's "progress surface, position indicator" for world races -- reads
 * only the viewer-safe presentation, never state.worldRaces/civ.builtNationalProjects
 * directly. A race with no tech access yet contributes nothing (nothing to recommend);
 * a race that already resolved (won, lost, or someone else won) also contributes nothing --
 * that moment already had its own ceremony via #993's framework.
 *
 * #1237: these cards are explicitly INFORMATIONAL -- no `actionLabel`, no `action`. The only
 * progress panel that exists (`victory-progress`) covers Domination, not world races, so a
 * "Prepare" or "Track launch" button would have nowhere honest to go. A card gets a button
 * only when a real destination exists. */
function getWorldRaceRecommendationCards(state: GameState, civId: string, assessment: StrategicAssessment): CouncilCard[] {
  const cards: CouncilCard[] = [];

  for (const kind of getAllWorldRaceKinds()) {
    const presentation = getWorldRacePresentationForViewer(state, civId, kind);
    if (!presentation.unlocked || presentation.completion) continue;

    const { own, knownRivals, displayName } = presentation;
    const progressPercent = own.launchCost > 0 ? Math.round((own.launchProgress / own.launchCost) * 100) : 0;

    let summary: string;
    let priority: number;
    if (!own.componentBuilt) {
      summary = `Lay the groundwork for the ${displayName} race before committing to the launch attempt itself.`;
      priority = 35;
    } else if (!own.launchQueued) {
      summary = `${displayName}: the groundwork is complete. Queue the launch attempt to enter the race.`;
      priority = 55;
    } else {
      summary = `${own.hostCityName ?? 'A city'} is ${progressPercent}% toward the ${displayName} launch.`;
      priority = 65;
    }
    if (knownRivals.length > 0) {
      summary += ` ${knownRivals.length} known rival${knownRivals.length === 1 ? '' : 's'} ${knownRivals.length === 1 ? 'is' : 'are'} also pursuing it.`;
      priority += 10;
    }
    if (assessment.victory.some(lane => lane.raceKind === kind && lane.stage === 'at-risk')) {
      summary += ' A known rival is ahead of you.';
      priority += 15;
    }

    cards.push({
      id: `worldrace-${kind}`,
      advisor: 'scholar',
      bucket: 'to-win',
      title: `World Race: ${displayName}`,
      summary,
      why: 'Whoever completes the launch first claims a one-time empire reward; everyone else is refunded half their invested production.',
      priority,
    });
  }

  return cards;
}

/** Severity at which a constraint is a "do now" card (the assessment's "serious" band, see
 * `strategic-assessment.ts`). Below it a constraint is "soon". */
const DO_NOW_MIN_SEVERITY = 40;
const MAX_DO_NOW_CONSTRAINTS = 3;
const MAX_SOON_CONSTRAINTS = 2;
const MAX_COUNCIL_OPPORTUNITIES = 2;
const SURVEY_FRONTIER_CARD_ID = 'survey-frontier';

/** Button copy states what happens. Exhaustive over the action union, so a new kind cannot ship unlabelled. */
const ACTION_LABEL: Record<CouncilCardAction['kind'], string> = {
  scout: 'Scout',
  'open-city': 'Open city',
  'open-quest': 'Review quest',
  'open-wonder': 'Open wonder',
  'open-tech': 'Choose research',
  'open-victory-progress': 'View progress',
  'open-diplomacy': 'Open Diplomacy',
  'open-governance': 'Open Governance',
};

function constraintCard(
  state: GameState,
  constraint: StrategicConstraint,
  bucket: CouncilCard['bucket'],
): CouncilCard {
  const focusCity = constraint.focusCityId ? state.cities[constraint.focusCityId] : undefined;
  const hint = constraint.kind === 'food' && focusCity ? ` ${getFoodRecommendation(focusCity)}` : '';
  return {
    id: `constraint-${constraint.kind}`,
    advisor: STRATEGIC_CONSTRAINT_PRESENTATION[constraint.kind].advisor,
    bucket,
    title: constraint.title,
    summary: `${constraint.why}${hint}`,
    why: STRATEGIC_CONSTRAINT_PRESENTATION[constraint.kind].why,
    priority: constraint.severity,
    ...(constraint.destination
      ? { actionLabel: ACTION_LABEL[constraint.destination.kind], action: constraint.destination }
      : {}),
  };
}

/**
 * #1374: a positive choice the player's own strategy has created. Always "soon", never "do now": an optional choice
 * must not interrupt, and the interrupt path reads `doNow` only. The card text comes from the projection, so the Council
 * holds no war or governance logic of its own.
 */
function opportunityCard(opportunity: StrategicOpportunity): CouncilCard {
  const presentation = STRATEGIC_OPPORTUNITY_PRESENTATION[opportunity.kind];
  return {
    id: opportunity.id,
    advisor: presentation.advisor,
    bucket: 'soon',
    title: opportunity.title,
    summary: opportunity.why,
    why: presentation.whyItMatters,
    priority: opportunity.priority,
    ...(opportunity.destination
      ? { actionLabel: ACTION_LABEL[opportunity.destination.kind], action: opportunity.destination }
      : {}),
  };
}

/** "Unexplored frontier": an explored tile with an unexplored neighbour. Reads only the viewer's own visibility. */
function hasUnexploredFrontier(state: GameState, civId: string): boolean {
  for (const tile of Object.values(state.map.tiles)) {
    if (!hasExploredCoord(state, civId, tile.coord)) continue;
    for (const neighbor of mapNeighbors(state.map, tile.coord)) {
      if (state.map.tiles[`${neighbor.q},${neighbor.r}`] && !hasExploredCoord(state, civId, neighbor)) return true;
    }
  }
  return false;
}

/**
 * #1334: tribute facts the viewer is party to. These are SPECIALISED cards on purpose (see
 * `strategic-constraint-presentation.ts`): an incoming demand needs an answer and an active contract is an agreement, not an
 * ongoing condition hurting the empire, so neither belongs among the constraints.
 *
 * Each card states the exact terms in plain language. Only the viewer's own demands and contracts appear (a third
 * party's never does), and no strength figure is ever quoted.
 */
function getTributeCards(state: GameState, civId: string): CouncilCard[] {
  const viewer = state.civilizations[civId];
  if (!viewer) return [];
  const cards: CouncilCard[] = [];
  const nameOf = (id: string) => state.civilizations[id]?.name ?? 'A rival';
  for (const request of state.pendingDiplomacyRequests ?? []) {
    if (request.type !== 'tribute' || request.toCivId !== civId || !request.tribute || !isDiplomaticRequestLive(state, request)) continue;
    const left = Number.isFinite(state.turn) && Number.isFinite(request.turnIssued)
      ? Math.max(0, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS - (state.turn - request.turnIssued))
      : 0;
    cards.push({
      id: `tribute-demand-${request.id}`,
      advisor: 'chancellor',
      bucket: 'do-now',
      title: `${nameOf(request.fromCivId)} demands tribute`,
      summary: `Accepting costs ${request.tribute.goldPerRound} gold per round for ${countLabel(request.tribute.rounds, 'round')}. Refusing worsens relations but does not start a war automatically. It expires in ${left} turns.`,
      why: 'A demand is an offer to avoid a fight. The Diplomacy panel shows both answers.',
      priority: 65,
      actionLabel: ACTION_LABEL['open-diplomacy'],
      action: { kind: 'open-diplomacy' },
    });
  }
  for (const treaty of viewer.diplomacy.treaties) {
    if (treaty.type !== 'tribute' || !treaty.tribute || treaty.civA !== civId || !isTributeContractLive(state, treaty.tribute)) continue;
    const paying = treaty.tribute.payerId === civId;
    const other = paying ? treaty.tribute.demanderId : treaty.tribute.payerId;
    cards.push({
      id: `tribute-active-${paying ? 'paying' : 'receiving'}-${other}`,
      advisor: 'treasurer',
      bucket: 'soon',
      title: paying ? `Paying tribute to ${nameOf(other)}` : `Receiving tribute from ${nameOf(other)}`,
      summary: `${paying ? 'You pay' : 'You receive'} ${treaty.tribute.goldPerRound} gold per round. ${countLabel(treaty.turnsRemaining, 'round')} remaining.`,
      why: paying
        ? 'The payment comes out of your treasury each round and ends on its own, or sooner if war or vassalage begins.'
        : 'The payment ends on its own, or sooner if war or vassalage begins.',
      priority: paying ? 36 : 22,
      actionLabel: ACTION_LABEL['open-diplomacy'],
      action: { kind: 'open-diplomacy' },
    });
  }
  return cards;
}

function getVictoryLaneCards(assessment: StrategicAssessment): CouncilCard[] {
  // World-race lanes already have their own cards (`getWorldRaceRecommendationCards`), which read the
  // same assessment stage; Domination and active Legacy lanes are surfaced here.
  // A "not started" lane is not a recommendation, so it contributes nothing.
  const cards: CouncilCard[] = [];
  const domination = assessment.victory.find(lane => lane.lane === 'domination');
  if (domination && domination.stage !== 'not-started') {
    cards.push({
      id: 'victory-domination',
      advisor: 'scholar',
      bucket: 'to-win',
      title: 'Domination',
      summary: domination.summary,
      why: 'Domination is won by being the last independent empire.',
      priority: domination.stage === 'at-risk' ? 70 : 50,
      actionLabel: ACTION_LABEL['open-victory-progress'],
      action: { kind: 'open-victory-progress' },
    });
  }

  for (const lane of assessment.victory) {
    if (lane.lane !== 'legacy' || lane.stage === 'not-started' || !lane.legacyPathId) continue;
    const advisor = lane.legacyPathId === 'economic'
      ? 'treasurer'
      : lane.legacyPathId === 'cultural'
        ? 'artisan'
        : 'chancellor';
    cards.push({
      id: `victory-${lane.id}`,
      advisor,
      bucket: 'to-win',
      title: lane.title,
      summary: lane.summary,
      why: lane.stage === 'at-risk'
        ? 'A rival is approaching this Legacy Victory.'
        : 'Advancing to Stage 3 wins a Legacy Victory.',
      priority: lane.stage === 'at-risk' ? 68 : lane.stage === 'leading' ? 60 : 48,
      actionLabel: ACTION_LABEL['open-victory-progress'],
      action: { kind: 'open-victory-progress' },
    });
  }

  return cards;
}

export function buildCouncilAgenda(state: GameState, civId: string): CouncilAgenda {
  if (state.civilizations[civId]?.isEliminated) {
    return { doNow: [], soon: [], toWin: [], drama: [] };
  }
  // One assessment per agenda, built from the viewer's own projection on every call: nothing is cached
  // across hot-seat seats (#1237).
  const assessment = buildStrategicAssessment(state, civId);
  const urgent = assessment.constraints
    .filter(constraint => constraint.severity >= DO_NOW_MIN_SEVERITY)
    .slice(0, MAX_DO_NOW_CONSTRAINTS);
  const doNowKinds = new Set(urgent.map(constraint => constraint.kind));
  const doNow: CouncilCard[] = urgent.map(constraint => constraintCard(state, constraint, 'do-now'));

  if (doNow.length === 0 && findReadyScoutUnitId(state, civId) && hasUnexploredFrontier(state, civId)) {
    doNow.push({
      id: SURVEY_FRONTIER_CARD_ID,
      advisor: 'explorer',
      bucket: 'do-now',
      title: 'Survey the frontier',
      summary: 'Unexplored land borders your territory, and a unit is ready to scout it.',
      why: 'Fresh information helps the Council give better advice.',
      priority: 30,
      actionLabel: ACTION_LABEL.scout,
      action: { kind: 'scout' },
    });
  }

  for (const minorCiv of Object.values(state.minorCivs).sort((a, b) => a.id.localeCompare(b.id))) {
    if (minorCiv.isDestroyed) continue;
    const quest = minorCiv.activeQuests[civId];
    const presentation = getMinorCivQuestPresentationForPlayer(state, civId, minorCiv.id);
    if (!quest || !presentation) continue;
    const issuer = getMinorCivPresentationForPlayer(state, civId, minorCiv.id, 'City-state');
    doNow.push({
      id: `quest-${quest.id}`,
      advisor: 'chancellor',
      bucket: 'do-now',
      title: `Aid ${issuer.name}`,
      summary: presentation.description,
      why: 'Helping friendly powers gives the Council concrete momentum, rewards, and a sense of purpose.',
      priority: 55,
      actionLabel: ACTION_LABEL['open-quest'],
      action: { kind: 'open-quest', minorCivId: minorCiv.id },
    });
    break;
  }

  const tributeCards = getTributeCards(state, civId);
  doNow.push(...tributeCards.filter(card => card.bucket === 'do-now'));

  const soon = [
    ...assessment.constraints
      .filter(constraint => !doNowKinds.has(constraint.kind))
      .slice(0, MAX_SOON_CONSTRAINTS)
      .map(constraint => constraintCard(state, constraint, 'soon')),
    ...tributeCards.filter(card => card.bucket === 'soon'),
    ...assessment.opportunities.slice(0, MAX_COUNCIL_OPPORTUNITIES).map(opportunityCard),
  ];

  const drama = getEventChainDramaCards(state, civId);
  if (drama.length === 0) {
    drama.push({
      id: 'council-murmur',
      advisor: 'chancellor',
      bucket: 'drama',
      title: 'The Council is watching',
      summary: 'No scandal yet. They are saving their opinions for later.',
      why: 'A calm court is still a court.',
      priority: 10,
    });
  }

  return {
    doNow: doNow.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)),
    soon,
    toWin: [
      ...getWonderRecommendationCards(state, civId),
      ...getWorldRaceRecommendationCards(state, civId, assessment),
      ...getVictoryLaneCards(assessment),
    ].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)),
    drama,
  };
}

export function getCouncilInterrupt(
  state: GameState,
  civId: string,
  talkLevel: CouncilTalkLevel,
): CouncilInterrupt | null {
  const candidate = buildCouncilAgenda(state, civId).doNow.find(card => card.id !== SURVEY_FRONTIER_CARD_ID);
  if (!candidate) {
    return null;
  }

  const minimumPriority = {
    quiet: 80,
    normal: 60,
    chatty: 40,
    chaos: 0,
  }[talkLevel];

  if (candidate.priority < minimumPriority) {
    return null;
  }

  return {
    civId,
    advisor: candidate.advisor,
    summary: candidate.summary,
    sourceCardId: candidate.id,
  };
}

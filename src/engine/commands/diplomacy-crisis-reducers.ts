import { getCivilizationLiveness, hasTreatyBetween } from '@/domain/civs';
import { accessLossNotices } from '@/domain/units';
import { hasMetCivilization } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { confirmHomeland, getActiveHomelandChoice } from '@/engine/worldgen/start-placement-system';
import { applyReabsorbBreakawayAction } from '@/systems/breakaway-system';
import {
  applyOpportunisticWarPenaltyIfCrisisStruck,
  applySendAid,
  canSendAid,
} from '@/systems/crisis-interaction-system';
import { applyEmpireContainment, applyQuarantine, applyRemedy } from '@/systems/crisis-interventions';
import { joinEmbargo } from '@/systems/diplomacy-embargoes';
import { inviteToLeague } from '@/systems/diplomacy-leagues';
import { isDiplomaticRequestLive } from '@/systems/diplomacy-requests';
import {
  acceptDiplomaticRequest,
  applyDiplomaticAction,
  DIPLOMATIC_ACTION_DENIAL_MESSAGES,
  DIPLOMATIC_REQUEST_DENIAL_MESSAGES,
  rejectDiplomaticRequest,
} from '@/systems/diplomacy-system';
import { breakTreaty } from '@/systems/diplomacy-treaties';
import { appeaseFaction, concedeToMovement } from '@/systems/faction-commands';
import {
  performMinorCivFestival,
  performMinorCivGift,
  performMinorCivReparations,
  setMinorCivWarState,
} from '@/systems/minor-civ-actions';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { hirePirateFlotilla, payPirateTribute } from '@/systems/pirate-actions';
import { emitMinorCivQuestTransitions } from '@/systems/quest-chain-system';
import { chooseBoon } from '@/systems/religion-system';
import {
  acceptSettlementOffer,
  proposeSettlement,
  validateSettlementOffer,
} from '@/systems/settlement-system';
import { canDeclareWarGoal, declareWarGoal } from '@/systems/war-goal-system';
import { rejectCommand } from './city-tech-reducers';
import type {
  CrisisChoiceFailureReason,
  DiplomacyActionCommand,
  DiplomacyActionOutcome,
  DiplomacyCommandFailureReason,
  ResolveCrisisChoiceCommand,
  ResolveCrisisChoiceOutcome,
} from './diplomacy-crisis-types';
import type { CommandResult } from './types';

type ReducerGameState = CommandResult['state'];

function rejectCrisisChoice(
  state: ReducerGameState,
  choiceKind: ResolveCrisisChoiceCommand['choice']['kind'],
  reason: CrisisChoiceFailureReason,
  message: string,
  extras?: { readonly goldCost?: number; readonly techId?: string },
): Extract<CommandResult, { ok: false }> {
  return rejectCommand(state, 'illegal-crisis-choice', {
    detail: message,
    crisisChoiceRejection: {
      choiceKind,
      reason,
      message,
      ...(extras?.goldCost !== undefined ? { goldCost: extras.goldCost } : {}),
      ...(extras?.techId !== undefined ? { techId: extras.techId } : {}),
    },
  });
}

function classifyFactionFailure(message: string): CrisisChoiceFailureReason {
  if (message.includes('no unrest')) return 'no-unrest';
  if (message.includes('already been appeased')) return 'already-appeased';
  if (message.includes('Not enough gold')) return 'not-enough-gold';
  if (message.includes('Turn timing')) return 'invalid-timing';
  return 'not-city-owner';
}

function classifyCrisisInterventionFailure(message: string): CrisisChoiceFailureReason {
  if (message.includes('Already quarantined')) return 'already-quarantined';
  if (message.includes('already has a remedy') || message.includes('already underway')) return 'already-remedied';
  if (message.includes('sabotaged')) return 'sabotaged';
  if (message.includes('Medicine technology')) return 'no-tech';
  if (message.includes('Not enough gold')) return 'not-enough-gold';
  if (message.includes('Only disease outbreaks')) return 'not-outbreak';
  if (message.includes('Turn timing')) return 'invalid-timing';
  if (message.includes('not affected') || message.includes('No such city')) return 'no-city';
  return 'no-crisis';
}

export function reduceResolveCrisisChoice(
  state: ReducerGameState,
  command: ResolveCrisisChoiceCommand,
): CommandResult<ResolveCrisisChoiceOutcome> {
  if (command.actor.kind === 'world') {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: 'World actor cannot resolve crisis or empire choices.',
    });
  }
  const actorCivId = command.actor.civId;
  const { choice } = command;
  const eventBuffer = new GameEventBuffer();

  const accept = (
    nextRawState: ReducerGameState,
    outcome: ResolveCrisisChoiceOutcome,
  ): CommandResult<ResolveCrisisChoiceOutcome> => {
    const nextSequence = (state.commandSequence ?? 0) + 1;
    const nextState: ReducerGameState = {
      ...nextRawState,
      commandSequence: nextSequence,
    };
    return {
      ok: true,
      state: nextState,
      commandSequence: nextSequence,
      events: eventBuffer.drain(),
      outcome,
    };
  };

  switch (choice.kind) {
    case 'send-aid': {
      const crisis = state.activeCrises?.[choice.crisisId];
      // Discovery & viewer-safety guard (#2466): an unmet civ's crisis refuses identically to a missing crisis.
      if (!crisis || crisis.targetCivId === actorCivId || !hasMetCivilization(state, actorCivId, crisis.targetCivId)) {
        return rejectCrisisChoice(state, 'send-aid', 'no-crisis', 'Send Aid unavailable.');
      }
      const check = canSendAid(state, actorCivId, choice.crisisId);
      if (!check.ok) {
        return rejectCrisisChoice(state, 'send-aid', check.reason, 'Send Aid unavailable.', {
          goldCost: check.goldCost,
          techId: check.techId,
        });
      }
      const outcome = applySendAid(state, actorCivId, choice.crisisId);
      if (outcome.state === state) {
        return rejectCrisisChoice(state, 'send-aid', 'no-crisis', 'Send Aid unavailable.');
      }
      eventBuffer.enqueue(outcome.events);
      return accept(outcome.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'send-aid',
        message: 'Aid sent.',
        goldCost: check.goldCost,
      });
    }

    case 'quarantine-city': {
      const crisis = state.activeCrises?.[choice.crisisId];
      if (!crisis || crisis.targetCivId !== actorCivId) {
        return rejectCrisisChoice(state, 'quarantine-city', 'no-crisis', 'No such crisis.');
      }
      const result = applyQuarantine(state, choice.crisisId, choice.cityId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'quarantine-city', classifyCrisisInterventionFailure(result.message), result.message);
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'quarantine-city',
        message: result.message,
      });
    }

    case 'fund-remedy': {
      const crisis = state.activeCrises?.[choice.crisisId];
      if (!crisis || crisis.targetCivId !== actorCivId) {
        return rejectCrisisChoice(state, 'fund-remedy', 'no-crisis', 'No such crisis.');
      }
      const result = applyRemedy(state, choice.crisisId, choice.cityId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'fund-remedy', classifyCrisisInterventionFailure(result.message), result.message);
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'fund-remedy',
        message: result.message,
      });
    }

    case 'empire-contain': {
      const crisis = state.activeCrises?.[choice.crisisId];
      if (!crisis || crisis.targetCivId !== actorCivId) {
        return rejectCrisisChoice(state, 'empire-contain', 'no-crisis', 'No such crisis.');
      }
      const result = applyEmpireContainment(state, choice.crisisId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'empire-contain', classifyCrisisInterventionFailure(result.message), result.message);
      }
      eventBuffer.enqueue(result.events);
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'empire-contain',
        message: result.message,
      });
    }

    case 'appease-faction': {
      const city = state.cities[choice.cityId];
      if (!city) {
        return rejectCrisisChoice(state, 'appease-faction', 'no-city', 'You do not own this city.');
      }
      if (city.owner !== actorCivId) {
        return rejectCrisisChoice(state, 'appease-faction', 'not-city-owner', 'You do not own this city.');
      }
      const result = appeaseFaction(state, choice.cityId, actorCivId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'appease-faction', classifyFactionFailure(result.message), result.message);
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'appease-faction',
        message: result.message,
      });
    }

    case 'concede-movement': {
      const city = state.cities[choice.cityId];
      if (!city) {
        return rejectCrisisChoice(state, 'concede-movement', 'no-city', 'You do not own this city.');
      }
      if (city.owner !== actorCivId) {
        return rejectCrisisChoice(state, 'concede-movement', 'not-city-owner', 'You do not own this city.');
      }
      const result = concedeToMovement(state, choice.cityId, actorCivId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'concede-movement', classifyFactionFailure(result.message), result.message);
      }
      eventBuffer.emit('faction:unrest-resolved', { cityId: choice.cityId, owner: actorCivId });
      eventBuffer.emit('faction:concession-made', { cityId: choice.cityId, owner: actorCivId, concessionType: 'charter' });
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'concede-movement',
        message: result.message,
      });
    }

    case 'pay-pirate-tribute': {
      const result = payPirateTribute(state, choice.factionId, actorCivId);
      if (!result.ok) {
        return rejectCrisisChoice(
          state,
          'pay-pirate-tribute',
          'pirate-unavailable',
          result.reason ?? 'Tribute is unavailable.',
          { goldCost: result.cost },
        );
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'pay-pirate-tribute',
        message: 'Pirate tribute paid.',
        ...(result.cost !== undefined ? { goldCost: result.cost } : {}),
        pirateEvents: result.events,
      });
    }

    case 'hire-pirate-flotilla': {
      // Discovery & viewer-safety guard (#2466): an unmet target civ refuses identically to a missing civ.
      if (choice.targetCivId !== actorCivId && !hasMetCivilization(state, actorCivId, choice.targetCivId)) {
        return rejectCrisisChoice(
          state,
          'hire-pirate-flotilla',
          'pirate-unavailable',
          'Select another living major civilization.',
        );
      }
      const result = hirePirateFlotilla(state, choice.factionId, actorCivId, choice.targetCivId);
      if (!result.ok) {
        return rejectCrisisChoice(
          state,
          'hire-pirate-flotilla',
          'pirate-unavailable',
          result.reason ?? 'Contract is unavailable.',
          { goldCost: result.cost },
        );
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'hire-pirate-flotilla',
        message: 'Pirate flotilla hired.',
        ...(result.cost !== undefined ? { goldCost: result.cost } : {}),
        pirateEvents: result.events,
      });
    }

    case 'choose-religion-boon': {
      const religion = state.religions?.[choice.religionId];
      if (
        !religion
        || religion.ownerCivId !== actorCivId
        || religion.boon !== undefined
        || !getCivilizationLiveness(state, actorCivId).living
      ) {
        return rejectCrisisChoice(
          state,
          'choose-religion-boon',
          'religion-unavailable',
          'That religion boon choice is no longer available.',
        );
      }
      const next = chooseBoon(state, choice.religionId, choice.boon);
      if (next === state) {
        return rejectCrisisChoice(
          state,
          'choose-religion-boon',
          'religion-unavailable',
          'That religion boon choice is no longer available.',
        );
      }
      return accept(next, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'choose-religion-boon',
        message: `${religion.name} now grants ${choice.boon}.`,
      });
    }

    case 'confirm-homeland': {
      const activeChoice = getActiveHomelandChoice(state, actorCivId);
      const selectedOption = activeChoice?.options[choice.optionIndex];
      const result = confirmHomeland(state, actorCivId, choice.optionIndex);
      if (!result.ok) {
        return rejectCrisisChoice(
          state,
          'confirm-homeland',
          'homeland-unavailable',
          result.message,
        );
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'confirm-homeland',
        message: 'Homeland selected.',
        ...(selectedOption
          ? { homelandOptionCoord: { q: selectedOption.coord.q, r: selectedOption.coord.r } }
          : {}),
      });
    }
  }
}

function rejectDiplomacy(
  state: ReducerGameState,
  actionKind: DiplomacyActionCommand['action']['kind'],
  reason: DiplomacyCommandFailureReason,
  message: string,
): Extract<CommandResult, { ok: false }> {
  return rejectCommand(state, 'illegal-diplomacy-action', {
    detail: message,
    diplomacyRejection: { actionKind, reason, message },
  });
}

export function reduceDiplomacyAction(
  state: ReducerGameState,
  command: DiplomacyActionCommand,
): CommandResult<DiplomacyActionOutcome> {
  if (command.actor.kind === 'world') {
    return rejectCommand(state, 'unauthorized-actor', {
      detail: 'World actor cannot execute bilateral diplomacy actions.',
    });
  }
  const actorCivId = command.actor.civId;
  const { action } = command;
  const eventBuffer = new GameEventBuffer();

  const accept = (
    nextRawState: ReducerGameState,
    resolved: boolean,
  ): CommandResult<DiplomacyActionOutcome> => {
    const nextSequence = (state.commandSequence ?? 0) + 1;
    const nextState: ReducerGameState = {
      ...nextRawState,
      commandSequence: nextSequence,
    };
    return {
      ok: true,
      state: nextState,
      commandSequence: nextSequence,
      events: eventBuffer.drain(),
      outcome: {
        kind: 'diplomacy:action',
        actionKind: action.kind,
        resolved,
      },
    };
  };

  switch (action.kind) {
    case 'diplomatic-action': {
      const attempt = action.action === 'reabsorb_breakaway'
        ? applyReabsorbBreakawayAction(state, actorCivId, action.targetCivId)
        : applyDiplomaticAction(state, actorCivId, action.targetCivId, action.action);
      if (!attempt.ok) {
        return rejectDiplomacy(
          state,
          'diplomatic-action',
          attempt.reason,
          DIPLOMATIC_ACTION_DENIAL_MESSAGES[attempt.reason],
        );
      }
      eventBuffer.enqueue(attempt.events);
      let settled = attempt.state === state ? state : reconcileMinorCivLeagues(attempt.state);
      if (action.action === 'declare_war' && settled !== state) {
        const penalty = applyOpportunisticWarPenaltyIfCrisisStruck(settled, actorCivId, action.targetCivId);
        settled = penalty.state;
        eventBuffer.enqueue(penalty.events);
      }
      emitMinorCivLeagueNotices(state, settled, eventBuffer);
      return accept(settled, settled !== state);
    }

    case 'accept-request': {
      const accepted = acceptDiplomaticRequest(state, actorCivId, action.requestId);
      if (!accepted.ok) {
        return rejectDiplomacy(
          state,
          'accept-request',
          accepted.reason,
          DIPLOMATIC_REQUEST_DENIAL_MESSAGES[accepted.reason],
        );
      }
      eventBuffer.enqueue(accepted.events);
      const settled = accepted.state === state ? state : reconcileMinorCivLeagues(accepted.state);
      emitMinorCivLeagueNotices(state, settled, eventBuffer);
      return accept(settled, settled !== state);
    }

    case 'reject-request': {
      const request = (state.pendingDiplomacyRequests ?? []).find(
        candidate => candidate.id === action.requestId && candidate.toCivId === actorCivId,
      );
      if (!request) {
        return rejectDiplomacy(
          state,
          'reject-request',
          'request-not-found',
          DIPLOMATIC_REQUEST_DENIAL_MESSAGES['request-not-found'],
        );
      }
      if (!isDiplomaticRequestLive(state, request)) {
        return rejectDiplomacy(
          state,
          'reject-request',
          'request-no-longer-valid',
          DIPLOMATIC_REQUEST_DENIAL_MESSAGES['request-no-longer-valid'],
        );
      }
      const rejected = rejectDiplomaticRequest(state, actorCivId, action.requestId, action.explicit === true);
      if (rejected.state === state && rejected.events.length === 0) {
        return rejectDiplomacy(
          state,
          'reject-request',
          'request-no-longer-valid',
          DIPLOMATIC_REQUEST_DENIAL_MESSAGES['request-no-longer-valid'],
        );
      }
      eventBuffer.enqueue(rejected.events);
      const settled = rejected.state === state ? state : reconcileMinorCivLeagues(rejected.state);
      emitMinorCivLeagueNotices(state, settled, eventBuffer);
      return accept(settled, settled !== state);
    }

    case 'break-treaty': {
      if (action.treatyType === 'vassalage' || action.treatyType === 'tribute') {
        return rejectDiplomacy(
          state,
          'break-treaty',
          'treaty-not-breakable',
          'This agreement cannot be broken directly.',
        );
      }
      const actor = state.civilizations[actorCivId];
      const target = state.civilizations[action.targetCivId];
      if (!actor || !target || actorCivId === action.targetCivId || !hasMetCivilization(state, actorCivId, action.targetCivId)) {
        return rejectDiplomacy(
          state,
          'break-treaty',
          'not-met',
          DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-met'],
        );
      }
      if (!getCivilizationLiveness(state, actorCivId).living || !getCivilizationLiveness(state, action.targetCivId).living) {
        return rejectDiplomacy(
          state,
          'break-treaty',
          'not-alive',
          DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-alive'],
        );
      }
      if (!hasTreatyBetween(state, actorCivId, action.targetCivId, action.treatyType)) {
        return rejectDiplomacy(
          state,
          'break-treaty',
          'treaty-not-breakable',
          'That treaty is no longer active.',
        );
      }
      const next: ReducerGameState = {
        ...state,
        civilizations: {
          ...state.civilizations,
          [actorCivId]: {
            ...actor,
            diplomacy: breakTreaty(actor.diplomacy, action.targetCivId, action.treatyType, state.turn),
          },
          [action.targetCivId]: {
            ...target,
            diplomacy: breakTreaty(target.diplomacy, actorCivId, action.treatyType, state.turn),
          },
        },
      };
      eventBuffer.enqueue(accessLossNotices(state, next));
      return accept(next, true);
    }

    case 'declare-war-goal': {
      if (!state.civilizations[action.targetCivId] || !hasMetCivilization(state, actorCivId, action.targetCivId)) {
        return rejectDiplomacy(
          state,
          'declare-war-goal',
          'not-met',
          DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-met'],
        );
      }
      const eligibility = canDeclareWarGoal(state, actorCivId, action.targetCivId, action.goalKind, action.targetCityId);
      if (!eligibility.ok) {
        return rejectDiplomacy(
          state,
          'declare-war-goal',
          'war-goal-unavailable',
          'That war goal is no longer available.',
        );
      }
      const next = declareWarGoal(state, actorCivId, action.targetCivId, action.goalKind, action.targetCityId, state.turn);
      if (next === state) {
        return rejectDiplomacy(
          state,
          'declare-war-goal',
          'war-goal-unavailable',
          'That war goal is no longer available.',
        );
      }
      return accept(next, true);
    }

    case 'propose-settlement': {
      if (!state.civilizations[action.targetCivId] || !hasMetCivilization(state, actorCivId, action.targetCivId)) {
        return rejectDiplomacy(
          state,
          'propose-settlement',
          'not-met',
          DIPLOMATIC_ACTION_DENIAL_MESSAGES['not-met'],
        );
      }
      const validity = validateSettlementOffer(state, actorCivId, action.targetCivId, action.terms);
      if (!validity.ok) {
        return rejectDiplomacy(
          state,
          'propose-settlement',
          'settlement-invalid',
          validity.reason,
        );
      }
      const context = action.aiConsentContext ?? {
        relationship: state.civilizations[actorCivId]?.diplomacy.relationships[action.targetCivId] ?? 0,
      };
      const proposed = proposeSettlement(state, actorCivId, action.targetCivId, action.terms, context);
      eventBuffer.enqueue(proposed.events);
      emitMinorCivLeagueNotices(state, proposed.state, eventBuffer);
      return accept(proposed.state, proposed.state !== state);
    }

    case 'accept-settlement': {
      const accepted = acceptSettlementOffer(state, actorCivId, action.requestId);
      if (!accepted.ok) {
        return rejectDiplomacy(
          state,
          'accept-settlement',
          accepted.reason,
          DIPLOMATIC_REQUEST_DENIAL_MESSAGES[accepted.reason],
        );
      }
      eventBuffer.enqueue(accepted.events);
      emitMinorCivLeagueNotices(state, accepted.state, eventBuffer);
      return accept(accepted.state, accepted.state !== state);
    }

    case 'join-embargo': {
      const actor = state.civilizations[actorCivId];
      if (!actor || !getCivilizationLiveness(state, actorCivId).living || actor.diplomacy.vassalage.overlord) {
        return rejectDiplomacy(state, 'join-embargo', 'embargo-unavailable', 'Cannot join this embargo.');
      }
      const embargo = state.embargoes.find(candidate => candidate.id === action.embargoId);
      const proposerId = embargo?.participants[0];
      if (
        !embargo
        || !proposerId
        || embargo.participants.includes(actorCivId)
        || embargo.targetCivId === actorCivId
        || !hasMetCivilization(state, actorCivId, proposerId)
        || !hasMetCivilization(state, actorCivId, embargo.targetCivId)
      ) {
        return rejectDiplomacy(state, 'join-embargo', 'embargo-unavailable', 'Cannot join this embargo.');
      }
      const next: ReducerGameState = {
        ...state,
        embargoes: joinEmbargo(state.embargoes, action.embargoId, actorCivId),
      };
      return accept(next, true);
    }

    case 'join-league': {
      const actor = state.civilizations[actorCivId];
      if (!actor || !getCivilizationLiveness(state, actorCivId).living || actor.diplomacy.vassalage.overlord) {
        return rejectDiplomacy(state, 'join-league', 'league-unavailable', 'Cannot join this league.');
      }
      const league = state.defensiveLeagues.find(candidate => candidate.id === action.leagueId);
      if (
        !league
        || league.members.length === 0
        || league.members.includes(actorCivId)
        || !league.members.every(memberId => hasMetCivilization(state, actorCivId, memberId))
      ) {
        return rejectDiplomacy(state, 'join-league', 'league-unavailable', 'Cannot join this league.');
      }
      const next: ReducerGameState = {
        ...state,
        defensiveLeagues: inviteToLeague(state.defensiveLeagues, action.leagueId, actorCivId),
      };
      eventBuffer.emit('diplomacy:league-joined', { leagueId: action.leagueId, civId: actorCivId });
      return accept(next, true);
    }

    case 'minor-civ-gift': {
      const result = performMinorCivGift(state, actorCivId, action.minorCivId);
      if (!result.ok) {
        return rejectDiplomacy(
          state,
          'minor-civ-gift',
          'minor-civ-unavailable',
          result.reason ?? 'Gift unavailable.',
        );
      }
      eventBuffer.enqueue(result.events);
      emitMinorCivQuestTransitions(eventBuffer, result.transitions);
      return accept(result.state, result.state !== state);
    }

    case 'minor-civ-festival': {
      const result = performMinorCivFestival(state, actorCivId, action.minorCivId);
      if (!result.ok) {
        return rejectDiplomacy(
          state,
          'minor-civ-festival',
          'minor-civ-unavailable',
          result.reason ?? 'Festival unavailable.',
        );
      }
      eventBuffer.enqueue(result.events);
      emitMinorCivQuestTransitions(eventBuffer, result.transitions);
      return accept(result.state, result.state !== state);
    }

    case 'minor-civ-reparations': {
      const result = performMinorCivReparations(state, actorCivId, action.minorCivId);
      if (!result.ok) {
        return rejectDiplomacy(
          state,
          'minor-civ-reparations',
          'minor-civ-unavailable',
          result.reason ?? 'Reparations unavailable.',
        );
      }
      eventBuffer.enqueue(result.events);
      emitMinorCivLeagueNotices(state, result.state, eventBuffer);
      return accept(result.state, result.state !== state);
    }

    case 'minor-civ-war-peace': {
      const result = setMinorCivWarState(state, actorCivId, action.minorCivId, action.atWar);
      if (!result.ok) {
        return rejectDiplomacy(
          state,
          'minor-civ-war-peace',
          'minor-civ-unavailable',
          result.reason ?? 'City-state diplomacy unavailable.',
        );
      }
      eventBuffer.enqueue(result.events);
      emitMinorCivLeagueNotices(state, result.state, eventBuffer);
      emitMinorCivQuestTransitions(eventBuffer, result.transitions);
      return accept(result.state, result.state !== state);
    }
  }
}

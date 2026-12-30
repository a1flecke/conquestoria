import { getCivilizationLiveness } from '@/domain/civs';
import { hasMetCivilization } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { confirmHomeland, getActiveHomelandChoice } from '@/engine/worldgen/start-placement-system';
import { applySendAid, canSendAid } from '@/systems/crisis-interaction-system';
import { applyEmpireContainment, applyQuarantine, applyRemedy } from '@/systems/crisis-interventions';
import { appeaseFaction, concedeToMovement } from '@/systems/faction-commands';
import { hirePirateFlotilla, payPirateTribute } from '@/systems/pirate-actions';
import { chooseBoon } from '@/systems/religion-system';
import { rejectCommand } from './city-tech-reducers';
import type {
  CrisisChoiceFailureReason,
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

    case 'quarantine': {
      const crisis = state.activeCrises?.[choice.crisisId];
      if (!crisis || crisis.targetCivId !== actorCivId) {
        return rejectCrisisChoice(state, 'quarantine', 'no-crisis', 'No such crisis.');
      }
      const result = applyQuarantine(state, choice.crisisId, choice.cityId);
      if (!result.ok) {
        return rejectCrisisChoice(state, 'quarantine', classifyCrisisInterventionFailure(result.message), result.message);
      }
      return accept(result.state, {
        kind: 'crisis:resolve-choice',
        choiceKind: 'quarantine',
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

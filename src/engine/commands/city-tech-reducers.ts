import {
  activateNextQueuedResearch,
  canMoveQueuedResearch,
  ENQUEUE_DENIAL_MESSAGES,
  enqueueCityProduction,
  enqueueResearch,
  formatCityFoundingBlockerMessage,
  getCityFoundingBlockers,
  getQueueableProductionForCity,
  getQueueableResearchIds,
  moveQueuedResearch,
  QUEUE_COMMAND_DENIAL_MESSAGES,
  removeCityProductionCommand,
  removeQueuedResearch,
  reorderCityProductionCommand,
  setIdleProduction,
} from '@/domain/cities';
import { getCivilizationLiveness, withCity, withMajorCiv } from '@/domain/civs';
import { getCityMaterialProjection } from '@/domain/production';
import { getTechById } from '@/domain/research';
import { updateAndRefreshVisibility } from '@/domain/units';
import { withCivilizationContactsFromVisibility } from '@/domain/visibility';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import { foundCityInState } from '@/systems/city-founding-system';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import type {
  AttackCommandRejection,
  CommandRejectionReason,
  CommandResult,
  CrisisChoiceCommandRejection,
  DiplomacyCommandRejection,
  EmpireActionCommandRejection,
  EspionageActionCommandRejection,
  FoundCityCommand,
  FoundCityCommandRejection,
  FoundCityOutcome,
  ProductionCommandRejection,
  SelectTechCommand,
  SelectTechOutcome,
  SetCityProductionCommand,
  SetCityProductionOutcome,
  TechCommandRejection,
  TransportCommandRejection,
  UnitActionCommandRejection,
} from './types';

type ReducerGameState = CommandResult['state'];

const MAX_RESEARCH_QUEUE_ITEMS = 3;

export function rejectCommand(
  state: ReducerGameState,
  reason: CommandRejectionReason,
  extras?: {
    readonly detail?: string;
    readonly movementRejection?: Extract<CommandResult, { ok: false }>['movementRejection'];
    readonly transportRejection?: TransportCommandRejection;
    readonly attackRejection?: AttackCommandRejection;
    readonly foundCityRejection?: FoundCityCommandRejection;
    readonly productionRejection?: ProductionCommandRejection;
    readonly techRejection?: TechCommandRejection;
    readonly crisisChoiceRejection?: CrisisChoiceCommandRejection;
    readonly diplomacyRejection?: DiplomacyCommandRejection;
    readonly unitActionRejection?: UnitActionCommandRejection;
    readonly empireActionRejection?: EmpireActionCommandRejection;
    readonly espionageActionRejection?: EspionageActionCommandRejection;
  },
): Extract<CommandResult, { ok: false }> {
  return {
    ok: false,
    reason,
    state,
    commandSequence: state.commandSequence ?? 0,
    events: [],
    ...(extras?.detail !== undefined ? { detail: extras.detail } : {}),
    ...(extras?.movementRejection !== undefined ? { movementRejection: extras.movementRejection } : {}),
    ...(extras?.transportRejection !== undefined ? { transportRejection: extras.transportRejection } : {}),
    ...(extras?.attackRejection !== undefined ? { attackRejection: extras.attackRejection } : {}),
    ...(extras?.foundCityRejection !== undefined ? { foundCityRejection: extras.foundCityRejection } : {}),
    ...(extras?.productionRejection !== undefined ? { productionRejection: extras.productionRejection } : {}),
    ...(extras?.techRejection !== undefined ? { techRejection: extras.techRejection } : {}),
    ...(extras?.crisisChoiceRejection !== undefined ? { crisisChoiceRejection: extras.crisisChoiceRejection } : {}),
    ...(extras?.diplomacyRejection !== undefined ? { diplomacyRejection: extras.diplomacyRejection } : {}),
    ...(extras?.unitActionRejection !== undefined ? { unitActionRejection: extras.unitActionRejection } : {}),
    ...(extras?.empireActionRejection !== undefined ? { empireActionRejection: extras.empireActionRejection } : {}),
    ...(extras?.espionageActionRejection !== undefined ? { espionageActionRejection: extras.espionageActionRejection } : {}),
  };
}

export function reduceFoundCity(state: ReducerGameState, command: FoundCityCommand): CommandResult<FoundCityOutcome> {
  const settler = state.units[command.settlerId];
  if (!settler) {
    return rejectCommand(state, 'unknown-unit', { detail: `Settler ${command.settlerId} does not exist.` });
  }
  if (settler.type !== 'settler') {
    const message = 'Unit cannot found a city.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-settler', message },
    });
  }
  if (typeof settler.health === 'number' && (!Number.isFinite(settler.health) || settler.health <= 0)) {
    const message = 'Settler is not alive.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-living', message },
    });
  }
  if (settler.airBase) {
    const message = 'Settler cannot found a city while air-based.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'air-based', message },
    });
  }
  if (settler.transportId) {
    const message = 'Settler cannot found a city while aboard a transport.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'embarked', message },
    });
  }
  if (settler.hasActed || !Number.isFinite(settler.movementPointsLeft) || settler.movementPointsLeft <= 0) {
    const message = settler.hasActed ? 'Settler has already acted.' : 'Settler has no movement remaining.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'no-action-points', message },
    });
  }
  if (!getCivilizationLiveness(state, settler.owner).living) {
    const message = 'Settler owner is not living.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'not-living', message },
    });
  }
  const blockers = getCityFoundingBlockers(state, settler.position);
  if (blockers.length > 0) {
    const message = formatCityFoundingBlockerMessage(blockers);
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'blocked-site', message },
    });
  }

  const eventBuffer = new GameEventBuffer();
  let founded;
  try {
    founded = foundCityInState(state, command.settlerId, eventBuffer);
  } catch (error) {
    eventBuffer.discard();
    const message = error instanceof Error ? error.message : 'City cannot be founded here.';
    return rejectCommand(state, 'illegal-found-city', {
      detail: message,
      foundCityRejection: { reason: 'blocked-site', message },
    });
  }

  // Refresh the founding civilization's vision and first-contact records atomically inside
  // the same command transaction so human and AI city founding share identical vision/contact
  // consequences (#2465 M2.5).
  const founderId = settler.owner;
  let nextState = updateAndRefreshVisibility(founded.state, founderId);
  const synced = withCivilizationContactsFromVisibility(nextState, founderId);
  nextState = synced.state;
  for (const contact of synced.contacts) {
    eventBuffer.emit('civilization:first-contact', contact);
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  nextState = {
    ...nextState,
    commandSequence: nextSequence,
  };
  const foundedCity = nextState.cities[founded.cityId];
  const position = foundedCity?.position ?? settler.position;

  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: eventBuffer.drain(),
    outcome: {
      kind: 'city:found',
      settlerId: command.settlerId,
      cityId: founded.cityId,
      cityName: foundedCity?.name ?? founded.cityId,
      position: { q: position.q, r: position.r },
      contactsDiscovered: synced.contacts.length,
    },
  };
}

function isQueuedItemInvalidForCity(
  state: ReducerGameState,
  cityId: string,
  index: number,
): boolean {
  const city = state.cities[cityId];
  const itemId = city?.productionQueue[index];
  if (!city || !itemId) return false;
  if (index === 0 && !getCityMaterialProjection(state, cityId).funded) {
    return true;
  }
  if (itemId.startsWith('legendary:')) return false;
  const queueable = getQueueableProductionForCity(state, cityId);
  if (!queueable) return true;
  const offered = queueable.buildings.some(b => b.id === itemId)
    || queueable.units.some(u => u.type === itemId);
  return !offered;
}

export function reduceSetCityProduction(
  state: ReducerGameState,
  command: SetCityProductionCommand,
): CommandResult<SetCityProductionOutcome> {
  const city = state.cities[command.cityId];
  if (!city) {
    return rejectCommand(state, 'unknown-city', { detail: `City ${command.cityId} does not exist.` });
  }

  const { edit } = command;
  switch (edit.kind) {
    case 'enqueue': {
      const result = enqueueCityProduction(state, command.cityId, edit.itemId);
      if (!result.ok) {
        const message = ENQUEUE_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'enqueue',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'reorder': {
      const result = reorderCityProductionCommand(
        state,
        command.cityId,
        edit.fromIndex,
        edit.toIndex,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'reorder',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'remove': {
      const result = removeCityProductionCommand(
        state,
        command.cityId,
        edit.index,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'remove',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'invalidate': {
      const liveRevision = city.productionMaterials?.queueRevision ?? 0;
      if (edit.expectedQueueRevision !== liveRevision) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES['stale-revision'];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'stale-revision', message },
        });
      }
      if (edit.index < 0 || edit.index >= city.productionQueue.length) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES['invalid-index'];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'invalid-index', message },
        });
      }
      if (!isQueuedItemInvalidForCity(state, command.cityId, edit.index)) {
        const message = 'That queued item is still valid and funded.';
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: 'not-invalid', message },
        });
      }
      const result = removeCityProductionCommand(
        state,
        command.cityId,
        edit.index,
        edit.expectedQueueRevision,
      );
      if (!result.ok) {
        const message = QUEUE_COMMAND_DENIAL_MESSAGES[result.reason];
        return rejectCommand(state, 'illegal-production', {
          detail: message,
          productionRejection: { kind: 'queue', reason: result.reason, message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = { ...result.state, commandSequence: nextSequence };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'invalidate',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'set-idle': {
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = {
        ...withCity(state, setIdleProduction(city, edit.mode)),
        commandSequence: nextSequence,
      };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: [],
        outcome: {
          kind: 'city:set-production',
          editKind: 'set-idle',
          cityId: command.cityId,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
          idleProduction: updatedCity.idleProduction ?? null,
        },
      };
    }
    case 'rush-buy': {
      const eventBuffer = new GameEventBuffer();
      const rushResult = rushBuyActiveProduction(
        state,
        city.owner,
        command.cityId,
        eventBuffer,
        edit.expectedOccurrence !== undefined
          ? { expectedOccurrence: edit.expectedOccurrence }
          : undefined,
      );
      if (!rushResult.ok) {
        eventBuffer.discard();
        return rejectCommand(state, 'illegal-production', {
          detail: rushResult.message,
          productionRejection: { kind: 'rush-buy', reason: rushResult.reason, message: rushResult.message },
        });
      }
      const nextSequence = (state.commandSequence ?? 0) + 1;
      const nextState: ReducerGameState = {
        ...rushResult.state,
        commandSequence: nextSequence,
      };
      const updatedCity = nextState.cities[command.cityId] ?? city;
      return {
        ok: true,
        state: nextState,
        commandSequence: nextSequence,
        events: eventBuffer.drain(),
        outcome: {
          kind: 'city:set-production',
          editKind: 'rush-buy',
          cityId: command.cityId,
          itemId: rushResult.itemId,
          label: rushResult.label,
          cost: rushResult.cost,
          status: rushResult.status,
          queue: [...updatedCity.productionQueue],
          queueRevision: updatedCity.productionMaterials?.queueRevision ?? 0,
        },
      };
    }
  }
}

export function reduceSelectTech(
  state: ReducerGameState,
  command: SelectTechCommand,
): CommandResult<SelectTechOutcome> {
  if (command.actor.kind === 'world') {
    return rejectCommand(state, 'unauthorized-actor', { detail: 'World actor cannot select technology.' });
  }
  const civId = command.actor.civId;
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) {
    return rejectCommand(state, 'unauthorized-actor', { detail: `Civilization ${civId} is not active.` });
  }

  const techState = civ.techState;
  const { edit } = command;
  let nextTechState = techState;

  switch (edit.kind) {
    case 'enqueue': {
      if (!getTechById(edit.techId)) {
        const message = `Unknown technology: ${edit.techId}.`;
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'unknown-tech', message },
        });
      }
      if (techState.completed.includes(edit.techId)) {
        const message = 'That technology has already been researched.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'already-completed', message },
        });
      }
      if (techState.currentResearch === edit.techId || techState.researchQueue.includes(edit.techId)) {
        const message = 'That technology is already being researched or queued.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'already-queued', message },
        });
      }
      if (!getQueueableResearchIds(techState).has(edit.techId)) {
        const message = 'Prerequisites for that technology are not met.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'prerequisite-not-met', message },
        });
      }
      if (techState.currentResearch && techState.researchQueue.length >= MAX_RESEARCH_QUEUE_ITEMS) {
        const message = 'Queue limit reached';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'queue-full', message },
        });
      }
      nextTechState = enqueueResearch(techState, edit.techId);
      break;
    }
    case 'move': {
      if (!canMoveQueuedResearch(techState, edit.fromIndex, edit.toIndex)) {
        const message = 'Cannot reorder queued research to that position.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'cannot-move', message },
        });
      }
      nextTechState = moveQueuedResearch(techState, edit.fromIndex, edit.toIndex);
      break;
    }
    case 'remove': {
      if (edit.index < 0 || edit.index >= techState.researchQueue.length) {
        const message = 'Queued research index is out of range.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'invalid-index', message },
        });
      }
      nextTechState = removeQueuedResearch(techState, edit.index);
      break;
    }
    case 'activate-next': {
      nextTechState = activateNextQueuedResearch(techState);
      if (nextTechState === techState) {
        const message = 'No queued technology is available to activate.';
        return rejectCommand(state, 'illegal-tech-selection', {
          detail: message,
          techRejection: { reason: 'no-queued-tech', message },
        });
      }
      break;
    }
  }

  const nextSequence = (state.commandSequence ?? 0) + 1;
  const nextState: ReducerGameState = {
    ...withMajorCiv(state, civId, current => ({ ...current, techState: nextTechState })),
    commandSequence: nextSequence,
  };
  return {
    ok: true,
    state: nextState,
    commandSequence: nextSequence,
    events: [],
    outcome: {
      kind: 'tech:select',
      editKind: edit.kind,
      civId,
      currentResearch: nextTechState.currentResearch,
      researchQueue: [...nextTechState.researchQueue],
    },
  };
}

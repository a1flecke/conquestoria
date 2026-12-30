import type { GameState } from '@/core/types';
import { isFiniteCoord, isNonNegativeInteger, isRecord } from '@/kernel/guards';
import type { Result } from '@/kernel/result';
import type {
  AttackTargetMode,
  AttackTargetRef,
  CityProductionEdit,
  CommandActor,
  CommandRejectionReason,
  CommandRevision,
  CrisisChoiceAction,
  GameCommand,
  TechQueueEdit,
} from './types';

export type CommandValidationResult = Result<
  { readonly command: GameCommand },
  CommandRejectionReason,
  { readonly detail?: string }
>;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidActor(value: unknown): value is CommandActor {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  if (value.kind === 'world') return true;
  if (value.kind === 'human' || value.kind === 'ai' || value.kind === 'automation') {
    return isNonEmptyString(value.civId);
  }
  return false;
}

function isValidRevision(value: unknown): value is CommandRevision {
  if (!isRecord(value)) return false;
  return isNonNegativeInteger(value.turn)
    && isNonNegativeInteger(value.commandSequence);
}

function isValidIntegerCoord(value: unknown): value is { readonly q: number; readonly r: number } {
  return isFiniteCoord(value) && Number.isInteger(value.q) && Number.isInteger(value.r);
}

function isValidAttackMode(value: unknown): value is AttackTargetMode {
  return value === 'melee' || value === 'ranged';
}

function isValidAttackTarget(value: unknown): value is AttackTargetRef {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  if (value.kind === 'unit') return isNonEmptyString(value.unitId);
  if (value.kind === 'city') return isNonEmptyString(value.cityId);
  return false;
}

function isValidProductionEdit(value: unknown): value is CityProductionEdit {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'enqueue':
      return isNonEmptyString(value.itemId);
    case 'reorder':
      return isNonNegativeInteger(value.fromIndex)
        && isNonNegativeInteger(value.toIndex)
        && isNonNegativeInteger(value.expectedQueueRevision);
    case 'remove':
    case 'invalidate':
      return isNonNegativeInteger(value.index) && isNonNegativeInteger(value.expectedQueueRevision);
    case 'set-idle':
      return value.mode === 'gold' || value.mode === 'science' || value.mode === null;
    case 'rush-buy':
      return value.expectedOccurrence === undefined || isNonNegativeInteger(value.expectedOccurrence);
    default:
      return false;
  }
}

function isValidTechEdit(value: unknown): value is TechQueueEdit {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'enqueue':
      return isNonEmptyString(value.techId);
    case 'move':
      return isNonNegativeInteger(value.fromIndex) && isNonNegativeInteger(value.toIndex);
    case 'remove':
      return isNonNegativeInteger(value.index);
    case 'activate-next':
      return true;
    default:
      return false;
  }
}

function isValidCrisisChoice(value: unknown): value is CrisisChoiceAction {
  if (!isRecord(value) || typeof value.kind !== 'string') return false;
  switch (value.kind) {
    case 'send-aid':
    case 'empire-contain':
      return isNonEmptyString(value.crisisId);
    case 'quarantine':
    case 'fund-remedy':
      return isNonEmptyString(value.crisisId) && isNonEmptyString(value.cityId);
    case 'appease-faction':
    case 'concede-movement':
      return isNonEmptyString(value.cityId);
    case 'pay-pirate-tribute':
      return isNonEmptyString(value.factionId);
    case 'hire-pirate-flotilla':
      return isNonEmptyString(value.factionId) && isNonEmptyString(value.targetCivId);
    case 'choose-religion-boon':
      return isNonEmptyString(value.religionId)
        && (value.boon === 'serenity' || value.boon === 'tithes' || value.boon === 'fervor');
    case 'confirm-homeland':
      return isNonNegativeInteger(value.optionIndex);
    default:
      return false;
  }
}

function isStructurallyValidCommand(value: unknown): value is GameCommand {
  if (!isRecord(value) || typeof value.type !== 'string') return false;
  if (!isValidActor(value.actor)) return false;
  if (!isValidRevision(value.expectedRevision)) return false;

  switch (value.type) {
    case 'unit:move':
      if (!isNonEmptyString(value.unitId)) return false;
      if (!isValidIntegerCoord(value.to)) return false;
      if (value.foreignCityEntryId !== undefined && !isNonEmptyString(value.foreignCityEntryId)) return false;
      if (value.abandonWorkerTask !== undefined && typeof value.abandonWorkerTask !== 'boolean') return false;
      return true;
    case 'unit:embark':
      return isNonEmptyString(value.unitId) && isNonEmptyString(value.transportId);
    case 'unit:disembark':
      return isNonEmptyString(value.transportId)
        && isNonEmptyString(value.unitId)
        && isValidIntegerCoord(value.to);
    case 'unit:beast-move':
      return value.actor.kind === 'world'
        && isNonEmptyString(value.unitId)
        && isValidIntegerCoord(value.to)
        && typeof value.movementCost === 'number'
        && Number.isFinite(value.movementCost)
        && value.movementCost >= 0
        && typeof value.stoppedByZoneOfControl === 'boolean';
    case 'unit:pirate-armada-relocate':
      return value.actor.kind === 'world' && isNonEmptyString(value.factionId);
    case 'unit:attack-target':
      if (!isNonEmptyString(value.attackerId)) return false;
      if (!isValidAttackMode(value.mode)) return false;
      if (!isValidAttackTarget(value.target)) return false;
      if (value.authorizeWarDeclaration !== undefined && typeof value.authorizeWarDeclaration !== 'boolean') return false;
      if (value.embarkedAssault !== undefined && typeof value.embarkedAssault !== 'boolean') return false;
      if (
        value.worldRule !== undefined
        && value.worldRule !== 'beast'
        && value.worldRule !== 'stampede-trample'
        && value.worldRule !== 'minor-civ-scuffle'
      ) return false;
      if (value.stampedeTargetCivId !== undefined && !isNonEmptyString(value.stampedeTargetCivId)) return false;
      if (value.target.kind === 'city') {
        if (value.mode !== 'ranged') return false;
        if (value.embarkedAssault === true) return false;
        if (value.worldRule !== undefined || value.stampedeTargetCivId !== undefined) return false;
        return true;
      }
      if (value.worldRule === 'stampede-trample' && !isNonEmptyString(value.stampedeTargetCivId)) return false;
      return true;
    case 'city:found':
      return value.actor.kind !== 'world' && isNonEmptyString(value.settlerId);
    case 'city:set-production':
      return value.actor.kind !== 'world'
        && isNonEmptyString(value.cityId)
        && isValidProductionEdit(value.edit);
    case 'tech:select':
      return value.actor.kind !== 'world' && isValidTechEdit(value.edit);
    case 'crisis:resolve-choice':
      return value.actor.kind !== 'world' && isValidCrisisChoice(value.choice);
    default:
      return false;
  }
}

function validateUnitActorAuthority(
  state: GameState,
  actor: CommandActor,
  unitId: string,
  unitOwner: string,
  allowWorldActor: boolean,
): Result<object, CommandRejectionReason, { readonly detail: string }> {
  switch (actor.kind) {
    case 'human': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || !civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active human civilization.` };
      }
      if (state.currentPlayer !== actor.civId) {
        return { ok: false, reason: 'wrong-seat', detail: `Active seat is ${state.currentPlayer}, not ${actor.civId}.` };
      }
      if (unitOwner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${unitId} is owned by ${unitOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'ai': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active AI civilization.` };
      }
      if (unitOwner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${unitId} is owned by ${unitOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'automation': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active civilization.` };
      }
      if (unitOwner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${unitId} is owned by ${unitOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'world': {
      if (!allowWorldActor || state.civilizations[unitOwner]) {
        return { ok: false, reason: 'unauthorized-actor', detail: `World actor cannot act on unit ${unitId}.` };
      }
      return { ok: true };
    }
  }
}

function validateCityActorAuthority(
  state: GameState,
  actor: CommandActor,
  cityId: string,
  cityOwner: string,
): Result<object, CommandRejectionReason, { readonly detail: string }> {
  switch (actor.kind) {
    case 'human': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || !civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active human civilization.` };
      }
      if (state.currentPlayer !== actor.civId) {
        return { ok: false, reason: 'wrong-seat', detail: `Active seat is ${state.currentPlayer}, not ${actor.civId}.` };
      }
      if (cityOwner !== actor.civId) {
        return { ok: false, reason: 'not-city-owner', detail: `City ${cityId} is owned by ${cityOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'ai': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active AI civilization.` };
      }
      if (cityOwner !== actor.civId) {
        return { ok: false, reason: 'not-city-owner', detail: `City ${cityId} is owned by ${cityOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'automation': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active civilization.` };
      }
      if (cityOwner !== actor.civId) {
        return { ok: false, reason: 'not-city-owner', detail: `City ${cityId} is owned by ${cityOwner}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'world':
      return { ok: false, reason: 'unauthorized-actor', detail: `World actor cannot modify city ${cityId}.` };
  }
}

function validateCivActorAuthority(
  state: GameState,
  actor: CommandActor,
): Result<object, CommandRejectionReason, { readonly detail: string }> {
  switch (actor.kind) {
    case 'human': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || !civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active human civilization.` };
      }
      if (state.currentPlayer !== actor.civId) {
        return { ok: false, reason: 'wrong-seat', detail: `Active seat is ${state.currentPlayer}, not ${actor.civId}.` };
      }
      return { ok: true };
    }
    case 'ai': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active AI civilization.` };
      }
      return { ok: true };
    }
    case 'automation': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active civilization.` };
      }
      return { ok: true };
    }
    case 'world':
      return { ok: false, reason: 'unauthorized-actor', detail: 'World actor cannot select technology.' };
  }
}

/**
 * Pure structural, revision, and canonical-authority validation for a `GameCommand` (#2460, #2461).
 * Resolves seat and actor authority strictly from canonical `GameState` — never from UI flags.
 */
export function validateGameCommand(state: GameState, rawCommand: unknown): CommandValidationResult {
  if (!isStructurallyValidCommand(rawCommand)) {
    return { ok: false, reason: 'malformed-command', detail: 'Command payload failed structural validation.' };
  }

  if (state.gameOver) {
    return { ok: false, reason: 'game-over', detail: 'Cannot execute commands after game over.' };
  }

  const currentSequence = state.commandSequence ?? 0;
  if (rawCommand.expectedRevision.turn !== state.turn || rawCommand.expectedRevision.commandSequence !== currentSequence) {
    return {
      ok: false,
      reason: 'stale-revision',
      detail: `Expected turn ${rawCommand.expectedRevision.turn} seq ${rawCommand.expectedRevision.commandSequence}, live state is turn ${state.turn} seq ${currentSequence}.`,
    };
  }

  switch (rawCommand.type) {
    case 'unit:move': {
      const unit = state.units[rawCommand.unitId];
      if (!unit) {
        return { ok: false, reason: 'unknown-unit', detail: `Unit ${rawCommand.unitId} does not exist.` };
      }
      const auth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.unitId, unit.owner, true);
      if (!auth.ok) return auth;
      return { ok: true, command: rawCommand };
    }
    case 'unit:embark':
    case 'unit:disembark': {
      const unit = state.units[rawCommand.unitId];
      if (!unit) {
        return { ok: false, reason: 'unknown-unit', detail: `Unit ${rawCommand.unitId} does not exist.` };
      }
      const transport = state.units[rawCommand.transportId];
      if (!transport) {
        return { ok: false, reason: 'unknown-unit', detail: `Transport ${rawCommand.transportId} does not exist.` };
      }
      const unitAuth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.unitId, unit.owner, false);
      if (!unitAuth.ok) return unitAuth;
      const transportAuth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.transportId, transport.owner, false);
      if (!transportAuth.ok) return transportAuth;
      return { ok: true, command: rawCommand };
    }
    case 'unit:beast-move': {
      const unit = state.units[rawCommand.unitId];
      if (!unit) {
        return { ok: false, reason: 'unknown-unit', detail: `Beast ${rawCommand.unitId} does not exist.` };
      }
      if (unit.owner !== 'beasts') {
        return { ok: false, reason: 'unauthorized-actor', detail: `Unit ${rawCommand.unitId} is not a beast.` };
      }
      return { ok: true, command: rawCommand };
    }
    case 'unit:pirate-armada-relocate': {
      if (!state.pirates?.factions[rawCommand.factionId]) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Pirate faction ${rawCommand.factionId} does not exist.` };
      }
      return { ok: true, command: rawCommand };
    }
    case 'unit:attack-target': {
      if (rawCommand.authorizeWarDeclaration === true && rawCommand.actor.kind !== 'human') {
        return { ok: false, reason: 'unauthorized-actor', detail: 'Only an authorized human actor may declare war via attack confirmation.' };
      }
      const attacker = state.units[rawCommand.attackerId];
      if (!attacker) {
        return { ok: false, reason: 'unknown-unit', detail: `Attacker ${rawCommand.attackerId} does not exist.` };
      }
      if (rawCommand.target.kind === 'city') {
        if (rawCommand.actor.kind === 'world') {
          return { ok: false, reason: 'unauthorized-actor', detail: 'World actors cannot execute ranged city bombardment commands.' };
        }
        const city = state.cities[rawCommand.target.cityId];
        if (!city) {
          return { ok: false, reason: 'unknown-city', detail: `Target city ${rawCommand.target.cityId} does not exist.` };
        }
        const auth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.attackerId, attacker.owner, false);
        if (!auth.ok) return auth;
        return { ok: true, command: rawCommand };
      }
      if (rawCommand.worldRule !== undefined && rawCommand.actor.kind !== 'world') {
        return { ok: false, reason: 'unauthorized-actor', detail: `World combat rule '${rawCommand.worldRule}' requires a world actor.` };
      }
      if (rawCommand.embarkedAssault === true && rawCommand.actor.kind === 'world') {
        return { ok: false, reason: 'unauthorized-actor', detail: 'World actors cannot execute embarked assaults.' };
      }
      const defender = state.units[rawCommand.target.unitId];
      if (!defender) {
        return { ok: false, reason: 'unknown-unit', detail: `Target unit ${rawCommand.target.unitId} does not exist.` };
      }
      const auth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.attackerId, attacker.owner, true);
      if (!auth.ok) return auth;
      return { ok: true, command: rawCommand };
    }
    case 'city:found': {
      const settler = state.units[rawCommand.settlerId];
      if (!settler) {
        return { ok: false, reason: 'unknown-unit', detail: `Settler ${rawCommand.settlerId} does not exist.` };
      }
      const auth = validateUnitActorAuthority(state, rawCommand.actor, rawCommand.settlerId, settler.owner, false);
      if (!auth.ok) return auth;
      return { ok: true, command: rawCommand };
    }
    case 'city:set-production': {
      const city = state.cities[rawCommand.cityId];
      if (!city) {
        return { ok: false, reason: 'unknown-city', detail: `City ${rawCommand.cityId} does not exist.` };
      }
      const auth = validateCityActorAuthority(state, rawCommand.actor, rawCommand.cityId, city.owner);
      if (!auth.ok) return auth;
      return { ok: true, command: rawCommand };
    }
    case 'tech:select':
    case 'crisis:resolve-choice': {
      const auth = validateCivActorAuthority(state, rawCommand.actor);
      if (!auth.ok) return auth;
      return { ok: true, command: rawCommand };
    }
  }
}

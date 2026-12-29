import type { GameState } from '@/core/types';
import { isFiniteCoord, isNonNegativeInteger, isRecord } from '@/kernel/guards';
import type { Result } from '@/kernel/result';
import type { CommandActor, CommandRejectionReason, CommandRevision, GameCommand } from './types';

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
    && value.turn >= 1
    && isNonNegativeInteger(value.commandSequence);
}

function isValidIntegerCoord(value: unknown): value is { readonly q: number; readonly r: number } {
  return isFiniteCoord(value) && Number.isInteger(value.q) && Number.isInteger(value.r);
}

function isStructurallyValidCommand(value: unknown): value is GameCommand {
  if (!isRecord(value)) return false;
  if (value.type !== 'unit:move') return false;
  if (!isValidActor(value.actor)) return false;
  if (!isValidRevision(value.expectedRevision)) return false;
  if (!isNonEmptyString(value.unitId)) return false;
  if (!isValidIntegerCoord(value.to)) return false;
  if (value.foreignCityEntryId !== undefined && !isNonEmptyString(value.foreignCityEntryId)) return false;
  return true;
}

/**
 * Pure structural, revision, and canonical-authority validation for a `GameCommand` (#2460).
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

  const unit = state.units[rawCommand.unitId];
  if (!unit) {
    return { ok: false, reason: 'unknown-unit', detail: `Unit ${rawCommand.unitId} does not exist.` };
  }

  const { actor } = rawCommand;
  switch (actor.kind) {
    case 'human': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || !civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active human civilization.` };
      }
      if (state.currentPlayer !== actor.civId) {
        return { ok: false, reason: 'wrong-seat', detail: `Active seat is ${state.currentPlayer}, not ${actor.civId}.` };
      }
      if (unit.owner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${rawCommand.unitId} is owned by ${unit.owner}, not ${actor.civId}.` };
      }
      return { ok: true, command: rawCommand };
    }
    case 'ai': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated || civ.isHuman) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active AI civilization.` };
      }
      if (unit.owner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${rawCommand.unitId} is owned by ${unit.owner}, not ${actor.civId}.` };
      }
      return { ok: true, command: rawCommand };
    }
    case 'automation': {
      const civ = state.civilizations[actor.civId];
      if (!civ || civ.isEliminated) {
        return { ok: false, reason: 'unauthorized-actor', detail: `Actor ${actor.civId} is not an active civilization.` };
      }
      if (unit.owner !== actor.civId) {
        return { ok: false, reason: 'not-unit-owner', detail: `Unit ${rawCommand.unitId} is owned by ${unit.owner}, not ${actor.civId}.` };
      }
      return { ok: true, command: rawCommand };
    }
    case 'world': {
      if (state.civilizations[unit.owner]) {
        return { ok: false, reason: 'unauthorized-actor', detail: `World actor cannot move major-civilization unit ${rawCommand.unitId}.` };
      }
      return { ok: true, command: rawCommand };
    }
  }
}

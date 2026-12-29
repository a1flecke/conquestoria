import type { GameState } from './migrations/types';
import type { PendingDiplomaticRequest } from '@/core/types/diplomacy';
import type { NotificationLog } from '@/core/notification-log';
import type { PirateState } from '@/core/pirate-state';
import { isValidSimulationRngState, type SimulationRngState } from '@/kernel/simulation-rng';
import { isNonNegativeInteger, isRecord } from '@/kernel/guards';
import {
  collectGameStateViolations,
  formatGameStateViolations,
  type GameStateViolation,
} from '@/engine/state-invariants';
import { CURRENT_SAVE_SCHEMA_VERSION } from './save-schema-version';

/**
 * #2455 (M1.1): boundary-narrowed GameState produced after ordered migrations,
 * unconditional normalizers, and `validateCanonicalGameState`. Required fields
 * guaranteed by hydration are narrowed from optional to non-optional here while
 * preserving intentional domain nulls (such as `winner: null`).
 */
export type CanonicalGameState = GameState & {
  readonly saveSchemaVersion: number;
  readonly commandSequence: number;
  readonly rngState: SimulationRngState;
  readonly gameId: string;
  readonly playthroughId: string;
  readonly gameTitle: string;
  readonly pirates: PirateState;
  readonly notificationLog: NotificationLog;
  readonly pendingDiplomacyRequests: readonly PendingDiplomaticRequest[];
};

export class CanonicalGameStateValidationError extends Error {
  constructor(
    readonly violations: readonly GameStateViolation[],
    context?: string,
  ) {
    super(formatGameStateViolations(violations, context) ?? 'Canonical game state validation failed.');
    this.name = 'CanonicalGameStateValidationError';
  }
}

function collectBoundaryFieldProblems(state: GameState): string[] {
  const problems: string[] = [];
  if (state.saveSchemaVersion !== CURRENT_SAVE_SCHEMA_VERSION) {
    problems.push(`saveSchemaVersion must equal ${CURRENT_SAVE_SCHEMA_VERSION} (got ${String(state.saveSchemaVersion)})`);
  }
  if (!isNonNegativeInteger(state.commandSequence)) {
    problems.push(`commandSequence must be a non-negative integer (got ${String(state.commandSequence)})`);
  }
  if (!isValidSimulationRngState(state.rngState)) {
    problems.push('rngState must be a valid version-1 SimulationRngState');
  }
  if (!isNonNegativeInteger(state.turn)) {
    problems.push(`turn must be a non-negative integer (got ${String(state.turn)})`);
  }
  if (!isNonNegativeInteger(state.era) || state.era < 1) {
    problems.push(`era must be a positive integer (got ${String(state.era)})`);
  }
  if (typeof state.gameId !== 'string' || state.gameId.length === 0) {
    problems.push('gameId must be a non-empty string');
  }
  if (typeof state.playthroughId !== 'string' || state.playthroughId.length === 0) {
    problems.push('playthroughId must be a non-empty string');
  }
  if (typeof state.gameTitle !== 'string' || state.gameTitle.length === 0) {
    problems.push('gameTitle must be a non-empty string');
  }
  if (!isRecord(state.civilizations) || typeof state.currentPlayer !== 'string' || !isRecord(state.civilizations[state.currentPlayer])) {
    problems.push(`currentPlayer "${String(state.currentPlayer)}" must exist in civilizations`);
  }
  if (!isRecord(state.cities)) {
    problems.push('cities must be an object');
  }
  if (!isRecord(state.units)) {
    problems.push('units must be an object');
  }
  if (
    !isRecord(state.map)
    || !Number.isFinite(state.map.width)
    || !Number.isFinite(state.map.height)
    || typeof state.map.wrapsHorizontally !== 'boolean'
    || !isRecord(state.map.tiles)
  ) {
    problems.push('map must have finite width/height, boolean wrapsHorizontally, and a tiles record');
  }
  if (!isRecord(state.pirates)) {
    problems.push('pirates must be normalized to an object');
  }
  if (!isRecord(state.notificationLog)) {
    problems.push('notificationLog must be normalized to an object');
  }
  if (!Array.isArray(state.pendingDiplomacyRequests)) {
    problems.push('pendingDiplomacyRequests must be normalized to an array');
  }
  if (typeof state.gameOver !== 'boolean') {
    problems.push(`gameOver must be a boolean (got ${typeof state.gameOver})`);
  }
  if (state.winner !== null && typeof state.winner !== 'string') {
    problems.push(`winner must be a string or null (got ${typeof state.winner})`);
  }
  return problems;
}

/**
 * Validates every required hydrated field and cross-record invariant on a migrated
 * and normalized state, narrowing optional boundary fields to `CanonicalGameState`.
 * Preserves valid zero/empty/null domain values (`commandSequence === 0`, `turn === 0`,
 * `winner === null`, `cities === {}`).
 */
export function validateCanonicalGameState(
  state: GameState,
  options?: { readonly context?: string; readonly checkInvariants?: boolean },
): CanonicalGameState {
  const violations: GameStateViolation[] = [];
  const fieldProblems = collectBoundaryFieldProblems(state);
  if (fieldProblems.length > 0) {
    violations.push({ invariant: 'canonical-boundary-fields', problems: fieldProblems });
  }
  if (options?.checkInvariants !== false) {
    violations.push(...collectGameStateViolations(state));
  }
  if (violations.length > 0) {
    throw new CanonicalGameStateValidationError(violations, options?.context);
  }
  return state as CanonicalGameState;
}

import type { GameState } from './migrations/types';
import { fnv1a32, rolling31Signed } from '@/kernel/deterministic-hash';
import { isNonNegativeInteger, isRecord } from '@/kernel/guards';
import {
  CURRENT_SAVE_ENVELOPE_VERSION,
  CURRENT_SAVE_SCHEMA_VERSION,
  MAX_SAVE_PAYLOAD_CHARS,
} from './save-schema-version';

export {
  CURRENT_SAVE_ENVELOPE_VERSION,
  CURRENT_SAVE_SCHEMA_VERSION,
  MAX_SAVE_PAYLOAD_CHARS,
};

export type SavePayloadEncoding = 'json';
export const SAVE_ENVELOPE_ENCODING: SavePayloadEncoding = 'json';

export type SavePendingChoiceKind = 'none' | 'hoard' | 'general' | 'city-capture' | 'homeland';

/**
 * #2455 (M1.1): continuation metadata captured on a save envelope so a mid-turn
 * checkpoint records the active seat and any pending choice without inventing
 * ad-hoc fields in storage adapters.
 */
export interface SaveContinuationMetadata {
  readonly checkpointKind: 'turn-start' | 'mid-turn';
  readonly activeCivId: string;
  readonly pendingRequiredChoice: SavePendingChoiceKind;
}

/**
 * #2455 (M1.1): the single versioned persistence envelope used across IndexedDB
 * storage, file import/export, and localStorage recovery. Keeps seed-derived
 * `gameId` distinct from per-playthrough `playthroughId`.
 */
export interface SaveEnvelope<TPayload = GameState> {
  readonly envelopeVersion: number;
  readonly schemaVersion: number;
  readonly playthroughId: string;
  readonly gameId: string;
  readonly turn: number;
  readonly commandSequence: number;
  readonly encoding: SavePayloadEncoding;
  readonly continuation?: SaveContinuationMetadata;
  readonly payload: TPayload;
  readonly checksum: string;
}

export type SaveEnvelopeErrorCode =
  | 'input-too-large'
  | 'invalid-json'
  | 'malformed-envelope'
  | 'unsupported-envelope-version'
  | 'unsupported-schema-version'
  | 'unsupported-encoding'
  | 'checksum-mismatch'
  | 'metadata-mismatch'
  | 'malformed-payload';

export class SaveEnvelopeError extends Error {
  constructor(
    readonly code: SaveEnvelopeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SaveEnvelopeError';
  }
}

export type UnwrapSaveEnvelopeResult =
  | {
    readonly ok: true;
    readonly payload: GameState;
    readonly envelope: SaveEnvelope<GameState> | undefined;
    readonly legacyBareState: boolean;
  }
  | {
    readonly ok: false;
    readonly code: SaveEnvelopeErrorCode;
    readonly message: string;
  };

const VALID_PENDING_CHOICES = new Set<SavePendingChoiceKind>([
  'none', 'hoard', 'general', 'city-capture', 'homeland',
]);

function isValidContinuation(value: unknown): value is SaveContinuationMetadata {
  if (!isRecord(value)) return false;
  return (value.checkpointKind === 'turn-start' || value.checkpointKind === 'mid-turn')
    && typeof value.activeCivId === 'string'
    && value.activeCivId.length > 0
    && typeof value.pendingRequiredChoice === 'string'
    && VALID_PENDING_CHOICES.has(value.pendingRequiredChoice as SavePendingChoiceKind);
}

/** Minimum structural shape a bare or enveloped GameState payload must satisfy before migration. */
export function isMinimalGameStateShape(value: unknown): value is GameState {
  if (
    !isRecord(value)
    || !Number.isFinite(value.turn)
    || typeof value.currentPlayer !== 'string'
    || !isRecord(value.civilizations)
    || !isRecord(value.cities)
    || !isRecord(value.units)
    || !isRecord(value.map)
  ) {
    return false;
  }
  if (
    !Number.isFinite(value.map.width)
    || !Number.isFinite(value.map.height)
    || typeof value.map.wrapsHorizontally !== 'boolean'
    || !isRecord(value.map.tiles)
  ) {
    return false;
  }
  return isRecord(value.civilizations[value.currentPlayer]);
}

export function isSaveEnvelope(value: unknown): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, 'envelopeVersion');
}

/**
 * Deterministic 64-bit-equivalent dual hash (FNV-1a 32-bit + rolling-31 32-bit)
 * over the envelope header and JSON payload, excluding `checksum` itself.
 */
export function computeSaveEnvelopeChecksum(
  envelope: Omit<SaveEnvelope<unknown>, 'checksum'>,
): string {
  const material = JSON.stringify({
    envelopeVersion: envelope.envelopeVersion,
    schemaVersion: envelope.schemaVersion,
    playthroughId: envelope.playthroughId,
    gameId: envelope.gameId,
    turn: envelope.turn,
    commandSequence: envelope.commandSequence,
    encoding: envelope.encoding,
    continuation: envelope.continuation ?? null,
    payload: envelope.payload,
  });
  const hi = fnv1a32(material).toString(16).padStart(8, '0');
  const lo = (rolling31Signed(material) >>> 0).toString(16).padStart(8, '0');
  return `${hi}${lo}`;
}

export function wrapSaveEnvelope(
  state: GameState,
  options?: { readonly continuation?: SaveContinuationMetadata },
): SaveEnvelope<GameState> {
  const schemaVersion = isNonNegativeInteger(state.saveSchemaVersion)
    ? state.saveSchemaVersion
    : CURRENT_SAVE_SCHEMA_VERSION;
  const gameId = typeof state.gameId === 'string' && state.gameId.length > 0 ? state.gameId : 'legacy';
  const playthroughId = typeof state.playthroughId === 'string' && state.playthroughId.length > 0
    ? state.playthroughId
    : gameId;
  const commandSequence = isNonNegativeInteger(state.commandSequence) ? state.commandSequence : 0;
  const header: Omit<SaveEnvelope<GameState>, 'checksum'> = {
    envelopeVersion: CURRENT_SAVE_ENVELOPE_VERSION,
    schemaVersion,
    playthroughId,
    gameId,
    turn: state.turn,
    commandSequence,
    encoding: SAVE_ENVELOPE_ENCODING,
    ...(options?.continuation ? { continuation: options.continuation } : {}),
    payload: state,
  };
  return {
    ...header,
    checksum: computeSaveEnvelopeChecksum(header),
  };
}

function rejectFutureSchemaVersion(version: unknown): UnwrapSaveEnvelopeResult | undefined {
  if (version === undefined) return undefined;
  if (!isNonNegativeInteger(version)) {
    return {
      ok: false,
      code: 'malformed-envelope',
      message: 'Invalid save file: save schema version must be a non-negative integer.',
    };
  }
  if (version > CURRENT_SAVE_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'unsupported-schema-version',
      message: `Save schema version ${version} is newer than this build supports (${CURRENT_SAVE_SCHEMA_VERSION}).`,
    };
  }
  return undefined;
}

export function unwrapSaveEnvelope(raw: unknown): UnwrapSaveEnvelopeResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      code: 'malformed-payload',
      message: 'Invalid save file: missing required game state fields.',
    };
  }

  if (!isSaveEnvelope(raw)) {
    const schemaRejection = rejectFutureSchemaVersion(raw.saveSchemaVersion);
    if (schemaRejection) return schemaRejection;
    if (!isMinimalGameStateShape(raw)) {
      return {
        ok: false,
        code: 'malformed-payload',
        message: 'Invalid save file: missing required game state fields.',
      };
    }
    return { ok: true, payload: raw, envelope: undefined, legacyBareState: true };
  }

  const envelopeVersion = raw.envelopeVersion;
  if (!isNonNegativeInteger(envelopeVersion) || envelopeVersion < 1) {
    return {
      ok: false,
      code: 'malformed-envelope',
      message: 'Invalid save envelope: envelopeVersion must be a positive integer.',
    };
  }
  if (envelopeVersion > CURRENT_SAVE_ENVELOPE_VERSION) {
    return {
      ok: false,
      code: 'unsupported-envelope-version',
      message: `Save envelope version ${envelopeVersion} is newer than this build supports (${CURRENT_SAVE_ENVELOPE_VERSION}).`,
    };
  }

  const schemaVersion = raw.schemaVersion;
  if (!isNonNegativeInteger(schemaVersion)) {
    return {
      ok: false,
      code: 'malformed-envelope',
      message: 'Invalid save envelope: schemaVersion must be a non-negative integer.',
    };
  }
  if (schemaVersion > CURRENT_SAVE_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'unsupported-schema-version',
      message: `Save schema version ${schemaVersion} is newer than this build supports (${CURRENT_SAVE_SCHEMA_VERSION}).`,
    };
  }

  if (raw.encoding !== SAVE_ENVELOPE_ENCODING) {
    return {
      ok: false,
      code: 'unsupported-encoding',
      message: `Unsupported save payload encoding: ${String(raw.encoding)}.`,
    };
  }

  if (
    typeof raw.playthroughId !== 'string' || raw.playthroughId.length === 0
    || typeof raw.gameId !== 'string' || raw.gameId.length === 0
    || !Number.isFinite(raw.turn) || (raw.turn as number) < 0
    || !isNonNegativeInteger(raw.commandSequence)
    || typeof raw.checksum !== 'string' || raw.checksum.length === 0
  ) {
    return {
      ok: false,
      code: 'malformed-envelope',
      message: 'Invalid save envelope: missing or invalid header metadata.',
    };
  }

  if (raw.continuation !== undefined && !isValidContinuation(raw.continuation)) {
    return {
      ok: false,
      code: 'malformed-envelope',
      message: 'Invalid save envelope: malformed continuation metadata.',
    };
  }

  const payload = raw.payload;
  if (!isMinimalGameStateShape(payload)) {
    return {
      ok: false,
      code: 'malformed-payload',
      message: 'Invalid save file: missing required game state fields.',
    };
  }

  const payloadSchemaRejection = rejectFutureSchemaVersion(payload.saveSchemaVersion);
  if (payloadSchemaRejection) return payloadSchemaRejection;

  const expectedChecksum = computeSaveEnvelopeChecksum({
    envelopeVersion,
    schemaVersion,
    playthroughId: raw.playthroughId,
    gameId: raw.gameId,
    turn: raw.turn as number,
    commandSequence: raw.commandSequence,
    encoding: SAVE_ENVELOPE_ENCODING,
    ...(raw.continuation !== undefined ? { continuation: raw.continuation } : {}),
    payload,
  });
  if (raw.checksum !== expectedChecksum) {
    return {
      ok: false,
      code: 'checksum-mismatch',
      message: 'Invalid save envelope: checksum mismatch (save data may be corrupted or modified).',
    };
  }

  if (payload.turn !== raw.turn) {
    return {
      ok: false,
      code: 'metadata-mismatch',
      message: 'Invalid save envelope: header turn does not match payload turn.',
    };
  }
  if (payload.playthroughId !== undefined && payload.playthroughId !== raw.playthroughId) {
    return {
      ok: false,
      code: 'metadata-mismatch',
      message: 'Invalid save envelope: header playthroughId does not match payload playthroughId.',
    };
  }
  if (payload.gameId !== undefined && payload.gameId !== raw.gameId) {
    return {
      ok: false,
      code: 'metadata-mismatch',
      message: 'Invalid save envelope: header gameId does not match payload gameId.',
    };
  }
  if (payload.commandSequence !== undefined && payload.commandSequence !== raw.commandSequence) {
    return {
      ok: false,
      code: 'metadata-mismatch',
      message: 'Invalid save envelope: header commandSequence does not match payload commandSequence.',
    };
  }

  const envelope: SaveEnvelope<GameState> = {
    envelopeVersion,
    schemaVersion,
    playthroughId: raw.playthroughId,
    gameId: raw.gameId,
    turn: raw.turn as number,
    commandSequence: raw.commandSequence,
    encoding: SAVE_ENVELOPE_ENCODING,
    ...(raw.continuation !== undefined ? { continuation: raw.continuation } : {}),
    payload,
    checksum: raw.checksum,
  };

  return { ok: true, payload, envelope, legacyBareState: false };
}

export function encodeSaveEnvelopeText(
  state: GameState,
  options?: { readonly continuation?: SaveContinuationMetadata },
): string {
  const envelope = wrapSaveEnvelope(state, options);
  const text = `${JSON.stringify(envelope)}\n`;
  if (text.length > MAX_SAVE_PAYLOAD_CHARS) {
    throw new SaveEnvelopeError(
      'input-too-large',
      `Save payload exceeds the maximum allowed size (${MAX_SAVE_PAYLOAD_CHARS} characters).`,
    );
  }
  return text;
}

export function decodeSaveEnvelopeText(rawText: string): UnwrapSaveEnvelopeResult {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      code: 'invalid-json',
      message: 'Invalid save file: JSON could not be parsed.',
    };
  }
  if (rawText.length > MAX_SAVE_PAYLOAD_CHARS) {
    return {
      ok: false,
      code: 'input-too-large',
      message: `Invalid save file: exceeds maximum supported size (${MAX_SAVE_PAYLOAD_CHARS} characters).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      code: 'invalid-json',
      message: 'Invalid save file: JSON could not be parsed.',
    };
  }
  return unwrapSaveEnvelope(parsed);
}

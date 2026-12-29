import type { GameState } from './migrations/types';
import {
  canonicalHash,
  canonicalStringify,
  canonicalizeValue,
  decodeCanonicalValue,
} from '@/kernel/canonical-serialization';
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
const SAVE_ENVELOPE_ENCODING: SavePayloadEncoding = 'json';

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
function isMinimalGameStateShape(value: unknown): value is GameState {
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

function isSaveEnvelope(value: unknown): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, 'envelopeVersion');
}

/**
 * Paths inside `GameState` whose own direct object-key order carries sequence
 * semantics (`civilizations` visiting order in `processTurn`, #1239) and must
 * remain intact while all unordered dictionaries (`units`, `cities`, `map.tiles`,
 * `minorCivs`, `rngState.streams`, etc.) are canonically sorted (#2456 M1.2).
 */
const SAVE_PAYLOAD_PRESERVED_KEY_ORDER_PATHS: ReadonlySet<string> = new Set(['civilizations']);

/**
 * #2456 (M1.2): explicit registry of fields excluded from simulation identity
 * hashing (`computeSimulationIdentityHash`), with the reason each is excluded.
 * Wall-clock save metadata (`SaveSlotMeta.lastPlayed`) lives outside `SaveEnvelope`
 * in `meta:*` records and never enters `GameState` or the envelope checksum.
 */
export const SIMULATION_IDENTITY_EXCLUDED_FIELDS: Readonly<Record<string, string>> = {
  playthroughId: 'Wall-clock-salted per-playthrough instance key used for save-slot grouping; included in SaveEnvelope integrity checksum, excluded from deterministic simulation identity.',
  saveSchemaVersion: 'On-disk persistence format version, not simulation state; included in SaveEnvelope integrity checksum, excluded from simulation identity.',
  'civilizations.*.lastSeen': 'Reconstructible fog-of-war presentation cache deterministically rebuilt from map and visibility on load (reconstructLastSeenFromMap).',
};

function canonicalizeSavePayload(state: GameState): GameState {
  return decodeCanonicalValue(
    canonicalizeValue(state, { preserveKeyOrderPaths: SAVE_PAYLOAD_PRESERVED_KEY_ORDER_PATHS }),
    { preserveKeyOrderPaths: SAVE_PAYLOAD_PRESERVED_KEY_ORDER_PATHS },
  ) as GameState;
}

/**
 * Computes a deterministic canonical hash of simulation-bearing state, excluding
 * documented non-simulation/reconstructible fields (`SIMULATION_IDENTITY_EXCLUDED_FIELDS`).
 */
export function computeSimulationIdentityHash(state: GameState): string {
  const { playthroughId: _playthroughId, saveSchemaVersion: _schemaVersion, ...rest } = state;
  const civilizations = isRecord(rest.civilizations)
    ? Object.fromEntries(
      Object.entries(rest.civilizations).map(([civId, civ]) => {
        if (!isRecord(civ)) return [civId, civ];
        const { lastSeen: _lastSeen, ...civRest } = civ;
        return [civId, civRest];
      }),
    )
    : rest.civilizations;
  return canonicalHash(
    { ...rest, civilizations },
    { preserveKeyOrderPaths: SAVE_PAYLOAD_PRESERVED_KEY_ORDER_PATHS },
  );
}

/**
 * Deterministic canonical 64-bit-equivalent digest over the envelope header and
 * canonicalized payload (excluding `checksum` itself) (#2455, #2456).
 */
function computeSaveEnvelopeChecksum(
  envelope: Omit<SaveEnvelope<unknown>, 'checksum'>,
): string {
  return canonicalHash(
    {
      envelopeVersion: envelope.envelopeVersion,
      schemaVersion: envelope.schemaVersion,
      playthroughId: envelope.playthroughId,
      gameId: envelope.gameId,
      turn: envelope.turn,
      commandSequence: envelope.commandSequence,
      encoding: envelope.encoding,
      continuation: envelope.continuation ?? null,
      payload: envelope.payload,
    },
    { preserveKeyOrderPaths: new Set(['payload.civilizations']) },
  );
}

export function wrapSaveEnvelope(
  state: GameState,
  options?: { readonly continuation?: SaveContinuationMetadata },
): SaveEnvelope<GameState> {
  const canonicalPayload = canonicalizeSavePayload(state);
  const schemaVersion = isNonNegativeInteger(canonicalPayload.saveSchemaVersion)
    ? canonicalPayload.saveSchemaVersion
    : CURRENT_SAVE_SCHEMA_VERSION;
  const gameId = typeof canonicalPayload.gameId === 'string' && canonicalPayload.gameId.length > 0 ? canonicalPayload.gameId : 'legacy';
  const playthroughId = typeof canonicalPayload.playthroughId === 'string' && canonicalPayload.playthroughId.length > 0
    ? canonicalPayload.playthroughId
    : gameId;
  const commandSequence = isNonNegativeInteger(canonicalPayload.commandSequence) ? canonicalPayload.commandSequence : 0;
  const header: Omit<SaveEnvelope<GameState>, 'checksum'> = {
    envelopeVersion: CURRENT_SAVE_ENVELOPE_VERSION,
    schemaVersion,
    playthroughId,
    gameId,
    turn: canonicalPayload.turn,
    commandSequence,
    encoding: SAVE_ENVELOPE_ENCODING,
    ...(options?.continuation ? { continuation: options.continuation } : {}),
    payload: canonicalPayload,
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
    return {
      ok: true,
      payload: canonicalizeSavePayload(raw),
      envelope: undefined,
      legacyBareState: true,
    };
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

  let restoredPayload: GameState;
  try {
    restoredPayload = canonicalizeSavePayload(payload);
  } catch (error) {
    return {
      ok: false,
      code: 'malformed-payload',
      message: error instanceof Error ? error.message : 'Invalid save file: malformed canonical payload.',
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
    payload: restoredPayload,
    checksum: raw.checksum,
  };

  return { ok: true, payload: restoredPayload, envelope, legacyBareState: false };
}

export function encodeSaveEnvelopeText(
  state: GameState,
  options?: { readonly continuation?: SaveContinuationMetadata },
): string {
  const envelope = wrapSaveEnvelope(state, options);
  const text = `${canonicalStringify(envelope, { preserveKeyOrderPaths: new Set(['payload.civilizations']) })}\n`;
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

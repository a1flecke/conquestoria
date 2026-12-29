import { describe, expect, it, vi } from 'vitest';
import type { SaveFileAdapter } from '@/application/ports';
import {
  importSaveFromFile,
  parseSaveFile,
  serializeSaveFile,
} from '@/adapters/storage/save-file-transfer';
import {
  CURRENT_SAVE_ENVELOPE_VERSION,
  MAX_SAVE_PAYLOAD_CHARS,
  SIMULATION_IDENTITY_EXCLUDED_FIELDS,
  computeSimulationIdentityHash,
  decodeSaveEnvelopeText,
  encodeSaveEnvelopeText,
  unwrapSaveEnvelope,
  wrapSaveEnvelope,
} from '@/engine/persistence/save-envelope';
import { CURRENT_SAVE_SCHEMA_VERSION } from '@/engine/persistence/save-schema-version';
import { simTimeout } from '../../helpers/sim-timeout';

function makeState(turn: number = 7): any {
  return {
    turn,
    currentPlayer: 'player',
    civilizations: {
      player: { civType: 'egypt' },
    },
    cities: {},
    units: {},
    map: {
      width: 1,
      height: 1,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'grassland',
        },
      },
      wrapsHorizontally: false,
    },
  };
}

function makeAdapter(overrides: Partial<SaveFileAdapter> = {}): SaveFileAdapter {
  return {
    exportText: vi.fn(async () => ({ status: 'success' as const })),
    importText: vi.fn(async () => ({ status: 'success' as const, text: serializeSaveFile(makeState(11)) })),
    ...overrides,
  };
}

describe('save-file-transfer', () => {
  it('serializes saves as stable JSON text', () => {
    const text = serializeSaveFile(makeState(9));
    expect(JSON.parse(text).turn).toBe(9);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('#1071: serializes compactly (no pretty-print indentation)', () => {
    const compact = serializeSaveFile(makeState(9));
    // Only the trailing newline; no indentation-induced newlines or runs of spaces.
    expect(compact.slice(0, -1)).not.toContain('\n');
    expect(compact).not.toContain('\n  ');
    const pretty = `${JSON.stringify(JSON.parse(compact), null, 2)}\n`;
    expect(compact.length).toBeLessThan(pretty.length);
  });

  it('#1071: still imports a legacy pretty-printed export', () => {
    const legacy = `${JSON.stringify(makeState(31), null, 2)}\n`;
    const parsed = parseSaveFile(legacy);
    expect(parsed.status).toBe('success');
    if (parsed.status === 'success') {
      expect(parsed.state.turn).toBe(31);
    }
  });

  it('parses valid save JSON', () => {
    const parsed = parseSaveFile(serializeSaveFile(makeState(12)));
    expect(parsed.status).toBe('success');
    if (parsed.status === 'success') {
      expect(parsed.state.turn).toBe(12);
    }
  });

  it('#2455: wraps saves in a checksummed SaveEnvelope preserving distinct gameId and playthroughId', () => {
    const base = {
      ...makeState(14),
      saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
      gameId: 'seed-shared-abc',
      playthroughId: 'playthrough-run-1',
      commandSequence: 7,
    };
    const sibling = { ...base, playthroughId: 'playthrough-run-2' };

    const textA = encodeSaveEnvelopeText(base, {
      continuation: { checkpointKind: 'mid-turn', activeCivId: 'player', pendingRequiredChoice: 'none' },
    });
    const textB = encodeSaveEnvelopeText(sibling);

    const parsedA = JSON.parse(textA);
    expect(parsedA.envelopeVersion).toBe(CURRENT_SAVE_ENVELOPE_VERSION);
    expect(parsedA.schemaVersion).toBe(CURRENT_SAVE_SCHEMA_VERSION);
    expect(parsedA.gameId).toBe('seed-shared-abc');
    expect(parsedA.playthroughId).toBe('playthrough-run-1');
    expect(parsedA.turn).toBe(14);
    expect(parsedA.commandSequence).toBe(7);
    expect(parsedA.encoding).toBe('json');
    expect(parsedA.continuation).toEqual({
      checkpointKind: 'mid-turn',
      activeCivId: 'player',
      pendingRequiredChoice: 'none',
    });
    expect(typeof parsedA.checksum).toBe('string');
    expect(parsedA.checksum.length).toBeGreaterThanOrEqual(8);
    expect(parsedA.checksum).not.toBe(JSON.parse(textB).checksum);

    const decoded = decodeSaveEnvelopeText(textA);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.legacyBareState).toBe(false);
      expect(decoded.envelope?.playthroughId).toBe('playthrough-run-1');
      expect(decoded.payload.commandSequence).toBe(7);
    }
  });

  it('#2455: rejects unsupported future envelope and schema versions before any rewrite', () => {
    const valid = wrapSaveEnvelope({
      ...makeState(5),
      saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
      gameId: 'g1',
      playthroughId: 'p1',
      commandSequence: 0,
    });

    const futureEnvelope = unwrapSaveEnvelope({ ...valid, envelopeVersion: CURRENT_SAVE_ENVELOPE_VERSION + 1 });
    expect(futureEnvelope.ok).toBe(false);
    if (!futureEnvelope.ok) expect(futureEnvelope.code).toBe('unsupported-envelope-version');

    const futureSchema = unwrapSaveEnvelope({ ...valid, schemaVersion: CURRENT_SAVE_SCHEMA_VERSION + 1 });
    expect(futureSchema.ok).toBe(false);
    if (!futureSchema.ok) expect(futureSchema.code).toBe('unsupported-schema-version');

    const futureBare = unwrapSaveEnvelope({ ...makeState(5), saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION + 1 });
    expect(futureBare.ok).toBe(false);
    if (!futureBare.ok) expect(futureBare.code).toBe('unsupported-schema-version');
  });

  it('#2455: rejects tampered payload, tampered metadata, unknown encoding, and oversized text', () => {
    const env = wrapSaveEnvelope({
      ...makeState(8),
      saveSchemaVersion: CURRENT_SAVE_SCHEMA_VERSION,
      gameId: 'g1',
      playthroughId: 'p1',
      commandSequence: 3,
    });

    const tamperedPayload = unwrapSaveEnvelope({
      ...env,
      payload: { ...env.payload, turn: 99 },
    });
    expect(tamperedPayload.ok).toBe(false);
    if (!tamperedPayload.ok) expect(tamperedPayload.code).toBe('checksum-mismatch');

    const badEncoding = unwrapSaveEnvelope({ ...env, encoding: 'gzip' });
    expect(badEncoding.ok).toBe(false);
    if (!badEncoding.ok) expect(badEncoding.code).toBe('unsupported-encoding');

    const oversized = decodeSaveEnvelopeText('x'.repeat(MAX_SAVE_PAYLOAD_CHARS + 1));
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.code).toBe('input-too-large');
  });

  it('#2456: emits equal canonical bytes for permuted unordered dictionaries, distinct bytes for reordered queues, rejects metadata tampering, and restores on a fresh graph', async () => {
    const { createNewGame } = await import('@/engine/setup/game-state');
    const stateA = createNewGame(undefined, 'canonical-envelope-seed', 'small');
    const reversedUnits = Object.fromEntries(Object.entries(stateA.units).reverse());
    const reversedTiles = Object.fromEntries(Object.entries(stateA.map.tiles).reverse());
    const statePermuted = {
      ...stateA,
      units: reversedUnits,
      map: { ...stateA.map, tiles: reversedTiles },
    };

    const encodedA = encodeSaveEnvelopeText(stateA);
    const encodedPermuted = encodeSaveEnvelopeText(statePermuted);
    expect(encodedPermuted).toBe(encodedA);
    expect(JSON.parse(encodedPermuted).checksum).toBe(JSON.parse(encodedA).checksum);

    // Reordering a sequence array (pendingDiplomacyRequests) changes bytes and checksum.
    const queueA = { ...stateA, pendingDiplomacyRequests: [{ id: 'r1' }, { id: 'r2' }] as any };
    const queueB = { ...stateA, pendingDiplomacyRequests: [{ id: 'r2' }, { id: 'r1' }] as any };
    expect(encodeSaveEnvelopeText(queueA)).not.toBe(encodeSaveEnvelopeText(queueB));

    // Tampering with envelope metadata is rejected.
    const env = wrapSaveEnvelope(stateA);
    const tamperedMeta = unwrapSaveEnvelope({ ...env, commandSequence: env.commandSequence + 1 });
    expect(tamperedMeta.ok).toBe(false);
    if (!tamperedMeta.ok) expect(tamperedMeta.code).toBe('checksum-mismatch');

    // Decoding restores onto a fresh object graph (mutating input object does not affect restored payload).
    const decoded = unwrapSaveEnvelope(env);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.payload).not.toBe(env.payload);
      expect(decoded.payload.units).not.toBe(env.payload.units);
      // Civilizations visiting order is preserved while unordered units are canonically sorted.
      expect(Object.keys(decoded.payload.civilizations)).toEqual(Object.keys(stateA.civilizations));
    }

    // Simulation identity hash documents exclusions (playthroughId, saveSchemaVersion, lastSeen)
    // so two runs with distinct playthroughId/lastSeen caches share the same simulation hash.
    expect(Object.keys(SIMULATION_IDENTITY_EXCLUDED_FIELDS).sort()).toEqual([
      'civilizations.*.lastSeen',
      'playthroughId',
      'saveSchemaVersion',
    ]);
    const siblingPlaythrough = {
      ...stateA,
      playthroughId: 'different-playthrough-id',
      saveSchemaVersion: 42,
      civilizations: {
        ...stateA.civilizations,
        player: { ...stateA.civilizations.player!, lastSeen: undefined },
      },
    };
    expect(computeSimulationIdentityHash(siblingPlaythrough)).toBe(computeSimulationIdentityHash(stateA));
    expect(computeSimulationIdentityHash({ ...stateA, turn: stateA.turn + 1 }))
      .not.toBe(computeSimulationIdentityHash(stateA));
  });

  // 1.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('parses a real generated game save', async () => {
    const { createNewGame } = await import('@/engine/setup/game-state');
    const state = createNewGame(undefined, 'real-save-shape', 'small');

    const parsed = parseSaveFile(serializeSaveFile(state));

    expect(parsed.status).toBe('success');
  }, simTimeout(934));

  it('rejects invalid JSON with a clear error', () => {
    expect(parseSaveFile('{not-json')).toEqual({
      status: 'error',
      message: 'Invalid save file: JSON could not be parsed.',
    });
  });

  it('rejects JSON that is not a game save shape', () => {
    expect(parseSaveFile(JSON.stringify({ hello: 'world' }))).toEqual({
      status: 'error',
      message: 'Invalid save file: missing required game state fields.',
    });
  });

  it('rejects partial game-like JSON that cannot start a game', () => {
    expect(parseSaveFile(JSON.stringify({
      turn: 1,
      currentPlayer: 'player',
      civilizations: {},
    }))).toEqual({
      status: 'error',
      message: 'Invalid save file: missing required game state fields.',
    });
  });

  it('rejects legacy array-shaped map tiles', () => {
    const state = makeState();
    state.map.tiles = [];

    expect(parseSaveFile(JSON.stringify(state)).status).toBe('error');
  });

  it('rejects non-finite turns and malformed map dimensions', () => {
    const infiniteTurn = makeState(Number.POSITIVE_INFINITY);
    const missingDimensions = makeState();
    delete missingDimensions.map.width;

    expect(parseSaveFile(JSON.stringify(infiniteTurn)).status).toBe('error');
    expect(parseSaveFile(JSON.stringify(missingDimensions)).status).toBe('error');
  });

  it('rejects a current player missing from civilizations', () => {
    const state = makeState();
    state.currentPlayer = 'missing';

    expect(parseSaveFile(JSON.stringify(state)).status).toBe('error');
  });

  it('imports valid save text through the injected adapter', async () => {
    const adapter = makeAdapter({
      importText: vi.fn(async () => ({ status: 'success' as const, text: serializeSaveFile(makeState(21)) })),
    });

    const result = await importSaveFromFile(adapter);

    expect(result.status).toBe('success');
    if (result.status === 'success') {
      expect(result.state.turn).toBe(21);
    }
  });

  it('passes canceled import through without an error', async () => {
    const adapter = makeAdapter({
      importText: vi.fn(async () => ({ status: 'cancelled' as const })),
    });

    await expect(importSaveFromFile(adapter)).resolves.toEqual({ status: 'cancelled' });
  });
});

import { fixtureValue } from '../helpers/fixture-value';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveFileAdapter } from '@/platform/save-file-adapter';
import {
  createSaveRepository,
  exportMostRecentAutoSave,
  importSaveFromFile,
  parseSaveFile,
  serializeSaveFile,
} from '@/storage/save-file-transfer';
import { simTimeout } from '../helpers/sim-timeout';

const mocks = vi.hoisted(() => ({
  loadAutoSave: vi.fn(),
  listSaves: vi.fn(),
  loadGame: vi.fn(),
}));

vi.mock('@/storage/save-manager', async importOriginal => ({
  ...await importOriginal<typeof import('@/storage/save-manager')>(),
  loadAutoSave: mocks.loadAutoSave,
  listSaves: mocks.listSaves,
  loadGame: mocks.loadGame,
}));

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
  beforeEach(() => {
    mocks.loadAutoSave.mockReset();
    mocks.listSaves.mockReset().mockResolvedValue([]);
    mocks.loadGame.mockReset().mockResolvedValue(undefined);
  });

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
    const pretty = `${JSON.stringify(makeState(9), null, 2)}\n`;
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

  // 1.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('parses a real generated game save', async () => {
    const { createNewGame } = await import('@/core/game-state');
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

  it('exports the most recent autosave through the injected adapter', async () => {
    const adapter = makeAdapter();
    mocks.loadAutoSave.mockResolvedValue(makeState(14));

    const result = await exportMostRecentAutoSave(adapter);

    expect(result).toEqual({ status: 'success' });
    expect(adapter.exportText).toHaveBeenCalledWith(
      'conquestoria-save-turn14.json',
      serializeSaveFile(makeState(14)),
    );
  });

  it('#2056 B4: the repository writes any text file through the adapter, passing its outcome back', async () => {
    const adapter = makeAdapter({ exportText: vi.fn(async () => ({ status: 'cancelled' as const })) });

    const result = await createSaveRepository(async () => adapter).exportTextFile('conquestoria-playtest-log.json', '{"a":1}');

    expect(result).toEqual({ status: 'cancelled' });
    expect(adapter.exportText).toHaveBeenCalledWith('conquestoria-playtest-log.json', '{"a":1}');
  });

  it('returns an error when there is no autosave or manual save to export', async () => {
    mocks.loadAutoSave.mockResolvedValue(undefined);
    mocks.listSaves.mockResolvedValue([]);

    await expect(exportMostRecentAutoSave(makeAdapter())).resolves.toEqual({
      status: 'error',
      message: 'No save to export.',
    });
  });

  it('falls back to exporting the newest manual save when no autosave exists (#1899)', async () => {
    const adapter = makeAdapter();
    mocks.loadAutoSave.mockResolvedValue(undefined);
    mocks.listSaves.mockResolvedValue([{ id: 'slot-1', name: 'Manual', turn: 19 }]);
    mocks.loadGame.mockResolvedValue(makeState(19));

    const result = await exportMostRecentAutoSave(adapter);

    expect(result).toEqual({ status: 'success' });
    expect(mocks.loadGame).toHaveBeenCalledWith('slot-1');
    expect(adapter.exportText).toHaveBeenCalledWith(
      'conquestoria-save-turn19.json',
      serializeSaveFile(makeState(19)),
    );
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

  it('#1830: sanitizes malicious civ and custom civilization colors on import while preserving valid hex colors', () => {
    const state = makeState(15);
    state.civilizations.player.color = '"><img src=x onerror=alert(1)>';
    state.civilizations.rival = { civType: 'rome', color: '#2d6a4f' };
    state.settings = {
      customCivilizations: [
        { id: 'c1', name: 'Bad', color: 'red; background:url(javascript:alert(1))' },
        { id: 'c2', name: 'Good', color: '#abc' },
      ],
    };

    const parsed = parseSaveFile(JSON.stringify(state));
    expect(parsed.status).toBe('success');
    if (parsed.status === 'success') {
      expect(fixtureValue(parsed.state.civilizations.player).color).toBe('#888888');
      expect(fixtureValue(parsed.state.civilizations.rival).color).toBe('#2d6a4f');
      expect(parsed.state.settings?.customCivilizations?.[0]?.color).toBe('#888888');
      expect(parsed.state.settings?.customCivilizations?.[1]?.color).toBe('#abc');
    }
  });
});

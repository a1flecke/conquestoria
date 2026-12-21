import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveFileAdapter } from '@/platform/save-file-adapter';
import { createFakeIndexedDb, type FakeIdbHandle } from '../helpers/fake-indexeddb';
import { fixtureValue } from '../helpers/fixture-value';
import { simTimeout } from '../helpers/sim-timeout';

/**
 * #1988: Real-IndexedDB persistence counterparts for the 8 test suites that use
 * `vi.mock('@/storage/save-manager')` for fast UI/controller unit isolation:
 *   1. tests/app/controllers/campaign-entry-controller.test.ts
 *   2. tests/app/controllers/game-session-controller.test.ts
 *   3. tests/app/controllers/panel-actions-controller.test.ts
 *   4. tests/app/controllers/selection-controller-establish-outpost.test.ts
 *   5. tests/app/controllers/turn-flow-controller.test.ts
 *   6. tests/app/controllers/turn-flow-handoff-model.test.ts
 *   7. tests/app/controllers/turn-flow-solo-model.test.ts
 *   8. tests/storage/save-file-transfer.test.ts
 *
 * Every test here runs the real `src/storage/save-manager.ts` and `src/storage/db.ts`
 * over `createFakeIndexedDb()` with zero `vi.mock('@/storage/save-manager')`.
 */
describe('#1988 real-IndexedDB counterparts for mocked save-manager behaviours', () => {
  let idb: FakeIdbHandle;
  let sm: typeof import('@/storage/save-manager');
  let transfer: typeof import('@/storage/save-file-transfer');
  let makeState: (turn: number, playthroughId?: string, gameTitle?: string) => import('@/core/types').GameState;

  beforeEach(async () => {
    vi.resetModules();
    idb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);
    const store: Record<string, string> = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    });
    sm = await import('@/storage/save-manager');
    transfer = await import('@/storage/save-file-transfer');
    const { createNewGame } = await import('@/core/game-state');
    const base = createNewGame(undefined, 'idb-counterparts-seed', 'small');
    makeState = (turn, playthroughId = 'pt-counterpart', gameTitle = 'Counterpart Campaign') => ({
      ...structuredClone(base),
      turn,
      playthroughId,
      gameTitle,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Counterpart 1: campaign-entry-controller (continue / resume most recent autosave or manual save)
  it('campaign-entry-controller: persists a new campaign autosave and reloads it from IndexedDB', async () => {
    const started = makeState(1, 'pt-entry', 'Entry Campaign');
    await sm.autoSave(started);

    const loaded = await sm.loadAutoSave();
    expect(loaded?.turn).toBe(1);
    expect(loaded?.playthroughId).toBe('pt-entry');
    expect(loaded?.gameTitle).toBe('Entry Campaign');
  }, simTimeout(900));

  // Counterpart 2: game-session-controller (manual save + overwrite + load slot)
  it('game-session-controller: saves, overwrites, and loads a named manual slot in IndexedDB', async () => {
    await sm.saveGame('session-slot-1', 'Before War', makeState(4, 'pt-session'));
    await sm.saveGame('session-slot-1', 'After Peace', makeState(8, 'pt-session'));

    const loaded = await sm.loadGame('session-slot-1');
    expect(loaded?.turn).toBe(8);
    const saves = await sm.listSaves();
    expect(saves.map(s => ({ id: s.id, name: s.name, turn: s.turn }))).toEqual([
      { id: 'session-slot-1', name: 'After Peace', turn: 8 },
    ]);
  });

  // Counterpart 3: panel-actions-controller (save panel create, list, delete)
  it('panel-actions-controller: creates, lists, and deletes a manual save slot atomically', async () => {
    await sm.saveGame('panel-slot', 'Panel Save', makeState(6, 'pt-panel'));
    expect((await sm.listSaves()).map(s => s.id)).toEqual(['panel-slot']);

    await sm.deleteSaveEntry('panel-slot', 'manual');
    expect(await sm.listSaves()).toEqual([]);
    expect(await sm.loadGame('panel-slot')).toBeUndefined();
  });

  // Counterpart 4: selection-controller-establish-outpost (state commit + autosave round-trip)
  it('selection-controller-establish-outpost: preserves mutated campaign state across autosave/load', async () => {
    const state = makeState(3, 'pt-outpost');
    const updated = { ...state, turn: 4 };
    await sm.autoSave(updated);

    const reloaded = await sm.loadAutoSave();
    expect(reloaded?.turn).toBe(4);
    expect(reloaded?.playthroughId).toBe('pt-outpost');
  });

  // Counterpart 5: turn-flow-controller (end-of-turn autosave history across turns)
  it('turn-flow-controller: records sequential turn autosaves and loads the latest turn', async () => {
    await sm.autoSave(makeState(2, 'pt-turnflow'));
    await sm.autoSave(makeState(3, 'pt-turnflow'));

    const latest = await sm.loadAutoSave();
    expect(latest?.turn).toBe(3);
    const autosaves = await sm.listSaves({ includeAutoSave: true });
    expect(autosaves.length).toBeGreaterThanOrEqual(2);
    expect(fixtureValue(autosaves[0]).turn).toBe(3);
  });

  // Counterpart 6: turn-flow-handoff-model (hot-seat handoff persists currentPlayer across reload)
  it('turn-flow-handoff-model: preserves hot-seat currentPlayer across IndexedDB autosave/load', async () => {
    const base = makeState(5, 'pt-hotseat');
    const civIds = Object.keys(base.civilizations);
    const secondSeat = fixtureValue(civIds[1] ?? civIds[0]);
    await sm.autoSave({ ...base, currentPlayer: secondSeat });

    const reloaded = await sm.loadAutoSave();
    expect(reloaded?.currentPlayer).toBe(secondSeat);
    expect(reloaded?.turn).toBe(5);
  });

  // Counterpart 7: turn-flow-solo-model (solo round advance autosaves and survives quota abort rollback)
  it('turn-flow-solo-model: retains prior turn autosave if next turn autosave aborts at commit', async () => {
    await sm.autoSave(makeState(7, 'pt-solo'));
    idb.faults.abortAtCommit = () => new DOMException('quota', 'QuotaExceededError');
    await expect(sm.autoSave(makeState(8, 'pt-solo'))).rejects.toThrow(/QuotaExceededError/);

    idb.faults.abortAtCommit = undefined;
    const loaded = await sm.loadAutoSave();
    expect(loaded?.turn).toBe(7);
  });

  // Counterpart 8: save-file-transfer (exportMostRecentAutoSave + importSaveFromFile against real IndexedDB)
  it('save-file-transfer: exports the real IndexedDB autosave and re-imports it cleanly', async () => {
    await sm.autoSave(makeState(12, 'pt-transfer', 'Transfer Empire'));
    let exportedText = '';
    const adapter: SaveFileAdapter = {
      exportText: vi.fn(async (_filename: string, text: string) => {
        exportedText = text;
        return { status: 'success' as const };
      }),
      importText: vi.fn(async () => ({ status: 'success' as const, text: exportedText })),
    };

    const exportResult = await transfer.exportMostRecentAutoSave(adapter);
    expect(exportResult.status).toBe('success');
    expect(exportedText.length).toBeGreaterThan(0);

    const importResult = await transfer.importSaveFromFile(adapter);
    expect(importResult.status).toBe('success');
    if (importResult.status === 'success') {
      expect(importResult.state.turn).toBe(12);
      expect(importResult.state.playthroughId).toBe('pt-transfer');
    }
  });
});

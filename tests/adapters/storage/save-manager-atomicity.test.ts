import { fixtureValue } from '../../helpers/fixture-value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeIndexedDb, type FakeIdbHandle } from '../../helpers/fake-indexeddb';
import { simTimeout } from '../../helpers/sim-timeout';

// #1450: payload + meta are one transaction. These run save-manager over the
// real db.ts and a transaction-lifecycle IndexedDB double.
describe('save-manager atomic payload+meta over IndexedDB transactions (#1450)', () => {
  let idb: FakeIdbHandle;
  let sm: typeof import('../../helpers/saves');
  let makeState: (turn: number, playthroughId?: string) => import('@/core/types').GameState;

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
    sm = await import('../../helpers/saves');
    const { createNewGame } = await import('@/engine/setup/game-state');
    const base = createNewGame(undefined, 'atomicity-seed', 'small');
    makeState = (turn, playthroughId = 'pt-1') => ({ ...structuredClone(base), turn, playthroughId });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const keys = () => [...idb.committed.keys()].sort();
  const failNthTx = (n: number) => {
    idb.faults.abortAfterRequest = (txIndex, requestIndex) =>
      txIndex === n && requestIndex === 0 ? new DOMException('quota', 'QuotaExceededError') : undefined;
  };

  // 1.7 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('fresh manual save: abort after the payload request commits neither key, retry succeeds', async () => {
    failNthTx(0);
    await expect(sm.saveGame('slot-a', 'A', makeState(5))).rejects.toThrow(/QuotaExceededError/);
    expect(keys()).toEqual([]);
    expect(await sm.listSaves()).toEqual([]);

    idb.faults.abortAfterRequest = undefined;
    await sm.saveGame('slot-a', 'A', makeState(5));
    expect(keys()).toEqual(['meta:slot-a', 'save:slot-a']);
  }, simTimeout(864));

  it('overwriting a slot: a failed overwrite preserves the previous payload AND meta', async () => {
    await sm.saveGame('slot-a', 'Old', makeState(5));
    const before = structuredClone([...idb.committed.entries()]);
    idb.faults.abortAtCommit = () => new DOMException('quota', 'QuotaExceededError');
    await expect(sm.saveGame('slot-a', 'New', makeState(9))).rejects.toThrow();
    expect([...idb.committed.entries()]).toEqual(before);
    expect((await sm.loadGame('slot-a'))?.turn).toBe(5);
    expect(fixtureValue((await sm.listSaves())[0]).name).toBe('Old');
  });

  it('user deletion is atomic: a failed delete keeps both keys, retry removes both', async () => {
    await sm.saveGame('slot-a', 'A', makeState(5));
    failNthTx(idb.transactionCount());
    await expect(sm.deleteSaveEntry('slot-a', 'manual')).rejects.toThrow();
    expect(keys()).toEqual(['meta:slot-a', 'save:slot-a']);
    idb.faults.abortAfterRequest = undefined;
    await sm.deleteSaveEntry('slot-a', 'manual');
    expect(keys()).toEqual([]);
  });

  it('a failed NEW autosave leaves earlier autosaves and the legacy fallback untouched', async () => {
    await sm.autoSave(makeState(1));
    await sm.autoSave(makeState(2));
    idb.committed.set('autosave', makeState(0)); // legacy IndexedDB autosave
    const before = structuredClone([...idb.committed.entries()]);
    idb.faults.abortAtCommit = () => new DOMException('quota', 'QuotaExceededError');
    await expect(sm.autoSave(makeState(3))).rejects.toThrow();
    expect([...idb.committed.entries()]).toEqual(before);
    idb.faults.abortAtCommit = undefined;
    expect((await sm.loadMostRecentAutoSave())?.turn).toBe(2);
  });

  it('prune is atomic and a failed prune does not fail (or lose) the committed autosave', async () => {
    for (let turn = 1; turn <= 5; turn++) await sm.autoSave(makeState(turn));
    // 6th autosave: tx n = write ok, prune tx aborts.
    const writeTx = idb.transactionCount();
    idb.faults.abortAtCommit = (txIndex) => txIndex > writeTx ? new DOMException('x', 'AbortError') : undefined;
    await expect(sm.autoSave(makeState(6))).resolves.toBeUndefined();
    expect(keys().filter(k => k.startsWith('meta:'))).toHaveLength(6);
    expect(keys().filter(k => k.startsWith('autosave:'))).toHaveLength(6);

    idb.faults.abortAtCommit = undefined;
    await sm.autoSave(makeState(7));
    const metas = keys().filter(k => k.startsWith('meta:'));
    expect(metas).toHaveLength(5);
    expect(keys().filter(k => k.startsWith('autosave:'))).toHaveLength(5); // no orphan payloads
    expect(metas.some(k => k.endsWith(':7'))).toBe(true);
  });

  it('concurrent autosaves for distinct and identical turns never lose newer data', async () => {
    await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 8, 9].map(turn => sm.autoSave(makeState(turn))));
    const turns = (await sm.listSaves({ includeAutoSave: true })).map(m => m.turn).sort((a, b) => a - b);
    expect(turns).toEqual([5, 6, 7, 8, 9]);
    expect(keys().filter(k => k.startsWith('autosave:'))).toHaveLength(5);
  });

  it('autosaves are grouped per playthrough when pruning', async () => {
    for (let turn = 1; turn <= 6; turn++) await sm.autoSave(makeState(turn, 'pt-1'));
    await sm.autoSave(makeState(1, 'pt-2'));
    const metas = keys().filter(k => k.startsWith('meta:'));
    expect(metas.filter(k => k.includes('pt-1'))).toHaveLength(5);
    expect(metas.filter(k => k.includes('pt-2'))).toHaveLength(1);
  });

  it('a failed durable write never refreshes the localStorage backup', async () => {
    await sm.autoSave(makeState(1));
    const backup = localStorage.getItem('conquestoria-autosave') ?? JSON.stringify(null);
    idb.faults.abortAtCommit = () => new DOMException('quota', 'QuotaExceededError');
    await expect(sm.autoSave(makeState(2))).rejects.toThrow();
    expect(localStorage.getItem('conquestoria-autosave') ?? JSON.stringify(null)).toBe(backup);
  });

  it('retrying a failed end-of-round autosave stores one entry, and a finished game reloads finished', async () => {
    await sm.autoSave(makeState(5));
    const finished = { ...makeState(6), gameOver: true, gameOverReason: 'domination' as const };
    failNthTx(idb.transactionCount());
    await expect(sm.autoSave(finished)).rejects.toThrow(/QuotaExceededError/);
    expect((await sm.loadMostRecentAutoSaveEntry())?.state.turn).toBe(5);

    idb.faults.abortAfterRequest = undefined;
    await sm.autoSave(finished);
    await sm.autoSave(finished);

    const reloaded = await sm.loadMostRecentAutoSaveEntry();
    expect(reloaded?.state.turn).toBe(6);
    expect(reloaded?.state.gameOver).toBe(true);
    expect(reloaded?.state.gameOverReason).toBe('domination');
    expect(keys().filter(key => key.includes(':6'))).toHaveLength(2); // one payload + one meta
  });

  it('keeps working after a failed write (the chain is not poisoned)', async () => {
    failNthTx(0);
    await expect(sm.saveGame('s', 'S', makeState(1))).rejects.toThrow();
    idb.faults.abortAfterRequest = undefined;
    await expect(sm.saveGame('s', 'S', makeState(1))).resolves.toBeUndefined();
  });
});

/**
 * #1988: Real-IndexedDB persistence counterparts for the 8 test suites that use
 * `vi.mock('@/adapters/storage/save-manager')` for fast UI/controller unit isolation:
 *   1. tests/application/controllers/campaign-entry-controller.test.ts
 *   2. tests/application/controllers/game-session-controller.test.ts
 *   3. tests/application/controllers/panel-actions-controller.test.ts
 *   4. tests/application/controllers/selection-controller-establish-outpost.test.ts
 *   5. tests/application/controllers/turn-flow-controller.test.ts
 *   6. tests/application/controllers/turn-flow-handoff-model.test.ts
 *   7. tests/application/controllers/turn-flow-solo-model.test.ts
 *   8. tests/adapters/storage/save-file-transfer.test.ts
 */
describe('#1988 real-IndexedDB counterparts for mocked save-manager behaviours', () => {
  let idb: FakeIdbHandle;
  let sm: typeof import('../../helpers/saves');
  let transfer: typeof import('@/adapters/storage/save-file-transfer');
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
    sm = await import('../../helpers/saves');
    transfer = await import('@/adapters/storage/save-file-transfer');
    const { createNewGame } = await import('@/engine/setup/game-state');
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

  it('campaign-entry-controller: persists a new campaign autosave and reloads it from IndexedDB', async () => {
    await sm.autoSave(makeState(1, 'pt-entry', 'Entry Campaign'));
    const loaded = await sm.loadAutoSave();
    expect(loaded?.turn).toBe(1);
    expect(loaded?.playthroughId).toBe('pt-entry');
    expect(loaded?.gameTitle).toBe('Entry Campaign');
  }, simTimeout(900));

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

  it('panel-actions-controller: creates, lists, and deletes a manual save slot atomically', async () => {
    await sm.saveGame('panel-slot', 'Panel Save', makeState(6, 'pt-panel'));
    expect((await sm.listSaves()).map(s => s.id)).toEqual(['panel-slot']);
    await sm.deleteSaveEntry('panel-slot', 'manual');
    expect(await sm.listSaves()).toEqual([]);
    expect(await sm.loadGame('panel-slot')).toBeUndefined();
  });

  it('selection-controller-establish-outpost: preserves mutated campaign state across autosave/load', async () => {
    await sm.autoSave({ ...makeState(3, 'pt-outpost'), turn: 4 });
    const reloaded = await sm.loadAutoSave();
    expect(reloaded?.turn).toBe(4);
    expect(reloaded?.playthroughId).toBe('pt-outpost');
  });

  it('turn-flow-controller: records sequential turn autosaves and loads the latest turn', async () => {
    await sm.autoSave(makeState(2, 'pt-turnflow'));
    await sm.autoSave(makeState(3, 'pt-turnflow'));
    const latest = await sm.loadAutoSave();
    expect(latest?.turn).toBe(3);
    const autosaves = await sm.listSaves({ includeAutoSave: true });
    expect(autosaves.length).toBeGreaterThanOrEqual(2);
    expect(fixtureValue(autosaves[0]).turn).toBe(3);
  });

  it('turn-flow-handoff-model: preserves hot-seat currentPlayer across IndexedDB autosave/load', async () => {
    const base = makeState(5, 'pt-hotseat');
    const civIds = Object.keys(base.civilizations);
    const secondSeat = fixtureValue(civIds[1] ?? civIds[0]);
    await sm.autoSave({ ...base, currentPlayer: secondSeat });
    const reloaded = await sm.loadAutoSave();
    expect(reloaded?.currentPlayer).toBe(secondSeat);
    expect(reloaded?.turn).toBe(5);
  });

  it('turn-flow-solo-model: retains prior turn autosave if next turn autosave aborts at commit', async () => {
    await sm.autoSave(makeState(7, 'pt-solo'));
    idb.faults.abortAtCommit = () => new DOMException('quota', 'QuotaExceededError');
    await expect(sm.autoSave(makeState(8, 'pt-solo'))).rejects.toThrow(/QuotaExceededError/);
    idb.faults.abortAtCommit = undefined;
    const loaded = await sm.loadAutoSave();
    expect(loaded?.turn).toBe(7);
  });

  it('save-file-transfer: exports the real IndexedDB autosave and re-imports it cleanly', async () => {
    await sm.autoSave(makeState(12, 'pt-transfer', 'Transfer Empire'));
    const { createSaveRepository } = await import('@/application/save-repository');
    let exportedText = '';
    const adapter: Parameters<typeof transfer.importSaveFromFile>[0] = {
      exportText: vi.fn(async (_filename: string, text: string) => {
        exportedText = text;
        return { status: 'success' as const };
      }),
      importText: vi.fn(async () => ({ status: 'success' as const, text: exportedText })),
    };
    const exportResult = await createSaveRepository(transfer.createSaveStore(async () => adapter)).exportMostRecentAutoSaveToFile();
    expect(exportResult.status).toBe('success');
    expect(exportedText.length).toBeGreaterThan(0);
    const importResult = await transfer.importSaveFromFile(adapter);
    expect(importResult.status).toBe('success');
    if (importResult.status === 'success') {
      expect(importResult.state.turn).toBe(12);
      expect(importResult.state.playthroughId).toBe('pt-transfer');
    }
  });

  it('serializes clearInvariantJournal() behind an in-flight autosave so cleared entries are not resurrected', async () => {
    const broken = makeState(5, 'pt-journal');
    const template = Object.values(broken.units).find(unit => unit.owner === broken.currentPlayer)!;
    const desynced = {
      ...broken,
      units: { ...broken.units, 'planted-unit': { ...template, id: 'planted-unit' } },
    };

    const savePromise = sm.autoSave(desynced);
    const clearPromise = sm.clearInvariantJournal();
    await Promise.all([savePromise, clearPromise]);

    expect(await sm.readInvariantJournal()).toEqual([]);
  });

  it('serializes clearDiagnosticsJournal() behind an in-flight writeDiagnosticsJournal()', async () => {
    const entry = {
      seq: 1,
      recordedAt: 1_700_000_000_000,
      kind: 'handled-failure' as const,
      context: 'test',
      errorName: 'Error',
      message: 'boom',
    };

    const writePromise = sm.writeDiagnosticsJournal([entry]);
    const clearPromise = sm.clearDiagnosticsJournal();
    await Promise.all([writePromise, clearPromise]);

    expect(await sm.readDiagnosticsJournal()).toEqual([]);
  });
});

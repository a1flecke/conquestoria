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
    // 6th autosave: A/B commit + history write succeed, prune tx aborts.
    idb.faults.abortAtCommit = (_txIndex, txKeys) =>
      txKeys.some(key => key === 'autosave:pt-1:1' || key === 'meta:autosave:pt-1:1')
        ? new DOMException('x', 'AbortError')
        : undefined;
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
    idb.faults.abortAfterRequest = (_txIndex, _reqIndex, key) =>
      key.startsWith('autosave-gen:pt-1:') ? new DOMException('quota', 'QuotaExceededError') : undefined;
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

describe('#2457 (M1.3) crash-safe A/B autosave generations, stale rejection, and boot recovery', () => {
  let idb: FakeIdbHandle;
  let localStore: Record<string, string>;
  let sm: typeof import('../../helpers/saves');
  let baseGame: import('@/core/types').GameState;

  function makeLocalStorage() {
    return {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: (k: string, v: string) => { localStore[k] = v; },
      removeItem: (k: string) => { delete localStore[k]; },
    };
  }

  async function reopenFreshClient(): Promise<typeof import('../../helpers/saves')> {
    vi.resetModules();
    idb = createFakeIndexedDb(idb.committed);
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('localStorage', makeLocalStorage());
    sm = await import('../../helpers/saves');
    return sm;
  }

  function makeState(
    turn: number,
    playthroughId = 'pt-ab',
    overrides: Partial<import('@/core/types').GameState> = {},
  ): import('@/core/types').GameState {
    return {
      ...structuredClone(baseGame),
      turn,
      playthroughId,
      commandSequence: overrides.commandSequence ?? 0,
      ...overrides,
    };
  }

  beforeEach(async () => {
    vi.resetModules();
    idb = createFakeIndexedDb();
    localStore = {};
    vi.stubGlobal('indexedDB', idb.factory);
    vi.stubGlobal('localStorage', makeLocalStorage());
    sm = await import('../../helpers/saves');
    const { createNewGame } = await import('@/engine/setup/game-state');
    baseGame = createNewGame(undefined, 'm13-shared-seed', 'small');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('alternates A/B generations, writes payload before small head pointer, and preserves same-turn N-1', async () => {
    const writeLog: string[][] = [];
    idb.faults.afterCommit = (_tx, ops) => {
      writeLog.push(ops.map(op => `${op.kind}:${op.key}`));
    };

    await sm.autoSave(makeState(5, 'pt-ab', { commandSequence: 10, currentPlayer: 'player' }));
    const head1 = idb.committed.get('autosave-head:pt-ab') as { activeSlot: string; generation: number; turn: number; commandSequence: number };
    expect(head1).toMatchObject({ activeSlot: 'A', generation: 1, turn: 5, commandSequence: 10 });
    expect(JSON.stringify(head1).length).toBeLessThan(1024);

    // Same-turn hot-seat handoff (Turn 5, commandSequence 11) must write inactive slot B before head pointer.
    writeLog.length = 0;
    const secondSeat = Object.keys(baseGame.civilizations).find(id => id !== 'player') ?? 'player';
    await sm.autoSave(makeState(5, 'pt-ab', { commandSequence: 11, currentPlayer: secondSeat }));

    const genPutIdx = writeLog.findIndex(ops => ops.includes('put:autosave-gen:pt-ab:B'));
    const headPutIdx = writeLog.findIndex(ops => ops.includes('put:autosave-head:pt-ab'));
    expect(genPutIdx).toBeGreaterThanOrEqual(0);
    expect(headPutIdx).toBeGreaterThan(genPutIdx);

    const head2 = idb.committed.get('autosave-head:pt-ab') as { activeSlot: string; generation: number; turn: number; commandSequence: number };
    expect(head2).toMatchObject({ activeSlot: 'B', generation: 2, turn: 5, commandSequence: 11 });
    // Previous known-good generation A (same turn 5, seq 10) is still preserved intact.
    const genA = idb.committed.get('autosave-gen:pt-ab:A') as { generation: number; commandSequence: number };
    expect(genA).toMatchObject({ generation: 1, commandSequence: 10 });
  });

  it('injects failure before each put and between payload and pointer; fresh DB client recovers N-1 cleanly', async () => {
    await sm.autoSave(makeState(5, 'pt-fault', { commandSequence: 10 }));

    // 1. Fail BEFORE inactive payload put (autosave-gen:pt-fault:B)
    idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
      kind === 'put' && key === 'autosave-gen:pt-fault:B' ? new DOMException('before-payload', 'QuotaExceededError') : undefined;
    await expect(sm.autoSave(makeState(6, 'pt-fault', { commandSequence: 11 }))).rejects.toThrow(/QuotaExceededError/);
    idb.faults.throwOnRequest = undefined;

    let fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(5);

    // 2. Fail BETWEEN payload put and head pointer put (payload B commits, pointer put aborts)
    idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
      kind === 'put' && key === 'autosave-head:pt-fault' ? new DOMException('between-payload-and-pointer', 'AbortError') : undefined;
    await expect(fresh.autoSave(makeState(6, 'pt-fault', { commandSequence: 11 }))).rejects.toThrow(/AbortError/);
    idb.faults.throwOnRequest = undefined;

    // Abandoned generation B exists on disk, but head still points to A (Turn 5).
    expect(idb.committed.has('autosave-gen:pt-fault:B')).toBe(true);
    fresh = await reopenFreshClient();
    const recoveredNMinus1 = await fresh.loadMostRecentAutoSaveEntry();
    expect(recoveredNMinus1?.state.turn).toBe(5);
    expect(recoveredNMinus1?.state.commandSequence).toBe(10);

    // Retry succeeds, overwrites abandoned B, commits head to B, and fresh client recovers N (Turn 6).
    await expect(fresh.autoSave(makeState(6, 'pt-fault', { commandSequence: 11 }))).resolves.toBeUndefined();
    fresh = await reopenFreshClient();
    const recoveredN = await fresh.loadMostRecentAutoSaveEntry();
    expect(recoveredN?.state.turn).toBe(6);
    expect(recoveredN?.state.commandSequence).toBe(11);
  });

  it('keeps cleanup errors separate from commit failures and exposes committed Turn N after reopen', async () => {
    await sm.autoSave(makeState(5, 'pt-cleanup', { commandSequence: 10 }));

    // Let gen B + head pointer commit, then fail every subsequent post-commit history/cleanup write.
    let headCommitted = false;
    idb.faults.afterCommit = (_tx, ops) => {
      if (ops.some(op => op.key === 'autosave-head:pt-cleanup')) {
        headCommitted = true;
      }
    };
    idb.faults.abortAtCommit = (_tx, keys) =>
      headCommitted && keys.length > 0 ? new DOMException('cleanup-failed', 'AbortError') : undefined;

    await expect(sm.autoSave(makeState(6, 'pt-cleanup', { commandSequence: 11 }))).resolves.toBeUndefined();
    idb.faults.abortAtCommit = undefined;
    idb.faults.afterCommit = undefined;

    const fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);
    const listed = await fresh.listSaves({ includeAutoSave: true });
    expect(listed.some(meta => meta.gameId === 'pt-cleanup' && meta.turn === 6)).toBe(true);
  });

  it('rejects completion of stale writes even when turns match', async () => {
    const secondSeat = Object.keys(baseGame.civilizations).find(id => id !== 'player') ?? 'player';
    await sm.autoSave(makeState(5, 'pt-stale', { commandSequence: 12, currentPlayer: secondSeat }));

    // Older commandSequence on the exact same turn 5 must be rejected.
    await expect(
      sm.autoSave(makeState(5, 'pt-stale', { commandSequence: 11, currentPlayer: 'player' })),
    ).rejects.toThrow(/stale/i);

    // Older turn must also be rejected.
    await expect(
      sm.autoSave(makeState(4, 'pt-stale', { commandSequence: 20, currentPlayer: 'player' })),
    ).rejects.toThrow(/stale/i);

    // Simulated concurrent head advance between payload put and pointer commit on the SAME turn & commandSequence.
    let bumpedHead = false;
    idb.faults.afterCommit = (_tx, ops) => {
      if (!bumpedHead && ops.some(op => op.key === 'autosave-gen:pt-stale:B')) {
        bumpedHead = true;
        const currentHead = idb.committed.get('autosave-head:pt-stale') as Record<string, unknown>;
        idb.committed.set('autosave-head:pt-stale', { ...currentHead, generation: Number(currentHead.generation) + 1 });
      }
    };
    await expect(
      sm.autoSave(makeState(5, 'pt-stale', { commandSequence: 12, currentPlayer: 'player' })),
    ).rejects.toThrow(/stale/i);
    idb.faults.afterCommit = undefined;

    const fresh = await reopenFreshClient();
    const loaded = await fresh.loadMostRecentAutoSaveEntry();
    expect(loaded?.state.turn).toBe(5);
    expect(loaded?.state.commandSequence).toBe(12);
    expect(loaded?.state.currentPlayer).toBe(secondSeat);
  });

  it('recovers from active generation corruption, missing pointer, and torn pointer on fresh boot', async () => {
    await sm.autoSave(makeState(5, 'pt-recover', { commandSequence: 10 }));
    await sm.autoSave(makeState(6, 'pt-recover', { commandSequence: 11 }));

    // 1. Corrupt active generation B -> boot falls back to valid generation A (Turn 5).
    const activeGenB = structuredClone(idb.committed.get('autosave-gen:pt-recover:B')) as {
      envelope: { checksum: string };
    };
    activeGenB.envelope.checksum = '00000000-corrupt';
    idb.committed.set('autosave-gen:pt-recover:B', activeGenB);

    let fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(5);

    // Restore valid Turn 6, then test missing pointer recovery.
    await fresh.autoSave(makeState(6, 'pt-recover', { commandSequence: 11 }));
    idb.committed.delete('autosave-head:pt-recover');
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);

    // Test torn pointer recovery.
    idb.committed.set('autosave-head:pt-recover', { formatVersion: 1, activeSlot: 'CORRUPT' });
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);
  });

  it('never resurrects a deleted playthrough even if post-delete cleanup fails', async () => {
    await sm.autoSave(makeState(5, 'pt-delete', { commandSequence: 10 }));

    // Fail the best-effort cleanup transaction that runs after the tombstone commits.
    let tombstoneCommitted = false;
    idb.faults.afterCommit = (_tx, ops) => {
      if (ops.some(op => op.kind === 'put' && op.key === 'autosave-head:pt-delete')) {
        tombstoneCommitted = true;
      }
    };
    idb.faults.abortAtCommit = (_tx, keys) =>
      tombstoneCommitted && keys.some(k => k.startsWith('autosave-gen:pt-delete:'))
        ? new DOMException('cleanup-abort', 'AbortError')
        : undefined;

    await expect(sm.deleteSaveEntry('autosave:pt-delete:5', 'autosave')).resolves.toBeUndefined();
    idb.faults.abortAtCommit = undefined;
    idb.faults.afterCommit = undefined;

    // Even with leftover generation slot on disk, fresh DB boot respects tombstone and never resurrects pt-delete.
    expect(idb.committed.has('autosave-gen:pt-delete:A')).toBe(true);
    const fresh = await reopenFreshClient();
    expect(await fresh.loadMostRecentAutoSaveEntry()).toBeUndefined();
    expect(await fresh.hasAutoSave()).toBe(false);
    expect(await fresh.listSaves({ includeAutoSave: true })).toEqual([]);
  });

  it('isolates two playthroughs sharing one seed under fault injection and concurrent handoffs', async () => {
    const gameA5 = makeState(5, 'pt-seed-a', { commandSequence: 10, gameTitle: 'Empire Alpha' });
    const gameB5 = makeState(5, 'pt-seed-b', { commandSequence: 10, gameTitle: 'Empire Beta' });
    expect(gameA5.gameId).toBe(gameB5.gameId);

    await Promise.all([sm.autoSave(gameA5), sm.autoSave(gameB5)]);

    // Inject failure between payload and pointer ONLY for pt-seed-a while pt-seed-b advances to Turn 6.
    idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
      kind === 'put' && key === 'autosave-head:pt-seed-a' ? new DOMException('a-pointer-fail', 'AbortError') : undefined;

    const results = await Promise.allSettled([
      sm.autoSave(makeState(6, 'pt-seed-a', { commandSequence: 11, gameTitle: 'Empire Alpha' })),
      sm.autoSave(makeState(6, 'pt-seed-b', { commandSequence: 11, gameTitle: 'Empire Beta' })),
    ]);
    idb.faults.throwOnRequest = undefined;

    expect(results[0]?.status).toBe('rejected');
    expect(results[1]?.status).toBe('fulfilled');

    const fresh = await reopenFreshClient();
    const epics = await fresh.listSaveEpics();
    const epicA = epics.find(e => e.gameId === 'pt-seed-a');
    const epicB = epics.find(e => e.gameId === 'pt-seed-b');
    expect(epicA?.latestTurn).toBe(5);
    expect(epicB?.latestTurn).toBe(6);
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.playthroughId).toBe('pt-seed-b');
    expect((await fresh.loadGame('autosave:pt-seed-a:5'))?.turn).toBe(5);
  });

  it('rejects before committing the head pointer when read-back validation of the inactive generation fails', async () => {
    await sm.autoSave(makeState(5, 'pt-readback', { commandSequence: 10 }));

    // Corrupt inactive slot B immediately after its put commits, before read-back validation runs.
    let corruptedOnce = false;
    idb.faults.afterCommit = (_tx, ops) => {
      if (!corruptedOnce && ops.some(op => op.key === 'autosave-gen:pt-readback:B')) {
        corruptedOnce = true;
        const stored = structuredClone(idb.committed.get('autosave-gen:pt-readback:B')) as {
          envelope: { checksum: string };
        };
        stored.envelope.checksum = 'bad-readback-checksum';
        idb.committed.set('autosave-gen:pt-readback:B', stored);
      }
    };

    await expect(sm.autoSave(makeState(6, 'pt-readback', { commandSequence: 11 }))).rejects.toThrow(/failed validation/i);
    idb.faults.afterCommit = undefined;

    const head = idb.committed.get('autosave-head:pt-readback') as { activeSlot: string; turn: number };
    expect(head).toMatchObject({ activeSlot: 'A', turn: 5 });

    const fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(5);
  });

  it('preserves rename, manual slots, partial turn delete, and explicit older-checkpoint load across fresh reopen', async () => {
    await sm.autoSave(makeState(5, 'pt-ops', { commandSequence: 10, gameTitle: 'Ops Run' }));
    await sm.autoSave(makeState(6, 'pt-ops', { commandSequence: 11, gameTitle: 'Ops Run' }));
    await sm.saveGame('manual-1', 'Before Siege', makeState(5, 'pt-ops', { commandSequence: 9, gameTitle: 'Ops Run' }));
    await sm.renameSave('manual-1', 'Renamed Siege');

    // Deleting Turn 6 leaves Turn 5 as the active A/B head and history entry.
    await sm.deleteSaveEntry('autosave:pt-ops:6', 'autosave');
    let fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(5);
    const manualList = await fresh.listSaves({ includeAutoSave: false });
    expect(manualList.find(s => s.id === 'manual-1')?.name).toBe('Renamed Siege');

    // Explicitly loading the older manual checkpoint (cmdSeq 9) allows playing forward from it (cmdSeq 10 on Turn 5).
    const loadedManual = await fresh.loadSaveEntry({ id: 'manual-1', kind: 'manual' });
    expect(loadedManual?.state.turn).toBe(5);
    expect(loadedManual?.state.commandSequence).toBe(9);
    await expect(fresh.autoSave(makeState(5, 'pt-ops', { commandSequence: 9, gameTitle: 'Ops Run' }))).resolves.toBeUndefined();

    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.commandSequence).toBe(9);
  });
});

describe('emergency compressed save capture, boot promotion, and rejection rules (#2458 M1.4)', () => {
  let idb: FakeIdbHandle;
  let localStore: Record<string, string>;
  let sm: typeof import('../../helpers/saves');
  let makeState: (turn: number, playthroughId: string, overrides?: Partial<import('@/core/types').GameState>) => import('@/core/types').GameState;

  const reopenFreshClient = async (storageOverride?: Storage | undefined): Promise<typeof import('../../helpers/saves')> => {
    vi.resetModules();
    idb = createFakeIndexedDb(idb.committed);
    vi.stubGlobal('indexedDB', idb.factory);
    if (storageOverride !== undefined) {
      vi.stubGlobal('localStorage', storageOverride);
    }
    return import('../../helpers/saves');
  };

  beforeEach(async () => {
    vi.resetModules();
    idb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', idb.factory);
    localStore = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: (k: string, v: string) => { localStore[k] = v; },
      removeItem: (k: string) => { delete localStore[k]; },
    });
    sm = await import('../../helpers/saves');
    const { createNewGame } = await import('@/engine/setup/game-state');
    const base = createNewGame(undefined, 'm14-emergency-seed', 'small');
    makeState = (turn, playthroughId, overrides = {}) => ({
      ...structuredClone(base),
      turn,
      playthroughId,
      commandSequence: 0,
      ...overrides,
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('promotes a newer emergency capsule via M1.3 on boot after immediate teardown, clears it after commit, and emits a recovery notice', async () => {
    // Durable Turn 5 (seq 2) in IndexedDB
    await sm.autoSave(makeState(5, 'pt-emg', { commandSequence: 2, gameTitle: 'Solara 🏛️' }));
    const headBefore = idb.committed.get('autosave-head:pt-emg') as { activeSlot: string; generation: number; turn: number; commandSequence: number };
    expect(headBefore).toMatchObject({ activeSlot: 'A', generation: 1, turn: 5, commandSequence: 2 });

    // Simulate same-turn mid-turn progress (Turn 5 seq 5) during immediate teardown:
    // IndexedDB aborts, synchronous emergency capsule succeeds.
    const nextState = makeState(5, 'pt-emg', { commandSequence: 5, gameTitle: 'Solara 🏛️ — Updated' });
    const syncRes = sm.saveEmergencyCapsuleSync(nextState);
    expect(syncRes.ok).toBe(true);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeTruthy();

    // Fresh DB client reopen (simulating tab suspension & reload)
    const fresh = await reopenFreshClient();
    const loaded = await fresh.loadMostRecentAutoSaveEntry();

    expect(loaded?.state.turn).toBe(5);
    expect(loaded?.state.commandSequence).toBe(5);
    expect(loaded?.state.gameTitle).toBe('Solara 🏛️ — Updated');
    // Promoted via M1.3 into generation B (head generation advanced to 2)
    const headAfter = idb.committed.get('autosave-head:pt-emg') as { activeSlot: string; generation: number; turn: number; commandSequence: number };
    expect(headAfter).toMatchObject({ activeSlot: 'B', generation: 2, turn: 5, commandSequence: 5 });
    // Cleared only after durable M1.3 commit succeeded
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();
    const notice = fresh.consumeEmergencyRecoveryNotice();
    expect(notice?.kind).toBe('recovered');
    expect(notice?.turn).toBe(5);
    expect(fresh.consumeEmergencyRecoveryNotice()).toBeNull();

    // Subsequent fresh reopen loads directly from IndexedDB
    const reopenedAgain = await reopenFreshClient();
    const loadedAgain = await reopenedAgain.loadMostRecentAutoSaveEntry();
    expect(loadedAgain?.state.commandSequence).toBe(5);
    expect(reopenedAgain.consumeEmergencyRecoveryNotice()).toBeNull();
  });

  it('rejects older, equal, foreign, corrupted, truncated, and deleted-game emergency capsules so none can win', async () => {
    await sm.autoSave(makeState(6, 'pt-main', { commandSequence: 10, gameTitle: 'Main Durable' }));
    const initialGen = (idb.committed.get('autosave-head:pt-main') as { generation: number }).generation;

    // 1. Older capsule (same turn lower seq, and lower turn)
    expect(sm.saveEmergencyCapsuleSync(makeState(6, 'pt-main', { commandSequence: 9, gameTitle: 'Older Seq' })).ok).toBe(true);
    let fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.commandSequence).toBe(10);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();

    expect(sm.saveEmergencyCapsuleSync(makeState(5, 'pt-main', { commandSequence: 99, gameTitle: 'Older Turn' })).ok).toBe(true);
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();

    // 2. Equal capsule (Turn 6, seq 10): must not trigger redundant M1.3 commit
    expect(sm.saveEmergencyCapsuleSync(makeState(6, 'pt-main', { commandSequence: 10, gameTitle: 'Equal' })).ok).toBe(true);
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.gameTitle).toBe('Main Durable');
    expect((idb.committed.get('autosave-head:pt-main') as { generation: number }).generation).toBe(initialGen);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();

    // 3. Foreign playthrough capsule (Turn 99 for playthrough not in IndexedDB): cannot win
    expect(sm.saveEmergencyCapsuleSync(makeState(99, 'pt-foreign', { commandSequence: 50, gameTitle: 'Foreign Hijack' })).ok).toBe(true);
    fresh = await reopenFreshClient();
    const loadedMain = await fresh.loadMostRecentAutoSaveEntry();
    expect(loadedMain?.state.playthroughId).toBe('pt-main');
    expect(loadedMain?.state.turn).toBe(6);
    expect(idb.committed.has('autosave-head:pt-foreign')).toBe(false);
    delete localStore[sm.EMERGENCY_AUTOSAVE_KEY];

    // 4. Corrupted capsule (bit flip inside compressed body)
    expect(sm.saveEmergencyCapsuleSync(makeState(7, 'pt-main', { commandSequence: 11 })).ok).toBe(true);
    const validCapsule = localStore[sm.EMERGENCY_AUTOSAVE_KEY]!;
    const mid = Math.floor(validCapsule.length / 2);
    const mutatedChar = String.fromCharCode(validCapsule.charCodeAt(mid) === 0x0041 ? 0x0042 : 0x0041);
    localStore[sm.EMERGENCY_AUTOSAVE_KEY] = `${validCapsule.slice(0, mid)}${mutatedChar}${validCapsule.slice(mid + 1)}`;
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);
    expect(fresh.consumeEmergencyRecoveryNotice()?.kind).toBe('corrupt-ignored');
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();

    // 5. Truncated capsule (interrupted write)
    localStore[sm.EMERGENCY_AUTOSAVE_KEY] = validCapsule.slice(0, 60);
    fresh = await reopenFreshClient();
    expect((await fresh.loadMostRecentAutoSaveEntry())?.state.turn).toBe(6);
    expect(fresh.consumeEmergencyRecoveryNotice()?.kind).toBe('corrupt-ignored');
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();

    // 6. Deleted-game capsule (both when post-delete cleanup fails leaving tombstone AND when cleanup succeeds): must never resurrect
    idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
      kind === 'delete' && key === 'autosave-head:pt-main'
        ? new DOMException('cleanup failed', 'AbortError')
        : undefined;
    await fresh.deleteSaveEntry('autosave:pt-main:6', 'autosave');
    idb.faults.throwOnRequest = undefined;
    localStore[sm.EMERGENCY_AUTOSAVE_KEY] = validCapsule; // Turn 7 capsule for deleted pt-main (tombstone present)
    fresh = await reopenFreshClient();
    expect(await fresh.loadMostRecentAutoSaveEntry()).toBeUndefined();
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();
    // Even after tombstone cleanup finishes, re-injecting the capsule for the deleted playthrough still cannot resurrect it
    localStore[sm.EMERGENCY_AUTOSAVE_KEY] = validCapsule;
    fresh = await reopenFreshClient();
    expect(await fresh.loadMostRecentAutoSaveEntry()).toBeUndefined();
  });

  it('retains the emergency capsule and allows idempotent retry when M1.3 promotion fails transiently', async () => {
    await sm.autoSave(makeState(5, 'pt-retry', { commandSequence: 1 }));
    expect(sm.saveEmergencyCapsuleSync(makeState(6, 'pt-retry', { commandSequence: 2 })).ok).toBe(true);

    // Boot 1: IndexedDB fails every write during promotion
    const boot1 = await reopenFreshClient();
    idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
      kind === 'put' && key?.startsWith('autosave-gen:pt-retry:')
        ? new DOMException('quota', 'QuotaExceededError')
        : undefined;

    const loaded1 = await boot1.loadMostRecentAutoSaveEntry();
    // Durable Turn 5 stays intact and loadable, capsule is NOT cleared, failure notice recorded
    expect(loaded1?.state.turn).toBe(5);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeTruthy();
    expect(boot1.consumeEmergencyRecoveryNotice()?.kind).toBe('promotion-failed');

    // Boot 2: IndexedDB healthy again -> idempotent retry promotes Turn 6 and clears capsule
    const boot2 = await reopenFreshClient();
    const loaded2 = await boot2.loadMostRecentAutoSaveEntry();
    expect(loaded2?.state.turn).toBe(6);
    expect(loaded2?.state.commandSequence).toBe(2);
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeUndefined();
    expect(boot2.consumeEmergencyRecoveryNotice()?.kind).toBe('recovered');
  });

  it('handles localStorage quota fallback by evicting legacy mirror, and retains durable saves when quota remains full or storage is unavailable', async () => {
    await sm.autoSave(makeState(5, 'pt-quota', { commandSequence: 1 }));
    // Seed legacy uncompressed mirror occupying localStorage
    localStore['conquestoria-autosave'] = 'legacy-large-payload';

    let setAttempts = 0;
    const quotaThenSucceedStorage = {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: (k: string, v: string) => {
        setAttempts += 1;
        if (k === sm.EMERGENCY_AUTOSAVE_KEY && localStore['conquestoria-autosave'] !== undefined) {
          throw new DOMException('quota', 'QuotaExceededError');
        }
        localStore[k] = v;
      },
      removeItem: (k: string) => { delete localStore[k]; },
    } as unknown as Storage;
    vi.stubGlobal('localStorage', quotaThenSucceedStorage);

    const resAfterEvict = sm.saveEmergencyCapsuleSync(makeState(6, 'pt-quota', { commandSequence: 2 }));
    expect(resAfterEvict.ok).toBe(true);
    expect(setAttempts).toBe(2);
    expect(localStore['conquestoria-autosave']).toBeUndefined();
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBeTruthy();

    // Persistent quota failure retains prior valid emergency capsule AND durable IndexedDB save
    const priorCapsule = localStore[sm.EMERGENCY_AUTOSAVE_KEY];
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
      removeItem: (k: string) => { delete localStore[k]; },
    });
    const failedQuota = sm.saveEmergencyCapsuleSync(makeState(7, 'pt-quota', { commandSequence: 3 }));
    expect(failedQuota.ok).toBe(false);
    if (!failedQuota.ok) {
      expect(failedQuota.code).toBe('quota-exceeded');
    }
    expect(localStore[sm.EMERGENCY_AUTOSAVE_KEY]).toBe(priorCapsule);
    expect((idb.committed.get('autosave-head:pt-quota') as { turn: number }).turn).toBe(5);

    // Unavailable localStorage fails cleanly without throwing
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      setItem: () => { throw new DOMException('blocked', 'SecurityError'); },
      removeItem: () => { throw new DOMException('blocked', 'SecurityError'); },
    });
    const unavailable = sm.saveEmergencyCapsuleSync(makeState(8, 'pt-quota', { commandSequence: 4 }));
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.code).toBe('storage-unavailable');
    }
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaveFileAdapter, SaveStore, StoredSaveEntry } from '@/application/ports';
import { createSaveRepository } from '@/application/save-repository';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { createNewGame } from '@/engine/setup/game-state';
import { createSaveStore, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { fixtureValue } from '../helpers/fixture-value';
import { simTimeout } from '../helpers/sim-timeout';

const state = createNewGame(undefined, 'save-repository-seed', 'small');
// A current-turn state whose pre-slot shape lacks what repair fills in.
const stale = { ...structuredClone(state), gameTitle: undefined };
const unrepairable = null as unknown;

const stored = (overrides: Partial<StoredSaveEntry> = {}): StoredSaveEntry =>
  ({ state: stale, source: { id: 'autosave:a:1', kind: 'autosave' }, fromBackup: false, ...overrides });

function makeAdapter(importedText = serializeSaveFile(state)): SaveFileAdapter {
  return {
    exportText: vi.fn(async () => ({ status: 'success' as const })),
    importText: vi.fn(async () => ({ status: 'success' as const, text: importedText })),
  };
}

describe('save repository: store, then repair', { timeout: simTimeout(2000) }, () => {
  let adapter: SaveFileAdapter;
  let store: SaveStore;

  beforeEach(() => {
    adapter = makeAdapter();
    store = {
      ...createSaveStore(async () => adapter),
      autoSave: vi.fn(async () => undefined),
      saveGame: vi.fn(async () => undefined),
      loadGame: vi.fn(async () => undefined),
      loadSaveEntry: vi.fn(async () => stored()),
      loadMostRecentAutoSaveEntry: vi.fn(async () => stored()),
      retireLegacyAutosave: vi.fn(async () => true),
      listSaves: vi.fn(async () => ({ saves: [] })),
    };
  });

  it('writes the repaired state and hands the store the original to audit', async () => {
    await createSaveRepository(store).autoSave(stale as never);
    await createSaveRepository(store).saveGame('slot-1', 'Mine', stale as never);

    const [written, audited] = vi.mocked(store.autoSave).mock.calls[0]!;
    expect(audited).toBe(stale);
    expect(written.gameTitle).toBeTruthy();
    expect(vi.mocked(store.saveGame).mock.calls[0]![2].gameTitle).toBeTruthy();
  });

  it('repairs what it loads, then retires the pre-slot autosave', async () => {
    const loaded = await createSaveRepository(store).loadMostRecentAutoSaveEntry();

    expect(loaded?.state.gameTitle).toBeTruthy();
    expect(store.retireLegacyAutosave).toHaveBeenCalledOnce();
  });

  it('keeps the pre-slot autosave when the newer one cannot be repaired', async () => {
    vi.mocked(store.loadMostRecentAutoSaveEntry).mockResolvedValue(stored({ state: unrepairable as never }));

    await expect(createSaveRepository(store).loadMostRecentAutoSaveEntry()).rejects.toThrow();
    expect(store.retireLegacyAutosave).not.toHaveBeenCalled();
  });

  it('treats an unrepairable localStorage mirror as no save, and retires nothing', async () => {
    const mirror = stored({ state: unrepairable as never, source: { id: 'autosave', kind: 'autosave' }, fromBackup: true });
    vi.mocked(store.loadMostRecentAutoSaveEntry).mockResolvedValue(mirror);
    vi.mocked(store.listSaves).mockResolvedValue({ saves: [], legacy: mirror });
    const saves = createSaveRepository(store);

    await expect(saves.loadMostRecentAutoSaveEntry()).resolves.toBeUndefined();
    await expect(saves.listSaves({ includeAutoSave: true })).resolves.toEqual([]);
    expect(store.retireLegacyAutosave).not.toHaveBeenCalled();
  });

  it('lists the pre-slot autosave from its repaired state', async () => {
    vi.mocked(store.listSaves).mockResolvedValue({ saves: [], legacy: stored({ source: { id: 'autosave', kind: 'autosave' } }) });

    const [row] = await createSaveRepository(store).listSaves({ includeAutoSave: true });

    expect(row).toMatchObject({ id: 'autosave', kind: 'autosave', gameTitle: normalizeLoadedState(stale as never).gameTitle });
  });

  it('exports the newest manual save when there is no autosave (#1899)', async () => {
    vi.mocked(store.loadMostRecentAutoSaveEntry).mockResolvedValue(undefined);
    vi.mocked(store.listSaves).mockResolvedValue({ saves: [{ id: 'slot-1', name: 'Manual', turn: 1 } as never] });
    vi.mocked(store.loadGame).mockResolvedValue(stored({ source: { id: 'slot-1', kind: 'manual' } }));

    await expect(createSaveRepository(store).exportMostRecentAutoSaveToFile()).resolves.toEqual({ status: 'success' });

    expect(store.loadGame).toHaveBeenCalledWith('slot-1');
    expect(adapter.exportText).toHaveBeenCalledWith(
      `conquestoria-save-turn${state.turn}.json`, serializeSaveFile(normalizeLoadedState(stale as never)),
    );
  });

  it('reports that there is nothing to export', async () => {
    vi.mocked(store.loadMostRecentAutoSaveEntry).mockResolvedValue(undefined);

    await expect(createSaveRepository(store).exportMostRecentAutoSaveToFile()).resolves.toEqual({
      status: 'error', message: 'No save to export.',
    });
  });

  it('#2056 B4: writes any text file through the adapter, passing its outcome back', async () => {
    vi.mocked(adapter.exportText).mockResolvedValue({ status: 'cancelled' });

    await expect(createSaveRepository(store).exportTextFile('log.json', '{"a":1}')).resolves.toEqual({ status: 'cancelled' });
    expect(adapter.exportText).toHaveBeenCalledWith('log.json', '{"a":1}');
  });

  it('#1830: cleans malicious colors in an imported file and keeps valid ones', async () => {
    const hostile = structuredClone(state) as unknown as {
      civilizations: Record<string, { color: string }>; settings: { customCivilizations: unknown[] };
    };
    fixtureValue(hostile.civilizations.player).color = '"><img src=x onerror=alert(1)>';
    hostile.settings.customCivilizations = [
      { id: 'c1', name: 'Bad', color: 'red; background:url(javascript:alert(1))' },
      { id: 'c2', name: 'Good', color: '#abc' },
    ];
    adapter = makeAdapter(JSON.stringify(hostile));

    const imported = await createSaveRepository(store).importSaveFromFile();

    expect(imported.status).toBe('success');
    if (imported.status === 'success') {
      expect(fixtureValue(imported.state.civilizations.player).color).toBe('#888888');
      expect(imported.state.settings?.customCivilizations?.map(def => def.color)).toEqual(['#888888', '#abc']);
    }
  });
});

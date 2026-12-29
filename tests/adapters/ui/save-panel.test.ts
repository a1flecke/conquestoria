import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listSaves: vi.fn(),
  listSaveEpics: vi.fn(),
  hasAutoSave: vi.fn(),
  loadAutoSave: vi.fn(),
  deleteSaveEntry: vi.fn(),
  renameSave: vi.fn(),
  getSaveFileAdapter: vi.fn(),
  exportMostRecentAutoSave: vi.fn(),
  importSaveFromFile: vi.fn(),
}));

import { createSavePanel, type SavePanelStorage } from '@/adapters/ui/save-panel';
import { createNewGame } from '@/engine/setup/game-state';
import { createFakeIndexedDb } from '../../helpers/fake-indexeddb';
import { createIsolatedSaves } from '../../helpers/saves';
import {
  exploreScripts,
  firstMismatch,
  formatCounterexample,
  minimalCounterexample,
  type Decide,
} from '../../helpers/model-check';
import { simTimeout } from '../../helpers/sim-timeout';

const storage: SavePanelStorage = {
  listSaves: mocks.listSaves,
  listSaveEpics: mocks.listSaveEpics,
  hasAutoSave: mocks.hasAutoSave,
  deleteSaveEntry: mocks.deleteSaveEntry,
  exportMostRecentAutoSaveToFile: mocks.exportMostRecentAutoSave,
  importSaveFromFile: mocks.importSaveFromFile,
};

describe('save-panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mocks.listSaves.mockReset();
    mocks.listSaveEpics.mockReset();
    mocks.hasAutoSave.mockReset();
    mocks.loadAutoSave.mockReset();
    mocks.deleteSaveEntry.mockReset();
    mocks.renameSave.mockReset();
    mocks.getSaveFileAdapter.mockReset();
    mocks.exportMostRecentAutoSave.mockReset();
    mocks.importSaveFromFile.mockReset();
    mocks.getSaveFileAdapter.mockResolvedValue({ adapter: 'mock' });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function mountContainer(): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    return container;
  }

  it('renders listed saves into the mounted save-slots container in start mode', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'autosave:game-1:9',
            name: 'Autosave Turn 9',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'autosave',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    expect(document.querySelectorAll('#save-panel [data-save-epic-card="true"]')).toHaveLength(1);
    // #1692: opaque on the start screen, where only the empty in-game toolbar sits behind it.
    expect((document.querySelector('#save-panel') as HTMLElement).style.background).toBe('rgb(10, 10, 30)');
    expect(document.body.textContent).not.toContain('Autosave Turn 9');
    expect(document.body.textContent).toContain('Desert Run');
  });

  it('renders only manual saves as overwrite targets in save mode', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaves.mockResolvedValue([
      {
        id: 'autosave:game-1:9',
        name: 'Autosave Turn 9',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'autosave',
        gameMode: 'solo',
        gameTitle: 'Desert Run',
      },
      {
        id: 'slot-1',
        name: 'Manual Save',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'manual',
        gameMode: 'solo',
        gameTitle: 'Desert Run',
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onSaveToSlot: () => {},
    }, 'save');

    expect(document.body.textContent).toContain('Manual Save');
    expect(document.body.textContent).not.toContain('Autosave Turn 9');
  });

  it('requires confirmation before routing autosave row deletion through the autosave delete path', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'autosave:game-1:9',
            name: 'Autosave Turn 9',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'autosave',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"]') as HTMLButtonElement).click();

    // A single click on the destructive control must not delete anything yet.
    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();
    expect(document.querySelector('[data-role="delete-confirm"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Autosave Turn 9');
    expect(document.body.textContent).toContain('turn 9');

    (document.querySelector('[data-role="confirm-delete-slot"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSaveEntry).toHaveBeenCalledWith('autosave:game-1:9', 'autosave');
  });

  it('requires confirmation before deleting a manual save and routes the exact id and kind', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();
    expect(document.querySelector('[data-role="delete-confirm"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Manual Save');
    expect(document.body.textContent).toContain('turn 9');

    (document.querySelector('[data-role="confirm-delete-slot"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSaveEntry).toHaveBeenCalledWith('slot-1', 'manual');
  });

  it('cancels the pending deletion and leaves the selected slot intact', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save A',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
          {
            id: 'slot-2',
            name: 'Manual Save B',
            civType: 'egypt',
            turn: 10,
            lastPlayed: '2026-04-08T12:05:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    expect(document.querySelector('[data-role="delete-confirm"]')).not.toBeNull();
    (document.querySelector('[data-role="cancel-delete-slot"]') as HTMLButtonElement).click();

    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();
    expect(document.querySelector('[data-role="delete-confirm"]')).toBeNull();
    expect(document.querySelectorAll('#save-panel [data-save-slot-card="true"]')).toHaveLength(2);
    expect(document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]')).not.toBeNull();
    expect(document.querySelector('[data-role="delete-slot"][data-slot-id="slot-2"]')).not.toBeNull();
  });

  it('targets the selected slot id, not a same-named sibling, when confirming deletion', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 10,
        latestPlayed: '2026-04-08T12:05:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-old',
            name: 'Campaign',
            civType: 'egypt',
            turn: 3,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
          {
            id: 'slot-new',
            name: 'Campaign',
            civType: 'egypt',
            turn: 7,
            lastPlayed: '2026-04-08T12:05:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-new"]') as HTMLButtonElement).click();

    // The prompt must name the actual selected save (turn 7), never rely on the shared display name.
    const confirmRegion = document.querySelector('[data-role="delete-confirm"]')!;
    expect(confirmRegion.textContent).toContain('turn 7');
    const confirmButton = document.querySelector<HTMLButtonElement>(
      '[data-role="confirm-delete-slot"]',
    )!;
    expect(confirmButton.dataset.slotId).toBe('slot-new');
    expect(confirmButton.dataset.slotKind).toBe('manual');

    confirmButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSaveEntry).toHaveBeenCalledWith('slot-new', 'manual');
  });

  it('moves focus into the confirmation and restores it to the delete control on cancel', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    const deleteButton = document.querySelector<HTMLButtonElement>(
      '[data-role="delete-slot"][data-slot-id="slot-1"]',
    )!;
    deleteButton.click();

    const confirmation = document.querySelector('[data-role="delete-confirm"]')!;
    expect(confirmation.contains(document.activeElement)).toBe(true);

    (document.querySelector('[data-role="cancel-delete-slot"]') as HTMLButtonElement).click();
    expect(document.activeElement).toBe(deleteButton);
  });

  it('prevents duplicate submissions while a deletion is pending and keeps the row until it resolves', async () => {
    const container = mountContainer();
    let resolveDelete!: () => void;
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.deleteSaveEntry.mockReturnValueOnce(new Promise<void>(resolve => {
      resolveDelete = resolve;
    }));
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    const confirmButton = document.querySelector<HTMLButtonElement>(
      '[data-role="confirm-delete-slot"]',
    )!;
    confirmButton.click();
    confirmButton.click();

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    // Until the promise settles, the row must stay visible and the confirmation must not claim success.
    expect(document.querySelectorAll('#save-panel [data-save-slot-card="true"]')).toHaveLength(1);
    expect(document.querySelector('[data-save-slot-card="true"]')?.textContent).toContain('Manual Save');

    resolveDelete();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
  });

  it('keeps the row and shows a retryable error when deletion is rejected', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.deleteSaveEntry.mockRejectedValueOnce(new Error('IndexedDB unavailable'));
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    const confirmButton = document.querySelector<HTMLButtonElement>(
      '[data-role="confirm-delete-slot"]',
    )!;
    confirmButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    // The card stays mounted, an accessible error is shown, and a retry is still possible.
    const error = document.querySelector<HTMLElement>('[data-role="delete-error"]')!;
    expect(error.hidden).toBe(false);
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).not.toBe('');
    expect(document.querySelectorAll('#save-panel [data-save-slot-card="true"]')).toHaveLength(1);
    expect(confirmButton.disabled).toBe(false);

    mocks.deleteSaveEntry.mockResolvedValueOnce(undefined);
    confirmButton.click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(2);
    expect(mocks.deleteSaveEntry).toHaveBeenLastCalledWith('slot-1', 'manual');
  });

  it('loads the clicked autosave row instead of routing through continue', async () => {
    const container = mountContainer();
    const onContinue = vi.fn();
    const onLoadEntry = vi.fn();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'autosave:game-1:9',
            name: 'Autosave Turn 9',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'autosave',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue,
      onLoadEntry,
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="load-slot"]') as HTMLButtonElement).click();

    const invoker = document.querySelector<HTMLButtonElement>(
      '[data-role="load-slot"][data-slot-id="autosave:game-1:9"]',
    )!;
    expect(onLoadEntry).toHaveBeenCalledWith(
      { id: 'autosave:game-1:9', kind: 'autosave' },
      invoker,
    );
    expect(onContinue).not.toHaveBeenCalled();
  });

  it('passes the Continue invoker and keeps the panel mounted until entry completes', async () => {
    const container = mountContainer();
    let finish!: () => void;
    const onContinue = vi.fn(() => new Promise<void>(resolve => {
      finish = resolve;
    }));
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([]);

    await createSavePanel(container, storage, {
      onNewGame: vi.fn(),
      onContinue,
      onLoadEntry: vi.fn(),
    });
    const invoker = document.querySelector<HTMLButtonElement>('#btn-continue')!;
    invoker.click();

    expect(onContinue).toHaveBeenCalledWith(invoker);
    expect(invoker.disabled).toBe(true);
    expect(document.querySelector('#save-panel')).not.toBeNull();

    finish();
    await vi.waitFor(() => expect(invoker.disabled).toBe(false));
  });

  it('keeps the panel mounted and passes exact source plus invoker while a row load is pending', async () => {
    const container = mountContainer();
    let finish!: () => void;
    const onLoadEntry = vi.fn(() => new Promise<void>(resolve => {
      finish = resolve;
    }));
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([{
      gameId: 'game-1',
      title: 'Desert Run',
      latestTurn: 9,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo',
      saves: [{
        id: 'autosave:game-1:9',
        name: 'Autosave Turn 9',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'autosave',
        gameMode: 'solo',
        gameTitle: 'Desert Run',
      }],
    }]);

    await createSavePanel(container, storage, {
      onNewGame: vi.fn(),
      onContinue: vi.fn(),
      onLoadEntry,
    });
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    const invoker = document.querySelector<HTMLButtonElement>('[data-role="load-slot"]')!;
    invoker.click();

    expect(onLoadEntry).toHaveBeenCalledWith(
      { id: 'autosave:game-1:9', kind: 'autosave' },
      invoker,
    );
    expect(document.querySelector('#save-panel')).not.toBeNull();
    expect(invoker.disabled).toBe(true);
    expect(invoker.getAttribute('aria-busy')).toBe('true');

    finish();
    await vi.waitFor(() => expect(invoker.disabled).toBe(false));
  });

  it('rerenders the list after deleting one row and keeps the remaining rows visible', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics
      .mockResolvedValueOnce([
        {
          gameId: 'game-1',
          title: 'Desert Run',
          latestTurn: 10,
          latestPlayed: '2026-04-08T12:05:00.000Z',
          gameMode: 'solo',
          saves: [
            {
              id: 'slot-2',
              name: 'Manual Save B',
              civType: 'egypt',
              turn: 10,
              lastPlayed: '2026-04-08T12:05:00.000Z',
              kind: 'manual',
              gameMode: 'solo',
              gameTitle: 'Desert Run',
            },
            {
              id: 'slot-1',
              name: 'Manual Save A',
              civType: 'egypt',
              turn: 9,
              lastPlayed: '2026-04-08T12:00:00.000Z',
              kind: 'manual',
              gameMode: 'solo',
              gameTitle: 'Desert Run',
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          gameId: 'game-1',
          title: 'Desert Run',
          latestTurn: 10,
          latestPlayed: '2026-04-08T12:05:00.000Z',
          gameMode: 'solo',
          saves: [
            {
              id: 'slot-2',
              name: 'Manual Save B',
              civType: 'egypt',
              turn: 10,
              lastPlayed: '2026-04-08T12:05:00.000Z',
              kind: 'manual',
              gameMode: 'solo',
              gameTitle: 'Desert Run',
            },
          ],
        },
      ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledWith('slot-1', 'manual');
    expect(document.querySelectorAll('#save-panel [data-save-slot-card="true"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('Manual Save B');
    expect(document.body.textContent).not.toContain('Manual Save A');
  });

  it('renders user-controlled save labels as literal text', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: '<span id="evil-title">Injected</span>',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: '<span id="evil-save">Owned</span>',
            civType: 'egypt',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: '<span id="evil-title">Injected</span>',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    expect(document.getElementById('evil-save')).toBeNull();
    expect(document.getElementById('evil-title')).toBeNull();
    expect(document.body.textContent).toContain('<span id="evil-title">Injected</span>');

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();

    expect(document.getElementById('evil-save')).toBeNull();
    expect(document.body.textContent).toContain('<span id="evil-save">Owned</span>');
  });

  it('renders hot-seat player names as plain text instead of markup', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Hot Seat Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'hotseat',
        playerNames: ['Alice', '<span id="evil-player">Bob</span>'],
        saves: [
          {
            id: 'slot-1',
            name: 'Manual Save',
            civType: 'hotseat',
            turn: 9,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'hotseat',
            playerNames: ['Alice', '<span id="evil-player">Bob</span>'],
            gameTitle: 'Hot Seat Run',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    expect(document.getElementById('evil-player')).toBeNull();
    expect(document.body.textContent).toContain('<span id="evil-player">Bob</span>');
  });

  it('shows an inline error when exporting without an available save', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([]);
    mocks.exportMostRecentAutoSave.mockResolvedValue({ status: 'error', message: 'No save to export.' });

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('#btn-export-save') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.body.textContent).toContain('No save to export.');
    expect(document.querySelector('#save-panel')).not.toBeNull();
  });

  it('keeps the panel open without an error when import is cancelled', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([]);
    mocks.importSaveFromFile.mockResolvedValue({ status: 'cancelled' });

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('#btn-import-save') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.querySelector('#save-panel')).not.toBeNull();
    expect(document.querySelector('#save-panel-status')?.textContent).toBe('');
  });

  it('keeps the panel open and shows an error when import data is invalid', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([]);
    mocks.importSaveFromFile.mockResolvedValue({
      status: 'error',
      message: 'Invalid save file: missing required game state fields.',
    });

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('#btn-import-save') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.querySelector('#save-panel')).not.toBeNull();
    expect(document.body.textContent).toContain('Invalid save file: missing required game state fields.');
  });

  it('passes a valid import and invoker to the shared callback without preemptively closing', async () => {
    const container = mountContainer();
    const onImportSave = vi.fn();
    const importedState = {
      turn: 30,
      currentPlayer: 'player',
      civilizations: { player: { civType: 'egypt' } },
    } as any;
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaveEpics.mockResolvedValue([]);
    mocks.importSaveFromFile.mockResolvedValue({ status: 'success', state: importedState });

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onImportSave,
    });

    (document.querySelector('#btn-import-save') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onImportSave).toHaveBeenCalledWith(
      importedState,
      document.querySelector('#btn-import-save'),
    );
    expect(document.querySelector('#save-panel')).not.toBeNull();
  });

  it('shows epics first and opens a turn list for the selected epic', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-a',
        title: 'Daddy Alex',
        latestTurn: 9,
        latestPlayed: '2026-05-10T01:00:00Z',
        gameMode: 'solo',
        saves: [
          { id: 'autosave:game-a:9', name: 'Autosave Turn 9', civType: 'rome', turn: 9, lastPlayed: '2026-05-10T01:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
          { id: 'autosave:game-a:8', name: 'Autosave Turn 8', civType: 'rome', turn: 8, lastPlayed: '2026-05-10T00:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
        ],
      },
      {
        gameId: 'game-b',
        title: 'Tiny Epic',
        latestTurn: 4,
        latestPlayed: '2026-05-09T00:00:00Z',
        gameMode: 'solo',
        saves: [
          { id: 'slot-b', name: 'Manual Save', civType: 'egypt', turn: 4, lastPlayed: '2026-05-09T00:00:00Z', kind: 'manual', gameMode: 'solo', gameId: 'game-b', gameTitle: 'Tiny Epic' },
        ],
      },
    ]);
    const onLoadEntry = vi.fn();

    await createSavePanel(container, storage, { onNewGame: vi.fn(), onContinue: vi.fn(), onLoadEntry });

    expect(document.body.textContent).toContain('Daddy Alex');
    expect(document.body.textContent).toContain('Tiny Epic');
    expect(document.body.textContent).not.toContain('Autosave Turn 8');

    (document.querySelector('[data-role="open-epic"][data-game-id="game-a"]') as HTMLButtonElement).click();

    expect(document.body.textContent).toContain('Back to campaigns');
    expect(document.body.textContent).toContain('Autosave Turn 9');
    expect(document.body.textContent).toContain('Autosave Turn 8');
  });

  it('loads an exact save id from the opened epic detail', async () => {
    const container = mountContainer();
    const onLoadEntry = vi.fn();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-a',
        title: 'Daddy Alex',
        latestTurn: 9,
        latestPlayed: '2026-05-10T01:00:00Z',
        gameMode: 'solo',
        saves: [
          { id: 'autosave:game-a:9', name: 'Autosave Turn 9', civType: 'rome', turn: 9, lastPlayed: '2026-05-10T01:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
        ],
      },
    ]);

    await createSavePanel(container, storage, { onNewGame: vi.fn(), onContinue: vi.fn(), onLoadEntry });
    (document.querySelector('[data-role="open-epic"][data-game-id="game-a"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="load-slot"][data-slot-id="autosave:game-a:9"]') as HTMLButtonElement).click();

    expect(onLoadEntry).toHaveBeenCalledWith(
      { id: 'autosave:game-a:9', kind: 'autosave' },
      expect.any(HTMLButtonElement),
    );
  });

  it('returns from an epic detail to the campaign list', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      { gameId: 'game-a', title: 'Daddy Alex', latestTurn: 9, latestPlayed: '2026-05-10T01:00:00Z', gameMode: 'solo', saves: [
        { id: 'autosave:game-a:9', name: 'Autosave Turn 9', civType: 'rome', turn: 9, lastPlayed: '2026-05-10T01:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
      ] },
      { gameId: 'game-b', title: 'Tiny Epic', latestTurn: 4, latestPlayed: '2026-05-09T00:00:00Z', gameMode: 'solo', saves: [
        { id: 'slot-b', name: 'Manual Save', civType: 'egypt', turn: 4, lastPlayed: '2026-05-09T00:00:00Z', kind: 'manual', gameMode: 'solo', gameId: 'game-b', gameTitle: 'Tiny Epic' },
      ] },
    ]);

    await createSavePanel(container, storage, { onNewGame: vi.fn(), onContinue: vi.fn(), onLoadEntry: vi.fn() });
    (document.querySelector('[data-role="open-epic"][data-game-id="game-a"]') as HTMLButtonElement).click();
    expect(document.body.textContent).toContain('Back to campaigns');

    (document.querySelector('[data-role="back-to-epics"]') as HTMLButtonElement).click();

    expect(document.body.textContent).toContain('Daddy Alex');
    expect(document.body.textContent).toContain('Tiny Epic');
    expect(document.body.textContent).not.toContain('Autosave Turn 9');
  });

  it('refreshes the opened epic detail after deleting one turn save', async () => {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics
      .mockResolvedValueOnce([
        { gameId: 'game-a', title: 'Daddy Alex', latestTurn: 9, latestPlayed: '2026-05-10T01:00:00Z', gameMode: 'solo', saves: [
          { id: 'autosave:game-a:9', name: 'Autosave Turn 9', civType: 'rome', turn: 9, lastPlayed: '2026-05-10T01:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
          { id: 'autosave:game-a:8', name: 'Autosave Turn 8', civType: 'rome', turn: 8, lastPlayed: '2026-05-10T00:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
        ] },
      ])
      .mockResolvedValueOnce([
        { gameId: 'game-a', title: 'Daddy Alex', latestTurn: 8, latestPlayed: '2026-05-10T00:00:00Z', gameMode: 'solo', saves: [
          { id: 'autosave:game-a:8', name: 'Autosave Turn 8', civType: 'rome', turn: 8, lastPlayed: '2026-05-10T00:00:00Z', kind: 'autosave', gameMode: 'solo', gameId: 'game-a', gameTitle: 'Daddy Alex' },
        ] },
      ]);

    await createSavePanel(container, storage, { onNewGame: vi.fn(), onContinue: vi.fn(), onLoadEntry: vi.fn() });
    (document.querySelector('[data-role="open-epic"][data-game-id="game-a"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="autosave:game-a:9"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="autosave:game-a:9"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledWith('autosave:game-a:9', 'autosave');
    expect(document.body.textContent).toContain('Autosave Turn 8');
    expect(document.body.textContent).not.toContain('Autosave Turn 9');
    expect(document.body.textContent).toContain('Back to campaigns');
  });

  // --- #1451: guarded async saving ---------------------------------------

  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }
  const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
  const manualSave = {
    id: 'slot-1', name: 'Manual Save', civType: 'egypt', turn: 9,
    lastPlayed: '2026-04-08T12:00:00.000Z', kind: 'manual', gameMode: 'solo', gameTitle: 'Desert Run',
  };

  async function mountSaveMode(onSaveToSlot: (slotId: string, name: string) => Promise<void> | void) {
    const container = mountContainer();
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaves.mockResolvedValue([manualSave]);
    await createSavePanel(container, storage, {
      onNewGame: () => {}, onContinue: () => {}, onLoadEntry: () => {}, onSaveToSlot,
    }, 'save');
    return {
      panel: () => document.getElementById('save-panel'),
      saveButton: () => document.querySelector<HTMLButtonElement>('#btn-save-new')!,
      overwriteButton: () => document.querySelector<HTMLButtonElement>('[data-role="overwrite-slot"]')!,
      nameInput: () => document.getElementById('new-slot-name') as HTMLInputElement,
      cancelButton: () => document.querySelector<HTMLButtonElement>('[data-role="cancel-save"]')!,
      status: () => document.querySelector<HTMLElement>('[data-role="save-status"]')!,
      error: () => document.querySelector<HTMLElement>('[data-role="save-error"]')!,
    };
  }

  it('renders an accessible status and alert region in save mode', async () => {
    const ui = await mountSaveMode(() => {});
    expect(ui.status().getAttribute('role')).toBe('status');
    expect(ui.error().getAttribute('role')).toBe('alert');
    expect(ui.error().hidden).toBe(true);
    expect(ui.cancelButton()).not.toBeNull();
  });

  it('keeps the dialog open and locked while a new save is pending, and closes once on success', async () => {
    const write = deferred();
    const onSaveToSlot = vi.fn(() => write.promise);
    const ui = await mountSaveMode(onSaveToSlot);
    ui.nameInput().value = 'Pre-war';

    ui.saveButton().click();
    ui.saveButton().click(); // rapid duplicate
    await flush();

    expect(onSaveToSlot).toHaveBeenCalledTimes(1);
    expect(onSaveToSlot).toHaveBeenCalledWith(expect.stringMatching(/^slot-/), 'Pre-war');
    expect(ui.panel()).not.toBeNull(); // old main removed it here
    expect(ui.panel()?.getAttribute('aria-busy')).toBe('true');
    expect(ui.status().textContent).toContain('Saving');
    expect(ui.saveButton().disabled).toBe(true);
    expect(ui.overwriteButton().disabled).toBe(true);
    expect(ui.cancelButton().disabled).toBe(true);
    ui.cancelButton().click(); // ignored while pending
    expect(ui.panel()).not.toBeNull();

    write.resolve();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
    expect(onSaveToSlot).toHaveBeenCalledTimes(1);
  });

  it('closes after an immediately-resolving save', async () => {
    const onSaveToSlot = vi.fn(async () => {});
    const ui = await mountSaveMode(onSaveToSlot);
    ui.saveButton().click();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
    expect(onSaveToSlot).toHaveBeenCalledTimes(1);
  });

  it('keeps name and target on rejection, shows an alert, and retries the same slot', async () => {
    const first = deferred();
    const onSaveToSlot = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(async () => {});
    const ui = await mountSaveMode(onSaveToSlot);
    ui.nameInput().value = 'Keep this name';

    ui.saveButton().click();
    first.reject(new Error('QuotaExceededError: internal detail'));
    await flush();

    expect(ui.panel()).not.toBeNull();
    expect(ui.nameInput().value).toBe('Keep this name');
    expect(ui.error().hidden).toBe(false);
    expect(ui.error().textContent).toContain('Could not save');
    expect(ui.error().textContent).not.toContain('QuotaExceededError');
    expect(ui.status().textContent).toBe('');
    expect(ui.panel()?.getAttribute('aria-busy')).toBe('false');
    expect(ui.saveButton().disabled).toBe(false);
    expect(ui.overwriteButton().disabled).toBe(false);
    expect(ui.cancelButton().disabled).toBe(false);
    expect(document.activeElement).toBe(ui.saveButton());

    ui.saveButton().click();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
    expect(onSaveToSlot).toHaveBeenCalledTimes(2);
    expect(fixtureValue(onSaveToSlot.mock.calls[1])[0]).toBe(fixtureValue(onSaveToSlot.mock.calls[0])[0]); // same slot, no second save
    expect(fixtureValue(onSaveToSlot.mock.calls[1])[1]).toBe('Keep this name');
  });

  it('lets the player edit the name before a retry but not change the target slot', async () => {
    const onSaveToSlot = vi.fn()
      .mockRejectedValueOnce(new Error('x'))
      .mockResolvedValueOnce(undefined);
    const ui = await mountSaveMode(onSaveToSlot);
    ui.nameInput().value = 'First';
    ui.saveButton().click();
    await flush();
    ui.nameInput().value = 'Second';
    ui.saveButton().click();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
    expect(fixtureValue(onSaveToSlot.mock.calls[1])[0]).toBe(fixtureValue(onSaveToSlot.mock.calls[0])[0]);
    expect(fixtureValue(onSaveToSlot.mock.calls[1])[1]).toBe('Second');
  });

  it('allows cancelling after a failure', async () => {
    const ui = await mountSaveMode(vi.fn(async () => { throw new Error('x'); }));
    ui.saveButton().click();
    await flush();
    ui.cancelButton().click();
    expect(ui.panel()).toBeNull();
  });

  it('treats a synchronously throwing callback as a recoverable failure', async () => {
    const ui = await mountSaveMode(() => { throw new Error('sync'); });
    ui.saveButton().click();
    await flush();
    expect(ui.panel()).not.toBeNull();
    expect(ui.error().hidden).toBe(false);
  });

  it('overwrite: waits for the write, targets the exact slot and name, and closes once', async () => {
    const write = deferred();
    const onSaveToSlot = vi.fn(() => write.promise);
    const ui = await mountSaveMode(onSaveToSlot);

    ui.overwriteButton().click();
    ui.overwriteButton().click();
    await flush();
    expect(onSaveToSlot).toHaveBeenCalledTimes(1);
    expect(onSaveToSlot).toHaveBeenCalledWith('slot-1', 'Manual Save');
    expect(ui.panel()).not.toBeNull();
    expect(ui.overwriteButton().disabled).toBe(true);

    write.resolve();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
  });

  it('overwrite: a rejection keeps the original slot and retries the same one without deleting anything', async () => {
    const onSaveToSlot = vi.fn()
      .mockRejectedValueOnce(new Error('QuotaExceededError'))
      .mockResolvedValueOnce(undefined);
    const ui = await mountSaveMode(onSaveToSlot);

    ui.overwriteButton().click();
    await flush();
    expect(ui.panel()).not.toBeNull();
    expect(ui.error().hidden).toBe(false);
    expect(document.activeElement).toBe(ui.overwriteButton());
    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();

    ui.overwriteButton().click();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
    expect(onSaveToSlot.mock.calls).toEqual([['slot-1', 'Manual Save'], ['slot-1', 'Manual Save']]);
    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();
  });

  it('cannot start a deletion while a save is pending', async () => {
    const write = deferred();
    const ui = await mountSaveMode(() => write.promise);
    ui.saveButton().click();
    await flush();
    document.querySelector<HTMLButtonElement>('[data-role="delete-slot"]')!.click();
    expect(document.querySelector('[data-role="delete-confirm"]')).toBeNull();
    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();
    write.resolve();
    await vi.waitFor(() => expect(ui.panel()).toBeNull());
  });

  // --- #1992: the write / retry / close sequence, model-checked -------------

  /**
   * Every sequence of Save, Overwrite, Cancel and write settlements, against the real panel. The contract (#1451):
   * a write holds the dialog open and locks every button; a second Save or Overwrite, or Cancel, does nothing
   * while it is pending; success closes the dialog once; failure keeps it with an alert and unlocks it; a retry of
   * a new save rewrites the slot its first attempt chose instead of minting another; Cancel closes when idle.
   * An exploration ends when the dialog closes.
   */
  describe('#1992 — write / retry / close, model-checked', () => {
    type Op = 'save' | 'overwrite' | 'cancel' | 'succeed' | 'fail' | 'delete' | 'delete-fail';
    type Target = 'new' | 'slot-1';
    const STEPS = 5;

    interface Observation { open: boolean; writes: string[]; alert: boolean; locked: boolean }
    /** The one storage write in flight, if any: a save and a delete never overlap. */
    interface PanelModel extends Observation { inFlight: 'none' | 'save' | 'delete' }

    function enabledOps(model: PanelModel): Op[] {
      const ops: Op[] = ['save', 'overwrite', 'cancel', 'delete'];
      if (model.inFlight === 'save') ops.push('succeed', 'fail');
      if (model.inFlight === 'delete') ops.push('delete-fail');
      return ops;
    }

    /** A closed dialog shows nothing: no alert, no locked buttons. */
    function close(model: PanelModel): void {
      model.open = false;
      model.alert = false;
      model.locked = false;
    }

    function apply(model: PanelModel, op: Op): void {
      if (op === 'save' || op === 'overwrite') {
        if (model.inFlight !== 'none') return; // locked by a save, refused during a delete
        const target: Target = op === 'save' ? 'new' : 'slot-1';
        model.writes.push(target);
        model.inFlight = 'save';
        model.locked = true;
        model.alert = false;
      } else if (op === 'cancel') {
        if (model.inFlight !== 'save') close(model);
      } else if (op === 'succeed') {
        model.inFlight = 'none';
        close(model);
      } else if (op === 'fail') {
        model.inFlight = 'none';
        model.locked = false;
        model.alert = true;
      } else if (op === 'delete') {
        // During a save every button is disabled; during a delete the confirmation can be reopened, but its
        // confirm starts nothing.
        if (model.inFlight !== 'none') return;
        model.writes.push('delete slot-1');
        model.inFlight = 'delete';
      } else {
        model.inFlight = 'none';
      }
    }

    function runModel(decide: Decide<Op>): { ops: Op[]; expected: Observation[] } {
      const model: PanelModel = { open: true, writes: [], alert: false, locked: false, inFlight: 'none' };
      const ops: Op[] = [];
      const expected: Observation[] = [];
      for (let i = 0; i < STEPS && model.open; i++) {
        const op = decide(enabledOps(model));
        ops.push(op);
        apply(model, op);
        const { inFlight: _inFlight, ...observation } = structuredClone(model);
        expected.push(observation);
      }
      return { ops, expected };
    }

    async function runReal(ops: readonly Op[]): Promise<Observation[]> {
      document.body.innerHTML = '';
      let clock = 1_000;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => ++clock);
      const log: Array<{ slotId: string } | { deleted: string }> = [];
      const saveWrites: Array<ReturnType<typeof deferred<void>>> = [];
      const deleteWrites: Array<ReturnType<typeof deferred<void>>> = [];
      mocks.deleteSaveEntry.mockReset();
      mocks.deleteSaveEntry.mockImplementation((id: string) => {
        const write = deferred();
        log.push({ deleted: id });
        deleteWrites.push(write);
        return write.promise;
      });
      const ui = await mountSaveMode(slotId => {
        const write = deferred();
        log.push({ slotId });
        saveWrites.push(write);
        return write.promise;
      });
      const newSlotIds: string[] = [];
      const label = (entry: { slotId: string } | { deleted: string }): string => {
        if ('deleted' in entry) return entry.deleted === manualSave.id ? 'delete slot-1' : `delete ${entry.deleted}`;
        const { slotId } = entry;
        if (slotId === manualSave.id) return 'slot-1';
        if (!newSlotIds.includes(slotId)) newSlotIds.push(slotId);
        return newSlotIds.indexOf(slotId) === 0 ? 'new' : `new-${newSlotIds.indexOf(slotId) + 1}`;
      };
      const observations: Observation[] = [];
      let savesSettled = 0;
      let deletesSettled = 0;
      try {
        for (const op of ops) {
          if (op === 'save') ui.saveButton().click();
          else if (op === 'overwrite') ui.overwriteButton().click();
          else if (op === 'cancel') ui.cancelButton().click();
          else if (op === 'delete') {
            document.querySelector<HTMLButtonElement>(`[data-role="delete-slot"][data-slot-id="${manualSave.id}"]`)?.click();
            document.querySelector<HTMLButtonElement>('[data-role="confirm-delete-slot"]')?.click();
          } else if (op === 'delete-fail') {
            deleteWrites[deletesSettled++]?.reject(new Error('QuotaExceededError'));
          } else {
            const pending = saveWrites[savesSettled++];
            if (op === 'succeed') pending?.resolve();
            else pending?.reject(new Error('QuotaExceededError'));
          }
          // The handlers settle on microtasks; a macrotask flush per step made this test four times slower.
          for (let tick = 0; tick < 20; tick++) await Promise.resolve();
          const panel = ui.panel();
          observations.push({
            open: panel !== null,
            writes: log.map(label),
            alert: panel !== null && !ui.error().hidden,
            locked: panel !== null && ui.saveButton().disabled && ui.cancelButton().disabled,
          });
        }
      } finally {
        now.mockRestore();
      }
      return observations;
    }

    // Bounded: every Save / Overwrite / Cancel / Delete / settlement sequence of up to STEPS operations.
    const scripts = exploreScripts<Op, ReturnType<typeof runModel>>(runModel, { maxScripts: 10_000 });

    // 1,558 sequences of up to STEPS operations at this bound; the count stays out of the name so the budget ledger's key
    // survives a change of bound.
    it('the real panel agrees with the model for every sequence of up to 5 operations, deletes included', async () => {
      expect(scripts.length).toBeGreaterThan(1_000);
      const counterexample = await minimalCounterexample(scripts, async ({ result: { ops, expected } }) => {
        const actual = await runReal(ops);
        for (const [index, want] of expected.entries()) {
          const got = actual[index]!;
          const mismatch = firstMismatch(Object.fromEntries(
            (Object.keys(want) as Array<keyof Observation>).map(key => [key, { actual: got[key], expected: want[key] }]),
          ));
          if (mismatch) return { step: index + 1, consumed: index + 1, message: `after ${ops[index]}: ${mismatch}` };
        }
        return null;
      });
      expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
    }, simTimeout(20_000));
  });
});

describe('save-panel touch targets and live search (#1932)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    mocks.listSaves.mockReset();
    mocks.listSaveEpics.mockReset();
    mocks.hasAutoSave.mockReset();
    mocks.getSaveFileAdapter.mockResolvedValue({ adapter: 'mock' });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('uses 44px touch-safe buttons, descriptive delete aria-label, and live campaign search when 2+ campaigns exist', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 12,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-1',
            name: 'Oasis Fort',
            civType: 'egypt',
            turn: 12,
            lastPlayed: '2026-04-08T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Desert Run',
          },
        ],
      },
      {
        gameId: 'game-2',
        title: 'Northern Fjords',
        latestTurn: 24,
        latestPlayed: '2026-04-09T12:00:00.000Z',
        gameMode: 'solo',
        saves: [
          {
            id: 'slot-2',
            name: 'Longship Harbor',
            civType: 'norse',
            turn: 24,
            lastPlayed: '2026-04-09T12:00:00.000Z',
            kind: 'manual',
            gameMode: 'solo',
            gameTitle: 'Northern Fjords',
          },
        ],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    for (const id of ['btn-new-game', 'btn-continue', 'btn-export-save', 'btn-import-save']) {
      const btn = document.getElementById(id) as HTMLButtonElement;
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const search = document.querySelector<HTMLInputElement>('[data-save-search="true"]')!;
    expect(search).toBeTruthy();
    expect(search.style.minHeight).toBe('44px');
    expect(document.querySelectorAll('[data-save-epic-card="true"]')).toHaveLength(2);

    // Filter campaigns live
    search.value = 'fjord';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector('[data-save-search="true"]')).toBe(search);
    expect(document.querySelectorAll('[data-save-epic-card="true"]')).toHaveLength(1);
    expect(document.querySelector('[data-save-epic-card="true"]')?.textContent).toContain('Northern Fjords');

    // No matches -> Clear search restores both campaigns
    search.value = 'zz-no-match';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelectorAll('[data-save-epic-card="true"]')).toHaveLength(0);
    const clearBtn = document.querySelector<HTMLButtonElement>('[data-save-clear-search="true"]')!;
    expect(clearBtn).toBeTruthy();
    expect(clearBtn.style.minHeight).toBe('44px');
    clearBtn.click();
    expect(search.value).toBe('');
    expect(document.querySelectorAll('[data-save-epic-card="true"]')).toHaveLength(2);

    // Open campaign -> hides search, back/load/delete buttons are 44px and delete has descriptive aria-label
    const openBtn = document.querySelector<HTMLButtonElement>('[data-role="open-epic"]')!;
    expect(openBtn.style.minHeight).toBe('44px');
    openBtn.click();
    expect(search.hidden).toBe(true);

    const backBtn = document.querySelector<HTMLButtonElement>('[data-role="back-to-epics"]')!;
    const loadBtn = document.querySelector<HTMLButtonElement>('[data-role="load-slot"]')!;
    const deleteBtn = document.querySelector<HTMLButtonElement>('[data-role="delete-slot"]')!;
    expect(backBtn.style.minHeight).toBe('44px');
    expect(loadBtn.type).toBe('button');
    expect(loadBtn.style.minHeight).toBe('44px');
    expect(deleteBtn.type).toBe('button');
    expect(deleteBtn.style.minHeight).toBe('44px');
    expect(deleteBtn.style.minWidth).toBe('44px');
    expect(deleteBtn.getAttribute('aria-label')).toBe('Delete Oasis Fort');
  });

  it('filters manual saves in save mode and keeps search hidden when 1 or fewer saves exist', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaves.mockResolvedValue([
      {
        id: 'slot-1',
        name: 'Pre-War Backup',
        civType: 'rome',
        turn: 18,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'manual',
        gameMode: 'solo',
        gameTitle: 'Roman Republic',
      },
      {
        id: 'slot-2',
        name: 'Peace Treaty',
        civType: 'rome',
        turn: 22,
        lastPlayed: '2026-04-09T12:00:00.000Z',
        kind: 'manual',
        gameMode: 'solo',
        gameTitle: 'Roman Republic',
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onSaveToSlot: () => {},
    }, 'save');

    expect((document.getElementById('new-slot-name') as HTMLInputElement).style.minHeight).toBe('44px');
    expect((document.getElementById('btn-save-new') as HTMLButtonElement).style.minHeight).toBe('44px');

    const search = document.querySelector<HTMLInputElement>('[data-save-search="true"]')!;
    expect(search).toBeTruthy();
    search.value = 'treaty';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelectorAll('[data-save-slot-card="true"]')).toHaveLength(1);
    expect(document.querySelector('[data-save-slot-card="true"]')?.textContent).toContain('Peace Treaty');
  });

  it('mounts only a single save panel when two createSavePanel calls overlap asynchronously', async () => {
    document.body.innerHTML = '';
    mocks.hasAutoSave.mockReset().mockResolvedValue(false);
    mocks.listSaveEpics.mockReset();
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveFirst!: (value: unknown[]) => void;
    let resolveSecond!: (value: unknown[]) => void;
    mocks.listSaveEpics
      .mockReturnValueOnce(new Promise<unknown[]>(resolve => { resolveFirst = resolve; }) as never)
      .mockReturnValueOnce(new Promise<unknown[]>(resolve => { resolveSecond = resolve; }) as never);

    const callbacks = { onNewGame: () => {}, onContinue: () => {}, onLoadEntry: () => {} };
    const first = createSavePanel(container, storage, callbacks);
    const second = createSavePanel(container, storage, callbacks);

    resolveSecond([{
      gameId: 'game-2',
      title: 'Second Mount Wins',
      latestTurn: 4,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo',
      saves: [],
    }]);
    await second;
    resolveFirst([{
      gameId: 'game-1',
      title: 'Stale First Mount',
      latestTurn: 1,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo',
      saves: [],
    }]);
    await first;

    expect(document.querySelectorAll('#save-panel')).toHaveLength(1);
    expect(document.body.textContent).toContain('Second Mount Wins');
    expect(document.body.textContent).not.toContain('Stale First Mount');
  });

  it('keeps the delete lock active until post-delete list refresh completes', async () => {
    document.body.innerHTML = '';
    mocks.hasAutoSave.mockReset().mockResolvedValue(false);
    mocks.listSaveEpics.mockReset();
    mocks.deleteSaveEntry.mockReset().mockResolvedValueOnce(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveRefresh!: (value: unknown[]) => void;
    const initialEpics = [{
      gameId: 'game-1',
      title: 'Desert Run',
      latestTurn: 9,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo' as const,
      saves: [{
        id: 'slot-1',
        name: 'Manual Save',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'manual' as const,
        gameMode: 'solo' as const,
        gameTitle: 'Desert Run',
      }],
    }];
    mocks.listSaveEpics
      .mockResolvedValueOnce(initialEpics)
      .mockReturnValueOnce(new Promise<unknown[]>(resolve => { resolveRefresh = resolve; }) as never);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    const confirmButton = document.querySelector<HTMLButtonElement>('[data-role="confirm-delete-slot"]')!;
    confirmButton.click();

    // Wait for deleteSaveEntry to resolve while post-delete listSaveEpics is still pending.
    await Promise.resolve();
    await Promise.resolve();
    confirmButton.disabled = false;
    confirmButton.click();
    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);

    resolveRefresh([]);
    await vi.waitFor(() => expect(document.querySelectorAll('#save-panel [data-save-slot-card="true"]')).toHaveLength(0));
  });

  it('ignores New Game while Continue is in flight and guards Export Save against concurrent clicks', async () => {
    mocks.hasAutoSave.mockReset().mockResolvedValue(true);
    mocks.listSaveEpics.mockReset().mockResolvedValue([]);
    mocks.exportMostRecentAutoSave.mockReset();
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveContinue!: () => void;
    let resolveExport!: (result: { status: 'success' }) => void;
    const onNewGame = vi.fn();
    const onContinue = vi.fn(() => new Promise<void>(resolve => { resolveContinue = resolve; }));
    mocks.exportMostRecentAutoSave.mockImplementationOnce(() => new Promise(resolve => { resolveExport = resolve; }));

    await createSavePanel(container, storage, {
      onNewGame,
      onContinue,
      onLoadEntry: () => {},
    });

    (document.querySelector('#btn-continue') as HTMLButtonElement).click();
    (document.querySelector('#btn-new-game') as HTMLButtonElement).click();
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onNewGame).not.toHaveBeenCalled();

    resolveContinue();
    await Promise.resolve();
    await Promise.resolve();

    const exportBtn = document.querySelector('#btn-export-save') as HTMLButtonElement;
    exportBtn.click();
    exportBtn.click();
    expect(mocks.exportMostRecentAutoSave).toHaveBeenCalledTimes(1);
    expect(exportBtn.disabled).toBe(true);

    resolveExport({ status: 'success' });
    await vi.waitFor(() => expect(exportBtn.disabled).toBe(false));
  });

  it('ignores Escape while delete is in flight and does not resurrect a detached save-mode panel after delete finishes', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockReset().mockResolvedValue(false);
    mocks.listSaves.mockReset().mockResolvedValue([{
      id: 'slot-1',
      name: 'Manual Save',
      civType: 'egypt',
      turn: 9,
      lastPlayed: '2026-04-08T12:00:00.000Z',
      kind: 'manual',
      gameMode: 'solo',
      gameTitle: 'Desert Run',
    }]);
    let resolveDelete!: () => void;
    mocks.deleteSaveEntry.mockReset().mockImplementationOnce(
      () => new Promise<void>(resolve => { resolveDelete = resolve; }),
    );

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onSaveToSlot: () => {},
    }, 'save');

    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    const panel = document.getElementById('save-panel')!;

    // Escape must not remove the delete-confirm region while deletion is in flight.
    panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(panel.querySelector('[data-role="delete-confirm"]')).not.toBeNull();

    // Closing the panel while delete is still in flight must not resurrect a fresh save panel when delete resolves.
    (document.querySelector('[data-role="cancel-save"]') as HTMLButtonElement).click();
    expect(document.getElementById('save-panel')).toBeNull();

    resolveDelete();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.getElementById('save-panel')).toBeNull();
  });

  it('ignores an importSaveFromFile result if the save panel was removed while the picker was open', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockReset().mockResolvedValue(false);
    mocks.listSaveEpics.mockReset().mockResolvedValue([]);
    let resolveImport!: (res: { status: 'success'; state: unknown }) => void;
    mocks.importSaveFromFile.mockReset().mockImplementationOnce(
      () => new Promise(resolve => { resolveImport = resolve as typeof resolveImport; }),
    );
    const onImportSave = vi.fn();

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onImportSave,
    });

    (document.querySelector('#btn-import-save') as HTMLButtonElement).click();
    document.getElementById('save-panel')?.remove();
    resolveImport({ status: 'success', state: {} });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onImportSave).not.toHaveBeenCalled();
  });

  it('handles a post-delete listSaveEpics failure cleanly without leaving deletion locked', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockReset().mockResolvedValue(false);
    mocks.deleteSaveEntry.mockReset().mockResolvedValue(undefined);
    mocks.listSaveEpics.mockReset()
      .mockResolvedValueOnce([{
        gameId: 'game-1',
        title: 'Desert Run',
        latestTurn: 9,
        latestPlayed: '2026-04-08T12:00:00.000Z',
        gameMode: 'solo' as const,
        saves: [{
          id: 'slot-1',
          name: 'Manual Save',
          civType: 'egypt',
          turn: 9,
          lastPlayed: '2026-04-08T12:00:00.000Z',
          kind: 'manual' as const,
          gameMode: 'solo' as const,
          gameTitle: 'Desert Run',
        }],
      }])
      .mockRejectedValueOnce(new Error('indexeddb unavailable'));

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mocks.deleteSaveEntry).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#save-panel-status')?.textContent).toBe('Save deleted, but the list could not be refreshed.');
  });

  it('ignores New Game and Continue clicks while a slot deletion is in flight', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveDelete!: () => void;
    mocks.hasAutoSave.mockReset().mockResolvedValue(true);
    mocks.deleteSaveEntry.mockReset().mockImplementationOnce(
      () => new Promise<void>(resolve => { resolveDelete = resolve; }),
    );
    mocks.listSaveEpics.mockReset().mockResolvedValue([{
      gameId: 'game-1',
      title: 'Desert Run',
      latestTurn: 9,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo' as const,
      saves: [{
        id: 'slot-1',
        name: 'Manual Save',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'manual' as const,
        gameMode: 'solo' as const,
        gameTitle: 'Desert Run',
      }],
    }]);

    const onNewGame = vi.fn();
    const onContinue = vi.fn();
    await createSavePanel(container, storage, {
      onNewGame,
      onContinue,
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    (document.querySelector('#btn-new-game') as HTMLButtonElement).click();
    (document.querySelector('#btn-continue') as HTMLButtonElement).click();

    expect(onNewGame).not.toHaveBeenCalled();
    expect(onContinue).not.toHaveBeenCalled();
    expect(document.getElementById('save-panel')).not.toBeNull();

    resolveDelete();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('ignores confirm-delete while Continue is in flight', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveContinue!: () => void;
    mocks.hasAutoSave.mockReset().mockResolvedValue(true);
    mocks.deleteSaveEntry.mockReset().mockResolvedValue(undefined);
    mocks.listSaveEpics.mockReset().mockResolvedValue([{
      gameId: 'game-1',
      title: 'Desert Run',
      latestTurn: 9,
      latestPlayed: '2026-04-08T12:00:00.000Z',
      gameMode: 'solo' as const,
      saves: [{
        id: 'slot-1',
        name: 'Manual Save',
        civType: 'egypt',
        turn: 9,
        lastPlayed: '2026-04-08T12:00:00.000Z',
        kind: 'manual' as const,
        gameMode: 'solo' as const,
        gameTitle: 'Desert Run',
      }],
    }]);

    const onContinue = vi.fn(() => new Promise<void>(resolve => {
      resolveContinue = resolve;
    }));
    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue,
      onLoadEntry: () => {},
    });

    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();
    (document.querySelector('#btn-continue') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="slot-1"]') as HTMLButtonElement).click();

    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSaveEntry).not.toHaveBeenCalled();

    resolveContinue();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('removes the Continue button in start mode after deleting the last autosave', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    mocks.hasAutoSave.mockReset()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    mocks.deleteSaveEntry.mockReset().mockResolvedValue(undefined);
    mocks.listSaveEpics.mockReset()
      .mockResolvedValueOnce([{
        gameId: 'game-auto',
        title: 'Lone Autosave',
        latestTurn: 3,
        latestPlayed: '2026-05-10T01:00:00Z',
        gameMode: 'solo' as const,
        saves: [{
          id: 'autosave:game-auto:3',
          name: 'Autosave Turn 3',
          civType: 'rome',
          turn: 3,
          lastPlayed: '2026-05-10T01:00:00Z',
          kind: 'autosave' as const,
          gameMode: 'solo' as const,
          gameId: 'game-auto',
          gameTitle: 'Lone Autosave',
        }],
      }])
      .mockResolvedValueOnce([]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
    });

    expect(document.querySelector('#btn-continue')).not.toBeNull();
    (document.querySelector('[data-role="open-epic"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="delete-slot"][data-slot-id="autosave:game-auto:3"]') as HTMLButtonElement).click();
    (document.querySelector('[data-role="confirm-delete-slot"][data-slot-id="autosave:game-auto:3"]') as HTMLButtonElement).click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(document.querySelector('#btn-continue')).toBeNull();
    expect(document.body.textContent).toContain('No saved games yet');
  });

  it('deduplicates across containers and ignores retained save/export/cancel controls after external detachment', async () => {
    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);
    mocks.hasAutoSave.mockResolvedValue(false);
    mocks.listSaves.mockResolvedValue([]);
    mocks.listSaveEpics.mockResolvedValue([]);

    const onSaveA = vi.fn();
    const onSaveB = vi.fn();
    await createSavePanel(containerA, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onSaveToSlot: onSaveA,
    }, 'save');
    const staleSaveBtn = containerA.querySelector<HTMLButtonElement>('#btn-save-new')!;

    await createSavePanel(containerB, storage, {
      onNewGame: () => {},
      onContinue: () => {},
      onLoadEntry: () => {},
      onSaveToSlot: onSaveB,
    }, 'save');

    expect(document.querySelectorAll('#save-panel')).toHaveLength(1);
    staleSaveBtn.click();
    expect(onSaveA).not.toHaveBeenCalled();

    const activePanel = containerB.querySelector<HTMLElement>('#save-panel')!;
    const activeSaveBtn = activePanel.querySelector<HTMLButtonElement>('#btn-save-new')!;
    activePanel.remove();
    activeSaveBtn.click();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onSaveB).not.toHaveBeenCalled();
  });

  it('ignores save search input while a start action is in flight', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    let resolveContinue!: () => void;
    mocks.hasAutoSave.mockResolvedValue(true);
    mocks.listSaveEpics.mockResolvedValue([
      {
        gameId: 'game-a',
        title: 'Alpha Empire',
        latestTurn: 5,
        latestPlayed: '2026-05-10T01:00:00Z',
        gameMode: 'solo' as const,
        saves: [{
          id: 'autosave:game-a:5',
          name: 'Autosave Turn 5',
          civType: 'rome',
          turn: 5,
          lastPlayed: '2026-05-10T01:00:00Z',
          kind: 'autosave' as const,
          gameMode: 'solo' as const,
          gameId: 'game-a',
          gameTitle: 'Alpha Empire',
        }],
      },
      {
        gameId: 'game-b',
        title: 'Beta Kingdom',
        latestTurn: 4,
        latestPlayed: '2026-05-09T01:00:00Z',
        gameMode: 'solo' as const,
        saves: [{
          id: 'slot-b',
          name: 'Manual Save',
          civType: 'egypt',
          turn: 4,
          lastPlayed: '2026-05-09T01:00:00Z',
          kind: 'manual' as const,
          gameMode: 'solo' as const,
          gameId: 'game-b',
          gameTitle: 'Beta Kingdom',
        }],
      },
    ]);

    await createSavePanel(container, storage, {
      onNewGame: () => {},
      onContinue: () => new Promise<void>(resolve => { resolveContinue = resolve; }),
      onLoadEntry: () => {},
    });

    (document.querySelector('#btn-continue') as HTMLButtonElement).click();
    const searchInput = document.querySelector<HTMLInputElement>('[data-save-search="true"]')!;
    searchInput.value = 'Beta';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));

    expect(document.body.textContent).toContain('Alpha Empire');
    expect(document.body.textContent).toContain('Beta Kingdom');

    resolveContinue();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('#2457 (M1.3): displays N-1 and N turns for two same-seed campaigns over real IndexedDB and preserves retry slot across repeated clicks', async () => {
    const idb = createFakeIndexedDb();
    const localStore: Record<string, string> = {};
    const fakeLocalStorage = {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: (k: string, v: string) => { localStore[k] = v; },
      removeItem: (k: string) => { delete localStore[k]; },
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const firstClient = createIsolatedSaves({ indexedDB: idb.factory, localStorage: fakeLocalStorage });
      const base = createNewGame(undefined, 'panel-shared-seed', 'small');
      const alpha5 = { ...structuredClone(base), turn: 5, playthroughId: 'pt-panel-a', commandSequence: 10, gameTitle: 'Empire Alpha' };
      const beta5 = { ...structuredClone(base), turn: 5, playthroughId: 'pt-panel-b', commandSequence: 10, gameTitle: 'Empire Beta' };
      expect(alpha5.gameId).toBe(beta5.gameId);

      await firstClient.autoSave(alpha5);
      await firstClient.autoSave(beta5);

      // Fail pt-panel-a between payload and pointer on Turn 6 while pt-panel-b commits Turn 6.
      idb.faults.throwOnRequest = (_tx, _req, key, kind) =>
        kind === 'put' && key === 'autosave-head:pt-panel-a' ? new DOMException('abort-pointer', 'AbortError') : undefined;
      await expect(
        firstClient.autoSave({ ...structuredClone(alpha5), turn: 6, commandSequence: 11 }),
      ).rejects.toThrow(/AbortError/);
      await firstClient.autoSave({ ...structuredClone(beta5), turn: 6, commandSequence: 11 });
      idb.faults.throwOnRequest = undefined;

      // Reopen a fresh DB client and render the real start Save Panel.
      const reopenedIdb = createFakeIndexedDb(idb.committed);
      const freshClient = createIsolatedSaves({ indexedDB: reopenedIdb.factory, localStorage: fakeLocalStorage });
      const realPanelStorage: SavePanelStorage = {
        listSaves: opts => freshClient.listSaves(opts),
        listSaveEpics: () => freshClient.listSaveEpics(),
        hasAutoSave: () => freshClient.hasAutoSave(),
        deleteSaveEntry: (id, kind) => freshClient.deleteSaveEntry(id, kind),
        exportMostRecentAutoSaveToFile: async () => ({ status: 'cancelled' }),
        importSaveFromFile: async () => ({ status: 'cancelled' }),
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      let releaseLoad!: () => void;
      const loadedChoices: Array<{ id: string; kind: 'manual' | 'autosave' }> = [];
      await createSavePanel(container, realPanelStorage, {
        onNewGame: () => {},
        onContinue: () => {},
        onLoadEntry: async source => {
          loadedChoices.push(source);
          await new Promise<void>(resolve => { releaseLoad = resolve; });
        },
      }, 'start');

      const cards = Array.from(document.querySelectorAll<HTMLElement>('#save-panel [data-save-epic-card="true"]'));
      expect(cards).toHaveLength(2);
      const alphaCard = cards.find(c => c.textContent?.includes('Empire Alpha'))!;
      const betaCard = cards.find(c => c.textContent?.includes('Empire Beta'))!;
      expect(alphaCard.textContent).toContain('Latest turn 5');
      expect(betaCard.textContent).toContain('Latest turn 6');

      // Open Alpha and click its autosave Load button repeatedly while load is pending -> single call on exact slot.
      alphaCard.querySelector<HTMLButtonElement>('[data-role="open-epic"]')!.click();
      const loadBtn = document.querySelector<HTMLButtonElement>('[data-role="load-slot"][data-slot-id="autosave:pt-panel-a:5"]')!;
      expect(loadBtn).not.toBeNull();
      loadBtn.click();
      loadBtn.click();
      loadBtn.click();
      expect(loadedChoices).toEqual([{ id: 'autosave:pt-panel-a:5', kind: 'autosave' }]);
      releaseLoad();
      await new Promise(resolve => setTimeout(resolve, 0));

      // Save mode: fail first manual save, click Save again to retry -> same chosen slot id, persisted to IndexedDB.
      document.body.innerHTML = '';
      const saveContainer = document.createElement('div');
      document.body.appendChild(saveContainer);
      const attemptedSlots: string[] = [];
      let failOnce = true;
      let resolveFirstSave!: () => void;
      const firstSaveSettled = new Promise<void>(resolve => { resolveFirstSave = resolve; });
      let resolveSecondSave!: () => void;
      const secondSaveSettled = new Promise<void>(resolve => { resolveSecondSave = resolve; });
      await createSavePanel(saveContainer, realPanelStorage, {
        onNewGame: () => {},
        onContinue: () => {},
        onLoadEntry: () => {},
        onSaveToSlot: async (slotId, name) => {
          attemptedSlots.push(slotId);
          if (failOnce) {
            failOnce = false;
            try {
              throw new DOMException('quota', 'QuotaExceededError');
            } finally {
              resolveFirstSave();
            }
          }
          try {
            await freshClient.saveGame(slotId, name, alpha5);
          } finally {
            resolveSecondSave();
          }
        },
      }, 'save');

      const nameInput = document.querySelector<HTMLInputElement>('#new-slot-name')!;
      nameInput.value = 'Alpha Checkpoint';
      const saveBtn = document.querySelector<HTMLButtonElement>('#btn-save-new')!;
      saveBtn.click();
      await firstSaveSettled;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(document.querySelector('#save-panel')).not.toBeNull();
      expect(document.querySelector('[data-role="save-error"]')?.textContent).toContain('Could not save');

      saveBtn.click();
      await secondSaveSettled;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(attemptedSlots).toHaveLength(2);
      expect(attemptedSlots[0]).toBe(attemptedSlots[1]);
      expect((await freshClient.loadGame(attemptedSlots[0]!))?.playthroughId).toBe('pt-panel-a');
    } finally {
      vi.restoreAllMocks();
    }
  // 2.3 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  }, simTimeout(2_500));

  it('displays visible boot recovery and corrupt-backup warning banners in the start save panel (#2458)', async () => {
    const localStore: Record<string, string> = {};
    const fakeLocalStorage = {
      getItem: (k: string) => localStore[k] ?? null,
      setItem: (k: string, v: string) => { localStore[k] = v; },
      removeItem: (k: string) => { delete localStore[k]; },
    };
    const idb = createFakeIndexedDb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const saves = createIsolatedSaves({ indexedDB: idb.factory, localStorage: fakeLocalStorage });
      const base = createNewGame(undefined, 'panel-m14-seed', 'small');
      await saves.autoSave({ ...structuredClone(base), playthroughId: 'pt-panel-emg', gameTitle: 'Solara 🏛️', turn: 5, commandSequence: 1 });
      const captured = saves.saveEmergencyCapsuleSync({
        ...structuredClone(base),
        playthroughId: 'pt-panel-emg',
        gameTitle: 'Solara 🏛️',
        turn: 6,
        commandSequence: 2,
      });
      expect(captured.ok).toBe(true);

      // Fresh client boot -> SavePanel lists promoted Turn 6 and shows visible recovery banner
      const freshIdb = createFakeIndexedDb(idb.committed);
      const freshSaves = createIsolatedSaves({ indexedDB: freshIdb.factory, localStorage: fakeLocalStorage });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const panelStorage: SavePanelStorage = {
        listSaves: opts => freshSaves.listSaves(opts),
        listSaveEpics: () => freshSaves.listSaveEpics(),
        deleteSaveEntry: (id, kind) => freshSaves.deleteSaveEntry(id, kind),
        hasAutoSave: () => freshSaves.hasAutoSave(),
        exportMostRecentAutoSaveToFile: async () => ({ status: 'cancelled' }),
        importSaveFromFile: async () => ({ status: 'cancelled' }),
        consumeEmergencyRecoveryNotice: () => freshSaves.consumeEmergencyRecoveryNotice(),
      };

      await createSavePanel(container, panelStorage, {
        onNewGame: vi.fn(),
        onContinue: vi.fn(),
        onLoadEntry: vi.fn(),
      }, 'start');

      const recoveredBanner = container.querySelector<HTMLElement>('[data-role="recovery-notice"]');
      expect(recoveredBanner?.dataset.recoveryKind).toBe('recovered');
      expect(recoveredBanner?.getAttribute('role')).toBe('status');
      expect(recoveredBanner?.textContent).toContain('Turn 6');
      expect(container.textContent).toContain('Turn 6');

      // Inject a truncated/corrupt capsule and remount -> shows visible alert warning while keeping Turn 6 intact
      localStore[freshSaves.EMERGENCY_AUTOSAVE_KEY] = 'CQEC1:corrupt-truncated-stream';
      await createSavePanel(container, panelStorage, {
        onNewGame: vi.fn(),
        onContinue: vi.fn(),
        onLoadEntry: vi.fn(),
      }, 'start');

      const warningBanner = container.querySelector<HTMLElement>('[data-role="recovery-notice"]');
      expect(warningBanner?.dataset.recoveryKind).toBe('corrupt-ignored');
      expect(warningBanner?.getAttribute('role')).toBe('alert');
      expect(warningBanner?.textContent).toContain('ignored');
      expect(container.textContent).toContain('Latest turn 6');
      container.remove();
    } finally {
      vi.restoreAllMocks();
    }
  // 2.3 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  }, simTimeout(2_500));
});

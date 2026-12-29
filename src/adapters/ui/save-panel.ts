import type { SaveSlotMeta } from '@/core/types';
import type { SaveEpic } from '@/application/ports';
import { markModal } from '@/adapters/ui/modal-contract';
import { appendElement, appendText } from '@/adapters/ui/dom-text';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { reportHandledFailure } from '@/application/diagnostics-journal';
import { createGuardedAsyncAction } from '@/adapters/ui/guarded-async-action';
import type { SavePanelCallbacks, SavePanelStorage } from '@/application/campaign-entry-panel-views';

export type { SavePanelCallbacks, SavePanelStorage } from '@/application/campaign-entry-panel-views';



let savePanelMountGeneration = 0;

export async function createSavePanel(
  container: HTMLElement,
  storage: SavePanelStorage,
  callbacks: SavePanelCallbacks,
  mode: 'start' | 'save' = 'start',
): Promise<void> {
  const mountGeneration = ++savePanelMountGeneration;
  container.querySelector('#save-panel')?.remove();
  document.getElementById('save-panel')?.remove();

  const panel = document.createElement('div');
  panel.id = 'save-panel';
  // The start screen has no game behind it, only the empty in-game toolbar, which showed through
  // as a ghost (#1692); in-game it stays slightly translucent over the map.
  const background = mode === 'start' ? 'rgb(10,10,30)' : 'rgba(10,10,30,0.97)';
  panel.style.cssText = `position:absolute;top:0;left:0;right:0;bottom:0;background:${background};z-index:60;overflow-y:auto;padding:16px;`;

  const epics = mode === 'start' ? await storage.listSaveEpics() : [];
  if (mountGeneration !== savePanelMountGeneration) return;
  const saves = mode === 'save'
    ? (await storage.listSaves({ includeAutoSave: false })).filter(save => save.kind !== 'autosave')
    : [];
  if (mountGeneration !== savePanelMountGeneration) return;
  const hasAuto = await storage.hasAutoSave();
  if (mountGeneration !== savePanelMountGeneration) return;
  const recoveryNotice = mode === 'start' ? (storage.consumeEmergencyRecoveryNotice?.() ?? null) : null;
  container.querySelector('#save-panel')?.remove();
  document.getElementById('save-panel')?.remove();
  let activeGameId: string | null = null;
  let wasConnected = false;
  const isPanelMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  // At most one storage write at a time (#1992): saving and deleting are one state, never two flags that could both
  // be set. Declared above search and start actions so search/New Game/Continue/Import respect an in-flight delete/save.
  let mutation: SavePanelMutation = { kind: 'idle' };
  type StartActionState = 'idle' | 'starting';
  let startActionState: StartActionState = 'idle';

  const root = appendElement(panel, 'div', 'max-width:400px;margin:0 auto;');
  appendText(root, 'h1', 'Conquestoria', 'text-align:center;color:#e8c170;font-size:22px;margin-bottom:4px;');
  appendText(root, 'p', 'Build your civilization', 'text-align:center;font-size:11px;opacity:0.75;margin-bottom:20px;');
  if (mode === 'start') appendStartButtons(root, hasAuto);
  if (recoveryNotice) {
    const isWarning = recoveryNotice.kind !== 'recovered';
    const banner = appendText(
      root,
      'div',
      recoveryNotice.message,
      isWarning
        ? 'margin-top:8px;padding:10px 12px;border-radius:8px;background:rgba(240,160,96,0.14);border:1px solid rgba(240,160,96,0.45);color:#f0a060;font-size:12px;text-align:center;'
        : 'margin-top:8px;padding:10px 12px;border-radius:8px;background:rgba(232,193,112,0.14);border:1px solid rgba(232,193,112,0.45);color:#e8c170;font-size:12px;text-align:center;',
    );
    banner.dataset.role = 'recovery-notice';
    banner.dataset.recoveryKind = recoveryNotice.kind;
    banner.setAttribute('role', isWarning ? 'alert' : 'status');
    banner.setAttribute('aria-live', isWarning ? 'assertive' : 'polite');
  }
  const body = appendElement(root, 'div', 'margin-top:16px;');
  appendText(body, 'div', mode === 'save' ? 'Save Game' : 'Saved Games', 'font-size:14px;color:#e8c170;margin-bottom:8px;')
    .id = 'save-panel-heading';
  if (mode === 'save') {
    appendNewSlotInput(body);
    appendSaveStatusRegions(body);
  }
  appendElement(body, 'div', 'display:flex;flex-direction:column;gap:8px;').id = 'save-slots';
  if (mode === 'start') appendBackupButtons(root);
  if (mode === 'save') {
    const cancel = createGameButton('Cancel', 'ghost');
    cancel.dataset.role = 'cancel-save';
    cancel.style.width = '100%';
    cancel.style.marginTop = '16px';
    root.appendChild(cancel);
  }

  const saveSlots = panel.querySelector('#save-slots');
  const heading = panel.querySelector('#save-panel-heading');
  let searchQuery = '';
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.dataset.saveSearch = 'true';
  searchInput.placeholder = mode === 'save' ? 'Search saves...' : 'Search campaigns...';
  searchInput.setAttribute('aria-label', mode === 'save' ? 'Search saves' : 'Search campaigns');
  searchInput.style.cssText = 'min-height:44px;padding:0 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:white;font-size:13px;width:100%;box-sizing:border-box;margin-bottom:10px;';

  const syncSearchVisibility = (show: boolean): void => {
    if (!saveSlots?.parentElement) return;
    if (show) {
      if (!searchInput.isConnected) {
        saveSlots.parentElement.insertBefore(searchInput, saveSlots);
      }
      searchInput.hidden = false;
    } else if (searchInput.isConnected) {
      searchInput.hidden = true;
    }
  };

  const renderEmpty = (message: string): void => {
    if (!saveSlots) return;
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:12px;opacity:0.75;text-align:center;padding:16px;';
    empty.textContent = message;
    saveSlots.appendChild(empty);
  };
  const renderNoSearchMatches = (): void => {
    if (!saveSlots) return;
    const empty = document.createElement('div');
    empty.dataset.saveEmptySearch = 'true';
    empty.style.cssText = 'font-size:12px;opacity:0.85;text-align:center;padding:16px;display:flex;flex-direction:column;align-items:center;gap:10px;';
    const msg = document.createElement('div');
    msg.textContent = 'No saved games match your search.';
    empty.appendChild(msg);
    const clearBtn = createGameButton('Clear search', 'secondary');
    clearBtn.dataset.saveClearSearch = 'true';
    clearBtn.addEventListener('click', () => {
      if (!isPanelMounted() || mutation.kind !== 'idle' || startActionState !== 'idle') return;
      searchQuery = '';
      searchInput.value = '';
      if (mode === 'save') renderSaveMode();
      else renderEpicList(epics);
    });
    empty.appendChild(clearBtn);
    saveSlots.appendChild(empty);
  };
  const renderSaveMode = (): void => {
    if (!saveSlots) return;
    syncSearchVisibility(saves.length > 1);
    saveSlots.textContent = '';
    if (saves.length === 0) {
      renderEmpty('No saved games yet');
      return;
    }
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? saves.filter(save =>
          `${save.name} ${save.gameTitle ?? ''} ${save.civType} turn ${save.turn} ${save.playerNames?.join(' ') ?? ''}`
            .toLowerCase()
            .includes(q),
        )
      : saves;
    if (filtered.length === 0) {
      renderNoSearchMatches();
      return;
    }
    for (const save of filtered) {
      saveSlots.appendChild(createSlotCard(save, 'save'));
    }
  };
  const renderEpicList = (items: SaveEpic[]): void => {
    if (!saveSlots) return;
    activeGameId = null;
    if (heading) heading.textContent = 'Saved Games';
    syncSearchVisibility(items.length > 1);
    saveSlots.textContent = '';
    if (items.length === 0) {
      renderEmpty('No saved games yet');
      return;
    }
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? items.filter(epic =>
          `${epic.title} ${epic.gameMode} ${epic.playerNames?.join(' ') ?? ''} turn ${epic.latestTurn}`
            .toLowerCase()
            .includes(q),
        )
      : items;
    if (filtered.length === 0) {
      renderNoSearchMatches();
      return;
    }
    for (const epic of filtered) {
      saveSlots.appendChild(createEpicCard(epic));
    }
  };
  const renderEpicDetail = (epic: SaveEpic): void => {
    if (!saveSlots) return;
    activeGameId = epic.gameId;
    if (heading) heading.textContent = epic.title;
    syncSearchVisibility(false);
    saveSlots.textContent = '';
    const back = document.createElement('button');
    back.type = 'button';
    back.dataset.role = 'back-to-epics';
    back.style.cssText = 'align-self:flex-start;min-height:44px;padding:0 12px;border-radius:6px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:white;font-size:12px;cursor:pointer;';
    back.textContent = 'Back to campaigns';
    saveSlots.appendChild(back);

    if (epic.saves.length === 0) {
      renderEmpty('No saved games yet');
      return;
    }
    for (const save of epic.saves) {
      saveSlots.appendChild(createSlotCard(save, 'start'));
    }
  };

  searchInput.addEventListener('input', () => {
    if (!isPanelMounted() || mutation.kind !== 'idle' || startActionState !== 'idle') return;
    searchQuery = searchInput.value;
    if (mode === 'save') renderSaveMode();
    else renderEpicList(epics);
  });

  if (mode === 'save') renderSaveMode();
  else renderEpicList(epics);

  // #1459: the main menu and the save dialog use the shared focus contract. The menu has no dismissal (it is the
  // bottom screen); the save dialog answers Escape with its Cancel button.
  markModal(panel, {
    cancel: panel.querySelector<HTMLElement>('[data-role="cancel-save"]') ?? undefined,
    initialFocus: panel.querySelector<HTMLElement>(mode === 'save' ? '#new-slot-name' : '#btn-new-game') ?? undefined,
  });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  const status = panel.querySelector('#save-panel-status');
  const setStatus = (message: string): void => {
    if (status) {
      status.textContent = message;
    }
  };

  const runStartAction = async (
    invoker: HTMLButtonElement,
    action: () => Promise<void> | void,
  ): Promise<void> => {
    if (!isPanelMounted() || invoker.disabled || startActionState !== 'idle' || mutation.kind !== 'idle') return;
    startActionState = 'starting';
    invoker.disabled = true;
    invoker.setAttribute('aria-busy', 'true');
    setStatus('');
    try {
      await action();
    } catch (error) {
      reportHandledFailure(error, 'save-panel:load-campaign');
      if (isPanelMounted()) {
        setStatus('Could not load this campaign. Please try again.');
      }
    } finally {
      startActionState = 'idle';
      if (invoker.isConnected) {
        invoker.disabled = false;
        invoker.removeAttribute('aria-busy');
      }
    }
  };

  // Bind events
  panel.querySelector('#btn-new-game')?.addEventListener('click', () => {
    if (!isPanelMounted() || startActionState !== 'idle' || mutation.kind !== 'idle') return;
    panel.remove();
    callbacks.onNewGame();
  });

  panel.querySelector<HTMLButtonElement>('#btn-continue')?.addEventListener('click', event => {
    const invoker = event.currentTarget as HTMLButtonElement;
    void runStartAction(invoker, () => callbacks.onContinue(invoker));
  });

  // Guarded save (#1451): the panel stays up until the write fulfils, a
  // rejection keeps it (with the name, target and an alert) for retry/cancel,
  // and a second click while pending is ignored.
  let lastSaveInvoker: HTMLElement | null = null;
  const saveStatus = panel.querySelector<HTMLElement>('[data-role="save-status"]');
  const saveError = panel.querySelector<HTMLElement>('[data-role="save-error"]');
  const saveAction = mode === 'save' && saveStatus && saveError
    ? createGuardedAsyncAction({
        controls: () => Array.from(panel.querySelectorAll<HTMLButtonElement>('button')),
        busyTarget: panel,
        status: saveStatus,
        error: saveError,
        pendingMessage: 'Saving…',
        failureMessage: 'Could not save your game. Your campaign is unchanged. Please try again or cancel.',
        focusOnError: () => lastSaveInvoker,
        diagnosticsContext: 'save-panel:save-slot',
        diagnosticsKind: 'save-failure',
      })
    : null;
  // The new-save target is fixed on the first attempt so a retry rewrites the
  // same slot instead of minting a second one.
  let newSlotTarget: { id: string; fallbackName: string } | null = null;

  const runSave = async (invoker: HTMLButtonElement, slotId: string, name: string): Promise<void> => {
    if (!isPanelMounted() || !saveAction || mutation.kind !== 'idle') return;
    lastSaveInvoker = invoker;
    mutation = { kind: 'saving' };
    let saved = false;
    try {
      saved = await saveAction.run(() => callbacks.onSaveToSlot?.(slotId, name));
    } finally {
      mutation = { kind: 'idle' };
    }
    if (saved && isPanelMounted()) panel.remove();
  };

  panel.querySelector<HTMLButtonElement>('#btn-save-new')?.addEventListener('click', event => {
    if (!isPanelMounted()) return;
    const invoker = event.currentTarget as HTMLButtonElement;
    const input = panel.querySelector<HTMLInputElement>('#new-slot-name');
    newSlotTarget ??= { id: `slot-${Date.now()}`, fallbackName: `Save ${Date.now()}` };
    const name = input?.value.trim() || newSlotTarget.fallbackName;
    void runSave(invoker, newSlotTarget.id, name);
  });

  panel.querySelector<HTMLButtonElement>('[data-role="cancel-save"]')?.addEventListener('click', () => {
    if (!isPanelMounted() || mutation.kind === 'saving') return;
    panel.remove();
  });

  // Export save
  type ExportSaveState = 'idle' | 'exporting';
  let exportSaveState: ExportSaveState = 'idle';
  const exportBtn = panel.querySelector<HTMLButtonElement>('#btn-export-save');
  exportBtn?.addEventListener('click', () => {
    if (!isPanelMounted() || exportSaveState !== 'idle') return;
    exportSaveState = 'exporting';
    exportBtn.disabled = true;
    setStatus('');
    void storage.exportMostRecentAutoSaveToFile()
      .then(result => {
        if (!isPanelMounted()) return;
        if (result.status === 'error') {
          reportHandledFailure(new Error(result.message), 'save-panel:export-save', 'save-failure');
          setStatus(result.message);
        }
      })
      .catch(error => {
        reportHandledFailure(error, 'save-panel:export-save', 'save-failure');
        if (isPanelMounted()) setStatus('Could not export save.');
      })
      .finally(() => {
        exportSaveState = 'idle';
        if (exportBtn.isConnected) exportBtn.disabled = false;
      });
  });

  // Import save
  panel.querySelector<HTMLButtonElement>('#btn-import-save')?.addEventListener('click', event => {
    const invoker = event.currentTarget as HTMLButtonElement;
    void runStartAction(invoker, async () => {
      const result = await storage.importSaveFromFile();
      if (!isPanelMounted()) return;
      if (result.status === 'cancelled') {
        return;
      }
      if (result.status === 'error') {
        reportHandledFailure(new Error(result.message), 'save-panel:import-save', 'save-failure');
        setStatus(result.message);
        return;
      }
      await callbacks.onImportSave?.(result.state, invoker);
    });
  });

  // Destructive confirmation (#1458): a save is only removed after a second,
  // deliberate confirmation tied to the exact selected row.
  const cancelDeleteConfirmation = (region: HTMLElement): void => {
    const card = region.closest<HTMLElement>('[data-save-slot-card="true"]');
    region.remove();
    card?.querySelector<HTMLButtonElement>('[data-role="delete-slot"]')?.focus();
  };

  const openDeleteConfirmation = (card: HTMLElement, deletion: PendingDeletion): void => {
    panel.querySelectorAll<HTMLElement>('[data-role="delete-confirm"]').forEach(node => node.remove());
    const region = createDeleteConfirmation(deletion);
    card.appendChild(region);
    region.querySelector<HTMLButtonElement>('[data-role="cancel-delete-slot"]')?.focus();
  };

  const performDelete = async (
    confirmButton: HTMLButtonElement,
    deletion: { id: string; kind: 'manual' | 'autosave' },
  ): Promise<void> => {
    if (!isPanelMounted() || mutation.kind !== 'idle' || startActionState !== 'idle') return;
    const region = confirmButton.closest<HTMLElement>('[data-role="delete-confirm"]');
    if (!region) return;

    mutation = { kind: 'deleting' };
    const cancelButton = region.querySelector<HTMLButtonElement>('[data-role="cancel-delete-slot"]');
    const progress = region.querySelector<HTMLElement>('[data-role="delete-progress"]');
    const error = region.querySelector<HTMLElement>('[data-role="delete-error"]');
    confirmButton.disabled = true;
    confirmButton.setAttribute('aria-busy', 'true');
    if (cancelButton) cancelButton.disabled = true;
    if (progress) progress.hidden = false;
    if (error) {
      error.hidden = true;
      error.textContent = '';
    }
    region.setAttribute('aria-busy', 'true');

    try {
      try {
        await storage.deleteSaveEntry(deletion.id, deletion.kind);
      } catch {
        // Keep the row, surface a retryable error, and never imply success.
        if (isPanelMounted()) {
          if (error) {
            error.textContent = 'Could not delete this save. Please try again.';
            error.hidden = false;
          }
          confirmButton.disabled = false;
          confirmButton.removeAttribute('aria-busy');
          if (cancelButton) cancelButton.disabled = false;
          if (progress) progress.hidden = true;
          region.setAttribute('aria-busy', 'false');
        }
        return;
      }

      try {
        if (mode === 'start') {
          const refreshedEpics = await storage.listSaveEpics();
          const refreshedHasAuto = deletion.kind === 'autosave' ? await storage.hasAutoSave() : true;
          if (!isPanelMounted()) return;
          if (deletion.kind === 'autosave' && !refreshedHasAuto) {
            panel.querySelector('#btn-continue')?.remove();
          }
          epics.splice(0, epics.length, ...refreshedEpics);
          const refreshedActive = activeGameId ? epics.find(epic => epic.gameId === activeGameId) : null;
          if (refreshedActive) renderEpicDetail(refreshedActive);
          else renderEpicList(epics);
          return;
        }
        if (!isPanelMounted()) return;
        panel.remove();
        await createSavePanel(container, storage, callbacks, mode);
      } catch (refreshError) {
        reportHandledFailure(refreshError, 'save-panel:refresh-after-delete', 'save-failure');
        if (isPanelMounted()) {
          setStatus('Save deleted, but the list could not be refreshed.');
        }
      }
    } finally {
      mutation = { kind: 'idle' };
    }
  };

  panel.addEventListener('keydown', event => {
    if (!isPanelMounted() || event.key !== 'Escape') return;
    const region = panel.querySelector<HTMLElement>('[data-role="delete-confirm"]');
    if (!region) return;
    event.preventDefault();
    if (mutation.kind !== 'idle') return;
    cancelDeleteConfirmation(region);
  });

  const handlePanelClick = async (event: Event): Promise<void> => {
    if (!isPanelMounted()) return;
    const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-role]');
    if (!target) return;

    const slotId = target.dataset.slotId;
    const slotKind = target.dataset.slotKind as 'manual' | 'autosave' | undefined;
    const gameId = target.dataset.gameId;
    const role = target.dataset.role;

    if (role === 'open-epic' && gameId) {
      if (mutation.kind !== 'idle' || startActionState !== 'idle') return;
      const epic = epics.find(candidate => candidate.gameId === gameId);
      if (epic) renderEpicDetail(epic);
      return;
    }

    if (role === 'back-to-epics') {
      if (mutation.kind !== 'idle' || startActionState !== 'idle') return;
      renderEpicList(epics);
      return;
    }

    if (role === 'load-slot' && slotId && slotKind) {
      if (mutation.kind !== 'idle') return;
      await runStartAction(
        target,
        () => callbacks.onLoadEntry({ id: slotId, kind: slotKind }, target),
      );
      return;
    }

    if (role === 'overwrite-slot' && slotId) {
      await runSave(target, slotId, target.dataset.slotName ?? '');
      return;
    }

    if (role === 'delete-slot' && slotId && slotKind) {
      if (mutation.kind !== 'idle' || startActionState !== 'idle') return;
      const card = target.closest<HTMLElement>('[data-save-slot-card="true"]');
      if (!card) return;
      openDeleteConfirmation(card, {
        id: slotId,
        kind: slotKind,
        name: target.dataset.slotName ?? '',
        turn: target.dataset.slotTurn ?? '',
        gameTitle: target.dataset.slotGameTitle,
      });
      return;
    }

    if (role === 'cancel-delete-slot') {
      if (mutation.kind !== 'idle') return;
      const region = target.closest<HTMLElement>('[data-role="delete-confirm"]');
      if (region) cancelDeleteConfirmation(region);
      return;
    }

    if (role === 'confirm-delete-slot' && slotId && slotKind) {
      await performDelete(target, { id: slotId, kind: slotKind });
    }
  };

  panel.addEventListener('click', event => {
    void handlePanelClick(event);
  });
}

/** The save panel's own buttons, with the ids its click handler dispatches on. */
function appendPanelButton(parent: HTMLElement, id: string, label: string, style: string): void {
  const button = document.createElement('button');
  button.style.cssText = style;
  button.id = id;
  button.type = 'button';
  button.textContent = label;
  parent.appendChild(button);
}

function appendStartButtons(parent: HTMLElement, hasAuto: boolean): void {
  const row = appendElement(parent, 'div', 'display:flex;gap:8px;justify-content:center;margin-bottom:12px;');
  appendPanelButton(row, 'btn-new-game', 'New Game',
    'min-height:44px;padding:12px 24px;border-radius:10px;background:#e8c170;border:none;color:#1a1a2e;font-weight:bold;font-size:14px;cursor:pointer;');
  if (hasAuto) {
    appendPanelButton(row, 'btn-continue', 'Continue',
      'min-height:44px;padding:12px 24px;border-radius:10px;background:#2f6fb0;border:none;color:white;font-weight:bold;font-size:14px;cursor:pointer;');
  }
}

function appendBackupButtons(parent: HTMLElement): void {
  const section = appendElement(parent, 'div', 'margin-top:24px;border-top:1px solid rgba(255,255,255,0.08);padding-top:16px;');
  appendText(section, 'div', 'Backup & Restore', 'font-size:11px;color:rgba(255,255,255,0.7);text-align:center;margin-bottom:8px;');
  const row = appendElement(section, 'div', 'display:flex;gap:8px;justify-content:center;');
  const style = 'min-height:44px;padding:8px 16px;border-radius:8px;background:rgba(255,255,255,0.1);border:1px solid rgba(255,255,255,0.2);color:white;font-size:12px;cursor:pointer;';
  appendPanelButton(row, 'btn-export-save', 'Export Save', style);
  appendPanelButton(row, 'btn-import-save', 'Import Save', style);
  const status = appendElement(section, 'div', 'min-height:16px;margin-top:8px;text-align:center;font-size:11px;color:#f0a060;');
  status.id = 'save-panel-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
}

function appendSaveStatusRegions(parent: HTMLElement): void {
  const status = appendElement(parent, 'div', 'min-height:16px;margin-bottom:8px;font-size:12px;color:#e8c170;');
  status.id = 'save-panel-status';
  status.dataset.role = 'save-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const error = appendElement(parent, 'div', 'margin-bottom:8px;font-size:12px;color:#f0a060;');
  error.dataset.role = 'save-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
}

function appendNewSlotInput(parent: HTMLElement): void {
  const row = appendElement(parent, 'div', 'display:flex;gap:8px;margin-bottom:12px;');
  const input = appendElement(row, 'input', 'flex:1;min-height:44px;padding:8px 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.1);color:white;font-size:13px;');
  input.id = 'new-slot-name';
  input.type = 'text';
  input.setAttribute('aria-label', 'Save name');
  input.placeholder = 'Save name...';
  appendPanelButton(row, 'btn-save-new', 'Save',
    'min-height:44px;padding:8px 16px;border-radius:8px;background:#3f7a2a;border:none;color:white;font-weight:bold;cursor:pointer;');
}

function createEpicCard(epic: SaveEpic): HTMLElement {
  const card = document.createElement('div');
  card.dataset.saveEpicCard = 'true';
  card.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;display:flex;align-items:center;gap:10px;';

  const content = document.createElement('div');
  content.style.cssText = 'flex:1;';

  const title = document.createElement('div');
  title.style.cssText = 'font-size:13px;font-weight:bold;';
  title.textContent = epic.title;
  content.appendChild(title);

  const date = new Date(epic.latestPlayed);
  const dateStr = date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const meta = document.createElement('div');
  meta.style.cssText = 'font-size:11px;opacity:0.75;';
  const modeText = epic.gameMode === 'hotseat' ? `Hot Seat (${epic.playerNames?.join(', ') ?? ''})` : 'Solo';
  meta.textContent = `Latest turn ${epic.latestTurn} · ${epic.saves.length} save${epic.saves.length === 1 ? '' : 's'} · ${modeText} · ${dateStr}`;
  content.appendChild(meta);
  card.appendChild(content);

  const open = document.createElement('button');
  open.type = 'button';
  open.dataset.role = 'open-epic';
  open.dataset.gameId = epic.gameId;
  open.style.cssText = 'min-height:44px;min-width:44px;padding:0 14px;border-radius:6px;background:#2f6fb0;border:none;color:white;font-size:12px;cursor:pointer;';
  open.textContent = 'Open';
  card.appendChild(open);

  return card;
}

function createSlotCard(save: SaveSlotMeta, mode: 'start' | 'save'): HTMLElement {
  const card = document.createElement('div');
  card.dataset.saveSlotCard = 'true';
  card.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:8px;';

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;gap:10px;';

  const content = document.createElement('div');
  content.style.cssText = 'flex:1;';

  const name = document.createElement('div');
  name.style.cssText = 'font-size:13px;font-weight:bold;';
  name.textContent = save.name;
  content.appendChild(name);

  if (save.gameTitle) {
    const title = document.createElement('div');
    title.style.cssText = 'font-size:11px;color:#e8c170;opacity:0.9;';
    title.textContent = save.gameTitle;
    content.appendChild(title);
  }

  const date = new Date(save.lastPlayed);
  const dateStr = date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const meta = document.createElement('div');
  meta.style.cssText = 'font-size:11px;opacity:0.75;';
  meta.textContent = `Turn ${save.turn} · ${save.gameMode === 'hotseat' ? `Hot Seat (${save.playerNames?.join(', ') ?? ''})` : save.civType} · ${dateStr}`;
  content.appendChild(meta);
  row.appendChild(content);

  const buttons = document.createElement('div');
  buttons.style.cssText = 'display:flex;gap:6px;';

  const primaryButton = document.createElement('button');
  primaryButton.type = 'button';
  primaryButton.dataset.role = mode === 'start' ? 'load-slot' : 'overwrite-slot';
  primaryButton.dataset.slotId = save.id;
  primaryButton.dataset.slotKind = save.kind === 'autosave' ? 'autosave' : 'manual';
  primaryButton.dataset.slotName = save.name;
  primaryButton.style.cssText = mode === 'start'
    ? 'min-height:44px;min-width:44px;padding:0 14px;border-radius:6px;background:#2f6fb0;border:none;color:white;font-size:12px;cursor:pointer;'
    : 'min-height:44px;min-width:44px;padding:0 14px;border-radius:6px;background:#3f7a2a;border:none;color:white;font-size:12px;cursor:pointer;';
  primaryButton.textContent = mode === 'start' ? 'Load' : 'Overwrite';
  buttons.appendChild(primaryButton);

  const deleteButton = createGameButton('✕', 'danger');
  deleteButton.dataset.role = 'delete-slot';
  deleteButton.dataset.slotId = save.id;
  deleteButton.dataset.slotKind = save.kind === 'autosave' ? 'autosave' : 'manual';
  deleteButton.dataset.slotName = save.name;
  deleteButton.dataset.slotTurn = String(save.turn);
  if (save.gameTitle) deleteButton.dataset.slotGameTitle = save.gameTitle;
  deleteButton.setAttribute('aria-label', `Delete ${save.name}`);
  deleteButton.style.padding = '0 12px';
  deleteButton.style.borderRadius = '6px';
  deleteButton.style.fontSize = '12px';
  buttons.appendChild(deleteButton);

  row.appendChild(buttons);
  card.appendChild(row);
  return card;
}

/** The panel's one storage write in flight, if any (#1992). */
type SavePanelMutation = { readonly kind: 'idle' } | { readonly kind: 'saving' } | { readonly kind: 'deleting' };

interface PendingDeletion {
  id: string;
  kind: 'manual' | 'autosave';
  name: string;
  turn: string;
  gameTitle?: string;
}

/**
 * Inline, per-row destructive confirmation (#1458). The player must make a
 * second, deliberate choice before a save is removed; the copy names the exact
 * campaign, save, kind and turn so a same-named sibling can never be hit by
 * accident. Focus, aria labels, an alert region and a retry path keep the flow
 * usable with keyboard, screen reader and touch.
 */
function createDeleteConfirmation(deletion: PendingDeletion): HTMLElement {
  const region = document.createElement('div');
  region.dataset.role = 'delete-confirm';
  region.setAttribute('role', 'group');
  region.setAttribute('tabindex', '-1');
  region.setAttribute(
    'aria-label',
    `Confirm deletion of ${deletion.name}, turn ${deletion.turn}`,
  );
  region.style.cssText = 'display:flex;flex-direction:column;gap:8px;border:1px solid rgba(217,74,74,0.6);border-radius:8px;padding:8px;background:rgba(217,74,74,0.12);';

  const kindLabel = deletion.kind === 'autosave' ? 'autosave' : 'manual save';
  const message = document.createElement('div');
  message.dataset.role = 'delete-confirm-message';
  message.style.cssText = 'font-size:12px;line-height:1.4;';
  const fromTitle = deletion.gameTitle ? ` from "${deletion.gameTitle}"` : '';
  message.textContent = `Delete "${deletion.name}"${fromTitle} (${kindLabel}, turn ${deletion.turn})? This cannot be undone.`;
  region.appendChild(message);

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:6px;';

  const cancelButton = createGameButton('Cancel', 'ghost');
  cancelButton.dataset.role = 'cancel-delete-slot';

  const confirmButton = createGameButton('Delete this save', 'danger');
  confirmButton.dataset.role = 'confirm-delete-slot';
  confirmButton.dataset.slotId = deletion.id;
  confirmButton.dataset.slotKind = deletion.kind;
  confirmButton.setAttribute(
    'aria-label',
    `Delete this save: ${deletion.name}, turn ${deletion.turn}`,
  );

  actions.appendChild(cancelButton);
  actions.appendChild(confirmButton);
  region.appendChild(actions);

  const progress = document.createElement('div');
  progress.dataset.role = 'delete-progress';
  progress.setAttribute('role', 'status');
  progress.style.cssText = 'font-size:12px;color:#e8c170;';
  progress.hidden = true;
  progress.textContent = 'Deleting…';
  region.appendChild(progress);

  const error = document.createElement('div');
  error.dataset.role = 'delete-error';
  error.setAttribute('role', 'alert');
  error.style.cssText = 'font-size:12px;color:#f0a060;';
  error.hidden = true;
  region.appendChild(error);

  return region;
}

import type { GameState, HexCoord } from '@/core/types';
import {
  getWonderCodexViewModel,
  type WonderCodexAction,
  type WonderCodexCatalogEntry,
  type WonderCodexPageViewModel,
  type WonderCodexResponsiveMode,
} from '@/application/view-models/wonders/codex/presentation';
import { createGameButton } from '@/adapters/ui/ui-kit';
import closeIconUrl from './icons/close.svg';
import { createWonderCodexPage, teardownWonderCodexPage } from '@/adapters/ui/wonder-codex-page';
import { appendText } from './dom-text';

const activeCodexPanelCleanup = new WeakMap<Element, () => void>();

export interface WonderCodexPanelCallbacks {
  onViewOnMap: (coord: HexCoord, wonderId: string) => void;
  onOpenCity: (cityId: string) => void;
  onClose: () => void;
  initialWonderId?: string;
  mode?: WonderCodexResponsiveMode;
  reducedMotion?: boolean;
  onNaturalWonderPageShown?: (wonderId: string) => void;
  onNaturalWonderPageHidden?: (wonderId: string) => void;
  onNaturalWonderReplay?: (wonderId: string) => void;
}

function defaultMode(): WonderCodexResponsiveMode {
  return typeof window !== 'undefined' && window.innerWidth < 680 ? 'mobile' : 'desktop';
}

function styleCatalogButton(button: HTMLButtonElement, selected: boolean): void {
  button.style.width = '100%';
  button.style.textAlign = 'left';
  button.style.display = 'grid';
  button.style.gridTemplateColumns = '34px 1fr';
  button.style.gap = '8px';
  button.style.alignItems = 'center';
  button.style.background = 'rgba(255,255,255,0.05)';
  button.style.borderRadius = '6px';
  button.style.padding = '8px';
  if (selected) {
    button.style.boxShadow = '0 0 0 2px rgba(232,193,112,0.34) inset';
  }
}

export function createWonderCodexPanel(
  container: HTMLElement,
  state: GameState,
  callbacks: WonderCodexPanelCallbacks,
): HTMLElement {
  const existingPanel = container.querySelector('#wonder-codex-panel');
  if (existingPanel) {
    const teardownExisting = activeCodexPanelCleanup.get(existingPanel);
    if (teardownExisting) teardownExisting();
    else existingPanel.remove();
  }
  const docExistingPanel = document.getElementById('wonder-codex-panel');
  if (docExistingPanel && docExistingPanel !== existingPanel) {
    const teardownDocExisting = activeCodexPanelCleanup.get(docExistingPanel);
    if (teardownDocExisting) teardownDocExisting();
    else docExistingPanel.remove();
  }
  container.querySelector('#wonder-atlas-panel')?.remove();

  const mode = callbacks.mode ?? defaultMode();
  let selectedWonderId = callbacks.initialWonderId;
  let mobileShowingCatalog = mode === 'mobile' && !callbacks.initialWonderId;
  let audibleNaturalWonderId: string | null = null;
  let activePageRoot: HTMLElement | null = null;
  let catalogKindFilter: 'all' | 'natural' | 'legendary' = 'all';
  let catalogQuery = '';

  const panel = document.createElement('section');
  panel.id = 'wonder-codex-panel';
  panel.style.cssText = 'position:absolute;inset:56px 12px 80px;z-index:42;background:rgba(10,13,18,0.97);border:1px solid rgba(232,193,112,0.42);border-radius:8px;color:#f8f1df;box-shadow:0 20px 70px rgba(0,0,0,0.55);display:flex;flex-direction:column;overflow:hidden;';

  const header = document.createElement('header');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 14px;border-bottom:1px solid rgba(255,255,255,0.10);';
  const titleBlock = document.createElement('div');
  appendText(titleBlock, 'h2', 'Wonder Codex', 'margin:0;font-size:19px;letter-spacing:0;');
  appendText(titleBlock, 'p', 'Stories, real-world context, and safe records for discovered marvels.', 'margin:2px 0 0;font-size:12px;opacity:0.72;');
  header.appendChild(titleBlock);
  const close = createGameButton('', 'ghost');
  close.dataset.codexClose = 'true';
  close.setAttribute('aria-label', 'Close Wonder Codex');
  close.style.padding = '10px 12px';
  const closeIcon = document.createElement('img');
  closeIcon.src = closeIconUrl;
  closeIcon.alt = '';
  closeIcon.width = 18;
  closeIcon.height = 18;
  closeIcon.style.display = 'block';
  close.appendChild(closeIcon);
  type CodexPanelState = 'active' | 'closed';
  let panelState: CodexPanelState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  let detachObserver: MutationObserver | null = null;
  function stopDetachObserver(): void {
    detachObserver?.disconnect();
    detachObserver = null;
  }

  function clearActivePage(): void {
    teardownWonderCodexPage(activePageRoot);
    activePageRoot = null;
  }

  function teardownPanel(): boolean {
    if (panelState !== 'active') return false;
    panelState = 'closed';
    stopDetachObserver();
    clearActivePage();
    activeCodexPanelCleanup.delete(panel);
    setAudibleNaturalWonder(null);
    panel.remove();
    return true;
  }
  activeCodexPanelCleanup.set(panel, () => {
    teardownPanel();
  });

  close.addEventListener('click', () => {
    if (!isMounted()) {
      teardownPanel();
      return;
    }
    if (!teardownPanel()) return;
    callbacks.onClose();
  });
  header.appendChild(close);
  panel.appendChild(header);

  const body = document.createElement('div');
  body.style.cssText = 'min-height:0;flex:1;display:grid;overflow:hidden;';
  panel.appendChild(body);

  function handleAction(action: WonderCodexAction): void {
    if (panelState !== 'active' || !isMounted()) return;
    if (action.type === 'view-map' && action.coord) callbacks.onViewOnMap(action.coord, action.wonderId);
    if (action.type === 'open-city' && action.cityId) callbacks.onOpenCity(action.cityId);
  }

  function setAudibleNaturalWonder(nextWonderId: string | null): void {
    if (audibleNaturalWonderId === nextWonderId) return;
    if (audibleNaturalWonderId) callbacks.onNaturalWonderPageHidden?.(audibleNaturalWonderId);
    audibleNaturalWonderId = nextWonderId;
    if (audibleNaturalWonderId) callbacks.onNaturalWonderPageShown?.(audibleNaturalWonderId);
  }

  function renderCatalog(entries: WonderCodexCatalogEntry[]): HTMLElement {
    const catalog = document.createElement('nav');
    catalog.dataset.codexCatalog = 'true';
    catalog.style.cssText = 'min-width:0;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px;border-right:1px solid rgba(255,255,255,0.08);';
    if (entries.length === 0) {
      appendText(
        catalog,
        'p',
        'No legendary wonders discovered yet — complete quests and explore to uncover them.',
        'margin:0;font-size:12px;opacity:0.5;padding:8px;',
      );
      return catalog;
    }

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.dataset.codexSearch = 'true';
    searchInput.placeholder = 'Search wonders...';
    searchInput.setAttribute('aria-label', 'Search wonders');
    searchInput.value = catalogQuery;
    searchInput.style.cssText = 'min-height:44px;padding:0 12px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.06);color:#f8f1df;font-size:13px;width:100%;box-sizing:border-box;';
    catalog.appendChild(searchInput);

    const naturalCount = entries.filter(e => e.kind === 'natural').length;
    const legendaryCount = entries.filter(e => e.kind === 'legendary').length;
    const filterBar = document.createElement('div');
    filterBar.dataset.codexFilters = 'true';
    filterBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';

    const filterDefs: Array<{ id: 'all' | 'natural' | 'legendary'; label: string }> = [
      { id: 'all', label: `All (${entries.length})` },
      { id: 'natural', label: `Natural (${naturalCount})` },
      { id: 'legendary', label: `Legendary (${legendaryCount})` },
    ];
    const filterButtons: HTMLButtonElement[] = [];

    const syncFilterButtonStyles = (): void => {
      for (const btn of filterButtons) {
        const active = btn.dataset.codexFilter === catalogKindFilter;
        btn.setAttribute('aria-pressed', String(active));
        btn.style.background = active ? '#e8c170' : 'rgba(255,255,255,0.08)';
        btn.style.color = active ? '#1a1a2e' : '#f8f1df';
        btn.style.borderColor = active ? '#e8c170' : 'rgba(255,255,255,0.18)';
      }
    };

    const list = document.createElement('div');
    list.dataset.codexList = 'true';
    list.style.cssText = 'display:flex;flex-direction:column;gap:8px;';

    const renderList = (): void => {
      list.textContent = '';
      const q = catalogQuery.trim().toLowerCase();
      const filtered = entries.filter(entry => {
        if (catalogKindFilter !== 'all' && entry.kind !== catalogKindFilter) return false;
        if (!q) return true;
        return `${entry.title} ${entry.subtitle} ${entry.stateLabel}`.toLowerCase().includes(q);
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.dataset.codexEmptyFilter = 'true';
        empty.style.cssText = 'padding:12px 8px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;';
        appendText(empty, 'p', 'No wonders match the current filter.', 'margin:0;font-size:12px;opacity:0.7;');
        const clearBtn = createGameButton('Clear filter', 'secondary');
        clearBtn.dataset.codexClearFilter = 'true';
        clearBtn.addEventListener('click', () => {
          if (panelState !== 'active' || !isMounted()) return;
          catalogKindFilter = 'all';
          catalogQuery = '';
          searchInput.value = '';
          syncFilterButtonStyles();
          renderList();
        });
        empty.appendChild(clearBtn);
        list.appendChild(empty);
        return;
      }

      for (const entry of filtered) {
        const button = createGameButton('', 'secondary');
        button.dataset.codexEntryId = entry.id;
        styleCatalogButton(button, entry.id === selectedWonderId);
        const medallion = document.createElement('span');
        medallion.textContent = entry.visual.medallionGlyph;
        medallion.style.cssText = `width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:${entry.visual.palette.base};color:#fff;box-shadow:0 0 10px ${entry.visual.palette.glow};`;
        button.appendChild(medallion);
        const copy = document.createElement('span');
        appendText(copy, 'strong', entry.title, 'display:block;font-size:13px;');
        appendText(copy, 'span', entry.stateLabel, 'display:block;font-size:11px;opacity:0.72;margin-top:2px;');
        if (entry.rivalIntelCount && entry.rivalIntelBadgeLabel) {
          const badge = appendText(copy, 'span', entry.rivalIntelBadgeLabel, 'display:inline-block;margin-top:5px;padding:2px 6px;border:1px solid rgba(232,193,112,0.36);border-radius:999px;font-size:10px;color:#f4d188;background:rgba(232,193,112,0.10);');
          badge.dataset.rivalIntelBadge = 'true';
        }
        button.appendChild(copy);
        button.addEventListener('click', () => {
          if (panelState !== 'active' || !isMounted()) return;
          selectedWonderId = entry.id;
          mobileShowingCatalog = false;
          render();
        });
        list.appendChild(button);
      }
    };

    for (const def of filterDefs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.codexFilter = def.id;
      btn.textContent = def.label;
      const active = def.id === catalogKindFilter;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.cssText = `min-height:44px;padding:0 10px;border-radius:999px;border:1px solid ${active ? '#e8c170' : 'rgba(255,255,255,0.18)'};background:${active ? '#e8c170' : 'rgba(255,255,255,0.08)'};color:${active ? '#1a1a2e' : '#f8f1df'};font-size:12px;font-weight:bold;cursor:pointer;`;
      btn.addEventListener('click', () => {
        if (panelState !== 'active' || !isMounted()) return;
        catalogKindFilter = def.id;
        syncFilterButtonStyles();
        renderList();
      });
      filterBar.appendChild(btn);
      filterButtons.push(btn);
    }

    searchInput.addEventListener('input', () => {
      if (panelState !== 'active' || !isMounted()) return;
      catalogQuery = searchInput.value;
      renderList();
    });

    catalog.appendChild(filterBar);
    catalog.appendChild(list);
    renderList();
    return catalog;
  }

  function renderReader(page: WonderCodexPageViewModel | null): HTMLElement {
    const reader = document.createElement('main');
    reader.dataset.codexReader = 'true';
    reader.style.cssText = 'min-width:0;overflow:auto;padding:16px;';
    if (mode === 'mobile') {
      const back = createGameButton('Back to Catalog', 'ghost');
      back.dataset.codexCatalogBack = 'true';
      back.style.marginBottom = '12px';
      back.addEventListener('click', () => {
        if (panelState !== 'active' || !isMounted()) return;
        mobileShowingCatalog = true;
        render();
      });
      reader.appendChild(back);
    }
    if (!page) {
      return reader;
    }
    const pageRoot = createWonderCodexPage(page, {
      mode,
      reducedMotion: callbacks.reducedMotion,
      onAction: handleAction,
      onSelectRelated: wonderId => {
        if (panelState !== 'active' || !isMounted()) return;
        selectedWonderId = wonderId;
        mobileShowingCatalog = false;
        render();
      },
      onReplayNaturalWonder: callbacks.onNaturalWonderReplay
        ? wonderId => {
          if (panelState !== 'active' || !isMounted()) return;
          callbacks.onNaturalWonderReplay?.(wonderId);
        }
        : undefined,
    });
    activePageRoot = pageRoot;
    reader.appendChild(pageRoot);
    return reader;
  }

  function render(): void {
    if (panelState !== 'active') return;
    clearActivePage();
    const model = getWonderCodexViewModel(state, state.currentPlayer, { mode, initialWonderId: selectedWonderId });
    selectedWonderId = model.selectedPage?.id ?? selectedWonderId;
    setAudibleNaturalWonder(!mobileShowingCatalog && model.selectedPage?.kind === 'natural'
      ? model.selectedPage.id
      : null);
    body.textContent = '';
    if (mode === 'mobile') {
      body.style.gridTemplateColumns = '1fr';
      body.appendChild(mobileShowingCatalog ? renderCatalog(model.catalogEntries) : renderReader(model.selectedPage));
      return;
    }
    body.style.gridTemplateColumns = 'minmax(220px,300px) 1fr';
    body.append(renderCatalog(model.catalogEntries), renderReader(model.selectedPage));
  }

  render();
  container.appendChild(panel);
  wasConnected = panel.isConnected;
  if (typeof MutationObserver === 'function') {
    detachObserver = new MutationObserver(() => {
      if (!container.contains(panel)) {
        teardownPanel();
      }
    });
    detachObserver.observe(container, { childList: true });
  }
  return panel;
}

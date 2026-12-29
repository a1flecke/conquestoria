import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { createWonderCodexPanel } from '@/adapters/ui/wonder-codex-panel';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';

function click(element: Element | null | undefined): void {
  expect(element).toBeTruthy();
  element!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function makeState(): GameState {
  const state = createNewGame(undefined, 'wonder-codex-panel-test');
  for (const tile of Object.values(owned(state, 'map').tiles)) tile.wonder = null;
  fixtureValue(owned(state, 'map').tiles[hexKey({ q: 0, r: 0 })]).wonder = 'great_volcano';
  state.discoveredWonders = { great_volcano: 'player' };
  state.wonderDiscoverers = { great_volcano: ['player'] };
  state.currentPlayer = 'player';
  return state;
}

describe('wonder-codex-panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('renders desktop rich reader with catalog drawer by default', () => {
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'desktop',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    expect(panel.id).toBe('wonder-codex-panel');
    expect(panel.querySelector('[data-codex-catalog]')).toBeTruthy();
    expect(panel.querySelector('[data-codex-reader]')?.textContent).toContain('Great Volcano');
    expect(panel.textContent).toContain('The Great Volcano');
  });

  it('starts mobile catalog-first without a deep link', () => {
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'mobile',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    expect(panel.querySelector('[data-codex-catalog]')).toBeTruthy();
    expect(panel.querySelector('[data-codex-reader]')).toBeNull();
  });

  it('opens mobile reader directly with a safe deep link', () => {
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'mobile',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    expect(panel.querySelector('[data-codex-reader]')?.textContent).toContain('Great Volcano');
    expect(panel.querySelector('[data-codex-catalog-back]')).toBeTruthy();
  });

  it('selects every visible catalog item and updates the reader', () => {
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'desktop',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    const entries = [...panel.querySelectorAll<HTMLElement>('[data-codex-entry-id]')];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const id = entry.dataset.codexEntryId!;
      click(entry);
      expect(panel.querySelector('[data-codex-reader] [data-codex-page]')?.getAttribute('data-codex-page')).toBe(id);
    }
  });

  it('emits map and close actions', () => {
    const onViewOnMap = vi.fn();
    const onClose = vi.fn();
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'desktop',
      onViewOnMap,
      onOpenCity: vi.fn(),
      onClose,
    });

    click(panel.querySelector('[data-codex-action="view-map"]'));
    expect(onViewOnMap).toHaveBeenCalledWith({ q: 0, r: 0 }, 'great_volcano');

    const close = panel.querySelector('[data-codex-close]')!;
    expect(close.getAttribute('aria-label')).toBe('Close Wonder Codex');
    expect(close.textContent).toBe('');
    expect(close.querySelector('img')?.getAttribute('alt')).toBe('');
    click(close);
    expect(onClose).toHaveBeenCalled();
    expect(document.querySelector('#wonder-codex-panel')).toBeNull();
  });

  it('starts and stops natural wonder ambience as visible Codex pages change', () => {
    const onNaturalWonderPageShown = vi.fn();
    const onNaturalWonderPageHidden = vi.fn();
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'desktop',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
      onNaturalWonderPageShown,
      onNaturalWonderPageHidden,
    });

    expect(onNaturalWonderPageShown).toHaveBeenCalledWith('great_volcano');

    click(panel.querySelector('[data-codex-close]'));

    expect(onNaturalWonderPageHidden).toHaveBeenCalledWith('great_volcano');
  });

  it('stops mobile natural wonder ambience when returning to the catalog', () => {
    const onNaturalWonderPageShown = vi.fn();
    const onNaturalWonderPageHidden = vi.fn();
    const panel = createWonderCodexPanel(document.body, makeState(), {
      mode: 'mobile',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
      onNaturalWonderPageShown,
      onNaturalWonderPageHidden,
    });

    click(panel.querySelector('[data-codex-catalog-back]'));

    expect(onNaturalWonderPageShown).toHaveBeenCalledWith('great_volcano');
    expect(onNaturalWonderPageHidden).toHaveBeenCalledWith('great_volcano');
  });

  it('catalog entry buttons have card-style background', () => {
    const state = makeLegendaryWonderFixture();
    state.currentPlayer = 'player';

    const container = document.createElement('div');
    document.body.appendChild(container);
    createWonderCodexPanel(container, state, {
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    const entryBtn = container.querySelector('[data-codex-entry-id="oracle-of-delphi"]') as HTMLElement | null;
    expect(entryBtn).not.toBeNull();
    expect(entryBtn?.style.background).toBeTruthy();
    container.remove();
  });
});

describe('wonder-codex-panel — rival intel catalog badge', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  function stateWithStartedIntelFor(viewerId: string): GameState {
    const state = makeLegendaryWonderFixture();
    state.currentPlayer = viewerId;
    state.legendaryWonderIntel = {
      [viewerId]: [{
        kind: 'started',
        eventId: 'started:oracle-of-delphi:ai-1:rival-city:12',
        projectKey: 'oracle-of-delphi:ai-1:rival-city',
        wonderId: 'oracle-of-delphi',
        civId: 'ai-1',
        civName: 'Rome',
        cityId: 'rival-city',
        cityName: 'Rome City',
        revealedTurn: 12,
      }],
    };
    return state;
  }

  it('shows rival intel badge on the catalog entry for the current viewer when they have intel', () => {
    const state = stateWithStartedIntelFor('player');
    const panel = createWonderCodexPanel(document.body, state, {
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    const entryBtn = panel.querySelector('[data-codex-entry-id="oracle-of-delphi"]');
    expect(entryBtn).not.toBeNull();
    expect(entryBtn?.querySelector('[data-rival-intel-badge]')).not.toBeNull();
    expect(entryBtn?.querySelector('[data-rival-intel-badge]')?.textContent).toContain('Known rival activity');
  });

  it('does not show rival intel badge when the current viewer has no intel for that wonder', () => {
    const state = makeLegendaryWonderFixture();
    state.currentPlayer = 'player';
    // no legendaryWonderIntel set

    const panel = createWonderCodexPanel(document.body, state, {
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    const entryBtn = panel.querySelector('[data-codex-entry-id="oracle-of-delphi"]');
    expect(entryBtn?.querySelector('[data-rival-intel-badge]')).toBeNull();
  });

  it('rival intel badge is keyed to currentPlayer — player-2 sees no badge when only player has intel', () => {
    const playerState = stateWithStartedIntelFor('player');

    // Same game state but now rendered for player-2 (who has no intel)
    const player2State = { ...playerState, currentPlayer: 'player-2' };

    const panel = createWonderCodexPanel(document.body, player2State, {
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    // oracle-of-delphi is not visible to player-2 (they have no project and no intel)
    // so the entry shouldn't appear in their catalog at all
    const entryBtn = panel.querySelector('[data-codex-entry-id="oracle-of-delphi"]');
    if (entryBtn) {
      // If somehow visible, the badge must not show player's intel
      expect(entryBtn.querySelector('[data-rival-intel-badge]')).toBeNull();
    }
    // Confirm player-2's catalog does not bleed player's intel into any entry
    expect(panel.querySelectorAll('[data-rival-intel-badge]')).toHaveLength(0);
  });

  it('filters catalog entries by kind and live search with 44px controls and Clear filter recovery', () => {
    const state = makeLegendaryWonderFixture();
    state.currentPlayer = 'player';
    const firstTile = Object.values(owned(state, 'map').tiles)[0];
    fixtureValue(firstTile).wonder = 'great_volcano';
    state.discoveredWonders = { ...state.discoveredWonders, great_volcano: 'player' };
    state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };

    const panel = createWonderCodexPanel(document.body, state, {
      mode: 'desktop',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
    });

    const search = panel.querySelector<HTMLInputElement>('[data-codex-search="true"]')!;
    expect(search).toBeTruthy();
    expect(search.style.minHeight).toBe('44px');

    const filterBtns = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-codex-filter]'));
    expect(filterBtns.map(b => b.dataset.codexFilter)).toEqual(['all', 'natural', 'legendary']);
    for (const btn of filterBtns) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const entryIds = () =>
      Array.from(panel.querySelectorAll<HTMLElement>('[data-codex-entry-id]')).map(el => el.dataset.codexEntryId);

    // Default: both natural and legendary visible
    expect(fixtureValue(filterBtns[0]).getAttribute('aria-pressed')).toBe('true');
    expect(entryIds()).toContain('great_volcano');
    expect(entryIds()).toContain('oracle-of-delphi');

    // Filter to Natural only
    click(filterBtns[1]);
    expect(fixtureValue(filterBtns[1]).getAttribute('aria-pressed')).toBe('true');
    expect(fixtureValue(filterBtns[0]).getAttribute('aria-pressed')).toBe('false');
    expect(entryIds()).toContain('great_volcano');
    expect(entryIds()).not.toContain('oracle-of-delphi');

    // Filter to Legendary only
    click(filterBtns[2]);
    expect(fixtureValue(filterBtns[2]).getAttribute('aria-pressed')).toBe('true');
    expect(entryIds()).toContain('oracle-of-delphi');
    expect(entryIds()).not.toContain('great_volcano');

    // Live search with no match -> Clear filter restores everything without replacing search input
    search.value = 'zz-no-match-wonder';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(panel.querySelector('[data-codex-search="true"]')).toBe(search);
    expect(entryIds()).toEqual([]);
    const clearBtn = panel.querySelector<HTMLButtonElement>('[data-codex-clear-filter="true"]')!;
    expect(clearBtn).toBeTruthy();
    expect(clearBtn.style.minHeight).toBe('44px');

    click(clearBtn);
    expect(search.value).toBe('');
    expect(fixtureValue(filterBtns[0]).getAttribute('aria-pressed')).toBe('true');
    expect(entryIds()).toContain('great_volcano');
    expect(entryIds()).toContain('oracle-of-delphi');
  });

  it('stops natural-wonder ambient audio when the panel is removed externally without clicking close', async () => {
    const state = createNewGame(undefined, 'codex-external-detach', 'small');
    const coord = { q: 2, r: 2 };
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(coord)]);
    tile.terrain = 'mountain';
    tile.wonder = 'great_volcano';
    state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
    const onNaturalWonderPageShown = vi.fn();
    const onNaturalWonderPageHidden = vi.fn();

    const panel = createWonderCodexPanel(document.body, state, {
      mode: 'desktop',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
      onNaturalWonderPageShown,
      onNaturalWonderPageHidden,
    });

    expect(onNaturalWonderPageShown).toHaveBeenCalledWith('great_volcano');
    expect(onNaturalWonderPageHidden).not.toHaveBeenCalled();

    panel.remove();
    await Promise.resolve();

    expect(onNaturalWonderPageHidden).toHaveBeenCalledTimes(1);
    expect(onNaturalWonderPageHidden).toHaveBeenCalledWith('great_volcano');
  });

  it('tears down a replaced codex panel synchronously so old audio hidden never fires after new shown', async () => {
    const state = createNewGame(undefined, 'codex-replace-order', 'small');
    const coord = { q: 2, r: 2 };
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(coord)]);
    tile.terrain = 'mountain';
    tile.wonder = 'great_volcano';
    state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
    const events: string[] = [];

    createWonderCodexPanel(document.body, state, {
      mode: 'desktop',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
      onNaturalWonderPageShown: id => events.push(`show:${id}`),
      onNaturalWonderPageHidden: id => events.push(`hide:${id}`),
    });

    createWonderCodexPanel(document.body, state, {
      mode: 'desktop',
      initialWonderId: 'great_volcano',
      onViewOnMap: vi.fn(),
      onOpenCity: vi.fn(),
      onClose: vi.fn(),
      onNaturalWonderPageShown: id => events.push(`show:${id}`),
      onNaturalWonderPageHidden: id => events.push(`hide:${id}`),
    });
    await Promise.resolve();

    expect(events).toEqual(['show:great_volcano', 'hide:great_volcano', 'show:great_volcano']);
  });

  it('ignores retained close, catalog, and action clicks after teardown without restarting ambience or repeating onClose', async () => {
    const state = createNewGame(undefined, 'codex-detached-clicks', 'small');
    const coord = { q: 2, r: 2 };
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(coord)]);
    tile.terrain = 'mountain';
    tile.wonder = 'great_volcano';
    state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
    const onClose = vi.fn();
    const onViewOnMap = vi.fn();
    const onNaturalWonderPageShown = vi.fn();
    const onNaturalWonderPageHidden = vi.fn();

    const panel = createWonderCodexPanel(document.body, state, {
      mode: 'desktop',
      initialWonderId: 'great_volcano',
      onViewOnMap,
      onOpenCity: vi.fn(),
      onClose,
      onNaturalWonderPageShown,
      onNaturalWonderPageHidden,
    });

    const closeBtn = panel.querySelector<HTMLButtonElement>('[data-codex-close]')!;
    const entryBtn = panel.querySelector<HTMLButtonElement>('[data-codex-entry-id="great_volcano"]')!;
    const viewMapBtn = panel.querySelector<HTMLButtonElement>('[data-codex-action="view-map"]')!;

    closeBtn.click();
    closeBtn.click();
    entryBtn.click();
    viewMapBtn.click();
    await Promise.resolve();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onViewOnMap).not.toHaveBeenCalled();
    expect(onNaturalWonderPageShown).toHaveBeenCalledTimes(1);
    expect(onNaturalWonderPageHidden).toHaveBeenCalledTimes(1);
  });

  it('deduplicates across document containers and ignores retained filter, search, and replay callbacks after close', () => {
    const state = createNewGame(undefined, 'codex-stale-filter-replay', 'small');
    const coord = { q: 2, r: 2 };
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(coord)]);
    tile.terrain = 'mountain';
    tile.wonder = 'great_volcano';
    state.wonderDiscoverers = { ...state.wonderDiscoverers, great_volcano: ['player'] };
    const onNaturalWonderReplay = vi.fn();
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    try {
      const firstPanel = createWonderCodexPanel(firstContainer, state, {
        mode: 'desktop',
        initialWonderId: 'great_volcano',
        onViewOnMap: vi.fn(),
        onOpenCity: vi.fn(),
        onClose: vi.fn(),
        onNaturalWonderReplay,
      });
      const staleLegendaryFilter = firstPanel.querySelector<HTMLButtonElement>('[data-codex-filter="legendary"]')!;
      const staleSearch = firstPanel.querySelector<HTMLInputElement>('[data-codex-search]')!;
      const staleReplay = firstPanel.querySelector<HTMLButtonElement>('[data-natural-wonder-replay]')!;

      createWonderCodexPanel(secondContainer, state, {
        mode: 'desktop',
        initialWonderId: 'great_volcano',
        onViewOnMap: vi.fn(),
        onOpenCity: vi.fn(),
        onClose: vi.fn(),
      });
      expect(document.querySelectorAll('#wonder-codex-panel')).toHaveLength(1);
      expect(firstContainer.querySelector('#wonder-codex-panel')).toBeNull();

      staleLegendaryFilter.click();
      staleSearch.value = 'nope';
      staleSearch.dispatchEvent(new Event('input'));
      staleReplay?.click();

      expect(staleLegendaryFilter.getAttribute('aria-pressed')).toBe('false');
      expect(onNaturalWonderReplay).not.toHaveBeenCalled();
    } finally {
      firstContainer.remove();
      secondContainer.remove();
    }
  });
});

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGameShell } from '@/adapters/ui/game-shell';

describe('game-shell', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('discloses the Empire tasks and restores focus to Empire when launching Research', () => {
    const onOpenTech = vi.fn();
    const shell = createGameShell(document.body, {
      onOpenCouncil: () => {}, onOpenTech, onOpenCity: () => {}, onOpenEspionage: () => {},
      onOpenDiplomacy: () => {}, onOpenMarketplace: () => {}, onEndTurn: () => {}, onNextUnit: () => {},
      onOpenNotificationLog: () => {}, onToggleIconLegend: () => {}, onOpenWonderAtlas: () => {},
      onOpenVictoryProgress: () => {}, onOpenMenu: () => {}, supplyOverlayEnabled: false,
      onToggleSupplyOverlay: () => false,
    });

    const navigation = shell.querySelector('nav[aria-label="Game navigation"]');
    const empire = navigation?.querySelector<HTMLButtonElement>('button[data-destination="empire"]');
    expect(empire?.textContent).toBe('Empire');
    expect(empire?.getAttribute('aria-expanded')).toBe('false');

    empire!.focus();
    empire!.click();
    const tasks = document.getElementById(empire!.getAttribute('aria-controls')!);
    expect(tasks?.hidden).toBe(false);
    expect(empire?.getAttribute('aria-expanded')).toBe('true');
    const research = tasks?.querySelector<HTMLButtonElement>('button[data-task="tech"]');
    expect(research?.textContent).toBe('Research');
    research!.focus();
    research!.click();

    expect(onOpenTech).toHaveBeenCalledOnce();
    expect(tasks?.hidden).toBe(true);
    expect(document.activeElement).toBe(empire);
  });


  it('mounts one navigation row and keeps all former launchers discoverable', () => {
    const callbacks = {
      onOpenCouncil: vi.fn(), onOpenTech: vi.fn(), onOpenCity: vi.fn(), onOpenEspionage: vi.fn(),
      onOpenDiplomacy: vi.fn(), onOpenMarketplace: vi.fn(), onEndTurn: vi.fn(), onNextUnit: vi.fn(),
      onOpenNotificationLog: vi.fn(), onToggleIconLegend: vi.fn(), onOpenWonderAtlas: vi.fn(),
      onOpenVictoryProgress: vi.fn(), onOpenMenu: vi.fn(), supplyOverlayEnabled: true,
      onToggleSupplyOverlay: vi.fn(() => false), onOpenHallOfFame: vi.fn(), onOpenPirateWaters: vi.fn(),
    };
    createGameShell(document.body, callbacks);
    const shell = createGameShell(document.body, callbacks);
    const bar = shell.querySelector('#bottom-bar')!;
    expect(document.querySelectorAll('#bottom-bar')).toHaveLength(1);
    expect([...bar.querySelectorAll(':scope > button')].map(button => button.textContent)).toEqual([
      'Map', 'Empire', 'Diplomacy', 'Journal', 'Game', 'End Turn',
    ]);
    expect([...bar.querySelectorAll('#game-nav-map button')].map(button => button.textContent)).toEqual([
      'Next Unit', 'Map Legend', 'Supply Overlay', 'Outliner', 'Wonder Atlas', 'Pirate Waters',
    ]);
    expect([...bar.querySelectorAll('#game-nav-empire button')].map(button => button.textContent)).toEqual([
      'Cities', 'Research', 'Trade', 'Council', 'Goals', 'Hall of Fame',
    ]);
    expect([...bar.querySelectorAll('#game-nav-diplomacy button')].map(button => button.textContent)).toEqual([
      'Factions', 'Intel',
    ]);
    for (const id of ['btn-next-unit', 'btn-hall-of-fame', 'btn-pirate-waters']) {
      expect(shell.querySelector<HTMLButtonElement>('#' + id)?.hidden).toBe(true);
    }

    bar.querySelector<HTMLButtonElement>('[data-destination="map"]')!.click();
    const supply = shell.querySelector<HTMLButtonElement>('#btn-supply-overlay')!;
    expect(supply.getAttribute('aria-pressed')).toBe('true');
    supply.click();
    expect(callbacks.onToggleSupplyOverlay).toHaveBeenCalledOnce();
    expect(supply.getAttribute('aria-pressed')).toBe('false');
    expect(shell.querySelector('#btn-icon-legend')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('reserves room for a phone selection and a desktop inspector', () => {
    const onMapInsetsChange = vi.fn();
    const shell = createGameShell(document.body, {
      onOpenCouncil: vi.fn(), onOpenTech: vi.fn(), onOpenCity: vi.fn(), onOpenEspionage: vi.fn(),
      onOpenDiplomacy: vi.fn(), onOpenMarketplace: vi.fn(), onEndTurn: vi.fn(), onNextUnit: vi.fn(),
      onOpenNotificationLog: vi.fn(), onToggleIconLegend: vi.fn(), onOpenWonderAtlas: vi.fn(),
      onOpenVictoryProgress: vi.fn(), onOpenMenu: vi.fn(), supplyOverlayEnabled: false,
      onToggleSupplyOverlay: () => false, onMapInsetsChange,
    });
    const inspector = shell.querySelector<HTMLElement>('#info-panel')!;
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({ bottom: 600, right: 320 } as DOMRect);
    vi.spyOn(shell.querySelector('#hud')!, 'getBoundingClientRect').mockReturnValue({ height: 72 } as DOMRect);
    vi.spyOn(shell.querySelector('#bottom-bar')!, 'getBoundingClientRect').mockReturnValue({ height: 57 } as DOMRect);
    vi.spyOn(inspector, 'getBoundingClientRect').mockReturnValue({ top: 420, height: 119 } as DOMRect);

    window.dispatchEvent(new Event('resize'));
    expect(shell.style.getPropertyValue('--hud-height')).toBe('72px');
    expect(shell.style.getPropertyValue('--bottom-ui-height')).toBe('57px');
    expect(onMapInsetsChange).toHaveBeenLastCalledWith(180, 0);

    inspector.style.setProperty('--inspector-docked', '1');
    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({ bottom: 600, right: 1200 } as DOMRect);
    vi.spyOn(inspector, 'getBoundingClientRect').mockReturnValue({ left: 822, height: 160 } as DOMRect);
    window.dispatchEvent(new Event('resize'));
    expect(onMapInsetsChange).toHaveBeenLastCalledWith(57, 378);

    // Externally removing the shell tears down its resize listeners and document pointerdown listener.
    const removeListenerSpy = vi.spyOn(document, 'removeEventListener');
    const empireBtn = shell.querySelector<HTMLButtonElement>('button[data-destination="empire"]')!;
    empireBtn.click();
    expect(empireBtn.getAttribute('aria-expanded')).toBe('true');

    onMapInsetsChange.mockClear();
    shell.remove();
    window.dispatchEvent(new Event('resize'));
    expect(onMapInsetsChange).not.toHaveBeenCalled();
    // Clicking outside on document after teardown must not mutate the detached shell's menu state.
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(empireBtn.getAttribute('aria-expanded')).toBe('true');
    removeListenerSpy.mockRestore();
  });

  it('deduplicates #game-shell across containers and stops layout tracking when removed from an unattached container', () => {
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);

    const baseCallbacks = {
      onOpenCouncil: vi.fn(), onOpenTech: vi.fn(), onOpenCity: vi.fn(), onOpenEspionage: vi.fn(),
      onOpenDiplomacy: vi.fn(), onOpenMarketplace: vi.fn(), onEndTurn: vi.fn(), onNextUnit: vi.fn(),
      onOpenNotificationLog: vi.fn(), onToggleIconLegend: vi.fn(), onOpenWonderAtlas: vi.fn(),
      onOpenVictoryProgress: vi.fn(), onOpenMenu: vi.fn(), supplyOverlayEnabled: false,
      onToggleSupplyOverlay: () => false,
    };

    try {
      createGameShell(firstContainer, baseCallbacks);
      createGameShell(secondContainer, baseCallbacks);
      expect(document.querySelectorAll('#game-shell')).toHaveLength(1);
      expect(firstContainer.querySelector('#game-shell')).toBeNull();

      // Unattached container removal must also stop resize listener callbacks.
      const unattached = document.createElement('div');
      const onMapInsetsChange = vi.fn();
      const unattachedShell = createGameShell(unattached, { ...baseCallbacks, onMapInsetsChange });
      vi.spyOn(unattachedShell, 'getBoundingClientRect').mockReturnValue({ bottom: 600, right: 320 } as DOMRect);
      vi.spyOn(unattachedShell.querySelector('#hud')!, 'getBoundingClientRect').mockReturnValue({ height: 60 } as DOMRect);
      vi.spyOn(unattachedShell.querySelector('#bottom-bar')!, 'getBoundingClientRect').mockReturnValue({ height: 50 } as DOMRect);
      vi.spyOn(unattachedShell.querySelector('#info-panel')!, 'getBoundingClientRect').mockReturnValue({ top: 450, height: 100 } as DOMRect);

      onMapInsetsChange.mockClear();
      window.dispatchEvent(new Event('resize'));
      expect(onMapInsetsChange).toHaveBeenCalledTimes(1);

      onMapInsetsChange.mockClear();
      unattachedShell.remove();
      window.dispatchEvent(new Event('resize'));
      expect(onMapInsetsChange).not.toHaveBeenCalled();
    } finally {
      firstContainer.remove();
      secondContainer.remove();
    }
  });
});

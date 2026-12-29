// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { EnemyUnitInfoView } from '@/application/panel-views-port';
import { renderEnemyUnitInfo } from '@/adapters/ui/enemy-unit-info-panel';

function view(overrides: Partial<EnemyUnitInfoView> = {}): EnemyUnitInfoView {
  return {
    ownerName: 'Carthage',
    ownerColor: '#aa3300',
    relationship: 'Neutral',
    unitName: 'Warrior',
    health: 80,
    strength: 8,
    description: 'A basic melee unit.',
    ...overrides,
  };
}

function render(v: EnemyUnitInfoView) {
  const panel = document.createElement('div');
  panel.style.display = 'none';
  panel.innerHTML = '<p id="stale">old content</p>';
  const callbacks = { onClose: vi.fn(), onOpenPirateWaters: vi.fn() };
  renderEnemyUnitInfo(panel, v, callbacks);
  return { panel, callbacks };
}

describe('renderEnemyUnitInfo (#2056 B4)', () => {
  it('replaces the panel content and shows owner, relationship, unit stats and description', () => {
    const { panel } = render(view());
    expect(panel.style.display).toBe('block');
    expect(panel.querySelector('#stale')).toBeNull();
    const text = panel.textContent ?? '';
    expect(text).toContain('Carthage (Neutral)');
    expect(text).toContain('Warrior · HP: 80/100 · Str: 8');
    expect(text).toContain('A basic melee unit.');
  });

  it('colours a neutral relationship gold and a hostile or at-war one red', () => {
    const relColor = (relationship: EnemyUnitInfoView['relationship']) =>
      render(view({ relationship })).panel.querySelector('span')?.style.color;
    expect(relColor('Neutral')).toBe('rgb(232, 193, 112)');
    expect(relColor('At War')).toBe('rgb(217, 74, 74)');
    expect(relColor('Hostile')).toBe('rgb(217, 74, 74)');
  });

  it('offers Pirate Waters only for a pirate unit, for that faction', () => {
    expect(render(view()).panel.querySelector('[data-action="open-pirate-waters"]')).toBeNull();
    const { panel, callbacks } = render(view({ pirateFactionId: 'pirate-red' }));
    const button = panel.querySelector<HTMLButtonElement>('[data-action="open-pirate-waters"]');
    expect(button?.textContent).toBe('Open Pirate Waters');
    button?.click();
    expect(callbacks.onOpenPirateWaters).toHaveBeenCalledWith('pirate-red');
  });

  it('shows the stack note only when one is given', () => {
    expect(render(view()).panel.textContent).not.toContain('defends this stack');
    expect(render(view({ stackNote: 'Warrior defends this stack. 3 enemy units present.' })).panel.textContent)
      .toContain('Warrior defends this stack. 3 enemy units present.');
  });

  it('closes through the labelled close button', () => {
    const { panel, callbacks } = render(view());
    const close = panel.querySelector<HTMLButtonElement>('#btn-deselect');
    expect(close?.getAttribute('aria-label')).toBe('Close unit details');
    close?.click();
    expect(callbacks.onClose).toHaveBeenCalledTimes(1);
  });

  it('renders game-generated names as text, never markup', () => {
    const { panel } = render(view({ ownerName: '<img src=x onerror=alert(1)>', unitName: '<b>Spy</b>' }));
    expect(panel.querySelector('img')).toBeNull();
    expect(panel.querySelector('b')).toBeNull();
    expect(panel.textContent).toContain('<b>Spy</b>');
  });

  it('ignores retained close and Pirate Waters clicks after close or replacement', () => {
    const panel = document.createElement('div');
    const firstCallbacks = { onClose: vi.fn(), onOpenPirateWaters: vi.fn() };
    renderEnemyUnitInfo(panel, view({ pirateFactionId: 'pirate-red' }), firstCallbacks);
    const staleClose = panel.querySelector<HTMLButtonElement>('#btn-deselect')!;
    const stalePirate = panel.querySelector<HTMLButtonElement>('[data-action="open-pirate-waters"]')!;

    const secondCallbacks = { onClose: vi.fn(), onOpenPirateWaters: vi.fn() };
    renderEnemyUnitInfo(panel, view({ pirateFactionId: 'pirate-blue' }), secondCallbacks);

    staleClose.click();
    stalePirate.click();
    expect(firstCallbacks.onClose).not.toHaveBeenCalled();
    expect(firstCallbacks.onOpenPirateWaters).not.toHaveBeenCalled();

    const activeClose = panel.querySelector<HTMLButtonElement>('#btn-deselect')!;
    const activePirate = panel.querySelector<HTMLButtonElement>('[data-action="open-pirate-waters"]')!;
    activeClose.click();
    activeClose.click();
    activePirate.click();

    expect(secondCallbacks.onClose).toHaveBeenCalledTimes(1);
    expect(secondCallbacks.onOpenPirateWaters).not.toHaveBeenCalled();
  });
});

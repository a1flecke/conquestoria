// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createNotificationLogPanel } from '@/adapters/ui/notification-log-panel';
import type { NotificationEntry } from '@/core/notification-log';

describe('notification log panel', () => {
  it('uses semantic close and review buttons and marks reviewed entries read', () => {
    const onClose = vi.fn();
    const onReviewPirate = vi.fn();
    const onMarkRead = vi.fn();
    const review = { kind: 'pirate-faction' as const, factionId: 'pirate-1' };
    const panel = createNotificationLogPanel([
      { id: 'notification-3', message: 'Pirates demand tribute.', type: 'warning', turn: 8, read: false, review },
    ], {
      onClose,
      onFocusTarget: vi.fn(),
      onReviewPirate,
      onMarkRead,
    });

    const close = panel.querySelector('#close-log');
    const reviewButton = panel.querySelector('[data-review-pirate]');
    expect(close?.tagName).toBe('BUTTON');
    expect(close?.getAttribute('aria-label')).toBe('Close message log');
    expect(reviewButton?.tagName).toBe('BUTTON');

    (reviewButton as HTMLButtonElement).click();
    expect(onMarkRead).toHaveBeenCalledWith('notification-3');
    expect(onReviewPirate).toHaveBeenCalledWith(review);
    (close as HTMLButtonElement).click();
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('renders target-bearing entries as focusable rows', () => {
    const target = {
      kind: 'map' as const,
      coord: { q: 5, r: 4 },
      label: 'Barbarian raiders',
    };
    const onFocusTarget = vi.fn();
    const entries: NotificationEntry[] = [
      { id: 'notification-1', message: 'Barbarian raiders spotted!', type: 'warning', turn: 7, read: false, target },
    ];

    const panel = createNotificationLogPanel(entries, {
      onClose: vi.fn(),
      onFocusTarget,
    });
    const row = panel.querySelector('[data-notification-target="map"]') as HTMLElement | null;

    expect(row).not.toBeNull();
    row?.click();
    expect(onFocusTarget).toHaveBeenCalledWith(target);
  });

  it('renders city-linked entries as clickable and fires onOpenCity on click', () => {
    const onOpenCity = vi.fn();
    const entries: NotificationEntry[] = [
      { id: 'notification-2', message: 'Carthage can start Oracle of Delphi. Tap to open that city.', type: 'info', turn: 5, read: false, linkedCityId: 'city-1' },
    ];

    const panel = createNotificationLogPanel(entries, {
      onClose: vi.fn(),
      onFocusTarget: vi.fn(),
      onOpenCity,
    });

    const row = panel.querySelector('[data-notification-city]') as HTMLElement | null;
    expect(row).not.toBeNull();
    row?.click();
    expect(onOpenCity).toHaveBeenCalledWith('city-1');
  });

  it('expands persisted combat detail without triggering the notification row action', () => {
    const panel = createNotificationLogPanel([{
      id: 'notification-4', message: 'Archer was attacked.', type: 'warning', turn: 9, read: false,
      combatDetails: {
        facts: [{ label: 'Unknown advantage', operation: 'multiplier', value: 1.1, outcome: 'applied', redacted: true }],
      },
    }], { onClose: vi.fn(), onFocusTarget: vi.fn() });

    const toggle = panel.querySelector('[data-combat-details-toggle]') as HTMLButtonElement;
    const details = panel.querySelector('[data-combat-details]') as HTMLElement;
    expect(details.hidden).toBe(true);
    toggle.click();
    expect(details.hidden).toBe(false);
    expect(details.textContent).toContain('Unknown advantage ×1.1');
    expect(toggle.textContent).toBe('Hide calculation');
  });
});

describe('notification log keyboard access (#1459)', () => {
  it('names itself, and a map or city jump is a real button as well as a clickable row', () => {
    const target = { kind: 'map' as const, coord: { q: 5, r: 4 }, label: 'Barbarian raiders' };
    const onFocusTarget = vi.fn();
    const onOpenCity = vi.fn();
    const panel = createNotificationLogPanel([
      { id: 'n1', message: 'Raiders spotted!', type: 'warning', turn: 7, read: false, target },
      { id: 'n2', message: 'Carthage can start the Oracle.', type: 'info', turn: 5, read: false, linkedCityId: 'city-1' },
      { id: 'n3', message: 'Nothing to jump to.', type: 'info', turn: 4, read: false },
    ], { onClose: vi.fn(), onFocusTarget, onOpenCity });

    expect(panel.getAttribute('aria-label')).toBe('Message log');
    const mapButton = panel.querySelector<HTMLButtonElement>('[data-notification-target="map"] > button')!;
    expect(mapButton.textContent).toContain('Raiders spotted!');
    expect(mapButton.textContent).toContain('Show on map');
    expect(mapButton.getAttribute('aria-label')).toContain('Show on map');
    mapButton.click();
    expect(onFocusTarget).toHaveBeenCalledTimes(1);
    expect(onFocusTarget).toHaveBeenCalledWith(target);

    const cityButton = panel.querySelector<HTMLButtonElement>('[data-notification-city] > button')!;
    expect(cityButton.getAttribute('aria-label')).toContain('Open city');
    cityButton.click();
    expect(onOpenCity).toHaveBeenCalledTimes(1);

    // An entry with nowhere to go is plain text, not a dead control.
    const plain = Array.from(panel.querySelectorAll('div')).find(el => el.textContent?.includes('Nothing to jump to.'))!;
    expect(plain.querySelector('button')).toBeNull();
  });
});

describe('Journal turn summaries, filters, and incident consolidation (#1932)', () => {
  it('shows a turn summary and filters by All, This turn, and Alerts', () => {
    const panel = createNotificationLogPanel([
      { id: 'e1', message: 'Carthage finished Granary.', type: 'success', turn: 10, read: true, linkedCityId: 'city-1' },
      { id: 'e2', message: 'Trade route delivered +12 gold.', type: 'info', turn: 12, read: false },
      { id: 'e3', message: 'Barbarian raiders spotted!', type: 'warning', turn: 12, read: false, target: { kind: 'map', coord: { q: 3, r: 4 }, label: 'Raiders' } },
    ], {
      currentTurn: 12,
      onClose: vi.fn(),
      onFocusTarget: vi.fn(),
      onOpenCity: vi.fn(),
    });

    const summary = panel.querySelector('[data-journal-summary="true"]');
    expect(summary?.textContent).toContain('Turn 12');
    expect(summary?.textContent).toContain('2 new');
    expect(summary?.textContent).toContain('1 alert');

    const turnHeaders = Array.from(panel.querySelectorAll('[data-journal-turn-header]')).map(el => el.textContent);
    expect(turnHeaders).toEqual(['Turn 12 · This turn', 'Turn 10']);

    const thisTurnBtn = panel.querySelector<HTMLButtonElement>('[data-journal-filter="this-turn"]')!;
    const alertsBtn = panel.querySelector<HTMLButtonElement>('[data-journal-filter="alerts"]')!;
    const allBtn = panel.querySelector<HTMLButtonElement>('[data-journal-filter="all"]')!;
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');

    thisTurnBtn.click();
    expect(thisTurnBtn.getAttribute('aria-pressed')).toBe('true');
    expect(panel.textContent).toContain('Trade route delivered +12 gold.');
    expect(panel.textContent).toContain('Barbarian raiders spotted!');
    expect(panel.textContent).not.toContain('Carthage finished Granary.');

    alertsBtn.click();
    expect(alertsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(panel.textContent).toContain('Barbarian raiders spotted!');
    expect(panel.textContent).not.toContain('Trade route delivered +12 gold.');

    allBtn.click();
    expect(panel.textContent).toContain('Carthage finished Granary.');
  });

  it('consolidates multiple notices for the same incident on the same turn and expands them without jumping', () => {
    const onOpenCity = vi.fn();
    const onFocusTarget = vi.fn();
    const coordTarget = { kind: 'map' as const, coord: { q: 6, r: 2 }, label: 'Northern Pass' };
    const panel = createNotificationLogPanel([
      { id: 'c1', message: 'Carthage grew to size 5.', type: 'info', turn: 12, read: false, linkedCityId: 'city-1' },
      { id: 'c2', message: 'Carthage is facing unrest!', type: 'warning', turn: 12, read: false, linkedCityId: 'city-1' },
      { id: 'm1', message: 'Scout spotted raiders at Northern Pass.', type: 'info', turn: 12, read: false, target: coordTarget },
      { id: 'm2', message: 'Raiders pillaged farm at Northern Pass.', type: 'warning', turn: 12, read: false, target: coordTarget },
      // Different turn — must NOT consolidate with turn 12 city-1 notices.
      { id: 'c0', message: 'Carthage built Monument.', type: 'success', turn: 11, read: true, linkedCityId: 'city-1' },
    ], {
      currentTurn: 12,
      onClose: vi.fn(),
      onFocusTarget,
      onOpenCity,
    });

    const toggles = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-incident-toggle]'));
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.textContent).toContain('+1 related');
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');

    // Expanding related notices must NOT fire onOpenCity or onFocusTarget.
    toggles[0]!.click();
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('true');
    expect(toggles[0]!.textContent).toContain('Hide related');
    expect(onOpenCity).not.toHaveBeenCalled();
    expect(onFocusTarget).not.toHaveBeenCalled();

    // City-linked rows show an explicit 'Open city' anchor label.
    const cityAnchors = Array.from(panel.querySelectorAll('[data-journal-anchor="city"]'));
    expect(cityAnchors.length).toBeGreaterThanOrEqual(2);
    expect(cityAnchors[0]!.textContent).toBe('Open city');
  });

  it('fires onClose once and ignores retained row clicks after filter switch or close', () => {
    const onClose = vi.fn();
    const onOpenCity = vi.fn();
    const panel = createNotificationLogPanel([
      { id: 'c1', message: 'Carthage grew.', type: 'info', turn: 12, read: false, linkedCityId: 'city-1' },
      { id: 'w1', message: 'Alert!', type: 'warning', turn: 11, read: false },
    ], {
      currentTurn: 12,
      onClose,
      onFocusTarget: vi.fn(),
      onOpenCity,
    });

    const staleCityRow = panel.querySelector<HTMLElement>('[data-notification-city="city-1"]')!;
    panel.querySelector<HTMLButtonElement>('[data-journal-filter="alerts"]')!.click();
    staleCityRow.click();
    expect(onOpenCity).not.toHaveBeenCalled();

    panel.querySelector<HTMLButtonElement>('[data-journal-filter="all"]')!.click();
    const liveCityRow = panel.querySelector<HTMLElement>('[data-notification-city="city-1"]')!;
    const closeBtn = panel.querySelector<HTMLButtonElement>('#close-log')!;
    closeBtn.click();
    closeBtn.click();
    liveCityRow.click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenCity).not.toHaveBeenCalled();
  });
});

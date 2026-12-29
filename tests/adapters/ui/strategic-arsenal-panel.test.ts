// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { createStrategicArsenalPanel } from '@/adapters/ui/strategic-arsenal-panel';
import { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR } from '@/adapters/ui/modal-contract';

describe('createStrategicArsenalPanel (#545 MR4)', () => {
  it('renders arsenal count/capacity and closes via callback', () => {
    const container = document.createElement('div');
    const onClose = vi.fn();
    createStrategicArsenalPanel(container, { arsenalCount: 1, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null }, onClose);
    expect(container.textContent).toContain('1');
    expect(container.textContent).toContain('3');
    (container.querySelector('[aria-label="Close"]') as HTMLElement).click();
    expect(onClose).toHaveBeenCalled();
  });

  it('shows how many civs have struck this civ when non-zero', () => {
    const container = document.createElement('div');
    createStrategicArsenalPanel(container, { arsenalCount: 1, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: ['p2'], activeArmsControlCap: null }, vi.fn());
    expect(container.textContent).toContain('1 civilization');
  });

  it('omits the arms-control-cap and retaliation-risk lines when there is no active cap (#545 MR6: cap line now exists, gated correctly)', () => {
    const container = document.createElement('div');
    createStrategicArsenalPanel(container, { arsenalCount: 1, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null }, vi.fn());
    expect(container.textContent).not.toMatch(/arms.control/i);
    expect(container.textContent).not.toMatch(/retaliation.risk/i);
  });

  it('shows the active arms-control cap when present (#545 MR6)', () => {
    const container = document.createElement('div');
    createStrategicArsenalPanel(container, { arsenalCount: 2, arsenalCapacity: 5, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: 3 }, vi.fn());
    expect(container.textContent).toMatch(/arms.control.*cap.*3/i);
  });

  it('#1932: marks the panel as an accessible modal and renders the warhead capacity progressbar', () => {
    const container = document.createElement('div');
    const panel = createStrategicArsenalPanel(container, { arsenalCount: 2, arsenalCapacity: 4, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null }, vi.fn());
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    const closeBtn = panel.querySelector('[aria-label="Close"]')!;
    expect(closeBtn.hasAttribute(MODAL_CANCEL_ATTR)).toBe(true);
    expect(closeBtn.hasAttribute(MODAL_INITIAL_FOCUS_ATTR)).toBe(true);

    const bar = panel.querySelector('[role="progressbar"]')!;
    expect(bar).toBeTruthy();
    expect(bar.getAttribute('aria-valuenow')).toBe('2');
    expect(bar.getAttribute('aria-valuemax')).toBe('4');
  });

  it('deduplicates, fires onClose once, and ignores retained close controls after replacement', () => {
    const container = document.createElement('div');
    const onClose = vi.fn();
    const first = createStrategicArsenalPanel(
      container,
      { arsenalCount: 1, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null },
      onClose,
    );
    const firstClose = first.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    firstClose.click();
    firstClose.click();
    expect(onClose).toHaveBeenCalledTimes(1);

    const staleClose = vi.fn();
    const stale = createStrategicArsenalPanel(
      container,
      { arsenalCount: 1, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null },
      staleClose,
    );
    const staleBtn = stale.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
    createStrategicArsenalPanel(
      container,
      { arsenalCount: 2, arsenalCapacity: 3, platforms: [], strikesReceivedFromCivIds: [], activeArmsControlCap: null },
      vi.fn(),
    );

    expect(container.querySelectorAll('#strategic-arsenal-panel')).toHaveLength(1);
    staleBtn.click();
    expect(staleClose).not.toHaveBeenCalled();
  });
});

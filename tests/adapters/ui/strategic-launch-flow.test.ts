// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import type { GameState } from '@/core/types';
import { createStrategicLaunchFlow, closeStrategicLaunchFlow } from '@/adapters/ui/strategic-launch-flow';

const TARGET_POS = { q: 0, r: 0 };
const AT_PEACE = { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 0, peakMilitary: 0 } };
const AT_WAR_WITH_P2 = { ...AT_PEACE, atWarWith: ['p2'] };

function makeState(overrides: Partial<GameState> = {}): GameState {
  return {
    turn: 1, currentPlayer: 'p1',
    civilizations: {
      p1: {
        id: 'p1', cities: ['silo'], strategicArsenal: 2, diplomacy: { ...AT_WAR_WITH_P2, strategicStrikesReceivedFrom: [] },
        visibility: { tiles: { '0,0': 'visible' }, lastSeen: {} },
      } as any,
      p2: { id: 'p2', cities: ['target'] } as any,
    },
    cities: {
      silo: { id: 'silo', name: 'Silo City', owner: 'p1', position: { q: -5, r: -5 }, buildings: ['missile_silo'] } as any,
      target: { id: 'target', name: 'Target City', owner: 'p2', position: TARGET_POS } as any,
    },
    units: {},
    map: { width: 10, height: 10, tiles: {}, wrapsHorizontally: false, rivers: [] },
    // #545 MR7: default to 'on' -- this file's pre-existing tests all
    // implicitly assume on-mode behavior.
    settings: { superweapons: 'on' } as any,
    ...overrides,
  } as GameState;
}

describe('createStrategicLaunchFlow (#545 MR4 §14 stages 2-3)', () => {
  it('stage 2 lists every legal target city', () => {
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    expect(container.textContent).toContain('Target City');
  });

  it('selecting a target calls onSetPreview with a non-null presentation', () => {
    const onSetPreview = vi.fn();
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview, onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(onSetPreview).toHaveBeenCalledWith(expect.objectContaining({ tiles: expect.any(Array) }));
  });

  it('advancing to stage 3 shows the locked confirmation copy and clears the map preview', () => {
    const onSetPreview = vi.fn();
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview, onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    (container.querySelector('[data-action="advance-to-confirm"]') as HTMLElement).click();
    expect(container.textContent).toContain('The city lies in ruins.');
    expect(container.textContent).toContain('Fallout has devastated the surrounding region.');
    expect(onSetPreview).toHaveBeenLastCalledWith(null);
  });

  it('confirming stage 3 calls onConfirmLaunch with the chosen target and never before', () => {
    const onConfirmLaunch = vi.fn();
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch, onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(onConfirmLaunch).not.toHaveBeenCalled();
    (container.querySelector('[data-action="advance-to-confirm"]') as HTMLElement).click();
    (container.querySelector('[data-action="confirm-launch"]') as HTMLElement).click();
    expect(onConfirmLaunch).toHaveBeenCalledWith('target');
  });

  it('never lists an illegal target (e.g. a civ not at war), while still listing a legal one', () => {
    const container = document.createElement('div');
    const base = makeState();
    const state = makeState({
      civilizations: { ...base.civilizations, p3: { id: 'p3', cities: ['peaceful'] } as any },
      cities: { ...base.cities, peaceful: { id: 'peaceful', name: 'Peaceful City', owner: 'p3', position: { q: 1, r: 1 } } as any },
    });
    createStrategicLaunchFlow(container, state, 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    expect(container.textContent).not.toContain('Peaceful City');
    expect(container.textContent).toContain('Target City');
  });

  it('labels reputation-magnitude preview correctly for first-use vs retaliation', () => {
    const container = document.createElement('div');
    const state = makeState({
      civilizations: {
        p1: {
          id: 'p1', cities: ['silo'], strategicArsenal: 2, diplomacy: { ...AT_WAR_WITH_P2, strategicStrikesReceivedFrom: ['p2'] },
          visibility: { tiles: { '0,0': 'visible' }, lastSeen: {} },
        } as any,
        p2: { id: 'p2', cities: ['target'] } as any,
      },
    });
    createStrategicLaunchFlow(container, state, 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(container.textContent).toContain('-20');
    expect(container.textContent).not.toContain('-60');
  });

  it('shows the exact predicted HP/gold effect for an undefended target (spec §14: real numbers, not vague prose)', () => {
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(container.textContent).toContain('1 HP');
  });

  it('states what a visibly garrisoned city and its garrison keep (#2340)', () => {
    const base = makeState();
    const state = makeState({
      civilizations: { ...base.civilizations, p2: { id: 'p2', cities: ['target'], gold: 1000 } as any },
      units: { guard: { id: 'guard', type: 'warrior', owner: 'p2', position: TARGET_POS, health: 100 } as any },
    });
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, state, 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();

    expect(container.textContent).toContain('Target City is garrisoned. It will drop to 50 HP and lose 75 gold. The garrison will survive with 50 HP.');
  });

  it('provides an expandable exact-mechanics section separate from the always-visible summary (spec §14 progressive disclosure)', () => {
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    const details = container.querySelector('details');
    expect(details).toBeTruthy();
    expect(details?.querySelector('summary')?.textContent).toBe('Exact mechanics');
    expect(details?.textContent).toContain('Blast radius: 3 tiles');
  });

  it('closing the flow clears the map preview and calls onClose', () => {
    const onSetPreview = vi.fn();
    const onClose = vi.fn();
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview, onConfirmLaunch: vi.fn(), onClose });
    (container.querySelector('[aria-label="Close"]') as HTMLElement).click();
    expect(onSetPreview).toHaveBeenLastCalledWith(null);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('retaliation-risk preview note (#545 MR5)', () => {
  it('shows the retaliation-risk note when the target civ has known strategic capability', () => {
    const container = document.createElement('div');
    const state = makeState({
      builtNationalProjects: { 'p2:manhattan_project': { civId: 'p2', cityId: 'target', eraBuilt: 10 } } as never,
    });
    createStrategicLaunchFlow(container, state, 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(container.textContent).toContain('their own strategic capability');
  });

  it('omits the note when the target civ has no known strategic capability', () => {
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    (container.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(container.textContent).not.toContain('their own strategic capability');
  });
});

describe('closeStrategicLaunchFlow (#545 MR8 hot-seat handoff)', () => {
  it('removes the panel', () => {
    const container = document.createElement('div');
    createStrategicLaunchFlow(container, makeState(), 'p1', { onSetPreview: vi.fn(), onConfirmLaunch: vi.fn(), onClose: vi.fn() });
    expect(container.querySelector('#strategic-launch-flow')).not.toBeNull();
    closeStrategicLaunchFlow(container);
    expect(container.querySelector('#strategic-launch-flow')).toBeNull();
  });

  it('wires modal contract, 44px target selection state, and safe confirm initial focus (#1932)', () => {
    const container = document.createElement('div');
    const root = createStrategicLaunchFlow(container, makeState(), 'p1', {
      onSetPreview: vi.fn(),
      onConfirmLaunch: vi.fn(),
      onClose: vi.fn(),
    });
    expect(root.getAttribute('data-modal')).toBe('true');
    expect(root.getAttribute('aria-labelledby')).toBe('strategic-launch-flow-title');
    const closeStage2 = root.querySelector('[aria-label="Close"]') as HTMLButtonElement;
    expect(closeStage2.getAttribute('data-modal-cancel')).toBe('true');
    expect(closeStage2.getAttribute('data-modal-initial-focus')).toBe('true');

    const row = root.querySelector('[data-target-city-id="target"]') as HTMLElement;
    expect(row.style.minHeight).toBe('44px');
    expect(row.getAttribute('aria-pressed')).toBe('false');
    row.click();
    const selectedRow = root.querySelector('[data-target-city-id="target"]') as HTMLElement;
    expect(selectedRow.getAttribute('aria-pressed')).toBe('true');

    (root.querySelector('[data-action="advance-to-confirm"]') as HTMLButtonElement).click();
    expect(root.getAttribute('aria-labelledby')).toBe('strategic-launch-flow-title');
    const backBtn = root.querySelector('[data-action="back-to-select"]') as HTMLButtonElement;
    const launchBtn = root.querySelector('[data-action="confirm-launch"]') as HTMLButtonElement;
    expect(backBtn.getAttribute('data-modal-initial-focus')).toBe('true');
    expect(launchBtn.getAttribute('data-modal-initial-focus')).toBeNull();
  });

  it('restores the map preview on Back and fires onConfirmLaunch at most once on double-click', () => {
    const container = document.createElement('div');
    const onSetPreview = vi.fn();
    const onConfirmLaunch = vi.fn();
    const onClose = vi.fn();
    const root = createStrategicLaunchFlow(container, makeState(), 'p1', {
      onSetPreview,
      onConfirmLaunch,
      onClose,
    });

    (root.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    (root.querySelector('[data-action="advance-to-confirm"]') as HTMLButtonElement).click();
    expect(onSetPreview).toHaveBeenLastCalledWith(null);

    (root.querySelector('[data-action="back-to-select"]') as HTMLButtonElement).click();
    expect(onSetPreview.mock.calls.at(-1)?.[0]).not.toBeNull();

    (root.querySelector('[data-action="advance-to-confirm"]') as HTMLButtonElement).click();
    const launchBtn = root.querySelector('[data-action="confirm-launch"]') as HTMLButtonElement;
    launchBtn.click();
    launchBtn.click();

    expect(onConfirmLaunch).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closeStrategicLaunchFlow clears the map blast preview and runs onClose so hot-seat handoff leaves no stale overlay', () => {
    const container = document.createElement('div');
    const onSetPreview = vi.fn();
    const onConfirmLaunch = vi.fn();
    const onClose = vi.fn();
    const root = createStrategicLaunchFlow(container, makeState(), 'p1', {
      onSetPreview,
      onConfirmLaunch,
      onClose,
    });

    (root.querySelector('[data-target-city-id="target"]') as HTMLElement).click();
    expect(onSetPreview.mock.calls.at(-1)?.[0]).not.toBeNull();
    const advanceBtn = root.querySelector('[data-action="advance-to-confirm"]') as HTMLButtonElement;

    closeStrategicLaunchFlow(container);
    expect(onSetPreview).toHaveBeenLastCalledWith(null);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Stale button references from the closed flow must be inert.
    onSetPreview.mockClear();
    advanceBtn.click();
    expect(onSetPreview).not.toHaveBeenCalled();
    expect(onConfirmLaunch).not.toHaveBeenCalled();
  });
});

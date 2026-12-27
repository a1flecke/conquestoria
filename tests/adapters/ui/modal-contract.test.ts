// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR, markModal } from '@/adapters/ui/modal-contract';
import { createEndTurnWarningPanel } from '@/adapters/ui/end-turn-warning-panel';
import { createUnitDeleteConfirmationPanel } from '@/adapters/ui/unit-delete-confirmation-panel';
import { createRequiredChoicePanel } from '@/adapters/ui/required-choice-panel';
import { createReligionBoonModal } from '@/adapters/ui/religion-boon-modal';
import { createWorkerReplacementConfirmPanel, createWorkerTaskWarningPanel } from '@/adapters/ui/worker-task-warning-panel';

// #1459: each blocking decision dialog declares what is safe about it; the focus manager
// (tests/application/panel-focus-manager.test.ts) turns that into focus entry, a Tab trap and Escape.

function cancelOf(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${MODAL_CANCEL_ATTR}]`);
}
function initialFocusOf(root: HTMLElement): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[${MODAL_INITIAL_FOCUS_ATTR}]`);
}

describe('markModal', () => {
  it('flags the root and the chosen controls', () => {
    const root = document.createElement('div');
    const cancel = document.createElement('button');
    root.appendChild(cancel);
    markModal(root, { cancel, initialFocus: cancel });
    expect(root.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(root)).toBe(cancel);
    expect(initialFocusOf(root)).toBe(cancel);
  });
});

describe('blocking decision dialogs declare their modal contract (#1459)', () => {
  beforeEach(() => {
    document.body.textContent = '';
  });

  it('end-turn warning: Escape cancels, focus starts on the first idle unit', () => {
    const onCancel = vi.fn();
    const panel = createEndTurnWarningPanel(document.body, {
      unmovedUnits: [{ unitId: 'u1', label: 'Scout', positionLabel: '1, 1' }],
      onGoToUnit: vi.fn(), onEndTurnAnyway: vi.fn(), onCancel,
    });
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(panel)?.textContent).toBe('Cancel');
    expect(initialFocusOf(panel)?.textContent).toBe('Scout at 1, 1');
    cancelOf(panel)!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('delete confirmation: the safe Cancel button takes focus and answers Escape', () => {
    const panel = createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Scout', onConfirm: vi.fn(), onCancel: vi.fn(),
    });
    expect(cancelOf(panel)?.textContent).toBe('Cancel');
    expect(initialFocusOf(panel)).toBe(cancelOf(panel));
  });

  it('delete confirmation without a Cancel focuses the only choice and has no Escape target', () => {
    const panel = createUnitDeleteConfirmationPanel(document.body, {
      unitName: 'Missionary', confirmLabel: 'OK', hideCancel: true, onConfirm: vi.fn(), onCancel: vi.fn(),
    });
    expect(cancelOf(panel)).toBeNull();
    expect(initialFocusOf(panel)?.textContent).toBe('OK');
  });

  it('worker warnings: the keep-working choice is the safe default and the Escape target', () => {
    const task = createWorkerTaskWarningPanel(document.body, {
      improvementName: 'Farm', turnsLeft: 2, onConfirm: vi.fn(), onCancel: vi.fn(),
    });
    expect(cancelOf(task)?.textContent).toBe('Keep working');
    expect(initialFocusOf(task)).toBe(cancelOf(task));

    const replace = createWorkerReplacementConfirmPanel(document.body, {
      existingName: 'Farm', newName: 'Mine', onConfirm: vi.fn(), onCancel: vi.fn(),
    } as Parameters<typeof createWorkerReplacementConfirmPanel>[1]);
    expect(cancelOf(replace)?.textContent).toBe('Keep');
    expect(initialFocusOf(replace)).toBe(cancelOf(replace));
  });

  it('required choices route Escape back to the map', () => {
    const onBackToMap = vi.fn();
    const panel = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [],
      onChooseResearch: vi.fn(), onChooseCityBuild: vi.fn(), onOpenTech: vi.fn(), onOpenCity: vi.fn(),
      onBackToMap,
    });
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    const back = cancelOf(panel);
    expect(back?.textContent).toBe('Back to map');
    expect(initialFocusOf(panel)).toBe(back);
    back!.click();
    expect(onBackToMap).toHaveBeenCalledOnce();
  });

  it('the religion boon choice is modal but cannot be dismissed with Escape', () => {
    createReligionBoonModal(document.body, { religionName: 'Order of Test', onChooseBoon: vi.fn() });
    const modal = document.getElementById('religion-boon-modal')!;
    expect(modal.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(modal)).toBeNull();
  });
});

describe('older decisions and ceremonies declare the same contract (#1459)', () => {
  beforeEach(() => {
    document.body.textContent = '';
  });

  it('city capture is a required choice that starts on Occupy, never on the destructive Raze', async () => {
    const { createCityCapturePanel } = await import('@/adapters/ui/city-capture-panel');
    const panel = createCityCapturePanel(document.body, {
      cityName: 'Carthage', occupiedPopulation: 4, razeGold: 30, onOccupy: vi.fn(), onRaze: vi.fn(),
    });
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(panel)).toBeNull();
    expect(initialFocusOf(panel)?.textContent).toBe('Occupy');
  });

  it('entering a neutral city (which declares war) starts on, and answers Escape with, Cancel', async () => {
    const { createForeignCityEntryPanel } = await import('@/adapters/ui/foreign-city-entry-panel');
    const onCancel = vi.fn();
    const panel = createForeignCityEntryPanel(document.body, {
      cityName: 'Tyre', defenderName: 'Phoenicia', onConfirm: vi.fn(), onCancel,
    } as never);
    expect(cancelOf(panel)?.textContent).toBe('Cancel');
    expect(initialFocusOf(panel)).toBe(cancelOf(panel));
    cancelOf(panel)!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a Great General choice and a beast hoard choice are required decisions starting on their first option', async () => {
    const { createBeastHoardPanel } = await import('@/adapters/ui/beast-hoard-panel');
    const hoard = createBeastHoardPanel(document.body, {
      beastName: 'Dragon', gold: 50, lore: 40, trophyGoldPerTurn: 2,
    } as never, vi.fn());
    expect(hoard.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(hoard)).toBeNull();
    expect(initialFocusOf(hoard)).toBe(hoard.querySelector('button[data-choice]'));
  });

  it('Great General command previews start on Cancel (Confirm spends a charge) and Cancel answers Escape', async () => {
    const { createRallyPanel } = await import('@/adapters/ui/general-command-panel');
    const onCancel = vi.fn();
    const panel = createRallyPanel(document.body, {
      targets: [], healAmount: 30, eligibility: { isFinalCharge: false },
    } as never, vi.fn(), onCancel);
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(cancelOf(panel)?.textContent).toBe('Cancel');
    expect(initialFocusOf(panel)).toBe(cancelOf(panel));
    cancelOf(panel)!.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});

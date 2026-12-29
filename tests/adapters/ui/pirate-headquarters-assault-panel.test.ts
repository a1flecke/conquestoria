// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { createPirateHeadquartersAssaultPanel } from '@/adapters/ui/pirate-headquarters-assault-panel';

describe('pirate headquarters assault panel', () => {
  it('shows the complete deterministic preview before confirm', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const panel = createPirateHeadquartersAssaultPanel(document.body, {
      factionId: 'pirate-1', unitId: 'ship-1',
      preview: {
        available: true, reason: null, damageToHeadquarters: 35, counterfireDamage: 12,
        integrityBefore: 60, integrityAfter: 25, bounty: 60, destroysHeadquarters: false,
      },
    } as any, { onConfirm, onCancel });

    expect(panel.textContent).toContain('Integrity: 60 -> 25');
    expect(panel.textContent).toContain('Counterfire: 12 HP');
    expect(panel.textContent).toContain('Consumes this unit\'s action and movement');
    expect(panel.textContent).toContain('Destruction bounty: 60 gold');
    expect(panel.getAttribute('data-modal')).toBe('true');

    const meter = panel.querySelector('[role="progressbar"]') as HTMLElement;
    expect(meter).not.toBeNull();
    expect(meter.getAttribute('aria-valuemin')).toBe('0');
    expect(meter.getAttribute('aria-valuemax')).toBe('60');
    expect(meter.getAttribute('aria-valuenow')).toBe('25');

    const confirm = panel.querySelector('[data-action="confirm-pirate-assault"]') as HTMLButtonElement;
    const cancel = panel.querySelector('[aria-label="Cancel pirate assault"]') as HTMLButtonElement;
    expect(cancel.getAttribute('data-modal-cancel')).toBe('true');
    expect(cancel.getAttribute('data-modal-initial-focus')).toBe('true');
    confirm.click();
    confirm.click();
    cancel.click();
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();

    const onSecondCancel = vi.fn();
    const secondPanel = createPirateHeadquartersAssaultPanel(document.body, {
      factionId: 'pirate-1', unitId: 'ship-1',
      preview: {
        available: true, reason: null, damageToHeadquarters: 35, counterfireDamage: 12,
        integrityBefore: 60, integrityAfter: 25, bounty: 60, destroysHeadquarters: false,
      },
    } as any, { onConfirm: vi.fn(), onCancel: onSecondCancel });
    const secondCancel = secondPanel.querySelector('[aria-label="Cancel pirate assault"]') as HTMLButtonElement;
    secondCancel.click();
    secondCancel.click();
    expect(onSecondCancel).toHaveBeenCalledOnce();
  });

  it('deduplicates document-wide and ignores retained clicks after removal or replacement', () => {
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');
    document.body.append(firstContainer, secondContainer);
    try {
      const staleConfirm = vi.fn();
      const staleCancel = vi.fn();
      const pending = {
        factionId: 'pirate-1', unitId: 'ship-1',
        preview: {
          available: true, reason: null, damageToHeadquarters: 35, counterfireDamage: 12,
          integrityBefore: 60, integrityAfter: 25, bounty: 60, destroysHeadquarters: false,
        },
      } as any;
      const first = createPirateHeadquartersAssaultPanel(firstContainer, pending, {
        onConfirm: staleConfirm,
        onCancel: staleCancel,
      });
      const staleConfirmBtn = first.querySelector<HTMLButtonElement>('[data-action="confirm-pirate-assault"]')!;
      const staleCancelBtn = first.querySelector<HTMLButtonElement>('[aria-label="Cancel pirate assault"]')!;

      createPirateHeadquartersAssaultPanel(secondContainer, pending, {
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      });

      expect(document.querySelectorAll('#pirate-headquarters-assault-panel')).toHaveLength(1);
      staleConfirmBtn.click();
      staleCancelBtn.click();
      expect(staleConfirm).not.toHaveBeenCalled();
      expect(staleCancel).not.toHaveBeenCalled();
    } finally {
      firstContainer.remove();
      secondContainer.remove();
    }
  });
});

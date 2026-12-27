import { fixtureValue } from '../../helpers/fixture-value';
/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCustomCivPanel } from '@/adapters/ui/custom-civ-panel';

describe('custom-civ-panel', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('renders a setup-style header and grouped editor sections', () => {
    const panel = createCustomCivPanel(document.body, { onSave: () => {}, onCancel: () => {} });

    expect(panel.querySelector('[data-role="setup-panel-header"]')).toBeTruthy();
    expect(panel.querySelector('[data-role="custom-civ-basics"]')).toBeTruthy();
    expect(panel.querySelector('[data-role="custom-civ-traits"]')).toBeTruthy();
    expect(panel.querySelector('[data-role="custom-civ-city-names"]')).toBeTruthy();
  });

  it('renders a trait budget display and primary trait picker', () => {
    const panel = createCustomCivPanel(document.body, { onSave: () => {}, onCancel: () => {} });
    expect(panel.textContent).toContain('Trait budget');
    expect(panel.querySelector('[data-section="primary-trait"]')).toBeTruthy();
  });

  it('keeps save disabled until the custom civ is fully valid', () => {
    const onSave = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: () => {} });

    const save = panel.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement;
    const validation = panel.querySelector('[data-role="custom-civ-validation"]') as HTMLElement;
    expect(save.disabled).toBe(true);
    expect(save.dataset.ready).toBe('false');
    expect(validation.textContent).toBeTruthy();
    expect(save.style.opacity).toBe('0.45');
    expect(save.style.cursor).toBe('not-allowed');
  });

  it('enables save after all required fields are filled', () => {
    const onSave = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: () => {} });

    fillRequiredFields(panel);

    const save = panel.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement;
    const validation = panel.querySelector('[data-role="custom-civ-validation"]') as HTMLElement;
    expect(save.disabled).toBe(false);
    expect(save.dataset.ready).toBe('true');
    expect(validation.textContent).toContain('Ready to save');
    expect(save.style.opacity).toBe('1');
    expect(save.style.cursor).toBe('pointer');
  });

  it('calls onSave with a valid CustomCivDefinition when save is clicked', () => {
    const onSave = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: () => {} });

    fillRequiredFields(panel);
    (panel.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement).click();

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = fixtureValue(onSave.mock.calls[0])[0];
    expect(saved.id).toMatch(/^custom-/);
    expect(saved.name).toBeTruthy();
    expect(saved.cityNames.length).toBeGreaterThanOrEqual(6);
    expect(saved.primaryTrait).toBeTruthy();
    expect(saved.temperamentTraits.length).toBeGreaterThanOrEqual(1);
  });

  it('says so when saving fails, and keeps the editor open', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error('storage full'));
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: () => {} });
    fillRequiredFields(panel);

    (panel.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(panel.textContent).toContain('Could not save this civilization. Try again.'));
    expect(panel.isConnected).toBe(true);
  });

  it('calls onCancel when cancel is clicked', () => {
    const onCancel = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave: () => {}, onCancel });

    (panel.querySelector('[data-action="cancel-custom-civ"]') as HTMLButtonElement).click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('uses textContent for all user-provided strings, never innerHTML', () => {
    const panel = createCustomCivPanel(document.body, { onSave: () => {}, onCancel: () => {} });
    const nameInput = panel.querySelector('[data-field="civ-name"]') as HTMLInputElement;
    if (nameInput) {
      nameInput.value = '<img src=x onerror=alert(1)>';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    expect(panel.querySelector('img')).toBeNull();
  });

  it('limits temperament traits to at most 2 selections', () => {
    const panel = createCustomCivPanel(document.body, { onSave: () => {}, onCancel: () => {} });
    const traitButtons = panel.querySelectorAll('[data-section="temperament-traits"] button');

    for (let i = 0; i < Math.min(3, traitButtons.length); i++) {
      (traitButtons[i] as HTMLButtonElement).click();
    }

    const selected = panel.querySelectorAll('[data-section="temperament-traits"] button[data-selected="true"]');
    expect(selected.length).toBeLessThanOrEqual(2);
  });

  it('generates a collision-safe custom civ id when an existing civ uses the same name slug', () => {
    const onSave = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: () => {} }, {
      existingDefinitions: [
        {
          id: 'custom-sunfolk',
          name: 'Sunfolk',
          color: '#d9a441',
          leaderName: 'Aurelia',
          cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
          primaryTrait: 'scholarly',
          temperamentTraits: ['diplomatic', 'trader'],
        },
      ],
    });

    fillRequiredFields(panel);
    (panel.querySelector('[data-action="save-custom-civ"]') as HTMLButtonElement).click();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(fixtureValue(onSave.mock.calls[0])[0].id).toBe('custom-sunfolk-2');
  });

  it('serializes async onSave, blocks duplicate clicks and cancel while saving, and recovers on failure', async () => {
    let rejectFirst!: (reason: unknown) => void;
    const onSave = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      }))
      .mockResolvedValueOnce(undefined);
    const onCancel = vi.fn();
    const panel = createCustomCivPanel(document.body, { onSave, onCancel });
    fillRequiredFields(panel);

    const saveButton = panel.querySelector<HTMLButtonElement>('[data-action="save-custom-civ"]')!;
    const cancelButton = panel.querySelector<HTMLButtonElement>('[data-action="cancel-custom-civ"]')!;
    saveButton.click();
    saveButton.click();
    cancelButton.click();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(saveButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);
    expect(saveButton.textContent).toBe('Saving…');

    rejectFirst(new Error('Storage full'));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveButton.disabled).toBe(false);
    expect(cancelButton.disabled).toBe(false);
    expect(saveButton.textContent).toBe('Save Civilization');
    expect(panel.querySelector('[data-role="custom-civ-validation"]')?.textContent)
      .toContain('Could not save this civilization. Try again.');

    saveButton.click();
    await Promise.resolve();
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('locks form inputs and trait buttons during save and ignores late rejection after panel removal', async () => {
    let rejectSave!: (error: Error) => void;
    const onSave = vi.fn(() => new Promise<void>((_res, rej) => { rejectSave = rej; }));
    const panel = createCustomCivPanel(document.body, { onSave, onCancel: vi.fn() });
    fillRequiredFields(panel);

    const civNameInput = panel.querySelector<HTMLInputElement>('[data-field="civ-name"]')!;
    const saveButton = panel.querySelector<HTMLButtonElement>('[data-action="save-custom-civ"]')!;
    const primaryButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-section="primary-trait"] button'));

    saveButton.click();
    expect(civNameInput.disabled).toBe(true);
    expect(primaryButtons.every(btn => btn.disabled)).toBe(true);

    // Detaching the panel while saving must prevent a late rejection from re-enabling detached controls.
    panel.remove();
    rejectSave(new Error('Storage full'));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveButton.disabled).toBe(true);
    expect(civNameInput.disabled).toBe(true);
  });
});

function fillRequiredFields(panel: HTMLElement): void {
  const setInput = (selector: string, value: string) => {
    const el = panel.querySelector(selector) as HTMLInputElement;
    if (el) {
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };

  setInput('[data-field="civ-name"]', 'Sunfolk');
  setInput('[data-field="leader-name"]', 'Aurelia');
  setInput('[data-field="civ-color"]', '#d9a441');

  const primaryBtn = panel.querySelector('[data-section="primary-trait"] button') as HTMLButtonElement;
  if (primaryBtn) primaryBtn.click();

  const tempBtn = panel.querySelector('[data-section="temperament-traits"] button') as HTMLButtonElement;
  if (tempBtn) tempBtn.click();

  const cityInput = panel.querySelector('[data-field="city-names"]') as HTMLTextAreaElement;
  if (cityInput) {
    cityInput.value = 'Solara\nEmbergate\nSunspire\nGoldmere\nDawnwatch\nAuric';
    cityInput.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

describe('custom-civ-panel labels and keyboard contract (#1459)', () => {
  it('every field is named by its visible label, trait groups are named groups, selection is announced', async () => {
    const { createCustomCivPanel } = await import('@/adapters/ui/custom-civ-panel');
    document.body.innerHTML = '';
    const panel = createCustomCivPanel(document.body, { onSave: vi.fn(), onCancel: vi.fn() });
    for (const field of ['civ-name', 'leader-name', 'civ-color', 'city-names']) {
      const control = panel.querySelector<HTMLElement>(`[data-field="${field}"]`)!;
      expect(control.id, field).toBeTruthy();
      const label = panel.querySelector<HTMLLabelElement>(`label[for="${control.id}"]`);
      expect(label?.textContent, field).toBeTruthy();
    }
    for (const section of ['primary-trait', 'temperament-traits']) {
      const group = panel.querySelector(`[data-section="${section}"]`)!;
      expect(group.getAttribute('role')).toBe('group');
      expect(document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent).toBeTruthy();
    }
    const trait = panel.querySelector<HTMLButtonElement>('[data-section="primary-trait"] button')!;
    expect(trait.getAttribute('aria-pressed')).toBe('false');
    trait.click();
    expect(trait.getAttribute('aria-pressed')).toBe('true');
    expect(panel.querySelector('[data-role="custom-civ-validation"]')!.getAttribute('role')).toBe('status');

    expect(panel.hasAttribute('data-modal')).toBe(true);
    expect(panel.querySelector('[data-field="civ-name"]')!.hasAttribute('data-modal-initial-focus')).toBe(true);
    expect(panel.querySelector('[data-modal-cancel]')!.textContent).toBe('Cancel');
  });
});

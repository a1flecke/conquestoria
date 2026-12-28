// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createForeignCityEntryPanel } from '@/adapters/ui/foreign-city-entry-panel';

describe('foreign-city-entry-panel', () => {
  beforeEach(() => {
    document.body.textContent = '';
  });

  it('warns that entering a neutral city declares war and waits for confirmation', () => {
    const onConfirm = vi.fn();
    createForeignCityEntryPanel(document.body, {
      cityName: 'Athens',
      defenderName: 'Greece',
      onConfirm,
      onCancel: vi.fn(),
    });

    expect(document.body.textContent).toContain('declares war');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('replaces stale prompts when reopened', () => {
    createForeignCityEntryPanel(document.body, { cityName: 'Athens', defenderName: 'Greece', onConfirm: vi.fn(), onCancel: vi.fn() });
    createForeignCityEntryPanel(document.body, { cityName: 'Thebes', defenderName: 'Egypt', onConfirm: vi.fn(), onCancel: vi.fn() });

    expect(document.querySelectorAll('#foreign-city-entry-panel')).toHaveLength(1);
    expect(document.body.textContent).toContain('Thebes');
  });

  it('calls confirm at most once even if stale button references are clicked again', () => {
    const onConfirm = vi.fn();
    const panel = createForeignCityEntryPanel(document.body, {
      cityName: 'Athens',
      defenderName: 'Greece',
      onConfirm,
      onCancel: vi.fn(),
    });
    const continueButton = Array.from(panel.querySelectorAll('button'))
      .find(button => button.textContent === 'Continue')!;

    continueButton.click();
    continueButton.click();

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#foreign-city-entry-panel')).toBeNull();
  });

  it('calls cancel at most once even if stale button references are clicked again', () => {
    const onCancel = vi.fn();
    const panel = createForeignCityEntryPanel(document.body, {
      cityName: 'Athens',
      defenderName: 'Greece',
      onConfirm: vi.fn(),
      onCancel,
    });
    const cancelButton = Array.from(panel.querySelectorAll('button'))
      .find(button => button.textContent === 'Cancel')!;

    cancelButton.click();
    cancelButton.click();

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.querySelector('#foreign-city-entry-panel')).toBeNull();
  });

  it('cancel and confirm buttons have styled background and color (not browser-default)', () => {
    const panel = createForeignCityEntryPanel(document.body, {
      cityName: 'Athens', defenderName: 'Greece', onConfirm: vi.fn(), onCancel: vi.fn(),
    });
    const buttons = Array.from(panel.querySelectorAll('button')) as HTMLButtonElement[];
    for (const btn of buttons) {
      expect(btn.style.background, `${btn.textContent} background`).not.toBe('');
      expect(btn.style.color, `${btn.textContent} color`).not.toBe('');
    }
  });

  it('ignores stale confirm/cancel clicks from a replaced or detached prompt and deduplicates across containers', () => {
    const firstConfirm = vi.fn();
    const firstCancel = vi.fn();
    const first = createForeignCityEntryPanel(document.body, {
      cityName: 'Athens', defenderName: 'Greece', onConfirm: firstConfirm, onCancel: firstCancel,
    });
    const firstContinueBtn = Array.from(first.querySelectorAll('button')).find(b => b.textContent === 'Continue')!;
    const firstCancelBtn = Array.from(first.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!;

    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    createForeignCityEntryPanel(secondContainer, {
      cityName: 'Thebes', defenderName: 'Egypt', onConfirm: vi.fn(), onCancel: vi.fn(),
    });

    expect(document.querySelectorAll('#foreign-city-entry-panel')).toHaveLength(1);
    firstContinueBtn.click();
    firstCancelBtn.click();
    expect(firstConfirm).not.toHaveBeenCalled();
    expect(firstCancel).not.toHaveBeenCalled();
  });
});

/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { showGameModeSelect } from '@/adapters/ui/game-mode-select';
import { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR } from '@/adapters/ui/modal-contract';

describe('game-mode-select', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('renders the new-game launcher inside the shared setup shell and exposes a solo entry card', () => {
    const panel = showGameModeSelect(document.body, {
      initialTitle: 'New Campaign',
      onChooseSolo: () => {},
      onChooseHotSeat: () => {},
      onCancel: () => {},
    });

    expect(panel.dataset.role).toBe('setup-surface');
    expect(panel.textContent).toContain('New Game');
    expect(panel.querySelector('[data-action="choose-solo-mode"]')).toBeTruthy();
    expect(panel.querySelector('[data-action="cancel-mode-select"]')).toBeTruthy();
  });

  it('requires a non-empty title before continuing into hot seat setup', () => {
    const onChooseHotSeat = vi.fn();
    const panel = showGameModeSelect(document.body, {
      initialTitle: '',
      onChooseSolo: () => {},
      onChooseHotSeat,
      onCancel: () => {},
    });

    const titleInput = panel.querySelector('#new-game-title') as HTMLInputElement;
    titleInput.value = '   ';

    (panel.querySelector('[data-action="choose-hotseat-mode"]') as HTMLButtonElement).click();

    expect(onChooseHotSeat).not.toHaveBeenCalled();
    expect(titleInput.validationMessage).toBe('Campaign title is required');

    titleInput.value = '  River War  ';
    titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(titleInput.validationMessage).toBe('');
    (panel.querySelector('[data-action="choose-hotseat-mode"]') as HTMLButtonElement).click();
    expect(onChooseHotSeat).toHaveBeenCalledExactlyOnceWith('River War');
  });

  it('passes the trimmed title into hot seat setup when provided', () => {
    const onChooseHotSeat = vi.fn();
    const panel = showGameModeSelect(document.body, {
      initialTitle: '  River War  ',
      onChooseSolo: () => {},
      onChooseHotSeat,
      onCancel: () => {},
    });

    (panel.querySelector('[data-action="choose-hotseat-mode"]') as HTMLButtonElement).click();

    expect(onChooseHotSeat).toHaveBeenCalledWith('River War');
  });

  it('lets the player back out to the previous screen', () => {
    const onCancel = vi.fn();
    const panel = showGameModeSelect(document.body, {
      initialTitle: 'New Campaign',
      onChooseSolo: () => {},
      onChooseHotSeat: () => {},
      onCancel,
    });

    (panel.querySelector('[data-action="cancel-mode-select"]') as HTMLButtonElement).click();

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.getElementById('mode-select')).toBeNull();
  });
});

describe('game-mode-select keyboard contract (#1459)', () => {
  it('declares the modal contract: focus starts on the title field, Escape is Back, and the field has a name', () => {
    document.body.innerHTML = '';
    const onCancel = vi.fn();
    const panel = showGameModeSelect(document.body, {
      initialTitle: 'New Campaign', onChooseSolo: () => {}, onChooseHotSeat: () => {}, onCancel,
    });
    const title = panel.querySelector<HTMLInputElement>('#new-game-title')!;
    expect(panel.hasAttribute(MODAL_ATTR)).toBe(true);
    expect(title.hasAttribute(MODAL_INITIAL_FOCUS_ATTR)).toBe(true);
    expect(title.getAttribute('aria-label')).toBe('Campaign title');
    const cancel = panel.querySelector<HTMLElement>(`[${MODAL_CANCEL_ATTR}]`)!;
    expect(cancel.textContent).toBe('Back');
    cancel.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('resolves at most one mode or cancel action and ignores retained clicks after close', () => {
    document.body.innerHTML = '';
    const onChooseSolo = vi.fn();
    const onChooseHotSeat = vi.fn();
    const onCancel = vi.fn();
    const panel = showGameModeSelect(document.body, {
      initialTitle: 'River War',
      onChooseSolo,
      onChooseHotSeat,
      onCancel,
    });

    const soloBtn = panel.querySelector<HTMLButtonElement>('[data-action="choose-solo-mode"]')!;
    const hotSeatBtn = panel.querySelector<HTMLButtonElement>('[data-action="choose-hotseat-mode"]')!;
    const backBtn = panel.querySelector<HTMLButtonElement>('[data-action="cancel-mode-select"]')!;

    soloBtn.click();
    soloBtn.click();
    hotSeatBtn.click();
    backBtn.click();

    expect(onChooseSolo).toHaveBeenCalledTimes(1);
    expect(onChooseHotSeat).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});

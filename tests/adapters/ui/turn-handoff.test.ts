import { owned } from '../../helpers/owned-state';
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { showTurnHandoff } from '@/adapters/ui/turn-handoff';
import { acknowledgeTurnHandoffSummary, generateSummary } from '@/engine/turn/hotseat-events';
import { EventBus } from '@/kernel/event-bus';
import { registerGeneralPresentation } from '@/application/presentation/register-general-presentation';
import { registerSupplyPresentation } from '@/application/presentation/register-supply-presentation';
import { createNotificationDelivery } from '@/application/notification-delivery';
import { makePresentationContext } from '../../helpers/presentation-context';

function makeFixture() {
  const state = createHotSeatGame({
    playerCount: 2,
    mapSize: 'small',
    players: [
      { name: 'Alice', slotId: 'player-1', civType: 'egypt', isHuman: true },
      { name: 'Bob the Very Patient Cartographer', slotId: 'player-2', civType: 'rome', isHuman: true },
    ],
  }, 'handoff-fixture');
  const shell = document.createElement('div');
  shell.id = 'game-shell';
  const layer = document.createElement('div');
  shell.appendChild(layer);
  document.body.appendChild(shell);
  return { state, shell, layer };
}

afterEach(() => document.body.replaceChildren());

describe('turn handoff', () => {
  it.each(['strategic', 'supply'] as const)('preserves the earned %s warning cue only for its recipient', kind => {
    for (const playAudio of [false, true]) {
      const { state } = makeFixture();
      const toast = vi.fn();
      const delivery = createNotificationDelivery({ getState: () => state, recordBookkeeping: next => Object.assign(state, next), toast, isSuppressed: () => false });
      const bus = new EventBus();
      const ctx = makePresentationContext({ state, deliver: vi.fn(delivery.deliver) });
      registerGeneralPresentation(bus, ctx);
      registerSupplyPresentation(bus, ctx);
      if (kind === 'strategic') {
        bus.emit('ai:strategic-warning', { viewerId: 'player-2', actorId: 'ai-1', actorName: 'Rome',
          kind: 'mobilizing', evidence: 'visible', warningKey: 'mobilizing', playAudio });
      } else {
        bus.emit('supply:warning', { viewerId: 'player-2', unitIds: ['scout'], kind: 'entering-combat-penalty', playAudio });
      }
      expect(toast).not.toHaveBeenCalled();
      expect(generateSummary(state, 'player-1').events).toEqual([]);
      const summary = generateSummary(state, 'player-2');
      expect(summary.events).toHaveLength(1);
      const ack = acknowledgeTurnHandoffSummary(state, 'player-2', summary);
      expect(ack.playStrategicWarningAudio).toBe(playAudio);
      expect(acknowledgeTurnHandoffSummary(ack.state, 'player-2', summary).playStrategicWarningAudio).toBe(false);
    }
  });
  it('keeps completed-round preparation anonymous until the authoritative recipient is bound', () => {
    const { state, layer } = makeFixture();
    const controller = showTurnHandoff(layer, state, null, null, {
      initiallyReady: false,
      onReady: vi.fn(),
    });

    expect(document.body.textContent).toContain('Preparing next turn…');
    expect(document.body.textContent).not.toContain('Alice');
    expect(document.body.textContent).not.toContain('Bob');

    controller.setRecipient(state, 'player-2', 'Bob');
    expect(document.body.textContent).toContain('Pass to');
    expect(document.body.textContent).toContain('Bob');
    expect(document.querySelector<HTMLButtonElement>('#handoff-confirm')?.disabled).toBe(false);
  });

  it('renders viewer warning rows after identity confirmation and passes that exact summary on Start Turn', async () => {
    const { state, layer } = makeFixture();
    const warning = {
      type: 'ai:strategic-warning',
      message: 'A Roman force is gathering near our border.',
      turn: state.turn,
      target: { kind: 'map' as const, coord: { q: 2, r: 3 }, label: 'Border' },
    };
    state.pendingEvents = { 'player-2': [warning] };
    const onReady = vi.fn();
    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady,
    });

    expect(document.body.textContent).not.toContain(warning.message);
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    expect(document.querySelector('[data-handoff-summary-events]')?.textContent)
      .toContain(warning.message);
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();

    await vi.waitFor(() => expect(onReady).toHaveBeenCalledOnce());
    const renderedSummary = onReady.mock.calls[0]![0];
    expect(renderedSummary.events).toEqual([warning]);
  });

  it('is opaque and blocked until setReady supplies the completed state', async () => {
    const { state, shell, layer } = makeFixture();
    const onReady = vi.fn();
    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: false,
      preparingLabel: 'Preparing next turn…',
      onReady,
    });
    const confirm = document.querySelector<HTMLButtonElement>('#handoff-confirm')!;

    expect(confirm.disabled).toBe(true);
    expect(confirm.textContent).toBe('Preparing next turn…');
    expect(document.querySelector<HTMLElement>('#turn-handoff')?.style.backgroundColor).toBe('rgb(10, 10, 30)');
    expect(shell.inert).toBe(true);
    expect(shell.getAttribute('aria-hidden')).toBe('true');

    const updated = structuredClone(state);
    updated.turn = 9;
    owned(updated.civilizations, 'player-2').gold = 321;
    controller.setReady(updated);
    confirm.click();
    expect(document.body.textContent).toContain('Turn 9');
    expect(document.body.textContent).toContain('321');

    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ turn: 9 })));
    expect(shell.inert).toBe(false);
    expect(shell.hasAttribute('aria-hidden')).toBe(false);
  });

  it('recomputes the public out-of-game roster when the completed state becomes ready', () => {
    const { state, layer } = makeFixture();
    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: false,
      onReady: vi.fn(),
    });
    const completed = structuredClone(state);
    owned(completed.civilizations, 'player-1').name = 'Egypt';
    owned(completed.civilizations, 'player-1').isEliminated = true;

    controller.setReady(completed);

    expect(document.querySelector('[data-role="out-of-game-players"]')?.textContent)
      .toBe('Out of this game: Alice');
  });

  it('keeps keyboard focus inside the opaque handoff while no action is enabled', () => {
    const { state, layer } = makeFixture();
    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: false,
      onReady: vi.fn(),
    });
    const title = document.querySelector<HTMLElement>('#turn-handoff-title')!;
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();

    document.querySelector<HTMLElement>('#turn-handoff')!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    }));

    expect(document.activeElement).toBe(title);
  });

  it('recovers when opening the turn rejects instead of leaving a dead-end button', async () => {
    const { state, layer } = makeFixture();
    const onReady = vi.fn().mockRejectedValueOnce(new Error('temporary failure'));
    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady,
    });
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    expect(document.querySelector<HTMLElement>('[role="alert"]')?.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();

    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent)
        .toContain('Could not open the turn');
    });
    const retry = document.querySelector<HTMLButtonElement>('#handoff-start')!;
    expect(retry.disabled).toBe(false);
    expect(retry.textContent).toBe('Try Again');
    expect(document.querySelector('#turn-handoff')).not.toBeNull();
  });

  it('keeps errors opaque and exposes retry and return controls', () => {
    const { state, layer } = makeFixture();
    const onRetry = vi.fn();
    const onReturnToSaves = vi.fn();
    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: false,
      onReady: vi.fn(),
    });

    controller.setError('The round could not be completed.', { onRetry, onReturnToSaves });
    const retry = document.querySelector<HTMLButtonElement>('[data-action="retry-handoff"]')!;
    retry.click();
    retry.click();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onReturnToSaves).not.toHaveBeenCalled();
    controller.setError('Still unavailable.', { onRetry, onReturnToSaves });
    document.querySelector<HTMLButtonElement>('[data-action="return-to-saves"]')!.click();
    expect(onReturnToSaves).toHaveBeenCalledOnce();
    expect(document.querySelector('#turn-handoff')).toBeNull();
  });

  it('reopening removes the prior controller and restores accessibility after the new handoff', () => {
    const { state, shell, layer } = makeFixture();
    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady: vi.fn(),
    });
    const second = showTurnHandoff(layer, state, 'player-1', 'Alice', {
      initiallyReady: true,
      onReady: vi.fn(),
    });

    expect(document.querySelectorAll('#turn-handoff')).toHaveLength(1);
    second.remove();
    expect(shell.inert).toBe(false);
    expect(shell.hasAttribute('aria-hidden')).toBe(false);
  });

  it('moves keyboard focus into the restored game shell after dismissing the handoff (#1932)', async () => {
    const { state, shell, layer } = makeFixture();
    const bottomBar = document.createElement('div');
    bottomBar.id = 'bottom-bar';
    const mapButton = document.createElement('button');
    mapButton.type = 'button';
    mapButton.textContent = 'Map';
    bottomBar.appendChild(mapButton);
    shell.appendChild(bottomBar);

    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady: vi.fn(),
    });
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();

    await vi.waitFor(() => {
      expect(document.querySelector('#turn-handoff')).toBeNull();
    });
    expect(document.activeElement).toBe(mapButton);
  });

  it('preserves focus if onReady opened a modal dialog before the handoff closes (#1932)', async () => {
    const { state, shell, layer } = makeFixture();
    const modalBtn = document.createElement('button');
    modalBtn.type = 'button';
    modalBtn.textContent = 'Choose Production';
    layer.appendChild(modalBtn);
    const shellBtn = document.createElement('button');
    shellBtn.type = 'button';
    shellBtn.textContent = 'Map';
    shell.appendChild(shellBtn);

    showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady: () => {
        modalBtn.focus();
      },
    });
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();

    await vi.waitFor(() => {
      expect(document.querySelector('#turn-handoff')).toBeNull();
    });
    expect(document.activeElement).toBe(modalBtn);
  });

  it('uses bounded scrollable layout and touch-sized controls for phone and laptop viewports', () => {
    const { state, layer } = makeFixture();
    showTurnHandoff(layer, state, 'player-2', 'Bob the Very Patient Cartographer', {
      initiallyReady: true,
      onReady: vi.fn(),
    });
    const card = document.querySelector<HTMLElement>('[data-handoff-card]')!;
    const confirm = document.querySelector<HTMLButtonElement>('#handoff-confirm')!;

    expect(card.style.width).toBe('100%');
    expect(card.style.maxWidth).toBe('520px');
    expect(card.style.maxHeight).toBe('min(90dvh, 720px)');
    expect(card.style.overflowY).toBe('auto');
    expect(card.style.overflowX).toBe('hidden');
    expect(confirm.style.minHeight).toBe('44px');
    expect(document.querySelector('#turn-handoff style')?.textContent).toContain('safe-area-inset');
  });

  it('ignores late setReady, setRecipient, and setError calls after remove()', () => {
    const { state, layer } = makeFixture();
    const externalButton = document.createElement('button');
    externalButton.textContent = 'External';
    document.body.appendChild(externalButton);

    const controller = showTurnHandoff(layer, state, null, null, {
      initiallyReady: false,
      onReady: vi.fn(),
    });
    controller.remove();
    externalButton.focus();

    controller.setRecipient(state, 'player-2', 'Bob');
    controller.setReady(state);
    controller.setError('late error', { onRetry: vi.fn(), onReturnToSaves: vi.fn() });

    expect(document.querySelector('#turn-handoff')).toBeNull();
    expect(document.activeElement).toBe(externalButton);
  });

  it('ignores a rejected onReady settlement if the handoff was removed while opening', async () => {
    const { state, layer } = makeFixture();
    let rejectReady!: (error: Error) => void;
    const onReady = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectReady = reject;
    }));
    const externalButton = document.createElement('button');
    externalButton.textContent = 'External';
    document.body.appendChild(externalButton);

    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady,
    });
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();
    await Promise.resolve();
    controller.remove();
    externalButton.focus();

    rejectReady(new Error('late rejection'));
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('#turn-handoff')).toBeNull();
    expect(document.activeElement).toBe(externalButton);
  });

  it('ignores a late onReady settlement after setError supersedes the opening view', async () => {
    const { state, layer } = makeFixture();
    let resolveReady!: () => void;
    const onReady = vi.fn(() => new Promise<void>(resolve => { resolveReady = resolve; }));

    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady,
    });
    document.querySelector<HTMLButtonElement>('#handoff-confirm')!.click();
    document.querySelector<HTMLButtonElement>('#handoff-start')!.click();
    await Promise.resolve();

    controller.setError('Save failed.', { onRetry: vi.fn(), onReturnToSaves: vi.fn() });
    resolveReady();
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('#turn-handoff')).not.toBeNull();
    expect(document.querySelector('[data-action="retry-handoff"]')).not.toBeNull();
  });

  it('restores retry and return controls if onRetry throws synchronously instead of soft-locking the error screen', () => {
    const { state, layer } = makeFixture();
    const onRetry = vi.fn()
      .mockImplementationOnce(() => { throw new Error('retry failed'); })
      .mockImplementationOnce(() => {});
    const onReturnToSaves = vi.fn();
    const controller = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: false,
      onReady: vi.fn(),
    });

    controller.setError('Save failed.', { onRetry, onReturnToSaves });
    const retry = document.querySelector<HTMLButtonElement>('[data-action="retry-handoff"]')!;
    const returnButton = document.querySelector<HTMLButtonElement>('[data-action="return-to-saves"]')!;

    retry.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retry.disabled).toBe(false);
    expect(returnButton.disabled).toBe(false);
    expect(retry.textContent).toBe('Retry');

    retry.click();
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(retry.disabled).toBe(true);
  });

  it('deduplicates across containers and ignores retained clicks and late updates after external DOM detachment', () => {
    const { state, layer } = makeFixture();
    const onReady = vi.fn();
    const otherLayer = document.createElement('div');
    document.body.appendChild(otherLayer);

    const first = showTurnHandoff(layer, state, 'player-2', 'Bob', {
      initiallyReady: true,
      onReady,
    });
    const staleConfirm = document.querySelector<HTMLButtonElement>('#handoff-confirm')!;
    const second = showTurnHandoff(otherLayer, state, 'player-1', 'Alice', {
      initiallyReady: true,
      onReady,
    });

    expect(document.querySelectorAll('#turn-handoff')).toHaveLength(1);
    staleConfirm.click();
    expect(onReady).not.toHaveBeenCalled();

    const activePanel = document.querySelector<HTMLElement>('#turn-handoff')!;
    const confirmBtn = activePanel.querySelector<HTMLButtonElement>('#handoff-confirm')!;
    confirmBtn.click();
    const startBtn = activePanel.querySelector<HTMLButtonElement>('#handoff-start')!;

    // Detach directly without calling controller.remove().
    activePanel.remove();
    startBtn.click();
    second.setError('late error', { onRetry: vi.fn(), onReturnToSaves: vi.fn() });

    expect(onReady).not.toHaveBeenCalled();
    expect(activePanel.querySelector('[data-action="retry-handoff"]')).toBeNull();
    first.remove();
  });
});

import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNotificationCenter, toastDurationMs } from '@/adapters/ui/notification-center';
import type { GameState } from '@/core/types';
import type { NotificationMapTarget } from '@/core/notification-log';
import { EventBus } from '@/kernel/event-bus';
import { registerFactionCrisisPresentation } from '@/application/presentation/register-faction-crisis-presentation';
import { makePresentationContext } from '../../helpers/presentation-context';
import { completeCivs } from '../../helpers/complete-civs';

const state = completeCivs({ turn: 3, currentPlayer: 'player', civilizations: {}, notificationLog: {}, idCounters: {} } as unknown as GameState);

describe('notification center queue', () => {
  let layer: HTMLElement;
  let playCue: ReturnType<typeof vi.fn<(cue: string | undefined) => void>>;
  let onFocusTarget: ReturnType<typeof vi.fn<(target: NotificationMapTarget | undefined) => void>>;

  beforeEach(() => {
    vi.useFakeTimers();
    layer = document.createElement('div');
    document.body.appendChild(layer);
    playCue = vi.fn();
    onFocusTarget = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
    layer.remove();
    document.getElementById('capture-verdict-modal')?.remove();
  });

  const make = () => createNotificationCenter({
    layer,
    getState: () => state,
    recordBookkeeping: next => Object.assign(state, next),
    isSuppressed: () => false,
    playCue,
    onFocusTarget,
  });

  it('shows one toast at a time and drains the queue in order', () => {
    const center = make();

    center.toast('first', 'info');
    center.toast('second', 'info');

    expect(layer.textContent).toContain('first');
    expect(layer.textContent).not.toContain('second');

    // Two stages: the 6s auto-dismiss timer, then the 200ms fade-out-and-remove
    // timer it schedules — matches the original main.ts dismiss()/setTimeout chain.
    vi.runOnlyPendingTimers();
    vi.runOnlyPendingTimers();

    expect(layer.textContent).toContain('second');
  });

  it('drains a backlog faster than a lone toast, without dropping any (#1692 D1)', () => {
    expect(toastDurationMs(0)).toBe(6000);
    expect(toastDurationMs(2)).toBe(3000);
    expect(toastDurationMs(10)).toBe(1500);

    const center = make();
    for (const message of ['one', 'two', 'three', 'four', 'five']) center.toast(message, 'info');

    // Four are waiting behind "one": it yields after 1.5s (plus the 200ms fade), not six seconds.
    vi.advanceTimersByTime(1500 + 200);
    expect(layer.textContent).toContain('two');
    // Every message is shown in order; the last one, with nothing behind it, keeps the full six seconds.
    vi.advanceTimersByTime(1500 + 200);
    expect(layer.textContent).toContain('three');
    vi.advanceTimersByTime(3000 + 200);
    expect(layer.textContent).toContain('four');
    vi.advanceTimersByTime(3000 + 200);
    expect(layer.textContent).toContain('five');
    vi.advanceTimersByTime(5900);
    expect(layer.textContent).toContain('five');
    vi.advanceTimersByTime(100 + 200);
    expect(layer.textContent).toBe('');
  });

  it('a toast can be tapped although its container lets map taps through (#1692 B2)', () => {
    const center = make();
    center.toast('tap me', 'info');
    expect((layer.firstElementChild as HTMLElement).style.pointerEvents).toBe('auto');
  });

  it('plays the sfx cue attached to a toast', () => {
    const center = make();

    center.toast('city captured', 'success', undefined, 'city-captured');

    expect(playCue).toHaveBeenCalledWith('city-captured');
  });

  it('drops a queued private crisis toast when the seat changes', () => {
    const localState = { ...state, hotSeat: {} } as WorkingState;
    const center = createNotificationCenter({
      layer, getState: () => localState, recordBookkeeping: next => Object.assign(localState, next), isSuppressed: () => false, playCue, onFocusTarget,
    });
    center.toast('first', 'info');
    center.toast('private outbreak', 'warning', undefined, 'outbreak-onset');

    localState.currentPlayer = 'other';
    vi.runAllTimers();

    expect(layer.textContent).not.toContain('private outbreak');
    expect(playCue.mock.calls).toEqual([[undefined]]);
  });

  it('plays one replacement cue per delivered crisis toast and keeps private crises off the other seat', () => {
    const ctx = makePresentationContext({
      state: {
        hotSeat: {} as GameState['hotSeat'],
        idCounters: {} as GameState['idCounters'],
        civilizations: completeCivs({ civilizations: { player: { isHuman: true }, other: { isHuman: true } } } as never as GameState).civilizations,
        activeCrises: { hunt: { flavorId: 'beast-awakening', cityIds: [] } } as never,
      },
    });
    const notifier = createNotificationCenter({
      layer, getState: ctx.session.getState, recordBookkeeping: vi.fn(), isSuppressed: () => false, playCue, onFocusTarget,
    });
    const bus = new EventBus();
    registerFactionCrisisPresentation(bus, { ...ctx, notifier });

    bus.emit('crisis:started', { crisisId: 'private', flavorId: 'plague', civId: 'other', cityIds: [] });
    bus.emit('crisis:started', { crisisId: 'hunt', flavorId: 'beast-awakening', civId: 'player', cityIds: [] });
    expect(playCue).not.toHaveBeenCalled();

    bus.emit('crisis:escalated', { crisisId: 'hunt', stage: 'menacing', civId: 'player', foeName: 'Giant Boar' });
    bus.emit('crisis:resolved', { crisisId: 'hunt', flavorId: 'beast-awakening', civId: 'player', outcome: 'hunted', foeName: 'Giant Boar' });
    bus.emit('crisis:started', { crisisId: 'famine', flavorId: 'crop-blight', civId: 'player', cityIds: [] });
    vi.runAllTimers();

    expect(playCue.mock.calls).toEqual([['hunt-onset'], ['hunt-resolved'], ['famine-onset']]);
  });

  it('passes undefined (never a magic string) when no sfxCue is attached, so the wiring plays the generic chime', () => {
    const center = make();

    center.toast('plain toast', 'info');

    expect(playCue).toHaveBeenCalledWith(undefined);
  });

  it('renders message text via textContent, never innerHTML', () => {
    const center = make();

    center.toast('<img src=x onerror=alert(1)>', 'warning');

    expect(layer.querySelector('img')).toBeNull();
    expect(layer.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('focuses the target and dismisses on click, without logging a notification entry', () => {
    const center = make();
    const target = { coord: { q: 1, r: 2 } } as unknown as NonNullable<Parameters<typeof center.toast>[2]>;

    center.toast('enemy spotted', 'warning', target);
    layer.querySelector('div')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(onFocusTarget).toHaveBeenCalledWith(target);
    expect(state.notificationLog?.['player']).toBeUndefined();
  });

  it('does not enqueue while suppressed', () => {
    const center = createNotificationCenter({
      layer,
      getState: () => state,
    recordBookkeeping: next => Object.assign(state, next),
      isSuppressed: () => true,
      playCue,
      onFocusTarget,
    });

    center.toast('hidden', 'info');

    expect(layer.textContent).not.toContain('hidden');
  });

  it('a choice notification stays until an action is chosen, then applies exactly one outcome', () => {
    const center = make();
    const execute = vi.fn();
    const release = vi.fn();

    center.choice('A spy was caught.', [
      { label: 'Execute', danger: true, onClick: execute },
      { label: 'Release', onClick: release },
    ]);

    expect(document.body.textContent).toContain('A spy was caught.');

    const [executeButton] = [...document.querySelectorAll('button')].filter(b => b.textContent === 'Execute');
    fixtureValue(executeButton).click();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(document.getElementById('capture-verdict-modal')).toBeNull();
  });

  it('styles a danger action distinctly from a regular action', () => {
    const center = make();

    center.choice('Confirm?', [
      { label: 'Execute', danger: true, onClick: vi.fn() },
      { label: 'Cancel', onClick: vi.fn() },
    ]);

    const buttons = [...document.querySelectorAll('button')];
    const executeButton = buttons.find(b => b.textContent === 'Execute')!;
    const cancelButton = buttons.find(b => b.textContent === 'Cancel')!;

    expect(executeButton.style.background).toContain('220, 60, 60');
    expect(cancelButton.style.background).not.toContain('220, 60, 60');
  });

  it('deliver logs to the recipient civ and stamps entries made inside withHappenedTurn with that turn', () => {
    const civState = completeCivs({
      turn: 9,
      currentPlayer: 'player',
      hotSeat: undefined,
      civilizations: { player: { isHuman: true } },
      notificationLog: {},
      idCounters: {},
    } as unknown as GameState);
    const center = createNotificationCenter({
      layer,
      getState: () => civState,
      recordBookkeeping: next => Object.assign(civState, next),
      isSuppressed: () => false,
      playCue,
      onFocusTarget,
    });

    center.withHappenedTurn(5, () => {
      center.deliver('player', 'round event', 'info');
    });

    expect(civState.notificationLog?.['player']?.[0]?.turn).toBe(5);
  });

  it('log appends without showing a toast or playing a cue (#419 notification fatigue)', () => {
    const civState = completeCivs({
      turn: 9,
      currentPlayer: 'player',
      civilizations: { player: { isHuman: true } },
      notificationLog: {},
      idCounters: {},
    } as unknown as GameState);
    const center = createNotificationCenter({
      layer,
      getState: () => civState,
      recordBookkeeping: next => Object.assign(civState, next),
      isSuppressed: () => false,
      playCue,
      onFocusTarget,
    });

    center.log('player', 'Your spy gathered intelligence on Carthage.', 'success');

    expect(civState.notificationLog?.['player']).toHaveLength(1);
    expect(layer.textContent).not.toContain('gathered intelligence');
    expect(playCue).not.toHaveBeenCalled();
  });

  it('#1932: choice modal renders action buttons with type="button" and 44px touch targets', () => {
    const center = make();
    const onAccept = vi.fn();
    const onDecline = vi.fn();

    center.choice('Pick a response', [
      { label: 'Accept', onClick: onAccept },
      { label: 'Decline', danger: true, onClick: onDecline },
    ]);

    const overlay = document.getElementById('capture-verdict-modal')!;
    expect(overlay).toBeTruthy();
    const buttons = Array.from(overlay.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }
    buttons[0]!.click();
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(document.getElementById('capture-verdict-modal')).toBeNull();
  });

  it('ignores repeat clicks while a toast is fading out so the next toast is never skipped or clobbered', () => {
    const center = make();
    const target = { coord: { q: 2, r: 3 } } as unknown as NonNullable<Parameters<typeof center.toast>[2]>;

    center.toast('first', 'info', target);
    center.toast('second', 'info');
    center.toast('third', 'info');

    const firstToast = layer.querySelector('div')!;
    firstToast.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    firstToast.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onFocusTarget).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(200);
    expect(layer.textContent).toContain('second');
    expect(layer.textContent).not.toContain('third');
  });

  it('recovers and shows the next queued toast even if the active toast node is detached externally', () => {
    const center = make();

    center.toast('first', 'info');
    center.toast('second', 'info');
    layer.replaceChildren();

    vi.runOnlyPendingTimers();
    expect(layer.textContent).toContain('second');
  });

  it('invokes at most one verdict when choice() buttons are double-clicked or clicked in a race', () => {
    const center = make();
    const first = vi.fn();
    const second = vi.fn();

    center.choice('Verdict', [
      { label: 'Execute', danger: true, onClick: first },
      { label: 'Release', onClick: second },
    ]);

    const overlay = document.getElementById('capture-verdict-modal')!;
    const [firstBtn, secondBtn] = Array.from(overlay.querySelectorAll<HTMLButtonElement>('button'));
    firstBtn!.click();
    firstBtn!.click();
    secondBtn!.click();

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('drops stale queued toasts and ignores stale toast clicks after switching to another solo campaign', () => {
    let activeState = { ...state, playthroughId: 'campaign-a', currentPlayer: 'player' } as unknown as GameState;
    const center = createNotificationCenter({
      layer,
      getState: () => activeState,
      recordBookkeeping: next => { activeState = next; },
      isSuppressed: () => false,
      playCue,
      onFocusTarget,
    });
    const target = { coord: { q: 4, r: 5 } } as unknown as NonNullable<Parameters<typeof center.toast>[2]>;

    center.toast('campaign A active', 'info', target);
    center.toast('campaign A queued', 'info', target);
    expect(layer.textContent).toContain('campaign A active');

    // Load a different solo campaign with the same currentPlayer ('player').
    activeState = { ...activeState, playthroughId: 'campaign-b', currentPlayer: 'player' } as unknown as GameState;
    const activeToast = layer.querySelector('div')!;
    activeToast.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onFocusTarget).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200);
    expect(layer.textContent).not.toContain('campaign A queued');
  });

  it('counts only toasts belonging to the active viewer and campaign in the remaining badge', () => {
    let activeState = { ...state, playthroughId: 'campaign-a', currentPlayer: 'player' } as unknown as GameState;
    const center = createNotificationCenter({
      layer,
      getState: () => activeState,
      recordBookkeeping: next => { activeState = next; },
      isSuppressed: () => false,
      playCue,
      onFocusTarget,
    });

    center.toast('p1 first', 'info');
    center.toast('p1 second', 'info');
    activeState = { ...activeState, playthroughId: 'campaign-b', currentPlayer: 'player' } as unknown as GameState;
    center.toast('campaign B first', 'info');

    // Finish p1's active toast while back on campaign-a: only 1 campaign-a toast waits behind.
    activeState = { ...activeState, playthroughId: 'campaign-a', currentPlayer: 'player' } as unknown as GameState;
    center.toast('p1 third', 'info');
    vi.advanceTimersByTime(6000);
    vi.advanceTimersByTime(200);

    expect(layer.textContent).toContain('p1 second');
    expect(layer.textContent).toContain('(1 more)');
    expect(layer.textContent).not.toContain('(2 more)');
  });
});

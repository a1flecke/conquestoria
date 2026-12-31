import type { NotificationEntry } from '@/core/notification-log';
import { createNotificationDelivery } from '@/application/notification-delivery';
import type { ChoiceAction, Notifier } from '@/application/ports';
import type { NotificationCenterDeps } from '@/application/game-shell-panel-views';

type QueuedToast = Pick<NotificationEntry, 'message' | 'type' | 'target'> & {
  sfxCue?: string;
  viewerId: string;
  campaignKey: string | null;
};

function campaignKeyOf(state: { readonly playthroughId?: string; readonly gameId?: string }): string | null {
  return state.playthroughId ?? state.gameId ?? null;
}

const TOAST_COLORS: Record<NotificationEntry['type'], string> = {
  info: '#e8c170',
  success: '#6b9b4b',
  warning: '#d94a4a',
};

/**
 * How long a toast stays up, given how many are waiting behind it (#1692 D1). One at a time for a fixed six
 * seconds meant a turn with five messages took half a minute to read out, so the queue fell further behind every
 * turn (66 waiting by turn 12 in a play-through) and announced events long after they happened. A toast with
 * nothing behind it keeps the full time; a backlog drains faster. Nothing is dropped, and the message log keeps
 * every entry.
 */
export function toastDurationMs(waitingBehind: number): number {
  if (waitingBehind <= 0) return 6000;
  if (waitingBehind <= 2) return 3000;
  return 1500;
}

type ToastDisplayState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'showing';
      readonly element: HTMLElement;
      readonly shownAt: number;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | {
      readonly kind: 'fading';
      readonly element: HTMLElement;
      readonly timer: ReturnType<typeof setTimeout>;
    };

const IDLE_TOAST_DISPLAY: ToastDisplayState = { kind: 'idle' };

/** Moved verbatim from main.ts's module-scope notification queue (#787 phase 4). */
export function createNotificationCenter(deps: NotificationCenterDeps): Notifier {
  const queue: QueuedToast[] = [];
  let display: ToastDisplayState = IDLE_TOAST_DISPLAY;

  function matchesActiveSession(
    entry: { readonly viewerId: string; readonly campaignKey: string | null },
    state: ReturnType<NotificationCenterDeps['getState']>,
  ): boolean {
    return entry.viewerId === state.currentPlayer && entry.campaignKey === campaignKeyOf(state);
  }

  function countWaitingForActiveSession(state: ReturnType<NotificationCenterDeps['getState']>): number {
    let count = 0;
    for (const item of queue) {
      if (matchesActiveSession(item, state)) count += 1;
    }
    return count;
  }

  function dismissToast(element: HTMLElement): void {
    if (display.kind !== 'showing' || display.element !== element) return;
    clearTimeout(display.timer);
    if (!element.parentNode) {
      display = IDLE_TOAST_DISPLAY;
      displayNext();
      return;
    }
    element.style.opacity = '0';
    const fadeTimer = setTimeout(() => {
      if (display.kind !== 'fading' || display.element !== element) return;
      element.remove();
      display = IDLE_TOAST_DISPLAY;
      displayNext();
    }, 200);
    display = { kind: 'fading', element, timer: fadeTimer };
  }

  function scheduleCurrentDismiss(): void {
    if (display.kind !== 'showing') return;
    clearTimeout(display.timer);
    const { element, shownAt } = display;
    const waiting = countWaitingForActiveSession(deps.getState());
    const remaining = Math.max(0, toastDurationMs(waiting) - (Date.now() - shownAt));
    const timer = setTimeout(() => dismissToast(element), remaining);
    display = { kind: 'showing', element, shownAt, timer };
  }

  function displayNext(): void {
    const state = deps.getState();
    if (deps.isSuppressed()) queue.length = 0;
    let next = queue.shift();
    while (next && !matchesActiveSession(next, state)) next = queue.shift();
    if (!next) {
      display = IDLE_TOAST_DISPLAY;
      return;
    }
    const { viewerId: toastViewerId, campaignKey: toastCampaignKey, target } = next;
    const waiting = countWaitingForActiveSession(state);

    const notif = document.createElement('div');
    notif.style.cssText = `background:${TOAST_COLORS[next.type]}ee;color:#1a1a2e;padding:10px 14px;border-radius:10px;font-size:12px;cursor:pointer;pointer-events:auto;align-self:flex-start;transition:opacity 0.3s;max-width:90%;`;
    notif.textContent = next.message;

    if (waiting > 0) {
      const badge = document.createElement('span');
      badge.style.cssText = 'margin-left:8px;font-size:10px;opacity:0.7;';
      badge.textContent = `(${waiting} more)`;
      notif.appendChild(badge);
    }

    notif.addEventListener('click', () => {
      if (display.kind !== 'showing' || display.element !== notif) return;
      const liveState = deps.getState();
      if (!deps.isSuppressed() && matchesActiveSession({ viewerId: toastViewerId, campaignKey: toastCampaignKey }, liveState)) {
        deps.onFocusTarget(target);
      }
      dismissToast(notif);
    });
    deps.layer.innerHTML = '';
    deps.layer.appendChild(notif);

    const shownAt = Date.now();
    const timer = setTimeout(() => dismissToast(notif), toastDurationMs(waiting));
    display = { kind: 'showing', element: notif, shownAt, timer };

    deps.playCue(next.sfxCue);
  }

  function toast(
    message: string,
    type: NotificationEntry['type'],
    target?: NotificationEntry['target'],
    sfxCue?: string,
  ): void {
    if (deps.isSuppressed()) return;
    const state = deps.getState();
    queue.push({
      message,
      type,
      target,
      sfxCue,
      viewerId: state.currentPlayer,
      campaignKey: campaignKeyOf(state),
    });
    if (display.kind === 'idle') displayNext();
    // A toast that was alone when it appeared must not hold the newcomers up for its full six seconds.
    else if (display.kind === 'showing') scheduleCurrentDismiss();
  }

  const delivery = createNotificationDelivery({
    getState: deps.getState,
    recordBookkeeping: deps.recordBookkeeping,
    toast,
    isSuppressed: deps.isSuppressed,
  });

  function choice(message: string, actions: readonly ChoiceAction[]): void {
    const existing = document.getElementById('capture-verdict-modal');
    if (existing) existing.remove();

    type ChoiceModalState = 'active' | 'resolved';
    let modalState: ChoiceModalState = 'active';

    const overlay = document.createElement('div');
    overlay.id = 'capture-verdict-modal';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.7);display:flex;align-items:center;justify-content:center;z-index:999;';

    const inner = document.createElement('div');
    inner.style.cssText = 'background:#1a1e2e;border-radius:14px;padding:20px;max-width:380px;width:90%;display:flex;flex-direction:column;gap:12px;color:#f5f7fb;';

    const msg = document.createElement('p');
    msg.textContent = message;
    msg.style.cssText = 'margin:0;font-size:13px;line-height:1.5;';
    inner.appendChild(msg);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';

    for (const action of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = action.label;
      btn.style.cssText = action.danger
        ? 'min-height:44px;padding:8px 14px;border-radius:8px;background:rgba(220,60,60,0.25);border:1px solid rgba(220,60,60,0.5);color:#ff9999;font-size:12px;cursor:pointer;'
        : 'min-height:44px;padding:8px 14px;border-radius:8px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.2);color:#f5f7fb;font-size:12px;cursor:pointer;';
      btn.addEventListener('click', () => {
        if (modalState !== 'active' || !overlay.isConnected) return;
        modalState = 'resolved';
        overlay.remove();
        action.onClick();
      });
      btnRow.appendChild(btn);
    }

    inner.appendChild(btnRow);
    overlay.appendChild(inner);
    document.body.appendChild(overlay);
  }

  function clearForHandoff(): void {
    queue.length = 0;
    if (display.kind !== 'idle') {
      clearTimeout(display.timer);
      display.element.remove();
      display = IDLE_TOAST_DISPLAY;
    }
    deps.layer.replaceChildren();
    document.getElementById('capture-verdict-modal')?.remove();
  }

  return {
    toast,
    deliver: delivery.deliver,
    log: delivery.log,
    choice,
    withHappenedTurn: delivery.withHappenedTurn,
    clearForHandoff,
  };
}

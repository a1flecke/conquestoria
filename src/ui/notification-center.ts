import type { GameState } from '@/core/types';
import type { NotificationEntry } from '@/core/notification-log';
import { createNotificationDelivery } from '@/ui/notification-delivery';
import type { ChoiceAction, Notifier } from '@/app/ports';

export interface NotificationCenterDeps {
  readonly layer: HTMLElement;
  readonly getState: () => GameState;
  /** REQUIRED: see `NotificationDeliveryDeps.recordBookkeeping` (#1996). */
  readonly recordBookkeeping: (next: GameState) => void;
  readonly isSuppressed: () => boolean;
  /**
   * REQUIRED. `undefined` means "play the generic notification chime" --
   * a specific cue means "play that bespoke stinger instead". Deliberately
   * not defaulted to a sentinel string here: a real sfxCue value could
   * collide with a magic default and silently play the wrong sound.
   * An optional callback here would silently mute game audio on a wiring mistake.
   */
  readonly playCue: (cue: string | undefined) => void;
  /**
   * REQUIRED. Clicking a toast recenters the camera on its target — the same
   * callback shape `createNotificationLogPanel` already takes as `onFocusTarget`.
   * An optional callback here would silently drop that behavior on a wiring mistake.
   */
  readonly onFocusTarget: (target: NotificationEntry['target']) => void;
}

type QueuedToast = Pick<NotificationEntry, 'message' | 'type' | 'target'> & { sfxCue?: string; viewerId: string };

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

/** Moved verbatim from main.ts's module-scope notification queue (#787 phase 4). */
export function createNotificationCenter(deps: NotificationCenterDeps): Notifier {
  const queue: QueuedToast[] = [];
  let isShowingNotification = false;
  let currentDismissTimer: ReturnType<typeof setTimeout> | null = null;
  /** The toast on screen: when it appeared and how to dismiss it, so a growing backlog can shorten its stay. */
  let current: { shownAt: number; dismiss: () => void } | null = null;

  function scheduleCurrentDismiss(): void {
    if (!current) return;
    if (currentDismissTimer) clearTimeout(currentDismissTimer);
    const remaining = Math.max(0, toastDurationMs(queue.length) - (Date.now() - current.shownAt));
    const { dismiss } = current;
    currentDismissTimer = setTimeout(dismiss, remaining);
  }

  function displayNext(): void {
    const viewerId = deps.getState().currentPlayer;
    if (deps.isSuppressed()) queue.length = 0;
    let next = queue.shift();
    while (next && next.viewerId !== viewerId) next = queue.shift();
    if (!next) {
      isShowingNotification = false;
      return;
    }
    const { viewerId: toastViewerId, target } = next;

    isShowingNotification = true;
    const notif = document.createElement('div');
    notif.style.cssText = `background:${TOAST_COLORS[next.type]}ee;color:#1a1a2e;padding:10px 14px;border-radius:10px;font-size:12px;cursor:pointer;pointer-events:auto;align-self:flex-start;transition:opacity 0.3s;max-width:90%;`;
    notif.textContent = next.message;

    if (queue.length > 0) {
      const badge = document.createElement('span');
      badge.style.cssText = 'margin-left:8px;font-size:10px;opacity:0.7;';
      badge.textContent = `(${queue.length} more)`;
      notif.appendChild(badge);
    }

    const dismiss = (): void => {
      if (currentDismissTimer) clearTimeout(currentDismissTimer);
      currentDismissTimer = null;
      current = null;
      if (!notif.parentNode) return;
      notif.style.opacity = '0';
      setTimeout(() => {
        notif.remove();
        displayNext();
      }, 200);
    };

    notif.addEventListener('click', () => {
      if (!deps.isSuppressed() && deps.getState().currentPlayer === toastViewerId) {
        deps.onFocusTarget(target);
      }
      dismiss();
    });
    deps.layer.innerHTML = '';
    deps.layer.appendChild(notif);

    current = { shownAt: Date.now(), dismiss };
    scheduleCurrentDismiss();

    deps.playCue(next.sfxCue);
  }

  function toast(
    message: string,
    type: NotificationEntry['type'],
    target?: NotificationEntry['target'],
    sfxCue?: string,
  ): void {
    if (deps.isSuppressed()) return;
    queue.push({ message, type, target, sfxCue, viewerId: deps.getState().currentPlayer });
    if (!isShowingNotification) displayNext();
    // A toast that was alone when it appeared must not hold the newcomers up for its full six seconds.
    else scheduleCurrentDismiss();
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
        overlay.remove();
        action.onClick();
      });
      btnRow.appendChild(btn);
    }

    inner.appendChild(btnRow);
    overlay.appendChild(inner);
    document.body.appendChild(overlay);
  }

  return {
    toast,
    deliver: delivery.deliver,
    log: delivery.log,
    choice,
    withHappenedTurn: delivery.withHappenedTurn,
  };
}

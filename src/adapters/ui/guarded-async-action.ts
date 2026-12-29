import { requireIndex } from '@/kernel/record-entry';
import { reportHandledFailure } from '@/application/diagnostics-journal';
export interface GuardedAsyncActionOptions {
  /** Controls to lock while the action is pending; read fresh on every run. */
  controls: () => HTMLButtonElement[];
  /** Region that gets aria-busy while pending (role="status" text goes in `status`). */
  busyTarget: HTMLElement;
  /** Live region (role="status") for the pending message. */
  status: HTMLElement;
  /** Alert region (role="alert") for the failure message. */
  error: HTMLElement;
  pendingMessage: string;
  /**
   * Player-facing failure copy. Never the raw error: it can carry storage internals. A function receives
   * the rejection so a caller can show its own typed, player-safe message (e.g. a `GameCreationError`).
   */
  failureMessage: string | ((error: unknown) => string);
  /** Receives focus after a failure so keyboard users land on the retry. */
  focusOnError: () => HTMLElement | null;
  /** Optional context tag for the local diagnostics journal (#1997). */
  diagnosticsContext?: string;
  diagnosticsKind?: 'handled-failure' | 'save-failure';
}

export interface GuardedAsyncAction {
  /**
   * Runs `task` once at a time. Resolves true if it fulfilled, false if it
   * rejected or another run was already pending. Never rejects, so an event
   * handler can `void` it without leaving an unhandled rejection.
   * On success the controls stay locked: the owner decides what closes next.
   */
  run: (task: () => Promise<void> | void) => Promise<boolean>;
  isPending: () => boolean;
}

export function createGuardedAsyncAction(options: GuardedAsyncActionOptions): GuardedAsyncAction {
  type AsyncActionState = 'idle' | 'pending';
  let actionState: AsyncActionState = 'idle';
  return {
    isPending: () => actionState === 'pending',
    run: async task => {
      if (actionState !== 'idle') return false;
      actionState = 'pending';
      let controls: HTMLButtonElement[] = [];
      let priorDisabled: boolean[] = [];
      let locked = false;
      const wasConnected = options.busyTarget.isConnected;
      const isStillMounted = (): boolean => !wasConnected || options.busyTarget.isConnected;
      try {
        controls = options.controls();
        priorDisabled = controls.map(control => control.disabled);
        controls.forEach(control => { control.disabled = true; });
        locked = true;
        options.busyTarget.setAttribute('aria-busy', 'true');
        options.error.hidden = true;
        options.error.textContent = '';
        options.status.textContent = options.pendingMessage;
        await task();
        if (isStillMounted()) {
          options.status.textContent = '';
          options.busyTarget.setAttribute('aria-busy', 'false');
        }
        return true;
      } catch (error) {
        reportHandledFailure(
          error,
          options.diagnosticsContext ?? 'guarded-async-action',
          options.diagnosticsKind ?? 'handled-failure',
        );
        if (isStillMounted()) {
          if (locked) {
            controls.forEach((control, index) => { control.disabled = requireIndex(priorDisabled, index); });
          }
          options.status.textContent = '';
          options.busyTarget.setAttribute('aria-busy', 'false');
          options.error.textContent = typeof options.failureMessage === 'function'
            ? options.failureMessage(error)
            : options.failureMessage;
          options.error.hidden = false;
          if (options.busyTarget.isConnected) {
            options.focusOnError()?.focus();
          }
        }
        return false;
      } finally {
        actionState = 'idle';
      }
    },
  };
}

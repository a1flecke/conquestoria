import type { PrimaryActionBarCallbacks } from '@/application/game-shell-panel-views';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { GAME_NAVIGATION, type NavigationDestination, type NavigationTask, type NavigationTaskId } from '@/adapters/ui/game-navigation';

function createEndTurnButton(
  { onEndTurn, followEndTurns }: Pick<PrimaryActionBarCallbacks, 'onEndTurn' | 'followEndTurns'>,
  isActive: () => boolean,
  signal?: AbortSignal,
): HTMLButtonElement {
  const button = createGameButton('End Turn', 'primary');
  const label = document.createElement('span');
  label.textContent = 'End Turn';
  const status = document.createElement('span');
  status.id = 'end-turn-status';
  status.hidden = true;
  button.replaceChildren(label, status);
  button.dataset.shortcut = 'E';
  button.setAttribute('aria-keyshortcuts', 'E');
  button.title = 'End Turn (E)';
  button.setAttribute('aria-label', 'End Turn');
  button.setAttribute('aria-describedby', status.id);
  let following: Promise<void> | undefined;
  const follow = async (pending: Promise<void>): Promise<void> => {
    if (following === pending) return;
    following = pending;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    label.textContent = 'Ending…';
    try {
      await pending;
    } catch (error) {
      console.error('End Turn failed:', error);
    }
    if (following !== pending) return;
    following = undefined;
    button.disabled = false;
    button.removeAttribute('aria-busy');
    label.textContent = 'End Turn';
  };
  const stopFollowing = followEndTurns?.(pending => { void follow(pending); });
  if (stopFollowing) signal?.addEventListener('abort', stopFollowing, { once: true });
  const handleClick = (): void => {
    if (following || button.hidden || !isActive()) return;
    if (button.isConnected) button.focus({ preventScroll: true });
    try {
      const pending = onEndTurn();
      if (pending) void follow(pending);
    } catch (error) {
      console.error('End Turn failed:', error);
    }
  };
  button.addEventListener('click', handleClick);
  return button;
}

export function createPrimaryActionBar(
  callbacks: PrimaryActionBarCallbacks,
  destinations: readonly NavigationDestination[] = GAME_NAVIGATION,
  signal?: AbortSignal,
): HTMLElement {
  const bar = document.createElement('nav');
  bar.id = 'bottom-bar';
  bar.setAttribute('aria-label', 'Game navigation');
  let sawConnected = false;
  const isActive = (): boolean => {
    if (signal?.aborted) return false;
    if (bar.isConnected) sawConnected = true;
    return !sawConnected || bar.isConnected;
  };

  const actions = {
    council: callbacks.onOpenCouncil,
    tech: callbacks.onOpenTech,
    'city-overview': callbacks.onOpenCity,
    espionage: callbacks.onOpenEspionage,
    diplomacy: callbacks.onOpenDiplomacy,
    marketplace: callbacks.onOpenMarketplace,
    'next-unit': callbacks.onNextUnit,
    'notification-log': callbacks.onOpenNotificationLog,
    'icon-legend': callbacks.onToggleIconLegend,
    'wonder-atlas': callbacks.onOpenWonderAtlas,
    'victory-progress': callbacks.onOpenVictoryProgress,
    'pirate-waters': callbacks.onOpenPirateWaters,
    'hall-of-fame': callbacks.onOpenHallOfFame,
    'pause-menu': callbacks.onOpenMenu,
    'supply-overlay': () => {
      bar.querySelector('#btn-supply-overlay')?.setAttribute('aria-pressed', String(callbacks.onToggleSupplyOverlay()));
    },
    outliner: () => {
      if (!callbacks.onToggleOutliner) return;
      bar.querySelector('#btn-desktop-outliner')?.setAttribute('aria-pressed', String(callbacks.onToggleOutliner()));
    },
  } satisfies Record<NavigationTaskId, (() => void) | undefined>;

  let open: { trigger: HTMLButtonElement; tasks: HTMLElement } | undefined;
  const close = (restoreFocus = false) => {
    if (!open) return;
    const { trigger, tasks } = open;
    open = undefined;
    if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    tasks.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
  };

  const taskButton = (task: NavigationTask, label: string, isGroupItem: boolean) => {
    const button = createGameButton(label, 'secondary');
    button.dataset.task = task.id;
    if (task.buttonId) button.id = task.buttonId;
    if (task.shortcut) {
      button.dataset.shortcut = task.shortcut;
      button.setAttribute('aria-label', label);
      button.setAttribute('aria-keyshortcuts', task.shortcut);
      button.title = task.title ? `${task.title} (${task.shortcut})` : `${label} (${task.shortcut})`;
    } else if (task.title) {
      button.title = task.title;
    }
    button.hidden = task.initiallyHidden ?? false;
    button.addEventListener('click', () => {
      if (button.hidden || !isActive()) return;
      if (!task.keepOpen) close(isGroupItem);
      if (!isGroupItem && button.isConnected) button.focus({ preventScroll: true });
      actions[task.id]?.();
    });
    return button;
  };

  for (const destination of destinations) {
    if ('task' in destination) {
      const button = taskButton(destination.task, destination.label, false);
      button.dataset.destination = destination.id;
      bar.appendChild(button);
      continue;
    }

    const trigger = createGameButton(destination.label, 'secondary');
    trigger.dataset.destination = destination.id;
    const tasks = document.createElement('div');
    tasks.id = `game-nav-${destination.id}`;
    tasks.className = 'game-nav-tasks';
    tasks.setAttribute('role', 'group');
    tasks.setAttribute('aria-label', destination.label);
    tasks.hidden = true;
    trigger.setAttribute('aria-controls', tasks.id);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', () => {
      if (trigger.hidden || !isActive()) return;
      const wasOpen = open?.trigger === trigger;
      close();
      if (wasOpen) return;
      open = { trigger, tasks };
      tasks.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
    });
    for (const task of destination.tasks) tasks.appendChild(taskButton(task, task.label, true));
    bar.append(trigger, tasks);
  }

  const endTurn = createEndTurnButton(callbacks, isActive, signal);
  endTurn.addEventListener('click', () => {
    if (isActive()) close();
  });
  bar.appendChild(endTurn);
  bar.querySelector('#btn-supply-overlay')?.setAttribute('aria-pressed', String(callbacks.supplyOverlayEnabled));
  bar.querySelector('#btn-desktop-outliner')?.setAttribute('aria-pressed', String(Boolean(callbacks.outlinerOpen)));
  bar.querySelector('#btn-icon-legend')?.setAttribute('aria-expanded', String(Boolean(callbacks.iconLegendOverlay)));

  bar.addEventListener('focusout', event => {
    if (event.relatedTarget instanceof Node && !bar.contains(event.relatedTarget)) close();
  });
  if (signal) {
    document.addEventListener('pointerdown', event => {
      if (event.target instanceof Node && !bar.contains(event.target)) close();
    }, { capture: true, signal });
    signal.addEventListener('abort', () => {
      if (bar.isConnected) close();
      else open = undefined;
    }, { once: true });
  }
  bar.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    close(true);
  });
  return bar;
}

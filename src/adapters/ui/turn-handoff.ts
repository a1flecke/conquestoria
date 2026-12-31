import { requireIndex } from '@/kernel/record-entry';
import type { GameState } from '@/core/types';
import { generateSummary } from '@/engine/turn/hotseat-events';
import { getCivilizationLiveness, resolveCivDefinition } from '@/domain/civs';
import { reportHandledFailure } from '@/application/diagnostics-journal';
import { createGameButton, setButtonDisabled } from '@/adapters/ui/ui-kit';
import type { TurnHandoffController, TurnHandoffOptions } from '@/application/panel-views-port';
import { appendText } from './dom-text';

let activeHandoffController: TurnHandoffController | null = null;

interface HandoffRecipient {
  readonly civId: string;
  readonly name: string;
  readonly color: string;
}

type HandoffViewState =
  | {
      readonly kind: 'preparing';
      readonly state: GameState;
      readonly recipient: HandoffRecipient | null;
      readonly confirmButton: HTMLButtonElement | null;
    }
  | {
      readonly kind: 'pass-to-ready';
      readonly state: GameState;
      readonly recipient: HandoffRecipient;
      readonly confirmButton: HTMLButtonElement;
    }
  | {
      readonly kind: 'summary';
      readonly state: GameState;
      readonly recipient: HandoffRecipient;
      readonly opening: boolean;
    }
  | {
      readonly kind: 'error';
      readonly state: GameState;
      readonly recipient: HandoffRecipient | null;
      readonly actionStarted: boolean;
    }
  | { readonly kind: 'removed' };

function resolveRecipient(
  state: GameState,
  civId: string | null,
  playerName: string | null,
): HandoffRecipient | null {
  if (!civId || !playerName) return null;
  const civ = state.civilizations[civId];
  const civDef = resolveCivDefinition(state, civ?.civType ?? '');
  return {
    civId,
    name: playerName,
    color: civ?.color ?? civDef?.color ?? '#e8c170',
  };
}

export function showTurnHandoff(
  container: HTMLElement,
  state: GameState,
  nextCivId: string | null,
  playerName: string | null,
  options: TurnHandoffOptions,
): TurnHandoffController {
  activeHandoffController?.remove();
  document.getElementById('turn-handoff')?.remove();

  let controller: TurnHandoffController | undefined;
  let wasConnected = false;
  let view: HandoffViewState = {
    kind: 'preparing',
    state,
    recipient: resolveRecipient(state, nextCivId, playerName),
    confirmButton: null,
  };

  const accessibilityRoot = container.closest<HTMLElement>('#game-shell') ?? container;
  const previousAriaHidden = accessibilityRoot.getAttribute('aria-hidden');
  const previousInert = Boolean(accessibilityRoot.inert);
  accessibilityRoot.inert = true;
  accessibilityRoot.setAttribute('aria-hidden', 'true');

  const overlay = document.createElement('div');
  overlay.id = 'turn-handoff';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'turn-handoff-title');
  overlay.style.cssText = [
    'position:fixed',
    'inset:0',
    'box-sizing:border-box',
    'background:#0a0a1e',
    'z-index:1001',
    'display:flex',
    'align-items:center',
    'justify-content:center',
    'overflow:hidden',
    'padding:16px',
  ].join(';');

  const safeAreaStyle = document.createElement('style');
  safeAreaStyle.textContent = [
    '#turn-handoff {',
    '  padding: max(16px, env(safe-area-inset-top))',
    '    max(16px, env(safe-area-inset-right))',
    '    max(16px, env(safe-area-inset-bottom))',
    '    max(16px, env(safe-area-inset-left));',
    '}',
  ].join('\n');
  overlay.appendChild(safeAreaStyle);

  const card = document.createElement('div');
  card.dataset.handoffCard = '';
  card.style.cssText = [
    'box-sizing:border-box',
    'width:100%',
    'max-width:520px',
    'max-height:min(90dvh, 720px)',
    'overflow-y:auto',
    'overflow-x:hidden',
    'overscroll-behavior:contain',
    'border:1px solid rgba(255,255,255,0.14)',
    'border-radius:16px',
    'background:#15182a',
    'color:#f4f1e8',
    'padding:clamp(16px, 4vw, 28px)',
    'text-align:center',
    'overflow-wrap:anywhere',
  ].join(';');
  overlay.appendChild(card);

  const restoreAccessibility = (): void => {
    accessibilityRoot.inert = previousInert;
    if (previousAriaHidden === null) accessibilityRoot.removeAttribute('aria-hidden');
    else accessibilityRoot.setAttribute('aria-hidden', previousAriaHidden);
  };

  const trapFocus = (event: KeyboardEvent): void => {
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      overlay.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex]:not([tabindex="-1"])'),
    );
    if (focusable.length === 0) {
      event.preventDefault();
      overlay.querySelector<HTMLElement>('#turn-handoff-title')?.focus();
      return;
    }
    const first = requireIndex(focusable, 0);
    const last = focusable.at(-1)!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  overlay.addEventListener('keydown', trapFocus);

  const remove = (): void => {
    if (view.kind === 'removed') return;
    view = { kind: 'removed' };
    overlay.removeEventListener('keydown', trapFocus);
    overlay.remove();
    restoreAccessibility();
    if (controller && activeHandoffController === controller) activeHandoffController = null;
  };

  const ensureMounted = (): boolean => {
    if (view.kind === 'removed') return false;
    if (wasConnected && !overlay.isConnected) {
      remove();
      return false;
    }
    return true;
  };

  const renderOutOfGameRoster = (targetState: GameState, before?: Node | null): void => {
    card.querySelector('[data-role="out-of-game-players"]')?.remove();
    const outOfGameNames = (targetState.hotSeat?.players ?? [])
      .filter(player => player.isHuman
        && !getCivilizationLiveness(targetState, player.slotId).living)
      .map(player => player.name)
      .sort();
    if (outOfGameNames.length === 0) return;
    const outOfGame = document.createElement('p');
    outOfGame.dataset.role = 'out-of-game-players';
    outOfGame.textContent = `Out of this game: ${outOfGameNames.join(', ')}`;
    outOfGame.style.cssText = 'margin:0 0 16px;color:#d4c5aa;';
    card.insertBefore(outOfGame, before ?? null);
  };

  const renderPassTo = (
    targetState: GameState,
    recipient: HandoffRecipient | null,
    ready: boolean,
  ): void => {
    card.replaceChildren();
    if (!recipient) {
      view = { kind: 'preparing', state: targetState, recipient: null, confirmButton: null };
      const title = appendText(card, 'h2', options.preparingLabel ?? 'Preparing next turn…');
      title.id = 'turn-handoff-title';
      title.tabIndex = -1;
      title.style.cssText = 'font-size:20px;margin:0;color:#e8c170;';
      title.focus();
      return;
    }
    const avatar = appendText(card, 'div', '👤');
    avatar.style.cssText = `width:60px;height:60px;border-radius:50%;background:${recipient.color};margin:0 auto 16px;display:flex;align-items:center;justify-content:center;font-size:24px;`;
    const title = appendText(card, 'h2', 'Pass to');
    title.id = 'turn-handoff-title';
    title.tabIndex = -1;
    title.style.cssText = 'font-size:20px;margin:0 0 8px;color:#e8c170;';
    const name = appendText(card, 'h1', recipient.name);
    name.style.cssText = `font-size:clamp(22px, 7vw, 30px);margin:0 0 24px;color:${recipient.color};`;
    const confirmButton = createGameButton(
      ready ? `I'm ${recipient.name}` : (options.preparingLabel ?? 'Preparing next turn…'),
      'primary',
      { disabled: !ready },
    );
    confirmButton.id = 'handoff-confirm';
    confirmButton.style.width = '100%';
    confirmButton.addEventListener('click', () => {
      if (!ensureMounted()) return;
      if (view.kind === 'pass-to-ready') renderSummary(view.state, view.recipient);
    });
    card.appendChild(confirmButton);
    renderOutOfGameRoster(targetState, confirmButton);
    view = ready
      ? { kind: 'pass-to-ready', state: targetState, recipient, confirmButton }
      : { kind: 'preparing', state: targetState, recipient, confirmButton };
    if (ready) confirmButton.focus();
    else title.focus();
  };

  const renderSummary = (targetState: GameState, recipient: HandoffRecipient): void => {
    view = { kind: 'summary', state: targetState, recipient, opening: false };
    const summary = generateSummary(targetState, recipient.civId);
    const summaryCiv = targetState.civilizations[recipient.civId];
    const warNames = summary.atWarWith.map(id => targetState.civilizations[id]?.name ?? id);
    const allyNames = summary.allies.map(id => targetState.civilizations[id]?.name ?? id);
    card.replaceChildren();

    const title = appendText(card, 'h2', recipient.name);
    title.id = 'turn-handoff-title';
    title.style.cssText = `font-size:20px;color:${recipient.color};margin:0 0 4px;`;
    appendText(card, 'p', `Turn ${summary.turn} · Era ${summary.era}`)
      .style.cssText = 'font-size:13px;opacity:0.7;margin:0 0 16px;';

    const facts = document.createElement('div');
    facts.style.cssText = 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:16px;text-align:left;';
    for (const [label, value] of [
      ['Gold', String(summary.gold)],
      ['Cities', String(summary.cities)],
      ['Units', String(summary.units)],
      ['Research', summary.currentResearch ?? 'None'],
    ] as const) {
      const fact = document.createElement('div');
      fact.style.cssText = 'min-width:0;background:rgba(255,255,255,0.06);border-radius:8px;padding:10px;';
      appendText(fact, 'strong', value).style.cssText = 'display:block;';
      appendText(fact, 'span', label).style.cssText = 'font-size:11px;opacity:0.65;';
      facts.appendChild(fact);
    }
    card.appendChild(facts);

    const diplomacy = document.createElement('div');
    diplomacy.style.cssText = 'text-align:left;margin-bottom:12px;font-size:12px;';
    appendText(diplomacy, 'p', `⚔️ At war: ${warNames.join(', ') || 'None'}`).style.margin = '0 0 4px';
    appendText(diplomacy, 'p', `🤝 Allies: ${allyNames.join(', ') || 'None'}`).style.margin = '0';
    card.appendChild(diplomacy);

    const events = document.createElement('div');
    events.dataset.handoffSummaryEvents = '';
    events.style.cssText = 'text-align:left;background:rgba(255,255,255,0.04);border-radius:8px;padding:10px;margin-bottom:16px;';
    appendText(events, 'strong', 'Since your last turn:').style.cssText = 'display:block;color:#e8c170;margin-bottom:6px;';
    const visibleEvents = summary.visibleEventsSinceLastTurn;
    if (visibleEvents.length === 0) {
      appendText(events, 'p', 'Nothing notable happened.').style.cssText = 'font-size:12px;opacity:0.6;margin:0;';
    } else {
      for (const event of visibleEvents) {
        appendText(events, 'p', `• ${event.message}`).style.cssText = 'font-size:12px;margin:0;padding:4px 0;border-bottom:1px solid rgba(255,255,255,0.1);';
      }
    }
    card.appendChild(events);

    const openError = document.createElement('p');
    openError.setAttribute('role', 'alert');
    openError.hidden = true;
    openError.style.cssText = 'margin:0 0 8px;color:#ffb4ab;font-size:12px;font-weight:600;';
    card.appendChild(openError);

    const start = createGameButton('Start Turn', 'primary');
    start.id = 'handoff-start';
    start.style.width = '100%';
    start.addEventListener('click', () => {
      if (!ensureMounted()) return;
      if (start.disabled || view.kind !== 'summary' || view.opening) return;
      const openingView = { ...view, opening: true } as const;
      view = openingView;
      setButtonDisabled(start, true);
      start.textContent = 'Opening turn…';
      openError.replaceChildren();
      openError.hidden = true;
      void Promise.resolve()
        .then(() => options.onReady(summary))
        .then(result => {
          if (result === false) {
            if (view !== openingView || !ensureMounted()) return;
            view = { ...openingView, opening: false };
            setButtonDisabled(start, true);
            start.textContent = 'Seat unavailable';
            return;
          }
          if (view !== openingView || !ensureMounted()) return;
          remove();
          const doc = container.ownerDocument;
          const active = doc.activeElement;
          if (active === null || active === doc.body || active === doc.documentElement) {
            const shellRoot = container.closest('#game-shell')
              ?? doc.getElementById('game-shell')
              ?? container;
            const focusTarget = shellRoot.querySelector<HTMLElement>(
              '#bottom-bar button:not(:disabled):not([hidden]), #hud button:not(:disabled):not([hidden]), button:not(:disabled):not([hidden])',
            );
            focusTarget?.focus({ preventScroll: true });
          }
        })
        .catch((error: unknown) => {
          reportHandledFailure(error, 'turn-handoff:start-turn');
          if (view !== openingView || !ensureMounted()) return;
          view = { ...openingView, opening: false };
          openError.textContent = 'Could not open the turn. Please try again.';
          openError.hidden = false;
          start.textContent = 'Try Again';
          setButtonDisabled(start, false);
          start.focus();
        });
    });
    card.appendChild(start);
    start.focus();

    if (!summaryCiv) setButtonDisabled(start, true);
  };

  const setError: TurnHandoffController['setError'] = (message, callbacks) => {
    if (view.kind === 'removed' || !ensureMounted()) return;
    view = { kind: 'error', state: view.state, recipient: view.recipient, actionStarted: false };
    card.replaceChildren();
    const title = appendText(card, 'h2', 'Handoff paused');
    title.id = 'turn-handoff-title';
    title.tabIndex = -1;
    title.style.cssText = 'margin:0 0 8px;color:#e8c170;';
    appendText(card, 'p', message).style.cssText = 'margin:0 0 16px;line-height:1.45;';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;';
    const retry = createGameButton('Retry', 'primary');
    retry.dataset.action = 'retry-handoff';
    retry.addEventListener('click', () => {
      if (!ensureMounted()) return;
      if (view.kind !== 'error' || view.actionStarted) return;
      const retryingView = { ...view, actionStarted: true } as const;
      view = retryingView;
      setButtonDisabled(retry, true);
      setButtonDisabled(returnButton, true);
      retry.textContent = 'Retrying…';
      try {
        callbacks.onRetry();
      } catch (error) {
        reportHandledFailure(error, 'turn-handoff:retry');
        if (view !== retryingView || !ensureMounted()) return;
        view = { ...retryingView, actionStarted: false };
        retry.textContent = 'Retry';
        setButtonDisabled(retry, false);
        setButtonDisabled(returnButton, false);
        retry.focus();
      }
    });
    const returnButton = createGameButton('Return to Saves', 'ghost');
    returnButton.dataset.action = 'return-to-saves';
    returnButton.addEventListener('click', () => {
      if (!ensureMounted()) return;
      if (view.kind !== 'error' || view.actionStarted) return;
      view = { ...view, actionStarted: true };
      setButtonDisabled(retry, true);
      setButtonDisabled(returnButton, true);
      remove();
      callbacks.onReturnToSaves();
    });
    actions.append(retry, returnButton);
    card.appendChild(actions);
    retry.focus();
  };

  const mount = container.ownerDocument.body;
  try {
    mount.appendChild(overlay);
    wasConnected = overlay.isConnected;
    renderPassTo(state, view.recipient, options.initiallyReady);
  } catch (error) {
    remove();
    throw error;
  }

  controller = {
    setRecipient(updatedState, recipientId, recipientName) {
      if (view.kind === 'removed') return;
      const recipient = resolveRecipient(updatedState, recipientId, recipientName);
      renderPassTo(updatedState, recipient, true);
    },
    setReady(updatedState) {
      if (view.kind === 'removed') return;
      if (view.kind === 'preparing' && view.recipient && view.confirmButton) {
        const { recipient, confirmButton } = view;
        renderOutOfGameRoster(updatedState, confirmButton);
        confirmButton.textContent = `I'm ${recipient.name}`;
        setButtonDisabled(confirmButton, false);
        view = { kind: 'pass-to-ready', state: updatedState, recipient, confirmButton };
        confirmButton.focus();
      } else {
        const refreshed = view.recipient
          ? resolveRecipient(updatedState, view.recipient.civId, view.recipient.name)
          : null;
        renderPassTo(updatedState, refreshed, true);
      }
    },
    setError,
    remove,
  };
  activeHandoffController = controller;
  return controller;
}

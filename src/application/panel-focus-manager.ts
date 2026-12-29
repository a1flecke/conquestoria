import { requireIndex } from '@/kernel/record-entry';
/**
 * One focus contract for every registered panel (#1459).
 *
 * Panels are plain elements that each factory appends to (and removes from) the
 * UI layer, so none of them could be trusted to move keyboard focus into
 * itself, give it back afterwards, or close on Escape. Doing that per factory
 * would be 20 copies of the same code that drift. This observer applies the
 * contract once, to exactly the DOM ids in the panel registry:
 *
 * - **Entry:** when a registered panel appears and focus is not already inside
 *   it, focus the panel (programmatically focusable, `role="dialog"`, named from
 *   its heading) so Tab continues from there instead of from the map.
 * - **Restore:** when it disappears and nothing else has taken focus, return
 *   focus to the control that was focused before it opened, or to the map when there is no such control. Focus left
 *   on the page itself has no place in the Tab order: in Chromium 159 the next Tab then leaves the game.
 * - **Escape:** closes the topmost registered panel. A panel that already
 *   handled Escape itself is not followed by a second close, and nothing
 *   happens while a blocking overlay (hot-seat handoff, ceremony) owns input.
 *
 * Blocking decision dialogs (end-turn warning, delete confirmation, required
 * choices) are not registry panels. They opt in with `markModal`
 * (src/adapters/ui/modal-contract.ts) and additionally get `aria-modal`, a Tab trap,
 * focus on their declared safe control, and Escape that activates their declared
 * cancel control. A modal with no cancel control (a required choice) ignores
 * Escape, so a decision the player must make is never dismissed by accident. They
 * keep working while the host reports interaction blocked, since they are what
 * set that flag; a control inside any other overlay (hot-seat handoff) is left
 * to that overlay.
 */
import type { PanelRegistry } from '@/application/panel-registry';
import { MODAL_ATTR, MODAL_CANCEL_ATTR, MODAL_INITIAL_FOCUS_ATTR } from '@/application/modal-attributes';

export interface PanelFocusManagerDeps {
  readonly layer: HTMLElement;
  readonly registry: Partial<PanelRegistry>;
  readonly isInteractionBlocked: () => boolean;
  /** Where focus goes when a panel closes and the control that opened it is gone or never existed. */
  readonly focusMap: () => void;
}

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function headingText(panel: HTMLElement): string | null {
  const heading = panel.querySelector('h1, h2, h3');
  const text = heading?.textContent.trim();
  return text ? text : null;
}

export function installPanelFocusManager(deps: PanelFocusManagerDeps): () => void {
  const { layer, registry, isInteractionBlocked, focusMap } = deps;
  const doc = layer.ownerDocument;

  const panelIds = (): Set<string> => new Set(
    Object.values(registry).map(descriptor => descriptor.domId),
  );
  const isModal = (node: Node): node is HTMLElement =>
    node instanceof HTMLElement && node.parentElement === layer && node.hasAttribute(MODAL_ATTR);
  const isRegisteredPanel = (node: Node): node is HTMLElement =>
    node instanceof HTMLElement && node.parentElement === layer && panelIds().has(node.id);
  const isManaged = (node: Node): node is HTMLElement => isRegisteredPanel(node) || isModal(node);
  const managedPanels = (): HTMLElement[] =>
    [...layer.children].filter((child): child is HTMLElement => isManaged(child));

  let lastOutsideFocus: HTMLElement | null = doc.activeElement instanceof HTMLElement
    && doc.activeElement !== doc.body && !layer.contains(doc.activeElement)
    ? doc.activeElement
    : null;
  const namedOpeners = new Map<string, HTMLElement | null>();
  const anonymousOpeners = new Map<HTMLElement, HTMLElement | null>();

  const onFocusIn = (event: Event): void => {
    const target = event.target;
    if (target instanceof HTMLElement && !managedPanels().some(panel => panel.contains(target))) {
      lastOutsideFocus = target;
    }
  };

  const enter = (panel: HTMLElement): void => {
    // The opener is whatever held focus when this panel appeared. Usually that is also `lastOutsideFocus`, but a
    // setup screen opened from another managed screen (Choose civilization inside campaign setup) is opened by a
    // control that lives INSIDE a managed panel, which `lastOutsideFocus` deliberately never records.
    const active = doc.activeElement;
    const hasFreshActive = active instanceof HTMLElement && active !== doc.body && active !== doc.documentElement
      && !panel.contains(active);
    const opener = hasFreshActive ? active : lastOutsideFocus;
    if (panel.id.length > 0) {
      if (!namedOpeners.has(panel.id) || hasFreshActive) {
        namedOpeners.set(panel.id, opener);
      }
    } else {
      anonymousOpeners.set(panel, opener);
    }
    if (!panel.hasAttribute('role')) panel.setAttribute('role', 'dialog');
    if (isModal(panel)) panel.setAttribute('aria-modal', 'true');
    if (!panel.hasAttribute('aria-label') && !panel.hasAttribute('aria-labelledby')) {
      const name = headingText(panel);
      if (name) panel.setAttribute('aria-label', name);
    }
    if (panel.contains(doc.activeElement)) return;
    if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
    const preferred = isModal(panel)
      ? panel.querySelector<HTMLElement>(`[${MODAL_INITIAL_FOCUS_ATTR}]`)
        ?? panel.querySelector<HTMLElement>(FOCUSABLE)
      : null;
    (preferred ?? panel).focus({ preventScroll: true });
  };

  /**
   * The opener, or the control that replaced it. A panel action that commits state can make the HUD rebuild the very
   * button that opened the panel (#1693: a contest gift rebuilds the contest badge); a rebuilt control keeps its
   * `data-action`, so it is found again, but only when exactly one control outside the managed panels carries it.
   */
  const liveOpener = (opener: HTMLElement | null): HTMLElement | null => {
    if (!opener || opener.isConnected) return opener;
    const action = opener.dataset.action;
    if (!action) return null;
    const matches = [...doc.querySelectorAll<HTMLElement>('[data-action]')]
      .filter(control => control.dataset.action === action && !managedPanels().some(panel => panel.contains(control)));
    return matches.length === 1 ? requireIndex(matches, 0) : null;
  };

  const restoreOpenerFocus = (stored: HTMLElement | null): void => {
    const opener = liveOpener(stored);
    const active = doc.activeElement;
    const focusLost = active === null || active === doc.body || active === doc.documentElement;
    if (!focusLost) return;
    if (opener) opener.focus({ preventScroll: true });
    // Another managed panel still on screen keeps the keyboard; the map is behind it.
    else if (managedPanels().length === 0) focusMap();
  };

  const leaveNamed = (id: string): void => {
    const stored = namedOpeners.get(id) ?? null;
    namedOpeners.delete(id);
    restoreOpenerFocus(stored);
  };

  const leaveAnonymous = (panel: HTMLElement): void => {
    const stored = anonymousOpeners.get(panel) ?? null;
    anonymousOpeners.delete(panel);
    restoreOpenerFocus(stored);
  };

  const observer = new MutationObserver(records => {
    for (const record of records) {
      record.addedNodes.forEach(node => {
        if (isManaged(node) && node.isConnected) enter(node);
      });
      record.removedNodes.forEach(node => {
        if (!(node instanceof HTMLElement)) return;
        if (node.id.length > 0) {
          if (namedOpeners.has(node.id) && ![...layer.children].some(child => child.id === node.id)) {
            leaveNamed(node.id);
          }
          return;
        }
        if (anonymousOpeners.has(node) && !layer.contains(node)) {
          leaveAnonymous(node);
        }
      });
    }
  });
  observer.observe(layer, { childList: true });

  const ownsKeys = (panel: HTMLElement, event: KeyboardEvent): boolean => {
    const target = event.target;
    return target === doc.body || target === doc.documentElement || target === doc
      || (target instanceof Node && panel.contains(target));
  };

  let escapeTarget: HTMLElement | null = null;
  const onKeyCapture = (raw: Event): void => {
    const event = raw as KeyboardEvent;
    escapeTarget = null;
    const topmost = managedPanels().at(-1) ?? null;
    if (!topmost) return;
    const modal = topmost.hasAttribute(MODAL_ATTR);
    if (!modal && isInteractionBlocked()) return;
    if (modal && !ownsKeys(topmost, event)) return;

    if (event.key === 'Tab' && modal && !event.altKey && !event.ctrlKey && !event.metaKey) {
      // Some WebKit settings skip buttons during native Tab traversal.
      // The modal owns the whole loop so its choices stay reachable.
      event.preventDefault();
      const focusable = [...topmost.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(control =>
        control.tabIndex >= 0
        && !control.matches(':disabled, input[type="hidden"]')
        && !control.closest('[hidden], [inert]')
        && ((control as Partial<Element>).checkVisibility?.({ visibilityProperty: true }) ?? true),
      );
      const active = focusable.findIndex(control => control === doc.activeElement);
      const next = active === focusable.length - 1 ? 0 : active + 1;
      const previous = active > 0 ? active - 1 : focusable.length - 1;
      focusable[event.shiftKey ? previous : next]?.focus();
      return;
    }
    if (event.key === 'Escape' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      escapeTarget = topmost;
    }
  };
  const onKey = (raw: Event): void => {
    const event = raw as KeyboardEvent;
    const target = escapeTarget;
    escapeTarget = null;
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (!target?.isConnected || managedPanels().at(-1) !== target) return;
    if (target.hasAttribute(MODAL_ATTR)) {
      const cancel = target.querySelector<HTMLElement>(`[${MODAL_CANCEL_ATTR}]`);
      if (
        !cancel
        || (cancel instanceof HTMLButtonElement && cancel.disabled)
        || cancel.getAttribute('aria-disabled') === 'true'
        || Boolean(cancel.closest('[hidden], [inert]'))
      ) {
        return;
      }
      event.preventDefault();
      cancel.click();
      return;
    }
    event.preventDefault();
    target.remove();
  };

  doc.addEventListener('focusin', onFocusIn);
  doc.addEventListener('keydown', onKeyCapture, true);
  doc.addEventListener('keydown', onKey);

  return () => {
    observer.disconnect();
    doc.removeEventListener('focusin', onFocusIn);
    doc.removeEventListener('keydown', onKeyCapture, true);
    doc.removeEventListener('keydown', onKey);
    escapeTarget = null;
    lastOutsideFocus = null;
    namedOpeners.clear();
    anonymousOpeners.clear();
  };
}

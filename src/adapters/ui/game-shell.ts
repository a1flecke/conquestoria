import type { GameShellCallbacks } from '@/application/game-shell-panel-views';
import { createDesktopOutliner } from '@/adapters/ui/desktop-outliner';
import { createPrimaryActionBar } from '@/adapters/ui/primary-action-bar';
import './game-shell.css';

let stopLayoutTracking: (() => void) | undefined;

function trackShellLayout(
  container: HTMLElement,
  shell: HTMLElement,
  hud: HTMLElement,
  navigation: HTMLElement,
  inspector: HTMLElement,
  scenarioTools: HTMLElement,
  onMapInsetsChange: GameShellCallbacks['onMapInsetsChange'],
  onStop?: () => void,
): () => void {
  const viewport = window.visualViewport;
  const wasConnected = shell.isConnected;
  const isShellMounted = (): boolean => (wasConnected ? shell.isConnected : container.contains(shell));
  let lastInsets: string | undefined;
  type LayoutTrackingState =
    | { readonly kind: 'active'; layoutFrame: number | null }
    | { readonly kind: 'stopped' };
  let trackingState: LayoutTrackingState = { kind: 'active', layoutFrame: null };
  let observer: ResizeObserver | undefined;

  const stop = (): void => {
    if (trackingState.kind !== 'active') return;
    const pendingFrame = trackingState.layoutFrame;
    trackingState = { kind: 'stopped' };
    observer?.disconnect();
    if (pendingFrame !== null) {
      window.cancelAnimationFrame(pendingFrame);
    }
    window.removeEventListener('resize', sync);
    viewport?.removeEventListener('resize', sync);
    onStop?.();
  };

  const sync = () => {
    if (trackingState.kind !== 'active') return;
    if (!isShellMounted()) {
      stop();
      return;
    }
    const hudHeight = Math.ceil(hud.getBoundingClientRect().height);
    const navHeight = Math.ceil(navigation.getBoundingClientRect().height);
    const info = inspector.getBoundingClientRect();
    const frame = shell.getBoundingClientRect();
    if (hudHeight > 0) {
      shell.style.setProperty('--hud-height', `${hudHeight}px`);
      container.style.setProperty('--hud-height', `${hudHeight}px`);
    }
    container.style.setProperty('--utility-toolbar-height', `${Math.ceil(scenarioTools.getBoundingClientRect().height)}px`);
    if (navHeight > 0) shell.style.setProperty('--bottom-ui-height', `${navHeight}px`);

    const inspectorVisible = info.height > 0;
    const docked = inspectorVisible && getComputedStyle(inspector).getPropertyValue('--inspector-docked').trim() === '1';
    const dockInset = docked ? Math.ceil(frame.right - info.left) : 0;
    const selectionInset = inspectorVisible && !docked ? Math.ceil(frame.bottom - info.top) : 0;
    const clippedBottom = viewport ? Math.max(0, Math.ceil(frame.bottom - viewport.height - viewport.offsetTop)) : 0;
    const bottom = Math.max(navHeight || 56, selectionInset) + clippedBottom;
    const key = `${bottom}/${dockInset}`;
    if (lastInsets !== key) {
      lastInsets = key;
      onMapInsetsChange?.(bottom, dockInset);
    }
  };

  sync();
  window.addEventListener('resize', sync);
  viewport?.addEventListener('resize', sync);
  // Updating the map changes another observed element (the canvas). Publish
  // from a frame callback so those writes cannot re-enter resize delivery.
  observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    if (trackingState.kind !== 'active' || trackingState.layoutFrame !== null) return;
    trackingState.layoutFrame = window.requestAnimationFrame(() => {
      if (trackingState.kind !== 'active') return;
      trackingState.layoutFrame = null;
      sync();
    });
  });
  for (const element of [shell, hud, navigation, inspector, scenarioTools]) observer?.observe(element);

  return stop;
}

export function createGameShell(container: HTMLElement, callbacks: GameShellCallbacks): HTMLDivElement {
  stopLayoutTracking?.();
  container.querySelector('#game-shell')?.remove();
  document.getElementById('game-shell')?.remove();

  const shell = document.createElement('div');
  shell.id = 'game-shell';

  const hud = document.createElement('div');
  hud.id = 'hud';
  const listeners = new AbortController();
  const navigation = createPrimaryActionBar(callbacks, undefined, listeners.signal);

  // Development scenarios may mount their own controls here.
  const scenarioTools = document.createElement('div');
  scenarioTools.id = 'utility-toolbar';

  const notificationArea = document.createElement('div');
  notificationArea.id = 'notifications';

  const inspector = document.createElement('div');
  inspector.id = 'info-panel';
  inspector.setAttribute('aria-label', 'Selected unit details and actions (scroll for more)');
  inspector.style.display = 'none';

  shell.append(hud, scenarioTools, notificationArea, inspector, navigation);
  if (callbacks.onSelectOutlinerCity && callbacks.onSelectOutlinerUnit) {
    const outliner = createDesktopOutliner({
      onSelectCity: callbacks.onSelectOutlinerCity,
      onSelectUnit: callbacks.onSelectOutlinerUnit,
      onVisibilityChange: open => {
        navigation.querySelector('#btn-desktop-outliner')?.setAttribute('aria-pressed', String(open));
      },
    });
    shell.appendChild(outliner.element);
    callbacks.onOutlinerReady?.(outliner);
  }
  if (callbacks.iconLegendOverlay) shell.appendChild(callbacks.iconLegendOverlay);

  container.appendChild(shell);
  const stopObserving = trackShellLayout(
    container,
    shell,
    hud,
    navigation,
    inspector,
    scenarioTools,
    callbacks.onMapInsetsChange,
    () => {
      listeners.abort();
      if (stopLayoutTracking === teardown) stopLayoutTracking = undefined;
    },
  );
  const teardown = (): void => {
    stopObserving();
  };
  stopLayoutTracking = teardown;
  return shell;
}

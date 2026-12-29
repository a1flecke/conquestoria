import type { WonderDiscoveryRevealItem } from '@/application/view-models/wonders/wonder-discovery-reveal';
import { getWonderSpectacleRenderMode } from '@/application/view-models/wonders/spectacle/presentation';
import { createGameButton } from '@/adapters/ui/ui-kit';
import { createWonderVideoView, teardownWonderVideoView } from '@/adapters/ui/wonder-video-view';
import { createWonderSpectacleVignette } from '@/adapters/ui/wonder-spectacle-vignette';
import { markModal } from '@/adapters/ui/modal-contract';
import type { WonderDiscoveryCeremonyAction, WonderDiscoveryCeremonyCallbacks, WonderDiscoveryCeremonyOptions } from '@/application/panel-views-port';
import { appendText } from './dom-text';

const activeCeremonyCleanup = new WeakMap<Element, () => void>();

export function createWonderDiscoveryCeremony(
  container: HTMLElement,
  item: WonderDiscoveryRevealItem,
  callbacks: WonderDiscoveryCeremonyCallbacks,
  options: WonderDiscoveryCeremonyOptions = {},
): HTMLElement {
  for (const existing of [container.querySelector('#wonder-discovery-ceremony'), document.getElementById('wonder-discovery-ceremony')]) {
    if (!existing) continue;
    const teardown = activeCeremonyCleanup.get(existing);
    if (teardown) teardown();
    else existing.remove();
  }
  const reducedMotion = options.reducedMotion ?? false;

  const overlay = document.createElement('section');
  overlay.id = 'wonder-discovery-ceremony';
  overlay.tabIndex = -1;
  overlay.dataset.wonderDiscoveryMotion = reducedMotion ? 'static' : 'animated';
  overlay.style.cssText = [
    'position:absolute',
    'inset:0',
    'z-index:80',
    'background:rgba(4,7,13,0.78)',
    'color:#f8f1df',
    'display:grid',
    'place-items:center',
    'padding:18px',
    'pointer-events:auto',
  ].join(';');

  const panel = document.createElement('div');
  panel.style.cssText = [
    'width:min(560px,calc(100vw - 28px))',
    'border:1px solid rgba(232,193,112,0.42)',
    'border-radius:8px',
    `background:linear-gradient(180deg,rgba(20,24,32,0.98),${item.visual.palette.base})`,
    'box-shadow:0 22px 70px rgba(0,0,0,0.62)',
    'padding:22px',
    'display:flex',
    'flex-direction:column',
    'align-items:center',
    'gap:14px',
    'text-align:center',
  ].join(';');

  const skipRow = document.createElement('div');
  skipRow.style.cssText = 'display:flex;justify-content:flex-end;width:100%;';
  const skip = createGameButton('Skip', 'ghost');
  skip.dataset.wonderDiscoveryAction = 'skip';
  skipRow.appendChild(skip);

  const spectacleMode = getWonderSpectacleRenderMode({
    surface: 'reveal',
    wonderId: item.wonderId,
    discovered: true,
    reducedMotion,
  });
  const visual = item.videoPreview && !reducedMotion
    ? createWonderVideoView({ preview: item.videoPreview, autoplay: 'immediate' })
    : createWonderSpectacleVignette({
    wonderId: item.wonderId,
    name: item.name,
    mode: spectacleMode === 'reveal-amplified' ? 'reveal-amplified' : 'reveal-static',
    reducedMotion,
  });
  visual.style.width = item.videoPreview && !reducedMotion ? 'min(360px, 100%)' : '148px';
  visual.style.height = item.videoPreview && !reducedMotion ? 'auto' : '148px';
  visual.style.flexBasis = item.videoPreview && !reducedMotion ? 'auto' : '148px';

  const facts = document.createElement('div');
  facts.style.cssText = 'display:grid;grid-template-columns:1fr;gap:8px;width:100%;text-align:left;';
  appendText(facts, 'p', item.effectSummary, 'margin:0;padding:10px;border-radius:8px;background:rgba(255,255,255,0.07);font-size:13px;line-height:1.35;');
  appendText(facts, 'p', item.rewardSummary, 'margin:0;padding:10px;border-radius:8px;background:rgba(232,193,112,0.12);font-size:13px;line-height:1.35;color:#ffe2a1;');

  const actions = document.createElement('div');
  actions.style.cssText = 'display:flex;gap:10px;justify-content:center;flex-wrap:wrap;width:100%;';
  const continueButton = createGameButton('Continue', 'primary');
  continueButton.dataset.wonderDiscoveryAction = 'continue';
  const atlasButton = createGameButton('Open Atlas', 'secondary');
  atlasButton.dataset.wonderDiscoveryAction = 'open-atlas';
  actions.append(continueButton, atlasButton);

  type CeremonyState =
    | { readonly kind: 'active'; settleTimer: number | null }
    | { readonly kind: 'resolved' };

  let ceremonyState: CeremonyState = { kind: 'active', settleTimer: null };
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? overlay.isConnected : container.contains(overlay));

  function cleanup(): void {
    if (ceremonyState.kind !== 'active') return;
    if (ceremonyState.settleTimer !== null) {
      window.clearTimeout(ceremonyState.settleTimer);
    }
    ceremonyState = { kind: 'resolved' };
    teardownWonderVideoView(visual);
    activeCeremonyCleanup.delete(overlay);
    overlay.remove();
  }

  function resolve(action: WonderDiscoveryCeremonyAction): void {
    if (ceremonyState.kind !== 'active') return;
    if (!isMounted()) {
      cleanup();
      return;
    }
    cleanup();
    callbacks.onResolve(action);
  }

  activeCeremonyCleanup.set(overlay, cleanup);

  skip.addEventListener('click', () => resolve('skip'));
  continueButton.addEventListener('click', () => resolve('continue'));
  atlasButton.addEventListener('click', () => resolve('open-atlas'));
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey) resolve('skip');
  });

  panel.append(skipRow, visual);
  appendText(panel, 'p', item.title, 'margin:0;color:#e8c170;font-size:12px;letter-spacing:0;text-transform:uppercase;font-weight:700;');
  appendText(panel, 'h2', item.name, 'margin:0;font-size:32px;line-height:1.05;letter-spacing:0;');
  appendText(panel, 'p', item.revealLine, 'margin:0;font-size:15px;line-height:1.45;max-width:46ch;');
  panel.append(facts, actions);
  overlay.appendChild(panel);
  // This ceremony owns Escape (Skip); the shared contract adds the dialog role, name and Tab trap (#1459).
  markModal(overlay, { initialFocus: continueButton });
  container.appendChild(overlay);
  wasConnected = overlay.isConnected;
  overlay.focus();

  ceremonyState.settleTimer = window.setTimeout(() => {
    if (ceremonyState.kind !== 'active') return;
    ceremonyState.settleTimer = null;
    if (!isMounted()) {
      cleanup();
      return;
    }
    overlay.dataset.wonderDiscoveryPhase = 'settled';
  }, reducedMotion ? 0 : options.revealDurationMs ?? 3600);

  return overlay;
}

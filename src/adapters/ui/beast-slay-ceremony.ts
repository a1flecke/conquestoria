import { createGameButton } from '@/adapters/ui/ui-kit';
import { trustedSpriteMarkup } from '@/kernel/trusted-markup';
import type { BeastSlayCeremonyOptions } from '@/application/panel-views-port';
import { NEUTRAL_FACTION_PALETTE } from '@/application/view-models/faction-palette';
import { markModal } from '@/adapters/ui/modal-contract';

let activeCeremonyCleanup: (() => void) | null = null;

export function showBeastSlayCeremony(container: HTMLElement, options: BeastSlayCeremonyOptions): HTMLElement {
  activeCeremonyCleanup?.();
  container.querySelector('#beast-slay-ceremony')?.remove();
  document.getElementById('beast-slay-ceremony')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'beast-slay-ceremony';
  overlay.style.cssText = 'position:absolute;inset:0;background:rgba(8,8,18,0.95);z-index:60;display:flex;align-items:center;justify-content:center;';

  const card = document.createElement('div');
  card.style.cssText = 'width:calc(100% - 48px);max-width:360px;background:#1a1a2e;border:2px solid #e8c170;border-radius:14px;padding:24px;text-align:center;';

  const kicker = document.createElement('div');
  kicker.textContent = 'A LEGEND FALLS';
  kicker.style.cssText = 'font-size:12px;letter-spacing:3px;color:#d1a35a;margin-bottom:8px;';
  card.appendChild(kicker);

  const art = document.createElement('div');
  art.style.cssText = 'width:140px;height:140px;margin:0 auto 8px;filter:drop-shadow(0 0 12px rgba(232,193,112,0.5));';
  // Sprite SVGs are module-authored (`SpriteMarkup`), never game or player text.
  art.innerHTML = trustedSpriteMarkup(options.art.unitSvg(options.unitType, NEUTRAL_FACTION_PALETTE) ?? '');
  card.appendChild(art);

  const title = document.createElement('h2');
  title.textContent = `The ${options.beastName} has fallen!`;
  title.style.cssText = 'font-size:22px;color:#e8c170;margin:0 0 4px;';
  card.appendChild(title);

  const credit = document.createElement('p');
  credit.textContent = `Slain by the forces of ${options.slayerName}. Bards will sing of this day.`;
  credit.style.cssText = 'font-size:13px;opacity:0.85;margin:0 0 12px;';
  card.appendChild(credit);

  const rewards = document.createElement('div');
  rewards.style.cssText = 'background:rgba(255,255,255,0.06);border-radius:10px;padding:10px;margin-bottom:16px;';
  for (const line of options.rewardLines) {
    const row = document.createElement('div');
    row.textContent = line;
    row.style.cssText = 'font-size:14px;color:#9ad17b;padding:2px 0;';
    rewards.appendChild(row);
  }
  card.appendChild(rewards);

  type CeremonyState = { readonly kind: 'active' } | { readonly kind: 'dismissed' };
  let ceremonyState: CeremonyState = { kind: 'active' };
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? overlay.isConnected : container.contains(overlay));

  const cleanup = (): void => {
    if (ceremonyState.kind !== 'active') return;
    ceremonyState = { kind: 'dismissed' };
    document.removeEventListener('keydown', onKey);
    overlay.remove();
    if (activeCeremonyCleanup === cleanup) activeCeremonyCleanup = null;
  };

  const dismiss = (): void => {
    if (ceremonyState.kind !== 'active') return;
    if (!isMounted()) {
      cleanup();
      return;
    }
    cleanup();
    options.onContinue();
  };

  const continueButton = createGameButton('Continue', 'primary');
  continueButton.style.cssText += ';width:100%;min-height:44px;';
  continueButton.addEventListener('click', dismiss);
  card.appendChild(continueButton);

  overlay.appendChild(card);
  // Escape and Enter are handled by this ceremony; the shared contract adds the dialog role, name and Tab trap (#1459).
  markModal(overlay, { initialFocus: continueButton });
  container.appendChild(overlay);
  wasConnected = overlay.isConnected;

  const onKey = (e: KeyboardEvent): void => {
    if (ceremonyState.kind !== 'active') return;
    if (!isMounted()) {
      cleanup();
      return;
    }
    if (e.key === 'Escape' || e.key === 'Enter') {
      e.preventDefault();
      dismiss();
    }
  };
  document.addEventListener('keydown', onKey);
  activeCeremonyCleanup = cleanup;
  return overlay;
}

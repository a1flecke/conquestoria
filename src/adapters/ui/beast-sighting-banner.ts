import { NEUTRAL_FACTION_PALETTE } from '@/application/view-models/faction-palette';
import { trustedSpriteMarkup } from '@/kernel/trusted-markup';
import { createGameButton } from '@/adapters/ui/ui-kit';
import type { BeastSightingBannerOptions } from '@/application/panel-views-port';

export function showBeastSightingBanner(container: HTMLElement, options: BeastSightingBannerOptions): HTMLElement {
  container.querySelector('#beast-sighting-banner')?.remove();

  const overlay = document.createElement('div');
  overlay.id = 'beast-sighting-banner';
  overlay.style.cssText = 'position:absolute;inset:0;background:rgba(8,8,18,0.9);z-index:65;display:flex;align-items:center;justify-content:center;';

  const card = document.createElement('div');
  card.style.cssText = 'max-width:340px;background:#1a1a2e;border:2px solid #e8c170;border-radius:14px;padding:20px;text-align:center;';

  const kicker = document.createElement('div');
  kicker.textContent = 'BEAST SIGHTED';
  kicker.style.cssText = 'font-size:12px;letter-spacing:3px;color:#d1a35a;margin-bottom:8px;';
  card.appendChild(kicker);

  const art = document.createElement('div');
  art.style.cssText = 'width:120px;height:120px;margin:0 auto 8px;';
  // Sprite SVGs are module-authored (`SpriteMarkup`), never game or player text.
  art.innerHTML = trustedSpriteMarkup(options.art.unitSvg(options.unitType, NEUTRAL_FACTION_PALETTE) ?? '');
  card.appendChild(art);

  const nameEl = document.createElement('h2');
  nameEl.textContent = options.name;
  nameEl.style.cssText = 'font-size:22px;color:#e8c170;margin:0 0 8px;';
  card.appendChild(nameEl);

  const flavorEl = document.createElement('p');
  flavorEl.textContent = options.flavor;
  flavorEl.style.cssText = 'font-size:13px;opacity:0.85;margin:0 0 16px;';
  card.appendChild(flavorEl);

  type BannerState = 'active' | 'dismissed';
  let bannerState: BannerState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? overlay.isConnected : container.contains(overlay));
  const dismiss = (action: () => void): void => {
    if (bannerState !== 'active') return;
    if (!isMounted()) {
      bannerState = 'dismissed';
      return;
    }
    bannerState = 'dismissed';
    overlay.remove();
    action();
  };

  const buttonRow = document.createElement('div');
  buttonRow.style.cssText = 'display:flex;gap:8px;justify-content:center;';
  const continueButton = createGameButton('Continue', 'primary');
  continueButton.addEventListener('click', () => dismiss(options.onContinue));
  buttonRow.appendChild(continueButton);
  const bestiaryButton = createGameButton('Open Bestiary', 'secondary');
  bestiaryButton.addEventListener('click', () => dismiss(options.onOpenBestiary));
  buttonRow.appendChild(bestiaryButton);
  card.appendChild(buttonRow);

  overlay.appendChild(card);
  container.appendChild(overlay);
  wasConnected = overlay.isConnected;
  return overlay;
}

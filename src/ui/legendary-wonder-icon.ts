import { asSpriteMarkup, type SpriteMarkup } from '@/kernel/trusted-markup';
import { getProductionIconForItem } from '@/systems/city-production-presentation';
import { legendaryWonderIdFromQueueItem } from '@/systems/legendary-wonder-production';
import { resolveAppAssetUrl } from '@/application/view-models/asset-url';
import { getLegendaryWonderArtPath } from '@/application/view-models/legendary-wonder-art';

// The one UI-layer entry to a legendary wonder's production art: panels import from here.

export const LEGENDARY_WONDER_ICON_SIZE_PX = 28;

/**
 * Icon markup for a production item inside a panel template. A legendary wonder with production art gets a placeholder span
 * (the shared emoji inside it) that `hydrateLegendaryWonderIcons` swaps for the art after the panel's HTML is inserted;
 * everything else is exactly the emoji it always was. The id in the attribute is catalog-validated, never raw save data.
 */
export function productionIconHtml(itemId: string): SpriteMarkup {
  const emoji = getProductionIconForItem(itemId);
  const wonderId = legendaryWonderIdFromQueueItem(itemId);
  if (!wonderId || !getLegendaryWonderArtPath(wonderId)) return asSpriteMarkup(emoji);
  return asSpriteMarkup(`<span data-wonder-thumb="${wonderId}">${emoji}</span>`);
}

/** Replaces each `[data-wonder-thumb]` placeholder under `root` with the wonder's art; a missing art leaves the emoji. */
export function hydrateLegendaryWonderIcons(root: ParentNode, sizePx: number = LEGENDARY_WONDER_ICON_SIZE_PX): void {
  for (const placeholder of Array.from(root.querySelectorAll<HTMLElement>('[data-wonder-thumb]'))) {
    const art = createLegendaryWonderThumbnail(placeholder.dataset.wonderThumb ?? '', sizePx);
    if (art) placeholder.replaceChildren(art);
  }
}

/**
 * A decorative `<img>` of a wonder's production art for panels and queues, or null when the wonder has none
 * (callers keep their existing emoji). The wonder's name is always rendered next to it, so it is `alt=""`/aria-hidden.
 * Only call this where the viewer is already shown the wonder's name.
 */
export function createLegendaryWonderThumbnail(wonderId: string, sizePx: number): HTMLImageElement | null {
  const path = getLegendaryWonderArtPath(wonderId);
  if (!path || !Number.isFinite(sizePx) || sizePx <= 0) return null;
  const img = document.createElement('img');
  img.src = resolveAppAssetUrl(path);
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.width = sizePx;
  img.height = sizePx;
  img.dataset.wonderArt = wonderId;
  img.style.cssText = 'image-rendering:pixelated;object-fit:contain;vertical-align:middle;flex:none;';
  return img;
}

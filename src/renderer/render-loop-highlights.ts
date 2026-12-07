import type { HexCoord } from '@/core/types/hex';
import type { HexTile } from './unit-map-presentation';


export interface HexHighlight {
  coord: HexCoord;
  type: 'move' | 'board-transport' | 'attack' | 'air-strike' | 'air-recon' | 'air-patrol' | 'air-intercept' | 'zoc-limited' | 'water-recovery' | 'worker-buildable' | 'worker-owned-blocked' | 'worker-foreign-blocked' | 'paradrop-target' | 'paradrop-flak-risk' | 'air-assault-target' | 'air-assault-flak-risk' | 'supply-projected';
}

const HEX_HIGHLIGHT_COLORS: Record<HexHighlight['type'], string> = {
  move: 'rgba(74, 144, 217, 0.35)',
  'board-transport': 'rgba(45, 212, 191, 0.34)',
  attack: 'rgba(217, 74, 74, 0.45)',
  'air-strike': '#f97316',
  'air-recon': '#38bdf8',
  // Distinct hue from air-recon (cyan-teal vs sky-blue) and air-strike
  // (orange) -- cyan-teal reads as "search/scan," matching Air Assault's
  // own teal-for-a-support-verb precedent (#543) rather than reusing
  // air-recon's color for a mission that does more than plain recon.
  'air-patrol': '#0891b2',
  'air-intercept': '#eab308',
  'zoc-limited': 'rgba(245, 184, 73, 0.55)',
  'water-recovery': 'rgba(245, 184, 73, 0.55)',
  'worker-buildable': 'rgba(80, 200, 120, 0.45)',
  'worker-owned-blocked': 'rgba(232, 193, 112, 0.40)',
  'worker-foreign-blocked': 'rgba(217, 74, 74, 0.35)',
  // Deliberately hue-distinct (purple vs red) rather than a red/green pair,
  // which is the classic colorblind-confusion case -- but this map is a
  // flat color fill like every other highlight type in this file, with no
  // per-hex icon/glyph overlay anywhere in this rendering system. The
  // accompanying text notification (selection-controller.ts's
  // onStartParadrop) spells out what each color means in words, which is
  // the accommodation that's actually buildable here without adding a new
  // icon-overlay rendering feature this file doesn't have for any
  // highlight type today.
  'paradrop-target': '#7c3aed',
  'paradrop-flak-risk': '#dc2626',
  // Distinct hue from paradrop-target (teal vs purple) so the two verbs
  // read as different highlight types when a Paratrooper (eligible for
  // both) is selected in a city with both an Airfield and a Helicopter
  // Base -- same color-plus-text-notification convention as above, not a
  // new icon-overlay system.
  'air-assault-target': '#0d9488',
  'air-assault-flak-risk': '#dc2626',
  // Live projected supply coverage (#544 MR2) while a naval logistics unit or
  // fort-eligible Worker is selected -- distinct hue and lower opacity from
  // the persistent overlay's own 'full' fill, and paired with a solid
  // outline (below) since a selection highlight and the persistent overlay
  // never render the exact same tile indistinguishably.
  'supply-projected': 'rgba(80, 200, 120, 0.18)',
};

const HEX_HIGHLIGHT_OUTLINES: Partial<Record<HexHighlight['type'], string>> = {
  'move': '#a8e3ff',
  'board-transport': '#5eead4',
  'zoc-limited': '#fff0a8',
  'water-recovery': '#fff0a8',
  'supply-projected': '#8fe8b0',
};

const WATER_MOVE_HIGHLIGHT_STYLE = {
  color: 'rgba(254, 240, 138, 0.28)',
  outline: '#fef08a',
  underOutline: 'rgba(12, 25, 44, 0.72)',
} as const;

const BOARD_TRANSPORT_UNDER_OUTLINE = 'rgba(12, 25, 44, 0.72)';

export interface HexHighlightStyle {
  color: string;
  outline?: string;
  underOutline?: string;
}

/**
 * Resolve fill/outline colors for a hex highlight. On water tiles (`coast` / `ocean`),
 * blue `move` fills blend into the sea, so naval movement switches to a high-contrast
 * warm highlight with a dark under-stroke so legal sea destinations stay readable.
 */
export function getHexHighlightStyle(
  type: HexHighlight['type'],
  terrain?: HexTile['terrain'],
): HexHighlightStyle {
  if (type === 'move' && (terrain === 'coast' || terrain === 'ocean')) {
    return WATER_MOVE_HIGHLIGHT_STYLE;
  }
  if (type === 'board-transport') {
    return {
      color: HEX_HIGHLIGHT_COLORS[type],
      outline: HEX_HIGHLIGHT_OUTLINES[type],
      underOutline: BOARD_TRANSPORT_UNDER_OUTLINE,
    };
  }
  return {
    color: HEX_HIGHLIGHT_COLORS[type],
    outline: HEX_HIGHLIGHT_OUTLINES[type],
  };
}

export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

/**
 * Subscribe to a media query, preferring the modern `addEventListener` pair and falling back to the
 * legacy `addListener` pair. Exactly one of them is registered, so a change never fires the listener
 * twice. Returns an unsubscribe function; a no-op when there is no `matchMedia` (unit tests, SSR).
 */
export function observeMediaQuery(query: string, listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const mediaQuery = window.matchMedia(query);
  if (typeof mediaQuery.addEventListener === 'function') {
    const handler = (): void => listener();
    mediaQuery.addEventListener('change', handler);
    return () => mediaQuery.removeEventListener('change', handler);
  }
  if (typeof mediaQuery.addListener === 'function') {
    const handler = (): void => listener();
    mediaQuery.addListener(handler);
    return () => mediaQuery.removeListener(handler);
  }
  return () => {};
}

/**
 * Watch an element's rendered size. `ResizeObserver` owns it when it is available; a `window` resize
 * listener is the fallback for engines that lack it. Returns a release function for whichever was used.
 */
export function observeElementSize(target: Element, onResize: () => void): () => void {
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => onResize());
    observer.observe(target);
    return () => observer.disconnect();
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const handler = (): void => onResize();
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }
  return () => {};
}


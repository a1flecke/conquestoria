import { isSafeHexColor } from '@/kernel/html-safety';

/**
 * The four colours a civilization's art is drawn in, derived from its civ colour. The canvas sprites and the DOM
 * panels (city panel, bestiary, beast banners) both draw in it, so it lives below both adapters.
 */
export type FactionPalette = { dark: string; mid: string; bright: string; trim: string };

export const NEUTRAL_FACTION_PALETTE: FactionPalette = { dark: '#555', mid: '#888', bright: '#bbb', trim: '#999' };

// --- HSL helpers ---

function expandHexColor(hex: string): string {
  if (hex.length === 4 || hex.length === 5) {
    return `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  return hex.slice(0, 7);
}

function hexToHsl(hex: string): [number, number, number] {
  const normalized = expandHexColor(hex);
  const r = parseInt(normalized.slice(1, 3), 16) / 255;
  const g = parseInt(normalized.slice(3, 5), 16) / 255;
  const b = parseInt(normalized.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h * 360, s * 100, l * 100];
}

function hslToHex(h: number, s: number, l: number): string {
  const sl = s / 100, ll = l / 100;
  const a = sl * Math.min(ll, 1 - ll);
  const f = (n: number): string => {
    const k = (n + h / 30) % 12;
    const color = ll - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

export function derivePalette(civColor: string): FactionPalette {
  if (!isSafeHexColor(civColor)) {
    return NEUTRAL_FACTION_PALETTE;
  }
  const [h, s, l] = hexToHsl(civColor);
  return {
    dark:   hslToHex(h, s, Math.max(l - 40, 8)),
    mid:    civColor,
    bright: hslToHex(h, Math.min(s + 10, 100), Math.min(l + 30, 92)),
    trim:   hslToHex((h + 180) % 360, 20, 88),
  };
}

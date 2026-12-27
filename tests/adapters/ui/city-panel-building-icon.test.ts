import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect, beforeEach } from 'vitest';
import { spriteArt } from '../../helpers/sprite-art';
import { namespaceSvgIds, getAnimatedBuildingIconHtml } from '@/adapters/ui/city-panel-building-icon';
import { NEUTRAL_FACTION_PALETTE } from '@/adapters/renderer/sprites/sprite-system';
import { getUnpaintedBuildingId, getUnpaintedBuildingIds } from '../../helpers/unpainted-buildings';

describe('namespaceSvgIds', () => {
  it('suffixes a plain id attribute', () => {
    const svg = '<svg><defs><clipPath id="tickerClip"><rect/></clipPath></defs></svg>';
    const result = namespaceSvgIds(svg, 'bank-0');
    expect(result).toContain('id="tickerClip-bank-0"');
    expect(result).not.toContain('id="tickerClip"');
  });

  it('rewrites a matching url(#id) reference to the same suffixed id', () => {
    const svg = '<svg><defs><clipPath id="tickerClip"><rect/></clipPath></defs><g clip-path="url(#tickerClip)"></g></svg>';
    const result = namespaceSvgIds(svg, 'bank-0');
    expect(result).toContain('clip-path="url(#tickerClip-bank-0)"');
  });

  it('rewrites a matching href="#id" reference to the same suffixed id', () => {
    const svg = '<svg><defs><circle id="dot"/></defs><use href="#dot"></use></svg>';
    const result = namespaceSvgIds(svg, 'granary-2');
    expect(result).toContain('href="#dot-granary-2"');
  });

  it('namespaces multiple distinct ids independently, without cross-contamination', () => {
    const svg = '<svg><defs><clipPath id="a"/><circle id="b"/></defs><g clip-path="url(#a)"></g><use href="#b"></use></svg>';
    const result = namespaceSvgIds(svg, 'x');
    expect(result).toContain('id="a-x"');
    expect(result).toContain('id="b-x"');
    expect(result).toContain('url(#a-x)');
    expect(result).toContain('href="#b-x"');
  });

  it('leaves markup with no ids unchanged', () => {
    const svg = '<svg><rect fill="#fff"/></svg>';
    expect(namespaceSvgIds(svg, 'anything')).toBe(svg);
  });

  it('two different suffixes on the same raw markup produce non-colliding output', () => {
    const svg = '<svg><defs><clipPath id="tickerClip"><rect/></clipPath></defs><g clip-path="url(#tickerClip)"></g></svg>';
    const first = namespaceSvgIds(svg, 'stock_exchange-0');
    const second = namespaceSvgIds(svg, 'stock_exchange-1');
    expect(first).not.toBe(second);
    const firstId = /id="([^"]+)"/.exec(first)?.[1];
    const secondId = /id="([^"]+)"/.exec(second)?.[1];
    expect(firstId).not.toBe(secondId);
  });
});

describe('getAnimatedBuildingIconHtml', () => {
  // Buildings without production art keep the animated SVG sprite these tests describe; a painted one shows its art instead.
  let unpainted = '';
  beforeEach(() => {
    unpainted = getUnpaintedBuildingId();
  });

  it('renders the animated wrapper for a building present in BUILDING_SPRITE_CATALOG', () => {
    const html = getAnimatedBuildingIconHtml(spriteArt, unpainted, NEUTRAL_FACTION_PALETTE, `city-a:${unpainted}`);
    expect(html).toContain('cq-sprite-wrap');
    expect(html).toContain('cq-v2');
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('data-kind="building"');
  });

  it('does not throw and falls back to the production-icon emoji for a legendary-wonder id with no catalog entry', () => {
    expect(() => getAnimatedBuildingIconHtml(spriteArt, 'grand-canal', NEUTRAL_FACTION_PALETTE, 'city-a:grand-canal')).not.toThrow();
    const html = getAnimatedBuildingIconHtml(spriteArt, 'grand-canal', NEUTRAL_FACTION_PALETTE, 'city-a:grand-canal');
    expect(html).toContain('🏗️');
    expect(html).not.toContain('cq-sprite-wrap');
  });

  it('renders a covered wonder (pyramids) as an animated sprite, not the fallback', () => {
    const html = getAnimatedBuildingIconHtml(spriteArt, 'pyramids', NEUTRAL_FACTION_PALETTE, 'city-a:pyramids');
    expect(html).toContain('cq-sprite-wrap');
    expect(html).not.toContain('🏗️');
  });

  it('gives two different phaseKeys two different --phase values, so identical building types desync', () => {
    const a = getAnimatedBuildingIconHtml(spriteArt, unpainted, NEUTRAL_FACTION_PALETTE, `city-a:${unpainted}`);
    const b = getAnimatedBuildingIconHtml(spriteArt, unpainted, NEUTRAL_FACTION_PALETTE, `city-b:${unpainted}`);
    const phaseOf = (html: string) => /--phase:([\d.]+)/.exec(html)?.[1];
    expect(phaseOf(a)).not.toBe(phaseOf(b));
  });

  it('namespaces ids so two different buildings rendered together never collide', () => {
    // Two SVG-sprite buildings that really declare ids. (stock_exchange and bank used to be the pair; both are painted now, their
    // icons are art with no ids, and the assertion below passed without comparing anything.)
    const idsOf = (html: string) => [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
    const withIds = getUnpaintedBuildingIds()
      .map(id => getAnimatedBuildingIconHtml(spriteArt, id, NEUTRAL_FACTION_PALETTE, `city-a:${id}`))
      .filter(html => idsOf(html).length > 0)
      .slice(0, 2);
    expect(withIds, 'need two unpainted buildings whose SVG declares ids').toHaveLength(2);
    const combined = withIds.flatMap(idsOf);
    expect(combined.length).toBeGreaterThan(1);
    expect(new Set(combined).size).toBe(combined.length);
  });

  it('scales the icon to 36px without leaving the sprite\'s native 192px width/height as a duplicate attribute', () => {
    const html = getAnimatedBuildingIconHtml(spriteArt, unpainted, NEUTRAL_FACTION_PALETTE, `city-a:${unpainted}`);
    const svgTagMatch = /<svg\b[^>]*>/.exec(html);
    expect(svgTagMatch).toBeTruthy();
    const svgTag = svgTagMatch![0];
    const widthMatches = [...svgTag.matchAll(/\bwidth="(\d+)"/g)];
    const heightMatches = [...svgTag.matchAll(/\bheight="(\d+)"/g)];
    expect(widthMatches).toHaveLength(1);
    expect(heightMatches).toHaveLength(1);
    expect(fixtureValue(widthMatches[0])[1]).toBe('36');
    expect(fixtureValue(heightMatches[0])[1]).toBe('36');
  });
});

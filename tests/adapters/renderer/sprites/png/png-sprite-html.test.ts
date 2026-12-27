import { fixtureValue } from '../../../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildPngUnitSpriteHtml,
  getPngSpriteCssVars,
  resolvePngTint,
} from '@/adapters/renderer/sprites/png/png-sprite-html';
import { getPngUnitManifest } from '@/adapters/renderer/sprites/png/png-sprite-catalog';
import { PUPPET_SPRITE } from './helpers/puppet-fixture';
import { getPngCanvasFrame } from '@/adapters/renderer/sprites/png/png-sprite-canvas';
import { getUnitSpriteV2 } from '@/adapters/renderer/sprites/v2/index';
import { FACTION_SPRITE_ACCENT, NEUTRAL_PNG_TINT } from '@/adapters/renderer/sprites/faction-accent-colors';

// Every unit has painted art now; hide one so the SVG fallback path stays tested (see the helper).
vi.mock('@/adapters/renderer/sprites/png/png-sprite-catalog', async importOriginal =>
  (await import('../../../../helpers/svg-only-unit')).hidePngArt(await importOriginal()));

const submarine = getPngUnitManifest('observation_balloon')!;
const puppet = PUPPET_SPRITE;
const css = readFileSync(resolve(__dirname, '../../../../../src/assets/png-sprite-animations.css'), 'utf8');

describe('resolvePngTint', () => {
  it('prefers the owner colour', () => {
    expect(resolvePngTint('#2d6a4f', 'imperials')).toBe('#2d6a4f');
  });

  it('falls back to the faction accent, then to a neutral tint', () => {
    expect(resolvePngTint('', 'vikings')).toBe(FACTION_SPRITE_ACCENT.vikings);
    expect(resolvePngTint('', 'some-minor-civ-id')).toBe(NEUTRAL_PNG_TINT);
  });

  it('never lets a non-hex string reach a style attribute', () => {
    for (const hostile of ['red', '#fff;background:url(//evil)', 'url(x)', '#12', '#zzzzzz', '"><script>']) {
      expect(resolvePngTint(hostile, 'imperials'), hostile).toBe(FACTION_SPRITE_ACCENT.imperials);
    }
  });
});

describe('getPngSpriteCssVars', () => {
  it('describes the sheet grid, the cell placement and the healthy idle clip', () => {
    const v = getPngSpriteCssVars(puppet);
    const { cols, rows } = puppet;
    const idle = puppet.clips.idle[0];
    expect(v['--cols']).toBe(String(cols));
    expect(v['--rows']).toBe(String(rows));
    // a puppet cell is the whole unit box
    expect([v['--cell-width'], v['--cell-left'], v['--cell-top']]).toEqual(['100%', '0%', '0%']);
    // frame k of an N-column sheet sits at k / (N - 1) of the background-position range
    expect(parseFloat(fixtureValue(v['--to']))).toBeCloseTo(((idle.frames - 1) / (cols - 1)) * 100, 3);
    expect(parseFloat(fixtureValue(v['--row']))).toBeCloseTo((idle.row / (rows - 1)) * 100, 3);
    expect(v['--steps']).toBe(String(idle.frames));
    expect(parseFloat(fixtureValue(v['--dur']))).toBeCloseTo(idle.frames / idle.fps, 2);
  });

  it('handles a single-row, single-column sheet without dividing by zero', () => {
    const clip = { row: 0, firstCol: 0, frames: 2, fps: 4, loop: true };
    const v = getPngSpriteCssVars({
      ...submarine, cols: 1, rows: 1,
      clips: { idle: [clip, clip, clip, clip], walk: [clip, clip, clip, clip], attack: [clip, clip, clip, clip] },
    });
    expect(v['--row']).toBe('0%');
    expect(v['--to']).toBe('0%');
  });
});

describe('buildPngUnitSpriteHtml', () => {
  const html = buildPngUnitSpriteHtml(submarine, '#1d4a8c');

  it('keeps the overlay contract of the SVG sprites: a .cq-sprite-wrap root with data-state and --phase', () => {
    expect(html.startsWith('<div class="cq-sprite-wrap cq-png"')).toBe(true);
    expect(html).toContain('data-state="idle"');
    expect(html).toContain('--phase:0');
    expect(html).toContain('data-sprite-kind="png"');
  });

  it('draws the base sheet and the tint layer from the manifest paths, tinted with the given colour', () => {
    expect(html).toContain('--cq-tint:#1d4a8c');
    expect(html).toContain(submarine.sheet);
    expect(html).toContain(submarine.mask);
    expect(html).toContain('cq-png-base');
    expect(html).toContain('cq-png-tint');
  });

  it('defines every custom property the stylesheet reads', () => {
    const used = new Set([...css.matchAll(/var\((--[a-z-]+)/g)].map(m => m[1]));
    // properties the stylesheet sets itself, or the overlay provides
    const own = new Set(['--phase']);
    for (const name of used) {
      if (own.has(fixtureValue(name))) continue;
      expect(html, `${name} is read by png-sprite-animations.css but never set by the HTML builder`).toContain(`${name}:`);
    }
  });
});

describe('png-sprite-animations.css', () => {
  it('plays the clip variables with swappable keyframes, a still frame for one-frame clips, and a reduced-motion stop', () => {
    expect(css).toContain('@keyframes cq-png-play-a');
    expect(css).toContain('@keyframes cq-png-play-b');
    expect(css).toContain('.cq-png[data-png-epoch="1"]');
    expect(css).toMatch(/steps\(var\(--steps\), jump-none\)/);
    expect(css).toMatch(/data-png-static="true"\] \.cq-png-layer\s*\{\s*animation: none/);
    expect(css).toMatch(/data-reduced-motion="true"\] \.cq-png-layer\s*\{\s*animation: none !important/);
  });

  it('keeps the colour filters only for a state the sprite has no art for', () => {
    expect(css).toContain('.cq-png[data-png-fallback="hurt"]');
    expect(css).toContain('.cq-png[data-png-fallback="death"]');
    expect(css).not.toMatch(/\.cq-png\[data-state="(hurt|death)"\]/);
  });

  it('tints with a mask and a multiply blend confined to the sprite', () => {
    expect(css).toMatch(/\.cq-png-tint\s*\{[^}]*mix-blend-mode: multiply/);
    expect(css).toMatch(/isolation: isolate/);
    expect(css).toContain('-webkit-mask-repeat'); // vendor-prefixed mask support kept for WebKit
  });
});

describe('getPngCanvasFrame', () => {
  it('maps the three static motions onto sheet frames inside their rows', () => {
    expect(getPngCanvasFrame(submarine, 'idle')).toEqual({ state: 'idle', frame: 0 });
    const a = getPngCanvasFrame(submarine, 'move-a');
    const b = getPngCanvasFrame(submarine, 'move-b');
    expect(a.state).toBe('walk');
    expect(b.state).toBe('walk');
    expect(a.frame).not.toBe(b.frame); // the map alternates two distinct walk poses
    expect(Math.max(a.frame, b.frame)).toBeLessThan(submarine.clips.walk[0].frames);
  });
});

describe('getUnitSpriteV2 dispatch (both renderers coexist)', () => {
  it('serves the PNG player for a registered unit, for any faction and for owners with no faction record', () => {
    for (const faction of ['imperials', 'vikings', 'pharaohs', 'hellenes', 'khanate', 'shogunate', 'some-minor-civ-id']) {
      const out = getUnitSpriteV2('observation_balloon', faction)!;
      expect(out, faction).toContain('cq-png');
      expect(out, faction).not.toContain('<svg');
    }
  });

  it('tints with the owner colour when one is supplied', () => {
    expect(getUnitSpriteV2('observation_balloon', 'imperials', '#2d6a4f')).toContain('--cq-tint:#2d6a4f');
    expect(getUnitSpriteV2('observation_balloon', 'khanate')).toContain(`--cq-tint:${FACTION_SPRITE_ACCENT.khanate}`);
  });

  it('leaves every other unit on its SVG sprite', () => {
    for (const type of ['attack_helicopter']) {
      const out = getUnitSpriteV2(type, 'imperials')!;
      expect(out, type).toContain('<svg');
      expect(out, type).not.toContain('cq-png');
    }
  });
});

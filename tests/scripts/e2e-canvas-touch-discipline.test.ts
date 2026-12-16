import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A Playwright touch tap is two CDP messages, `touchStart` then `touchEnd`, and on a loaded host the second can reach
 * the page hundreds of milliseconds later. Chromium stamps each event when it handles the message, so the game sees a
 * long hold, not the tap the test meant: the #1932 short-phone Worker flake. A map tap in an e2e test therefore goes
 * through `clickVisibleHex(page, coord, 'tap')` (`tests/e2e/helpers/canvas-interaction.ts`), which hit-tests and
 * delivers the whole gesture in one page task. This test keeps it the only way.
 */

const ROOT = join(__dirname, '..', '..');
const E2E_ROOT = join(ROOT, 'tests', 'e2e');

interface ForbiddenShape {
  readonly id: string;
  readonly pattern: RegExp;
  readonly fix: string;
}

const FORBIDDEN: readonly ForbiddenShape[] = [
  {
    id: 'two-message-touch-tap',
    pattern: /\btouchscreen\s*\.\s*tap\s*\(/,
    fix: "tap the map with clickVisibleHex(page, coord, 'tap'); a DOM control with locator.tap()",
  },
  {
    id: 'raw-cdp-touch',
    pattern: /Input\.dispatchTouchEvent/,
    fix: "tap the map with clickVisibleHex(page, coord, 'tap'); a timed gesture needs an allowance with its reason",
  },
  {
    id: 'canvas-locator-tap',
    pattern: /game-canvas['"`]\s*\)\s*\.\s*tap\s*\(/,
    fix: "tap a hex with clickVisibleHex(page, coord, 'tap'), which proves the canvas owns the point",
  },
  {
    id: 'synthetic-touch-event',
    pattern: /new\s+TouchEvent\s*\(/,
    fix: "synthetic touch belongs to clickVisibleHex(page, coord, 'tap') alone",
  },
];

/** Each allowance names the file, the shape and why it cannot meet the contract. An unused allowance fails. */
const ALLOWED: ReadonlyArray<{ readonly file: string; readonly id: string; readonly why: string }> = [
  {
    file: 'tests/e2e/helpers/canvas-interaction.ts',
    id: 'synthetic-touch-event',
    why: 'the one-task map tap itself',
  },
  {
    file: 'tests/e2e/helpers/terrain-motion-perf.ts',
    id: 'raw-cdp-touch',
    why: 'the perf diagnostic drives a pan and a pinch, never a tap: its first move crosses the pan threshold',
  },
];

function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(path);
    return /\.(ts|tsx|mjs|js)$/.test(entry.name) ? [path] : [];
  });
}

function findViolations(file: string, source: string): Array<{ file: string; id: string; line: number; fix: string }> {
  const lines = source.split('\n');
  return FORBIDDEN.flatMap(shape => lines.flatMap((text, index) =>
    shape.pattern.test(text) ? [{ file, id: shape.id, line: index + 1, fix: shape.fix }] : []));
}

describe('e2e map taps are delivered as one gesture (#1932)', () => {
  it('every forbidden shape catches its own fixture and passes the sanctioned helper call', () => {
    const fixtures: Record<string, string> = {
      'two-message-touch-tap': 'await page.touchscreen.tap(point.x, point.y);',
      'raw-cdp-touch': "await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints });",
      'canvas-locator-tap': "await page.locator('#game-canvas').tap({ position });",
      'synthetic-touch-event': "canvas.dispatchEvent(new TouchEvent('touchstart', init));",
    };
    for (const shape of FORBIDDEN) {
      expect(findViolations('fixture.ts', fixtures[shape.id] ?? '').map(hit => hit.id), shape.id).toEqual([shape.id]);
    }
    expect(findViolations('fixture.ts', "await clickVisibleHex(page, destination, 'tap');")).toEqual([]);
    expect(findViolations('fixture.ts', "await navigation.getByRole('button', { name: 'Map' }).tap();")).toEqual([]);
  });

  it('no e2e source taps the map any other way', () => {
    const hits = listSources(E2E_ROOT).flatMap(path => {
      const file = relative(ROOT, path).split('\\').join('/');
      return findViolations(file, readFileSync(path, 'utf8'));
    });
    const allowed = (hit: { file: string; id: string }) => ALLOWED.some(entry => entry.file === hit.file && entry.id === hit.id);

    expect(hits.filter(hit => !allowed(hit)).map(hit => `${hit.file}:${hit.line} ${hit.id}: ${hit.fix}`)).toEqual([]);
    expect(ALLOWED.filter(entry => !hits.some(hit => hit.file === entry.file && hit.id === entry.id))
      .map(entry => `unused allowance ${entry.file} ${entry.id}`)).toEqual([]);
  });
});

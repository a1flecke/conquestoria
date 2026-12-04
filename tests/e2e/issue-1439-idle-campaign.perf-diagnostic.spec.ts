import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GameState } from '../../src/core/types';
import { continueCrowdedCampaign, installIdleCampaignFixture, measureIdleCampaign } from './helpers/renderer-idle-perf';
import { captureTerrain, measureTerrainMotion } from './helpers/terrain-motion-perf';

/**
 * #1439 phase 1 renderer idle-cost diagnostic. This spec is OPT-IN: it is
 * excluded from default web-smoke discovery (playwright.config.ts testIgnore,
 * flipped by CONQUESTORIA_PERF_DIAGNOSTICS=1) and carries no performance
 * thresholds. Run it explicitly with:
 *
 *   yarn test:web-smoke:perf
 *
 * or for one variant:
 *
 *   CONQUESTORIA_PERF_DIAGNOSTICS=1 playwright test tests/e2e/issue-1439-idle-campaign.perf-diagnostic.spec.ts --grep "reduced motion"
 *
 * It mounts the existing crowded-map fixture through the real Continue
 * Campaign workflow, then measures the idle main-thread TaskDuration (CDP) and
 * the canvas redraw count over a fixed window. The assertions below are sanity
 * checks that the measurement is well-formed -- the numbers themselves are the
 * deliverable, compared before/after the phase-2 scheduler work.
 */

test('#1439 idle campaign cost under the default reduced-motion configuration', async ({ page }, testInfo) => {
  // The crowded-map mount is the same slow fixture issue-365 uses.
  test.slow();
  const measurement = await measureIdleCampaign(page, { reducedMotion: 'reduce', testInfo });

  expect(measurement.mountDurationMs).toBeGreaterThan(0);
  expect(measurement.redrawCountDelta).toBeGreaterThanOrEqual(0); // idle is now allowed to be 0 (#1439 phase 2)
  expect(measurement.taskDurationMsDelta).toBeGreaterThanOrEqual(0);
  expect(Number.isFinite(measurement.redrawsPerSecond)).toBe(true);
  await testInfo.attach('measurement-summary', {
    body: `${measurement.scenario}: mount=${measurement.mountDurationMs}ms redraws=${measurement.redrawCountDelta}/${measurement.observationMs}ms taskDuration=${measurement.taskDurationMsDelta}ms`,
    contentType: 'text/plain',
  });
});

test('#1439 idle campaign cost with motion allowed', async ({ page }, testInfo) => {
  // Same slow fixture rationale as the reduced-motion variant.
  test.slow();
  const measurement = await measureIdleCampaign(page, { reducedMotion: 'no-preference', testInfo });

  expect(measurement.mountDurationMs).toBeGreaterThan(0);
  expect(measurement.redrawCountDelta).toBeGreaterThanOrEqual(0); // idle is now allowed to be 0 (#1439 phase 2)
  expect(measurement.taskDurationMsDelta).toBeGreaterThanOrEqual(0);
  await testInfo.attach('measurement-summary', {
    body: `${measurement.scenario}: mount=${measurement.mountDurationMs}ms redraws=${measurement.redrawCountDelta}/${measurement.observationMs}ms taskDuration=${measurement.taskDurationMsDelta}ms`,
    contentType: 'text/plain',
  });
});

test('#1918 terrain motion on wrapped and regional campaigns', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(180_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['control', control], ['candidate', candidate]] as const : [['candidate', candidate]] as const;
  const repetitions = Number(process.env.CONQUESTORIA_TERRAIN_SAMPLES ?? 3);
  const captureDirectory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  expect(repetitions).toBeGreaterThanOrEqual(1);
  for (let i = 0; i < repetitions; i++) {
    for (const fixture of ['wrapped', 'regional'] as const) {
      for (const [build, appUrl] of builds) {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: true,
          reducedMotion: 'reduce', serviceWorkers: 'block',
        });
        try {
          const capture = captureDirectory && i === 0 ? { directory: captureDirectory, name: `${build}-${fixture}` } : undefined;
          const result = { build, sample: i + 1, ...await measureTerrainMotion(page, appUrl, fixture, capture) };
          console.log(`[terrain-motion] ${JSON.stringify(result)}`);
          await testInfo.attach(`${build}-${fixture}-${i + 1}`, { body: JSON.stringify(result), contentType: 'application/json' });
        } finally {
          await page.close();
        }
      }
    }
  }
});

test('#1920 draws all five biomes next to roads, units, and a city', async ({ page, baseURL }) => {
  test.slow();
  const fixture = join(__dirname, '..', 'fixtures', 'issue-365-crowded-map-save.json');
  const state = JSON.parse(readFileSync(fixture, 'utf8')) as GameState;
  const viewer = state.civilizations[state.currentPlayer]!;
  const terrains = ['tundra', 'snow', 'jungle', 'swamp', 'volcanic'] as const;
  // The campaign centers on the warriors at (17, 4). Paint five neighboring
  // patches around them and Alexandria at (19, 4), with a road across the scene.
  for (let index = 0; index < terrains.length; index++) {
    for (let q = 13 + index * 2; q < 15 + index * 2; q++) {
      for (let r = 3; r <= 6; r++) {
        const key = `${q},${r}`;
        const tile = state.map.tiles[key]!;
        tile.terrain = terrains[index]!;
        tile.hasRoad ||= r === 4;
        viewer.visibility.tiles[key] = 'visible';
      }
    }
  }
  await installIdleCampaignFixture(page, { fixtureText: JSON.stringify(state) });
  await page.addInitScript(() => {
    const painted = new Set<string>();
    Reflect.set(window, '__paintedTerrain', painted);
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (image: CanvasImageSource, ...args: number[]) {
      if (this.canvas.id === 'game-canvas' && image instanceof HTMLImageElement) {
        const terrain = image.src.match(/\/terrain-atlas\/([a-z]+)-\d+\.webp$/)?.[1];
        if (terrain) painted.add(terrain);
      }
      Reflect.apply(draw, this, [image, ...args]);
    };
  });
  await continueCrowdedCampaign(page, process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!);
  await expect.poll(() => page.evaluate(
    terrains => terrains.every(terrain => Reflect.get(window, '__paintedTerrain').has(terrain)), terrains,
  )).toBe(true);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  if (directory) await captureTerrain(page, directory, 'five-biomes');
});

test.describe('#1918 terrain in the installed PWA', () => {
  test.use({ serviceWorkers: 'allow' });

  test('reopens a warmed PWA and decodes all overview atlases offline before visiting a campaign', async ({ page, context, baseURL }) => {
    test.skip(!process.env.CONQUESTORIA_PERF_BASE_URL, 'Requires a production web build');
    await page.goto(process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    // The install precaches terrain. The app bundle enters the runtime cache
    // on a navigation controlled by the service worker.
    await page.reload();
    await page.waitForFunction(async () => {
      const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]');
      const style = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href]');
      return script && style && await caches.match(script.src) && await caches.match(style.href);
    });
    await context.setOffline(true);
    try {
      await page.reload();
      await expect(page.getByRole('button', { name: 'New Game', exact: true })).toBeVisible();
      const results = await page.evaluate(async () => {
        const terrains = [
          'coast', 'desert', 'forest', 'grassland', 'hills', 'jungle', 'mountain',
          'ocean', 'plains', 'snow', 'swamp', 'tundra', 'volcanic',
        ];
        return Promise.all(terrains.map(async terrain => {
          const image = new Image();
          image.src = new URL(`terrain-atlas/${terrain}-64.webp`, location.href).href;
          await image.decode();
          return { terrain, width: image.naturalWidth, height: image.naturalHeight };
        }));
      });
      expect(results).toHaveLength(13);
      expect(results.every(({ width, height }) => width === 120 && height === 136)).toBe(true);
    } finally {
      await context.setOffline(false);
    }
  });
});

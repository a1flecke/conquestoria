import { owned } from '../helpers/owned-state';
import { expect, test } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch, release } from 'node:os';
import { join } from 'node:path';
import type { GameState } from '../../src/core/types';
import { TERRAIN_TILES } from '../../src/adapters/renderer/terrain/terrain-tiles';
import { continueCrowdedCampaign, installIdleCampaignFixture, measureIdleCampaign } from './helpers/renderer-idle-perf';
import { captureTerrain, captureValley, captureWorks, captureRegionalTerrain, measureTerrainMotion, reviewTerrainMovement, reviewTerrainFixture } from './helpers/terrain-motion-perf';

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

const hardwareChrome = process.env.CONQUESTORIA_TERRAIN_GPU === '1';
if (hardwareChrome) test.use({ channel: 'chrome', headless: false });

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

test('#2378 terrain motion on representative campaigns', async ({ browser, baseURL }, testInfo) => {
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['control', control], ['candidate', candidate]] as const : [['candidate', candidate]] as const;
  const repetitions = Number(process.env.CONQUESTORIA_TERRAIN_SAMPLES ?? 5);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  const trace = process.env.CONQUESTORIA_TERRAIN_TRACE === '1';
  if (trace && !directory) throw new Error('Set CONQUESTORIA_TERRAIN_CAPTURES to save Chromium traces');
  if (trace && directory) mkdirSync(directory, { recursive: true });
  const requested = process.env.CONQUESTORIA_TERRAIN_FIXTURE;
  const fixtures = (['wrapped', 'regional', 'new-world-shore', 'crossing', 'geographic-river', 'valley', 'worked-landscape', 'meadow', 'woodland'] as const)
    .filter(fixture => requested ? fixture === requested : fixture !== 'valley' && fixture !== 'worked-landscape' && fixture !== 'meadow' && fixture !== 'woodland');
  const isolateShelf = process.env.CONQUESTORIA_TERRAIN_ISOLATE_SHELF === '1';
  if (isolateShelf && (control !== candidate || requested !== 'new-world-shore' || !trace)) {
    throw new Error('Shelf isolation requires the same candidate URL on both arms, the coastal fixture and tracing');
  }

  const isolateRivers = process.env.CONQUESTORIA_TERRAIN_ISOLATE_RIVERS === '1';
  if (isolateRivers && (control !== candidate || requested !== 'geographic-river')) {
    throw new Error('River isolation requires the same candidate URL on both arms and the geographic river fixture');
  }

  const gpuSession = await browser.newBrowserCDPSession();
  let graphics;
  try {
    const { gpu } = await gpuSession.send('SystemInfo.getInfo');
    graphics = {
      renderer: gpu.auxAttributes?.glRenderer,
      canvas2d: gpu.featureStatus?.['2d_canvas'],
      compositing: gpu.featureStatus?.gpu_compositing,
      rasterization: gpu.featureStatus?.rasterization,
    };
    console.log(`[terrain-graphics] ${JSON.stringify(graphics)}`);
    if (hardwareChrome) {
      expect(graphics.canvas2d).toBe('enabled');
      expect(graphics.compositing).toBe('enabled');
      expect(graphics.renderer).toMatch(/ANGLE.*(Metal|Apple)/i);
    }
  } finally {
    await gpuSession.detach();
  }
  const results: Array<Awaited<ReturnType<typeof measureTerrainMotion>> & {
    build: string; cache: string; sample: number;
  }> = [];
  expect(Number.isSafeInteger(repetitions) && repetitions > 0).toBe(true);
  expect(fixtures.length, 'CONQUESTORIA_TERRAIN_FIXTURE must name a supported fixture').toBeGreaterThan(0);
  test.setTimeout(25_000 * repetitions * builds.length * fixtures.length);
  for (let i = 0; i < repetitions; i++) {
    for (const fixture of fixtures) {
      const order = i % 2 === 0 ? builds : [...builds].reverse();
      for (const [build, appUrl] of order) {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, hasTouch: true,
          reducedMotion: 'reduce', serviceWorkers: 'block',
        });
        try {
          for (const cache of ['cold', 'warm'] as const) {
            const page = await context.newPage();
            const tracePath = trace && directory ? join(directory, `${build}-${fixture}-${cache}-${i + 1}-trace.json`) : undefined;
            const shelfFill = isolateShelf ? (build === 'control' ? 'skip' : 'draw') : undefined;
            const riverFill = isolateRivers ? (build === 'control' ? 'skip' : 'draw') : undefined;
            const result = {
              build, cache, sample: i + 1,
              ...await measureTerrainMotion(page, appUrl, fixture, { tracePath, shelfFill, riverFill }),
            };
            results.push(result);
            console.log(`[terrain-motion] ${JSON.stringify(result)}`);
            await testInfo.attach(`${build}-${fixture}-${cache}-${i + 1}`, { body: JSON.stringify(result), contentType: 'application/json' });
            if (cache === 'cold') {
              // Repeat the same Continue flow against a warm HTTP cache. The first
              // run migrated its save and installed a newer slot in IndexedDB.
              const cdp = await context.newCDPSession(page);
              await cdp.send('Storage.clearDataForOrigin', {
                origin: new URL(appUrl).origin, storageTypes: 'indexeddb,local_storage',
              });
              await cdp.detach();
            }
            await page.close();
          }
        } finally {
          await context.close();
        }
      }
    }
  }
  if (directory) {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'terrain-motion.json'), JSON.stringify({
      host: { arch: arch(), release: release(), browser: browser.version(), graphics },
      isolateShelf, isolateRivers,
      viewport: { width: 1280, height: 800, dpr: 2 },
      results,
    }, null, 2));
  }
});

test('#2378 captures the live terrain on desktop and phone', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(180_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  const requested = process.env.CONQUESTORIA_TERRAIN_FIXTURE;
  const atlas = process.env.CONQUESTORIA_TERRAIN_CAPTURE_ATLAS ?? 'all';
  expect(['all', 'overview', 'fallback', 'cold']).toContain(atlas);
  for (const [device, width, height, dpr] of [['desktop', 1280, 800, 1], ['phone', 390, 844, 3]] as const) {
    for (const fixture of ['wrapped', 'regional', 'crossing', 'new-world-shore', 'geographic-river'] as const) {
      if (requested && requested !== fixture) continue;
      for (const [build, url] of builds) {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr, hasTouch: device === 'phone',
          reducedMotion: 'reduce', serviceWorkers: 'block' });
        let releaseAtlas = () => {};
        const coldAtlas = new Promise<void>(resolve => { releaseAtlas = resolve; });
        try {
          if (atlas === 'cold') {
            // Hold the raster loads through capture so the first-paint geometry is visible.
            await page.route(/\/terrain-atlas\/.*\.webp$/, async route => {
              await coldAtlas;
              await route.abort();
            });
          } else if (atlas === 'overview') {
            await page.route(/\/terrain-atlas\/.*-(128|256)\.webp$/, route => route.abort());
          } else if (atlas === 'fallback') {
            await page.route(/\/terrain-atlas\/.*\.webp$/, route => route.abort());
          }
          const name = `${device}-${fixture}${atlas === 'all' ? '' : `-${atlas}`}`;
          await reviewTerrainFixture(page, url, fixture, { directory: join(directory!, build), name });
        } finally {
          releaseAtlas();
          await page.close();
        }
      }
    }
  }
});

test('#2382 captures the coastal valley with normal and grayscale views', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(180_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  for (const [build, url] of builds) {
    for (const [device, width, height, dpr] of [['desktop', 1280, 800, 1], ['phone', 390, 844, 3]] as const) {
      for (const scene of ['valley', 'fog', 'overview-atlas'] as const) {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr,
          hasTouch: device === 'phone', reducedMotion: 'reduce', serviceWorkers: 'block' });
        try {
          if (scene === 'overview-atlas') {
            await page.route(/\/terrain-atlas\/.*-(128|256)\.webp$/, route => route.abort());
          }
          await captureValley(page, url, join(directory!, build), `${device}-${scene}`, scene === 'fog');
        } finally {
          await page.close();
        }
      }
    }
  }
});

test('#2383 captures the worked river valley', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(240_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  for (const [build, url] of builds) {
    for (const [device, width, height, dpr] of [['desktop', 1280, 800, 1], ['phone', 390, 844, 3]] as const) {
      for (const scene of ['wild', 'completed', 'fogged', 'hidden-change', 'revisited'] as const) {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr,
          hasTouch: device === 'phone', reducedMotion: 'reduce', serviceWorkers: 'block' });
        try {
          await captureWorks(page, url, join(directory!, build), `${device}-${scene}`, scene);
        } finally {
          await page.close();
        }
      }
      for (const zoom of ['normal', 'close', 'overview']) {
        const remembered = readFileSync(join(directory!, build, `${device}-fogged-${zoom}.png`));
        const hiddenChange = readFileSync(join(directory!, build, `${device}-hidden-change-${zoom}.png`));
        expect(hiddenChange.equals(remembered), `${device} ${zoom}: hidden change affects remembered pixels`).toBe(true);
      }
    }
  }
});

test('#2384 captures three campaigns on the same coast and ridge', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(210_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  for (const [build, url] of builds) {
    for (const [device, width, height, dpr] of [['desktop', 1280, 800, 1], ['phone', 390, 844, 3]] as const) {
      for (const seed of ['alder', 'chalk', 'ochre']) {
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr,
          hasTouch: device === 'phone', reducedMotion: 'reduce', serviceWorkers: 'block' });
        try {
          await captureRegionalTerrain(page, url, join(directory!, build), `${device}-${seed}`, seed, seed === 'alder');
        } finally {
          await page.close();
        }
      }
    }
  }
});

test('measure actual terrain movement frames for #2385–#2388', async ({ browser, baseURL }) => {
  const scene = process.env.CONQUESTORIA_TERRAIN_MOVEMENT ?? 'meadow';
  if (scene !== 'meadow' && scene !== 'crossing' && scene !== 'new-world-shore' && scene !== 'fish-school' && scene !== 'woodland') throw new Error(`Unknown movement scene: ${scene}`);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['control', control], ['candidate', candidate]] as const : [['candidate', candidate]] as const;
  const repetitions = Number(process.env.CONQUESTORIA_TERRAIN_SAMPLES ?? 5);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  const record = process.env.CONQUESTORIA_MEADOW_VIDEO === '1';
  if (record && !directory) throw new Error('Set CONQUESTORIA_TERRAIN_CAPTURES to save movement video');
  if (directory) mkdirSync(directory, { recursive: true });
  test.setTimeout(25_000 * repetitions * builds.length);
  const rows = [];
  for (let sample = 0; sample < repetitions; sample++) {
    for (const [build, url] of sample % 2 === 0 ? builds : [...builds].reverse()) {
      const stepCounts = scene === 'fish-school' || scene === 'woodland' ? [2, 3] as const : [1, 2] as const;
      for (const steps of stepCounts) {
        const phone = process.env.CONQUESTORIA_MEADOW_PHONE === '1';
        const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
        const page = await browser.newPage({
          viewport, deviceScaleFactor: phone ? 3 : 2, hasTouch: phone, reducedMotion: 'no-preference',
          serviceWorkers: 'block', recordVideo: record ? { dir: directory!, size: viewport } : undefined,
        });
        try {
          const capture = record ? { directory: directory!, name: `${build}-${sample}-${steps}`,
            close: process.env.CONQUESTORIA_MEADOW_CLOSE === '1', wonder: scene === 'meadow' && process.env.CONQUESTORIA_MEADOW_WONDER === '1',
            pointer: !phone && scene === 'crossing' } : undefined;
          const row = { build, sample, scene, ...await reviewTerrainMovement(page, url, steps, capture, scene) };
          expect(row.paints).toBeGreaterThan(0);
          if (capture?.wonder) {
            expect(row.idleAmbient).toBeGreaterThan(0);
            expect(row.idlePaints).toBe(row.idleAmbient);
          } else {
            expect([row.idlePaints, row.idleRaf]).toEqual([0, 0]);
          }
          rows.push(row);
          console.log(`[${scene}-motion] ${JSON.stringify(row)}`);
        } finally {
          const video = page.video();
          await page.close();
          if (video) await video.saveAs(join(directory!, `${build}-${sample}-${steps}.webm`));
        }
      }
    }
  }
  if (directory) {
    writeFileSync(join(directory, `${scene}-motion.json`), JSON.stringify(rows, null, 2));
  }
});

test('#2387 reviews the fish school and controls in the running game', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  mkdirSync(directory!, { recursive: true });
  test.setTimeout(90_000);
  for (const [name, steps, reducedMotion] of [
    ['visible', 3, 'no-preference'],
    ['short', 2, 'no-preference'],
    ['obscured', 3, 'no-preference'],
    ['reduced-motion', 3, 'reduce'],
  ] as const) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3,
      hasTouch: true, reducedMotion, serviceWorkers: 'block' });
    try {
      const result = await reviewTerrainMovement(page, baseURL!, steps,
        { directory: directory!, name, close: false, wonder: false }, 'fish-school',
        { fog: name === 'obscured', inspect: name === 'visible', expected: name === 'visible' });
      expect([result.idlePaints, result.idleRaf]).toEqual([0, 0]);
    } finally {
      await page.close();
    }
  }
});

test('#2388 reviews first woodland discovery, remembered ground and reduced motion', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  mkdirSync(directory!, { recursive: true });
  const targetURL = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const mainURL = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  test.setTimeout(120_000);
  const cases: Array<{
    name: string; phone?: boolean; close?: boolean; steps?: 2; remembered?: boolean; reduced?: boolean; baseline?: boolean;
  }> = [
    { name: 'before-desktop', baseline: true },
    { name: 'before-phone', phone: true, baseline: true },
    { name: 'deer-desktop' },
    { name: 'deer-phone', phone: true },
    { name: 'before-close', close: true, baseline: true },
    { name: 'deer-close', close: true },
    { name: 'remembered', remembered: true },
    { name: 'short', steps: 2 },
    { name: 'reduced-motion', reduced: true },
  ];
  for (const { name, phone, close, steps, remembered, reduced, baseline } of cases) {
    if (baseline && !mainURL) continue;
    const page = await browser.newPage({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      deviceScaleFactor: phone ? 3 : 2, hasTouch: phone, serviceWorkers: 'block',
      reducedMotion: reduced ? 'reduce' : 'no-preference',
    });
    try {
      const capture = { directory: directory!, name, close: Boolean(close), wonder: false };
      const row = await reviewTerrainMovement(page, baseline ? mainURL! : targetURL, steps ?? 3, capture, 'woodland', undefined,
        { remembered, expected: !remembered && !reduced && !baseline && !steps, inspect: name === 'deer-desktop' });
      expect([row.idlePaints, row.idleRaf], name).toEqual([0, 0]);
    } finally {
      await page.close();
    }
  }
});

test('#2388 reloads a named save after woodland discovery', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2,
    reducedMotion: 'no-preference', serviceWorkers: 'block',
  });
  try {
    const url = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
    await reviewTerrainMovement(page, url, 3, undefined, 'woodland', undefined, { expected: true, reopen: true });
  } finally {
    await page.close();
  }
});

test('#2381 captures river endpoints across geographic maps and sizes', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(180_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  for (const script of ['earth', 'old-world', 'new-world'] as const) {
    for (const size of ['small', 'medium', 'large'] as const) {
      for (const [build, url] of builds) {
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 },
          reducedMotion: 'reduce', serviceWorkers: 'block' });
        try {
          await reviewTerrainFixture(page, url, 'geographic-river',
            { directory: join(directory!, build), name: `${script}-${size}` }, undefined, { script, size });
        } finally {
          await page.close();
        }
      }
    }
  }
});

test('#2381 surveys all six Large New World long rivers', async ({ browser, baseURL }) => {
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  test.skip(!directory, 'Set CONQUESTORIA_TERRAIN_CAPTURES to save screenshots');
  test.setTimeout(90_000);
  const candidate = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
  const control = process.env.CONQUESTORIA_TERRAIN_COMPARE_URL;
  const builds = control ? [['before', control], ['after', candidate]] as const : [['', candidate]] as const;
  for (const survey of ['north', 'south'] as const) {
    for (const [build, url] of builds) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 },
        reducedMotion: 'reduce', serviceWorkers: 'block' });
      try {
        await reviewTerrainFixture(page, url, 'geographic-river',
          { directory: join(directory!, build), name: `large-new-world-${survey}` }, undefined,
          { script: 'new-world', size: 'large', survey });
      } finally {
        await page.close();
      }
    }
  }
});

test('#2381 checks actual movement and battle forecasts at a long river midpoint', async ({ browser, baseURL }) => {
  test.setTimeout(90_000);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  for (const situation of ['fog', 'move', 'battle', 'adjacent-battle'] as const) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 },
      reducedMotion: 'reduce', serviceWorkers: 'block' });
    try {
      await reviewTerrainFixture(page, baseURL!, 'geographic-river',
        directory ? { directory, name: situation } : undefined, situation === 'move' ? 1 : undefined,
        { script: 'new-world', size: 'large', situation });
    } finally {
      await page.close();
    }
  }
});

test('#2378 counts painted frames during scout and galley moves', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(90_000);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  const requested = process.env.CONQUESTORIA_TERRAIN_FIXTURE;
  for (const fixture of ['crossing', 'new-world-shore'] as const) {
    if (requested && requested !== fixture) continue;
    for (const steps of [1, 2] as const) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference',
        serviceWorkers: 'block' });
      try {
        // The canvas interaction helper uses the camera coordinates exposed by Vite's e2e mode.
        const capture = directory ? { directory, name: `${fixture}-${steps}` } : undefined;
        const result = await reviewTerrainFixture(page, baseURL!, fixture, capture, steps);
        expect(result?.paints).toBeGreaterThan(0);
        console.log(`[terrain-move] ${JSON.stringify(result)}`);
        await testInfo.attach(`${fixture}-${steps}`, { body: JSON.stringify(result), contentType: 'application/json' });
      } finally {
        await page.close();
      }
    }
  }
});

const REVIEW_TERRAINS = ['tundra', 'snow', 'jungle', 'swamp', 'volcanic'] as const;

function biomeReviewSave(): string {
  const fixture = join(__dirname, '..', 'fixtures', 'issue-365-crowded-map-save.json');
  const state = JSON.parse(readFileSync(fixture, 'utf8')) as GameState;
  const viewer = owned(state.civilizations, state.currentPlayer);
  // The campaign centers on the warriors at (17, 4). Paint five neighboring
  // patches around them and Alexandria at (19, 4), with a road across the scene.
  for (const [index, terrain] of REVIEW_TERRAINS.entries()) {
    for (let q = 13 + index * 2; q < 15 + index * 2; q++) {
      for (let r = 3; r <= 6; r++) {
        const key = `${q},${r}`;
        const tile = owned(state, 'map').tiles[key]!;
        tile.terrain = terrain;
        tile.hasRoad ||= r === 4;
        owned(viewer, 'visibility').tiles[key] = 'visible';
      }
    }
  }
  // Keep a coast next to the marsh and hills against the volcanic patch.
  owned(state, 'map').tiles['19,2']!.terrain = 'coast';
  owned(viewer, 'visibility').tiles['19,2'] = 'visible';
  for (const key of ['20,3', '20,4', '20,5', '20,6']) owned(state, 'map').tiles[key]!.terrain = 'hills';
  return JSON.stringify(state);
}

test('#1918 draws and captures the five biomes and their borders', async ({ page, baseURL }) => {
  test.slow();
  await installIdleCampaignFixture(page, { fixtureText: biomeReviewSave() });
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
    terrains => terrains.every(terrain => Reflect.get(window, '__paintedTerrain').has(terrain)), REVIEW_TERRAINS,
  )).toBe(true);
  const directory = process.env.CONQUESTORIA_TERRAIN_CAPTURES;
  if (directory) await captureTerrain(page, directory, 'five-biomes');
});

test('#1918 draws a tundra SVG when every resolution of its atlas is missing', async ({ page, baseURL }) => {
  test.slow();
  const failedTiers = new Set<string>();
  await page.route(/\/terrain-atlas\/tundra-(64|128|256)\.webp$/, route => {
    failedTiers.add(route.request().url());
    return route.abort();
  });
  await installIdleCampaignFixture(page, { fixtureText: biomeReviewSave() });
  await page.addInitScript(variants => {
    const tundraUrls = new Set<string>();
    const paintedUrls = new Set<string>();
    const createUrl = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = createUrl(blob);
      if (blob instanceof Blob && blob.type === 'image/svg+xml') {
        void blob.text().then(svg => { if (variants.includes(svg)) tundraUrls.add(url); });
      }
      return url;
    };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (image: CanvasImageSource, ...args: number[]) {
      if (this.canvas.id === 'game-canvas' && image instanceof HTMLImageElement && image.src.startsWith('blob:')) {
        paintedUrls.add(image.src);
      }
      Reflect.apply(draw, this, [image, ...args]);
    };
    Reflect.set(window, '__paintedTundraSvg', () => [...paintedUrls].some(url => tundraUrls.has(url)));
  }, TERRAIN_TILES.tundra);
  await continueCrowdedCampaign(page, process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!);
  await page.waitForFunction(() => Reflect.get(window, '__paintedTundraSvg')());
  expect([...failedTiers].some(url => url.endsWith('tundra-64.webp'))).toBe(true);
});

test.describe('#1918 terrain in the installed PWA', () => {
  test.use({ serviceWorkers: 'allow' });

  test('reopens immediately after PWA install and loads a saved campaign offline', async ({ page, context, baseURL }) => {
    test.skip(!process.env.CONQUESTORIA_PERF_BASE_URL, 'Requires a production web build');
    const appUrl = process.env.CONQUESTORIA_PERF_BASE_URL ?? baseURL!;
    await installIdleCampaignFixture(page);
    await page.goto(appUrl);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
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
      await continueCrowdedCampaign(page, appUrl);
    } finally {
      await context.setOffline(false);
    }
  });
});

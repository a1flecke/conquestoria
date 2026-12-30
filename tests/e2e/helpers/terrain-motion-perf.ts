import { owned } from '../../helpers/owned-state';
import { expect, type CDPSession, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNewGame } from '../../../src/engine/setup/game-state';
import { Camera } from '../../../src/application/view-models/camera';
import type { HexCoord, HexTile } from '../../../src/core/types';
import { hexDistance } from '../../../src/kernel/deterministic-hex-plane';
import { hexKey, hexToPixel, mapDistance, mapNeighbors } from '../../../src/kernel/hex-utils';
import { createVisibilityMap, updateVisibility } from '@/domain/visibility/sight.commands';
import { loadGeoMapData, setGeoMapDataFetcher } from '@/domain/world/geo-map-data.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import newWorldData from '../../../src/domain/world/geo-data/new-world-map.json';
import { clickVisibleHex } from './canvas-interaction';
import { rendererRssMb } from './campaign-start-perf';
import { continueCrowdedCampaign, installIdleCampaignFixture, readSpriteLoads } from './renderer-idle-perf';

interface PaintSample {
  timestamp: number;
  duration: number;
  inputToPaint?: number;
}

export type TerrainFixture = 'wrapped' | 'regional' | 'crossing' | 'new-world-shore';
type MovementFixture = {
  save: string;
  id: string;
  start: HexCoord;
  targets: readonly HexCoord[];
  wrapWidth: number;
  shore?: HexCoord;
};

async function buildMovementFixture(fixture: 'crossing' | 'new-world-shore'): Promise<MovementFixture> {
  const coastal = fixture === 'new-world-shore';
  if (coastal) {
    setGeoMapDataFetcher(async () => newWorldData);
    await loadGeoMapData('new-world');
  }
  const state = createNewGame({
    civType: 'rome', seed: `terrain-${fixture}-2378`, mapSize: 'large',
    mapScript: coastal ? 'new-world' : 'procedural', opponentCount: 2,
    gameTitle: `Terrain diagnostic: ${fixture}`,
  });
  const { map } = state;
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const tileAt = (coord: HexCoord) => map.tiles[hexKey(coord)];
  const available = (tile: HexTile | undefined) => tile && !occupied.has(hexKey(tile.coord))
    && (coastal ? tile.terrain === 'coast' : ['grassland', 'plains'].includes(tile.terrain));
  const rivers = map.rivers ?? [];
  const coastStarts = coastal ? Object.values(map.tiles).filter(tile => available(tile))
    .sort((a, b) => mapDistance(map, rivers[0]!.from, a.coord) - mapDistance(map, rivers[0]!.from, b.coord)) : [];
  const links = coastal
    ? coastStarts.flatMap(({ coord }) => mapNeighbors(map, coord).map(to => ({ from: coord, to })))
    : rivers;
  for (const { from, to } of links) {
    if (mapDistance(map, from, to) !== 1) continue;
    if (!available(tileAt(from)) || !available(tileAt(to))) continue;
    const shore = coastal ? mapNeighbors(map, from).find(coord => {
      const terrain = tileAt(coord)?.terrain;
      return hexDistance(from, coord) === 1 && terrain && terrain !== 'coast' && terrain !== 'ocean';
    }) : undefined;
    if (coastal && !shore) continue;
    const end = mapNeighbors(map, to).find(coord => mapDistance(map, from, coord) === 2 && available(tileAt(coord)));
    if (!end) continue;
    const viewer = owned(state.civilizations, state.currentPlayer);
    const unit = createUnit(coastal ? 'galley' : 'scout', viewer.id, from, state.idCounters);
    const settler = viewer.units.map(id => state.units[id]).find(piece => piece?.type === 'settler');
    if (!settler) throw new Error('A turn-one review save requires a surviving settler');
    for (const id of viewer.units) delete state.units[id];
    // The load flow centers the first owned unit, and save serialization sorts IDs.
    // Keep the original starting ID on the movement unit and the new ID on the reserve settler.
    const startingUnit = { ...unit, id: settler.id };
    const reserveSettler = { ...settler, id: unit.id };
    state.units[startingUnit.id] = startingUnit;
    state.units[reserveSettler.id] = reserveSettler;
    viewer.units = [startingUnit.id, reserveSettler.id];
    if (!coastal) {
      for (const coord of [from, to, end]) owned(state.map.tiles, hexKey(coord)).hasRoad = true;
    }
    viewer.visibility = { tiles: { ...updateVisibility(createVisibilityMap(), [startingUnit], map).visibility.tiles } };
    if (coastal) {
      // The coastal review needs the geographic estuary and both sides of the shelf charted.
      for (const key of Object.keys(map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
    }
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return {
      save: JSON.stringify(state), id: startingUnit.id, start: from, targets: [to, end], shore,
      wrapWidth: map.wrapsHorizontally ? map.width : 0,
    };
  }
  throw new Error(`No usable movement path for the ${fixture} fixture`);
}

function largeWrappedCampaign(): string {
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-motion-1918', mapSize: 'large',
    opponentCount: 4, gameTitle: 'Wrapped terrain diagnostic',
  });
  const viewer = owned(state.civilizations, state.currentPlayer);
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const seam = Object.values(state.map.tiles).filter(tile => ['grassland', 'plains'].includes(tile.terrain)
    && !occupied.has(hexKey(tile.coord))
    && mapNeighbors(state.map, tile.coord).some(coord => state.map.tiles[hexKey(coord)]?.terrain === 'coast'))
    .sort((a, b) => a.coord.q - b.coord.q)[0];
  if (!seam || !viewer.units[0]) throw new Error('The wrapped review needs a coastal start on the seam');
  owned(state.units, viewer.units[0]).position = seam.coord;
  for (const key of Object.keys(state.map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
  delete state.opponentChallenge;
  delete state.saveSchemaVersion;
  return JSON.stringify(state);
}

async function verifyMovementStartInFrame(page: Page, fixture: MovementFixture) {
  const reference = fixture.shore ?? fixture.targets[0]!;
  const { hexSize } = new Camera();
  const points = { start: hexToPixel(fixture.start, hexSize), reference: hexToPixel(reference, hexSize) };
  await expect.poll(() => page.evaluate(({ points, id }) => {
    const overlay = document.querySelector<HTMLElement>('#sprite-overlay');
    const canvas = document.querySelector('#game-canvas')?.getBoundingClientRect();
    const sprite = document.querySelector(`#unit-sprites > [data-entity-id="${id}"]`);
    if (!canvas || !overlay || !sprite || getComputedStyle(overlay).display === 'none') return null;

    // The sprite layer publishes the live map camera transform in production builds.
    const transform = new DOMMatrixReadOnly(getComputedStyle(overlay).transform);
    const origin = overlay.getBoundingClientRect();
    const start = transform.transformPoint(points.start);
    const landmark = transform.transformPoint(points.reference);
    const startX = start.x + origin.x - transform.e - canvas.left;
    const startY = start.y + origin.y - transform.f - canvas.top;
    const referenceX = startX + landmark.x - start.x;
    const referenceY = startY + landmark.y - start.y;
    return {
      unitCentered: Math.abs(startX - canvas.width / 2) < 2 && Math.abs(startY - canvas.height / 2) < 2,
      referenceInFrame: referenceX > 0 && referenceX < canvas.width && referenceY > 0 && referenceY < canvas.height,
    };
  }, { points, id: fixture.id }), {
    message: `Expected the movement unit at ${hexKey(fixture.start)} centered with ${fixture.shore ? 'charted shore' : 'the opposite riverbank'} ${hexKey(reference)} in frame`,
  }).toEqual({ unitCentered: true, referenceInFrame: true });
}

async function driveMap(page: Page, cdp: CDPSession): Promise<void> {
  const canvas = page.locator('#game-canvas');
  const box = (await canvas.boundingBox())!;
  const x = Math.round(box.x + box.width * 0.52);
  const y = Math.round(box.y + box.height * 0.51);
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.id, [x, y])).toBe('game-canvas');

  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Array<{ x: number; y: number; id: number }>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const frame = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await touch('touchStart', [{ x, y, id: 0 }]);
  const panDistance = Math.min(264, box.width * 0.42);
  for (let step = 1; step <= 24; step++) {
    await touch('touchMove', [{ x: x - step * panDistance / 24, y: y - step * 3, id: 0 }]);
  }
  await touch('touchEnd', []);
  for (let step = 0; step < 20; step++) await frame();

  const scale = Math.min(1, box.width / 360);
  const pinch = (radius: number) => [{ x: x - radius * scale, y, id: 0 }, { x: x + radius * scale, y, id: 1 }];
  await touch('touchStart', pinch(140));
  for (let step = 1; step <= 32; step++) {
    const radius = step <= 16 ? 140 - step * 6 : 44 + (step - 16) * 6;
    await touch('touchMove', pinch(radius));
  }
  await touch('touchEnd', []);
  await frame();
}

export async function captureTerrain(page: Page, directory: string, name: string): Promise<void> {
  const canvas = page.locator('#game-canvas');
  const box = (await canvas.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  const capture = async (suffix: string) => {
    await page.screenshot({ path: join(directory, `${name}-${suffix}.png`), scale: 'css' });
  };
  await capture('normal');
  for (let step = 0; step < 12; step++) await page.mouse.wheel(0, -100);
  await capture('close');
  for (let step = 0; step < 24; step++) await page.mouse.wheel(0, 100);
  await capture('overview');
}

async function traceTerrainMotion(page: Page, input: CDPSession, path: string): Promise<void> {
  const browser = page.context().browser()!;
  const trace = await browser.newBrowserCDPSession();
  try {
    await trace.send('Tracing.start', {
      transferMode: 'ReturnAsStream',
      traceConfig: {
        includedCategories: [
          'devtools.timeline', 'blink.user_timing', 'cc', 'viz', 'gpu',
          'disabled-by-default-devtools.timeline.frame',
        ],
      },
    });
    try {
      await page.evaluate(() => performance.mark('terrain-gesture-start'));
      await driveMap(page, input);
      await page.evaluate(() => performance.mark('terrain-gesture-end'));
    } finally {
      const complete = new Promise<{ stream?: string }>(resolve => trace.once('Tracing.tracingComplete', resolve));
      await trace.send('Tracing.end');
      const { stream } = await complete;
      if (!stream) throw new Error('Chromium did not return a terrain trace');
      try {
        const chunks: Buffer[] = [];
        for (;;) {
          const chunk = await trace.send('IO.read', { handle: stream });
          chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
          if (chunk.eof) break;
        }
        writeFileSync(path, Buffer.concat(chunks));
      } finally {
        await trace.send('IO.close', { handle: stream });
      }
    }
  } finally {
    await trace.detach();
  }
}

async function installShelfFillProbe(page: Page, mode: 'skip' | 'draw'): Promise<void> {
  await page.addInitScript(mode => {
    // Match only the shelf palette from coastal-shelf.ts. Preserve the candidate's
    // edge cache, geometry construction, transforms and every other canvas call.
    const palette = new Set([
      'rgba(145, 193, 165, 0.43)', 'rgba(191, 168, 117, 0.68)',
      'rgba(117, 164, 133, 0.44)', 'rgba(114, 130, 77, 0.66)',
    ]);
    const counts = { matched: 0, drawn: 0 };
    Reflect.set(window, '__terrainShelfFills', counts);
    const fill = CanvasRenderingContext2D.prototype.fill;
    CanvasRenderingContext2D.prototype.fill = function (...args: unknown[]) {
      if (this.canvas.id === 'game-canvas' && args[0] instanceof Path2D && palette.has(String(this.fillStyle))) {
        counts.matched++;
        if (mode === 'skip') return;
        counts.drawn++;
      }
      Reflect.apply(fill, this, args);
    };
  }, mode);
}

export async function measureTerrainMotion(
  page: Page, appUrl: string, fixture: TerrainFixture, options: {
    tracePath?: string;
    shelfFill?: 'skip' | 'draw';
  } = {},
) {
  const movement = fixture === 'crossing' || fixture === 'new-world-shore' ? await buildMovementFixture(fixture) : undefined;
  await installIdleCampaignFixture(page, {
    fixtureText: fixture === 'wrapped' ? largeWrappedCampaign() : movement?.save,
  });
  const { tracePath, shelfFill } = options;
  await installPaintSamples(page, Boolean(tracePath));
  if (shelfFill) await installShelfFillProbe(page, shelfFill);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  try {
    await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: fixture === 'regional' });
    const playableMs = await page.evaluate(() => performance.now());
    if (movement) await verifyMovementStartInFrame(page, movement);
    await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
    const idleBefore = await cdp.send('Performance.getMetrics');
    const redrawBefore = await readPaintCounts(page);
    await page.waitForTimeout(1_000);
    const idleAfter = await cdp.send('Performance.getMetrics');
    const redrawAfter = await readPaintCounts(page);
    await page.evaluate(() => {
      Reflect.get(window, '__terrainMotionSamples').length = 0;
      const fills = Reflect.get(window, '__terrainShelfFills');
      if (fills) fills.matched = fills.drawn = 0;
    });
    if (tracePath) await traceTerrainMotion(page, cdp, tracePath);
    else await driveMap(page, cdp);
    const { samples, shelfFills } = await page.evaluate(() => ({
      samples: Reflect.get(window, '__terrainMotionSamples') as PaintSample[],
      shelfFills: Reflect.get(window, '__terrainShelfFills') as { matched: number; drawn: number } | undefined,
    }));
    if (shelfFill) {
      expect(shelfFills?.matched, 'candidate shelf fills encountered during the measured gesture').toBeGreaterThan(0);
      expect(shelfFills?.drawn).toBe(shelfFill === 'skip' ? 0 : shelfFills?.matched);
    }
    expect(samples.length, 'map paints after gesture input').toBeGreaterThan(15);
    const slowFrames = samples.slice(1).filter((sample, i) => sample.timestamp - samples[i]!.timestamp > 33.4).length;
    const inputDelays = samples.flatMap(sample => sample.inputToPaint === undefined ? [] : [sample.inputToPaint]);
    expect(inputDelays.length, 'gesture events followed by a map paint').toBeGreaterThan(15);
    const metric = (sample: typeof idleAfter, name: string) => sample.metrics.find(value => value.name === name)!.value;
    return {
      fixture, shoreStart: movement?.shore && { galley: movement.start, shore: movement.shore },
      playableMs, paintCount: samples.length, slowFrames, shelfFills,
      p95PaintMs: p95(samples.map(sample => sample.duration)),
      p95InputToPaintMs: p95(inputDelays),
      idlePaints: redrawAfter.count - redrawBefore.count,
      idleRafCallbacks: redrawAfter.raf - redrawBefore.raf,
      idleTaskMs: (metric(idleAfter, 'TaskDuration') - metric(idleBefore, 'TaskDuration')) * 1000,
      settledJsHeapMiB: metric(idleAfter, 'JSHeapUsedSize') / (1024 * 1024),
      rendererRssMiB: rendererRssMb(process.pid),
    };
  } finally {
    await cdp.detach();
  }
}

function p95(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
}

async function readPaintCounts(page: Page): Promise<{ count: number; ambient: number; raf: number }> {
  return page.evaluate(() => ({ ...window.__issue1439RendererRedraws!, raf: Reflect.get(window, '__terrainMotionRafCount') }));
}

async function installPaintSamples(page: Page, tracePaints = false): Promise<void> {
  await page.addInitScript(tracePaints => {
    const samples: PaintSample[] = [];
    let inputAt: number | undefined;
    let rafCount = 0;
    addEventListener('touchmove', event => { inputAt ??= event.timeStamp; }, { capture: true, passive: true });
    Reflect.set(window, '__terrainMotionRafCount', rafCount);
    const nativeRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => nativeRaf(timestamp => {
      Reflect.set(window, '__terrainMotionRafCount', ++rafCount);
      const before = window.__issue1439RendererRedraws?.count;
      const start = performance.now();
      callback(timestamp);
      if (window.__issue1439RendererRedraws?.count !== before) {
        const end = performance.now();
        if (tracePaints) performance.measure('terrain-map-paint', { start, end });
        samples.push({ timestamp, duration: end - start, inputToPaint: inputAt === undefined ? undefined : end - inputAt });
        inputAt = undefined;
      }
    });
    Reflect.set(window, '__terrainMotionSamples', samples);
  }, tracePaints);
}

export async function reviewTerrainFixture(
  page: Page, appUrl: string, fixture: TerrainFixture, capture?: { directory: string; name: string },
  steps?: 1 | 2,
) {
  const movement = fixture === 'crossing' || fixture === 'new-world-shore' ? await buildMovementFixture(fixture) : undefined;
  await installIdleCampaignFixture(page, {
    fixtureText: fixture === 'wrapped' ? largeWrappedCampaign() : movement?.save,
  });
  await installPaintSamples(page);
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: fixture === 'regional' });
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  if (movement) await verifyMovementStartInFrame(page, movement);
  if (capture && !steps) await captureTerrain(page, capture.directory, capture.name);
  if (!movement || !steps) return;

  const sprite = page.locator(`#unit-sprites > [data-entity-id="${movement.id}"]`).first();
  await expect(sprite).toBeVisible();
  await clickVisibleHex(page, movement.start);
  await page.waitForTimeout(350); // exclude selection paints before the move
  if (capture) await page.screenshot({ path: join(capture.directory, `${capture.name}-range.png`), scale: 'css' });
  const before = await readPaintCounts(page);
  const target = movement.targets[steps - 1]!;
  await clickVisibleHex(page, target);
  const { hexSize } = new Camera();
  const expected = hexToPixel(target, hexSize);
  const wrapSpan = hexToPixel({ q: movement.wrapWidth, r: 0 }, hexSize).x;
  await expect.poll(async () => {
    const position = await sprite.evaluate(el => ({
      x: Number.parseFloat((el as HTMLElement).style.left),
      y: Number.parseFloat((el as HTMLElement).style.top),
    }));
    const dx = position.x - expected.x;
    // The first matching DOM sprite can be a horizontally wrapped copy of the unit.
    const wrappedDx = wrapSpan > 0 ? dx - Math.round(dx / wrapSpan) * wrapSpan : dx;
    return Math.hypot(wrappedDx, position.y - expected.y);
  }, { message: `Expected the movement unit to arrive at ${hexKey(target)}` }).toBeLessThan(2);
  await page.waitForTimeout(900); // cover the whole movement window, including the terminal paint
  const after = await readPaintCounts(page);
  if (capture) await page.screenshot({ path: join(capture.directory, `${capture.name}-arrived.png`), scale: 'css' });
  return { fixture, start: movement.start, target, steps, paints: after.count - before.count, ambient: after.ambient - before.ambient };
}

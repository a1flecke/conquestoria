import { owned } from '../../helpers/owned-state';
import { expect, type CDPSession, type Page } from '@playwright/test';
import { join } from 'node:path';
import { createNewGame } from '../../../src/engine/setup/game-state';
import { rendererRssMb } from './campaign-start-perf';
import { continueCrowdedCampaign, installIdleCampaignFixture, readSpriteLoads } from './renderer-idle-perf';

interface PaintSample {
  timestamp: number;
  duration: number;
}

function largeWrappedCampaign(): string {
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-motion-1918', mapSize: 'large',
    opponentCount: 4, gameTitle: 'Wrapped terrain diagnostic',
  });
  const viewer = owned(state.civilizations, state.currentPlayer);
  for (const key of Object.keys(state.map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
  delete state.opponentChallenge;
  delete state.saveSchemaVersion;
  return JSON.stringify(state);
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
  for (let step = 1; step <= 24; step++) {
    await touch('touchMove', [{ x: x - step * 11, y: y - step * 3, id: 0 }]);
  }
  await touch('touchEnd', []);
  for (let step = 0; step < 20; step++) await frame();

  const pinch = (radius: number) => [{ x: x - radius, y, id: 0 }, { x: x + radius, y, id: 1 }];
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
    await canvas.screenshot({ path: join(directory, `${name}-${suffix}.png`), scale: 'css' });
  };
  await capture('normal');
  for (let step = 0; step < 8; step++) await page.mouse.wheel(0, -100);
  await capture('close');
  for (let step = 0; step < 22; step++) await page.mouse.wheel(0, 100);
  await capture('overview');
}

export async function measureTerrainMotion(
  page: Page, appUrl: string, fixture: 'wrapped' | 'regional', capture?: { directory: string; name: string },
) {
  await installIdleCampaignFixture(page, { fixtureText: fixture === 'wrapped' ? largeWrappedCampaign() : undefined });
  await page.addInitScript(() => {
    const samples: PaintSample[] = [];
    const nativeRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => nativeRaf(timestamp => {
      const before = window.__issue1439RendererRedraws?.count;
      const start = performance.now();
      callback(timestamp);
      if (window.__issue1439RendererRedraws?.count !== before) {
        samples.push({ timestamp, duration: performance.now() - start });
      }
    });
    Reflect.set(window, '__terrainMotionSamples', samples);
  });
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: fixture === 'regional' });
  const playableMs = await page.evaluate(() => performance.now());
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  const cdp = await page.context().newCDPSession(page);
  await page.evaluate(() => { Reflect.get(window, '__terrainMotionSamples').length = 0; });
  try {
    await driveMap(page, cdp);
  } finally {
    await cdp.detach();
  }
  const samples: PaintSample[] = await page.evaluate(() => Reflect.get(window, '__terrainMotionSamples'));
  expect(samples.length, 'map paints after gesture input').toBeGreaterThan(15);
  const durations = samples.map(sample => sample.duration).sort((a, b) => a - b);
  const slowFrames = samples.slice(1).filter((sample, i) => sample.timestamp - samples[i]!.timestamp > 33.4).length;
  const rendererRssMiB = rendererRssMb(process.pid);
  if (capture) await captureTerrain(page, capture.directory, capture.name);
  return {
    fixture, playableMs, paintCount: samples.length, slowFrames,
    p95PaintMs: durations[Math.ceil(durations.length * 0.95) - 1]!,
    rendererRssMiB,
  };
}

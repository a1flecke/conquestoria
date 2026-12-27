import { fixtureValue } from '../helpers/fixture-value';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { clickVisibleHex } from './helpers/canvas-interaction';

const FIXTURE_PATH = join(__dirname, '..', 'fixtures', 'issue-365-crowded-map-save.json');
const FIXTURE_TEXT = readFileSync(FIXTURE_PATH, 'utf8');
const FIXTURE = JSON.parse(FIXTURE_TEXT) as {
  map: {
    tiles: Record<string, { coord: { q: number; r: number }; terrain: string }>;
  };
  cities: Record<string, { position: { q: number; r: number } }>;
  units: Record<string, { position: { q: number; r: number } }>;
};

const TERRAIN_LABELS = new Set([
  'Grass', 'Plains', 'Desert', 'Tundra', 'Snow', 'Forest', 'Hills',
  'Mtn', 'Ocean', 'Coast', 'Jungle', 'Swamp', 'Volc',
]);

async function installFixture(page: Page): Promise<void> {
  await page.addInitScript(({ fixtureText, terrainLabels }) => {
    localStorage.setItem('conquestoria-autosave', fixtureText);
    const labels = new Set(terrainLabels);
    const original = CanvasRenderingContext2D.prototype.fillText;
    (window as typeof window & { __issue365TerrainDraws?: Array<{ text: string; x: number; y: number }> })
      .__issue365TerrainDraws = [];
    CanvasRenderingContext2D.prototype.fillText = function patchedFillText(text, x, y, maxWidth) {
      if (labels.has(String(text))) {
        window.__issue365TerrainDraws?.push({ text: String(text), x, y });
      }
      if (maxWidth === undefined) return original.call(this, text, x, y);
      return original.call(this, text, x, y, maxWidth);
    };
  }, { fixtureText: FIXTURE_TEXT, terrainLabels: [...TERRAIN_LABELS] });
}

async function continueFixture(page: Page): Promise<void> {
  await page.goto('/');
  const continueButton = page.getByRole('button', { name: 'Continue', exact: true });
  await continueButton.click();
  await expect(page.getByRole('dialog', { name: 'Choose Opponent Challenge' })).toBeVisible();
  await page.locator(
    '[data-opponent-challenge-selector="migration"] [data-challenge="standard"]',
  ).click();
  await page.getByRole('button', { name: 'Continue Campaign', exact: true }).click();
  await expect(continueButton).toBeHidden();
  const requiredChoices = page.locator('#required-choice-panel');
  await expect(requiredChoices).toBeVisible();
  await requiredChoices.locator('section').first().getByRole('button').first().click();
  await expect(requiredChoices).toBeHidden();
  await expect(page.locator('#game-canvas')).toBeVisible();
}

function findMoveTarget(origin: { q: number; r: number }): { q: number; r: number } {
  const directions = [
    { q: 1, r: 0 }, { q: 1, r: -1 }, { q: 0, r: -1 },
    { q: -1, r: 0 }, { q: -1, r: 1 }, { q: 0, r: 1 },
  ];
  const occupied = new Set([
    ...Object.values(FIXTURE.cities).map(city => `${city.position.q},${city.position.r}`),
    ...Object.values(FIXTURE.units).map(unit => `${unit.position.q},${unit.position.r}`),
  ]);
  for (const direction of directions) {
    const coord = { q: origin.q + direction.q, r: origin.r + direction.r };
    const tile = FIXTURE.map.tiles[`${coord.q},${coord.r}`];
    if (tile && tile.terrain !== 'ocean' && tile.terrain !== 'mountain' && !occupied.has(`${coord.q},${coord.r}`)) {
      return coord;
    }
  }
  throw new Error('Fixture has no adjacent movement target');
}

async function getOnScreenCopy(
  page: Page,
  selector: string,
): Promise<{ locator: ReturnType<Page['locator']>; box: NonNullable<Awaited<ReturnType<ReturnType<Page['locator']>['boundingBox']>>> }> {
  const locator = page.locator(selector);
  const viewport = page.viewportSize()!;
  const count = await locator.count();
  for (let index = 0; index < count; index++) {
    const copy = locator.nth(index);
    const box = await copy.boundingBox();
    if (box && box.x + box.width > 0 && box.y + box.height > 0 && box.x < viewport.width && box.y < viewport.height) {
      return { locator: copy, box };
    }
  }
  throw new Error(`No on-screen copy for ${selector}`);
}

test('crowded save keeps one bounded city, one stack, and no building overlay labels', async ({ page }, testInfo) => {
  // continueFixture()'s "Continue Campaign" click awaits a real async save
  // (see the "Saving..." busy state in src/adapters/ui/legacy-opponent-challenge-prompt.ts)
  // before the dialog closes -- the same class of CI-runner-slowness flake
  // CAMPAIGN_READY_TIMEOUT_MS and HANDOFF_CLOSE_TIMEOUT_MS already exist to
  // absorb in tests/e2e/issue-910-vassalage.spec.ts.
  test.slow();
  await installFixture(page);
  await continueFixture(page);

  await expect(page.locator('#building-sprites')).toHaveCount(1);
  await expect(page.locator('#building-sprites > *')).toHaveCount(0);
  await expect(page.locator('#building-sprites .cq-sprite-label')).toHaveCount(0);
  await expect(page.locator('#improvement-sprites > *')).toHaveCount(0);
  const stackCopies = page.locator('#unit-sprites > [data-member-ids*="issue-365-lead"]');
  // Unit sprites and terrain labels appear when the renderer paints, not when the canvas does, so wait for them.
  await expect(stackCopies).not.toHaveCount(0);
  expect(await stackCopies.evaluateAll(elements => (
    new Set(elements.map(element => (element as HTMLElement).dataset.entityId)).size
  ))).toBe(1);

  await expect.poll(() => page.evaluate(() => window.__issue365TerrainDraws?.length ?? 0)).toBeGreaterThan(0);

  await page.screenshot({ path: testInfo.outputPath('issue-365-desktop.png'), fullPage: true });
});

test('moving a member out of the crowded stack preserves its rendered size', async ({ page }) => {
  // See test.slow() rationale on the first test in this file.
  test.slow();
  await installFixture(page);
  await continueFixture(page);

  const stackSelector = '#unit-sprites > [data-member-ids*="issue-365-lead"]';
  await expect(page.locator(stackSelector)).not.toHaveCount(0);
  const stack = await getOnScreenCopy(page, stackSelector);
  const before = stack.box;

  await clickVisibleHex(page, fixtureValue(FIXTURE.units['issue-365-lead']).position);
  const leadButton = page.locator('[data-unit-stack-item="true"][data-unit-id="issue-365-lead"]');
  await expect(leadButton).toBeVisible();
  await leadButton.click();

  const origin = fixtureValue(FIXTURE.units['issue-365-lead']).position;
  const target = findMoveTarget(origin);
  await clickVisibleHex(page, target);

  await expect(page.locator('#unit-sprites > [data-entity-id="issue-365-lead"]')).not.toHaveCount(0, { timeout: 5_000 });
  const moved = await getOnScreenCopy(page, '#unit-sprites > [data-entity-id="issue-365-lead"]');
  expect(moved.box.width).toBeCloseTo(before.width, 1);
  expect(moved.box.height).toBeCloseTo(before.height, 1);
});

test('with motion allowed, painted sprites are styled by the loaded PNG player stylesheet', async ({ page }) => {
  // The suite defaults to reduced motion (playwright.config.ts); this spec proves the sprite stylesheets are actually
  // loaded and applied in a real browser. They were silently dropped from the app entry in #787 phase 10 (fixed by #1438),
  // freezing every sprite. Every unit in this save is a painted strip unit, and a strip unit's idle is one held frame, so
  // the observable proof is the player's own layer rules (absolute cell, no-repeat sheet) and its static-clip rule,
  // not a running animation.
  test.slow();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await installFixture(page);
  await continueFixture(page);

  await expect(page.locator('#sprite-overlay')).toHaveAttribute('data-reduced-motion', 'false');
  const layer = page.locator('#unit-sprites .cq-png-layer').first();
  await expect(layer).toHaveCSS('position', 'absolute');
  await expect(layer).toHaveCSS('background-repeat', 'no-repeat');
  await expect(page.locator('#unit-sprites .cq-png[data-png-static="true"]').first()).toBeAttached();
  await expect(layer).toHaveCSS('animation-name', 'none');
});

test('mobile reduced motion keeps static DOM sprites and the crowded map usable', async ({ page }, testInfo) => {
  // See test.slow() rationale on the first test in this file.
  test.slow();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installFixture(page);
  await continueFixture(page);

  await expect(page.locator('#sprite-overlay')).toHaveAttribute('data-reduced-motion', 'true');
  await expect(page.locator('#unit-sprites > *')).not.toHaveCount(0);
  // Reduced motion holds a painted unit's first frame: the PNG player's animation is switched off outright.
  await expect(page.locator('#unit-sprites .cq-png-layer').first()).toHaveCSS('animation-name', 'none');
  const canvasBox = await page.locator('#game-canvas').boundingBox();
  expect(canvasBox?.width).toBeGreaterThanOrEqual(390);
  expect(canvasBox?.height).toBeGreaterThan(500);

  await page.screenshot({ path: testInfo.outputPath('issue-365-mobile-reduced-motion.png'), fullPage: true });
});

declare global {
  interface Window {
    __issue365TerrainDraws?: Array<{ text: string; x: number; y: number }>;
  }
}

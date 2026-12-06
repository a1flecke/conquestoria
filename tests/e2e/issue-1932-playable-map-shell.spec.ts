import { expect, test } from '@playwright/test';
import { startFixture } from './helpers/campaign-fixture';
import { clickVisibleHex } from './helpers/canvas-interaction';
import { revealPrimaryTask } from './helpers/primary-action-bar';
import { mapDistance } from '../../src/systems/hex-utils';
import { getMovementStepCost } from '../../src/systems/unit-movement-cost';
import { getMovementRangeDetails } from '../../src/systems/unit-movement-queries';
import { buildScenario } from '../../src/testing/scenario-builder';
import { SCENARIOS } from '../../src/testing/scenarios';

test.use({ hasTouch: true });

for (const viewport of [{ width: 320, height: 568 }, { width: 500, height: 260 }]) {
  test(`late-era research fits inside the ${viewport.width}px HUD`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto('/?scenario=freight-coast-01');

    const status = page.locator('[data-role="hud-yields"]');
    const research = status.getByRole('button', { name: /Natural Philosophy/ });
    const governance = status.getByRole('button', { name: /Governance/ });
    await expect(research).toBeVisible();
    await expect(governance).toBeVisible();
    await expect.poll(() => research.innerText()).toMatch(/^Research \+\d+$/);
    await expect(research).toBeInViewport({ ratio: 1 });
    await research.tap();
    const breakdown = page.getByRole('dialog', { name: 'Research details' });
    await expect(breakdown).toContainText('Natural Philosophy');
    await breakdown.getByRole('button', { name: 'Close', exact: true }).tap();

    expect(await governance.evaluate(button => {
      const text = document.createRange();
      text.selectNodeContents(button);
      return text.getClientRects().length;
    })).toBe(1);
    await governance.tap();
    await expect(page.locator('#governance-panel')).toBeVisible();
  });
}

test('expanded Worker details leave the first unit action on screen on a short phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 460 });
  await page.goto('/?scenario=freight-coast-01');

  const navigation = page.getByRole('navigation', { name: 'Game navigation' });
  await navigation.getByRole('button', { name: 'Map', exact: true }).tap();
  await navigation.getByRole('button', { name: /^Next Unit/ }).tap();

  const selection = page.locator('#info-panel');
  const move = selection.getByRole('button', { name: 'Move', exact: true });
  const autoExplore = selection.getByRole('button', { name: 'Auto-explore', exact: true });
  const details = selection.getByRole('button', { name: 'Details', exact: true });
  await expect(selection).toContainText(/Worker.*Moves: 2\/2/);
  await expect(move).toBeInViewport({ ratio: 1 });
  await details.tap();
  await expect(selection.getByText(/^Civilian unit that builds tile improvements/)).toBeVisible();
  await expect(move).toBeInViewport({ ratio: 1 });
  await expect(autoExplore).toBeInViewport({ ratio: 1 });

  const state = buildScenario(SCENARIOS['freight-coast-01']!);
  const worker = Object.values(state.units).find(unit => unit.owner === state.currentPlayer && unit.type === 'worker')!;
  const destinations = getMovementRangeDetails(state, worker.id).reachable.filter(coord =>
    mapDistance(state.map, worker.position, coord) === 1
    && getMovementStepCost(worker, state.map, worker.position, coord) >= worker.movementPointsLeft,
  );
  await move.tap();
  await expect(selection.getByRole('status')).toHaveText('Choose a blue or gold outlined tile.');
  const visibleDestination = () => page.evaluate(coords => coords.find(coord =>
    window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(coord).some(point =>
      document.elementFromPoint(point.x, point.y)?.id === 'game-canvas',
    ),
  ), destinations);
  await expect.poll(visibleDestination).toBeDefined();
  await clickVisibleHex(page, (await visibleDestination())!, 'tap');
  await expect(selection).toContainText(/Worker.*Moves: 0\/2/);
  await expect(move).toBeHidden();
  await expect(autoExplore).toBeInViewport({ ratio: 1 });
  await details.tap();
  await expect(selection.getByText(/^Civilian unit that builds tile improvements/)).toBeVisible();
  await expect(autoExplore).toBeInViewport({ ratio: 1 });
});

test('a 320px phone can resume a campaign and take a turn through the shared shell', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const source = { q: 17, r: 4 };
  const destination = { q: 18, r: 4 };
  await startFixture(page, {
    id: 'shell-map-sighting',
    turn: 41,
    type: 'warning',
    read: false,
    message: 'Barbarian raiders spotted!',
    target: { kind: 'map', coord: destination, label: 'Barbarian raiders' },
  });
  await page.setViewportSize({ width: 320, height: 568 });

  const navigation = page.getByRole('navigation', { name: 'Game navigation' });
  await expect(navigation.locator(':scope > button')).toHaveText([
    'Map', 'Empire', 'Diplomacy', 'Journal', 'Game', 'End Turn',
  ]);
  const targets = await navigation.locator(':scope > button').evaluateAll(buttons =>
    buttons.map(button => {
      const { left, right, width, height } = button.getBoundingClientRect();
      return { left, right, width, height };
    }),
  );
  for (const target of targets) {
    expect(target.left).toBeGreaterThanOrEqual(0);
    expect(target.right).toBeLessThanOrEqual(320);
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }

  const map = navigation.getByRole('button', { name: 'Map', exact: true });
  await map.tap();
  await navigation.getByRole('button', { name: /^Next Unit/ }).tap();
  const selection = page.locator('#info-panel');
  await expect(selection).toContainText(/Warrior.*Moves: 2\/2/);
  await expect(map).toHaveAttribute('aria-expanded', 'false');
  const bothHexesTappable = () => page.evaluate(([from, to]) =>
    [from, to].every(hex => window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(hex).some(point =>
      document.elementFromPoint(point.x, point.y)?.id === 'game-canvas',
    )), [source, destination]);
  await expect.poll(bothHexesTappable).toBe(true);

  const canvas = page.locator('#game-canvas');
  const { height } = (await canvas.boundingBox())!;
  for (let drag = 0; drag < 2; drag++) {
    await page.mouse.move(3, height * 0.4);
    await page.mouse.down();
    await page.mouse.move(3, height * 0.88, { steps: 3 });
    await page.mouse.up();
  }
  await expect.poll(bothHexesTappable).toBe(false);

  const move = selection.getByRole('button', { name: 'Move', exact: true });
  await expect(move).toBeInViewport();
  await move.tap();
  await expect(selection.getByRole('status').filter({ hasText: 'Choose a blue or gold outlined tile.' })).toBeVisible();
  await expect(canvas).toBeFocused();
  await expect.poll(bothHexesTappable).toBe(true);
  const stack = page.locator('#unit-sprites > [data-member-ids*="issue-365-lead"]:not([data-member-ids="issue-365-lead"])');
  const movedWarrior = page.locator('#unit-sprites > [data-member-ids="issue-365-lead"]');
  await expect(stack.first()).toBeAttached();
  await expect(movedWarrior).toHaveCount(0);
  await clickVisibleHex(page, destination, 'tap');
  await expect(movedWarrior.first()).toBeAttached();
  await expect(stack).toHaveCount(0);
  await expect(selection).toContainText(/Warrior.*Moves: [01]\/2/);
  await expect(selection.getByText('Choose a blue or gold outlined tile.')).toBeHidden();

  await (await revealPrimaryTask(page, 'Cities', 'tap')).task.tap();
  const cities = page.locator('#city-overview-panel');
  await expect(cities).toBeVisible();
  await cities.locator('[data-open-city]').first().tap();
  const city = page.locator('#city-panel');
  await expect(city.getByText(/^Producing:/)).toBeVisible();
  await city.getByRole('button', { name: 'Close city panel' }).tap();

  await (await revealPrimaryTask(page, 'Research', 'tap')).task.tap();
  const research = page.getByRole('dialog', { name: 'Research', exact: true });
  await expect(research).toBeVisible();
  await research.locator('#tech-close').tap();
  await expect(research).toBeHidden();

  const journal = navigation.getByRole('button', { name: 'Journal' });
  const log = page.getByRole('dialog', { name: 'Message log' });
  for (let visit = 0; visit < 2; visit++) {
    await journal.tap();
    await expect(log).toContainText('Barbarian raiders spotted!');
    await log.getByRole('button', { name: 'Close message log' }).tap();
    await expect(log).toBeHidden();
  }

  const turn = page.locator('#hud').getByText(/^Turn \d+/);
  const initialTurn = Number((await turn.textContent())?.match(/^Turn (\d+)/)?.[1]);
  await navigation.getByRole('button', { name: 'End Turn', exact: true }).tap();
  const warning = page.getByRole('dialog', { name: 'End turn with idle units?' });
  const advanced = page.locator('#hud').getByText(new RegExp(`^Turn ${initialTurn + 1} ·`));
  await expect(warning).toContainText('Unit orders are optional.');
  await warning.getByRole('button', { name: 'End Turn Anyway' }).tap();
  await expect(advanced).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

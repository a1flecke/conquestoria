import { expect, test } from '@playwright/test';
import { expectCampaignReady, startFixture } from './helpers/campaign-fixture';
import { clickVisibleHex } from './helpers/canvas-interaction';
import { reloadAfterTurnSaved, requestEndTurn, revealPrimaryTask } from './helpers/primary-action-bar';
import { getProductionDisplayName } from '@/domain/production/production-labels.view';
import { getTechById } from '@/domain/research/tech.queries';
import { mapDistance } from '../../src/kernel/hex-utils';
import { getMovementStepCost } from '@/domain/units/movement-cost.queries';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { buildDevScenario as buildScenario } from '../../src/engine/setup/dev-scenario-builder';
import { SCENARIOS } from '../../src/engine/setup/scenarios';

test.use({ hasTouch: true });

test('a phone can plan in the city and Research panels, end the turn, and resume', async ({ page }) => {
  test.setTimeout(90_000);
  await startFixture(page, undefined, { idlePlanning: true });
  await page.setViewportSize({ width: 320, height: 568 });

  const cityName = 'Alexandria Metropolitan Works';
  const review = page.getByRole('dialog', { name: 'Choose Your Next Step' });
  const cityReminder = review.getByRole('button', { name: `Build in ${cityName}`, exact: true });
  const researchReminder = review.getByRole('button', { name: 'Open Research', exact: true });
  const city = page.getByRole('dialog', { name: cityName });
  const chooseBuild = city.getByRole('button', { name: 'Choose build', exact: true });
  const closeCity = city.getByRole('button', { name: 'Close city panel' });
  const currentBuild = city.getByText(/^Producing:/);
  const research = page.getByRole('dialog', { name: 'Research', exact: true });
  const turnLabel = page.locator('#hud').getByText(/^Turn \d+/);
  const turnStatus = page.locator('#end-turn-status');
  await expect(turnLabel).toContainText('Turn 42');
  await expect(review.getByRole('heading', { name: 'Choose Production' })).toBeVisible();
  await expect(review.getByRole('heading', { name: 'Choose Research' })).toBeVisible();

  await expect(cityReminder).toBeVisible();
  await cityReminder.tap();
  await expect(city.getByRole('heading', { name: cityName })).toBeVisible();
  await expect(chooseBuild).toBeInViewport({ ratio: 1 });
  await chooseBuild.tap();
  const firstBuild = city.locator('button.build-item').first();
  await expect(firstBuild).toBeInViewport();
  const itemId = (await firstBuild.getAttribute('data-item-id'))!;
  const selectedBuild = getProductionDisplayName(itemId);
  await closeCity.tap();

  await requestEndTurn(page, review);
  await review.getByRole('button', { name: 'Back to map', exact: true }).tap();
  await expect(review).toBeHidden();
  await expect(turnStatus).toHaveText('Choice due');
  await clickVisibleHex(page, { q: 19, r: 4 }, 'tap');
  await expect(city.getByRole('heading', { name: cityName })).toBeVisible();
  await expect(chooseBuild).toBeInViewport({ ratio: 1 });
  await chooseBuild.tap();
  await expect(firstBuild).toHaveAttribute('data-item-id', itemId);
  await firstBuild.tap();
  await expect(currentBuild).toContainText(selectedBuild);
  await expect(currentBuild).toBeInViewport();
  await expect(city.locator('[data-text="prod-eta"]')).not.toBeEmpty();
  await expect(chooseBuild).toHaveCount(0);
  await closeCity.tap();

  await requestEndTurn(page, review);
  await expect(review.getByRole('heading', { name: 'Choose Production' })).toHaveCount(0);
  await expect(turnLabel).toContainText('Turn 42');
  await researchReminder.tap();
  await expect(research).toBeVisible();
  const availableTech = research.locator('button.tech-item[data-state="available"]').first();
  await expect(availableTech).toBeVisible();
  const techName = getTechById((await availableTech.getAttribute('data-tech-id'))!)!.name;
  const researchStatus = page.locator('[data-role="hud-yields"]').getByRole('button', { name: `current research: ${techName}` });
  await availableTech.tap();
  const activeResearch = research.getByText(`Researching: ${techName}`, { exact: true });
  await expect(activeResearch).toBeInViewport();
  await expect(research.getByText(/Turns remaining: \d+/)).toBeVisible();
  await expect(researchStatus).toBeVisible();
  await research.locator('#tech-close').tap();
  await expect(turnStatus).toHaveText('2 units idle');

  const nextTurn = page.locator('#hud').getByText(/^Turn 43 ·/);
  const optional = page.getByRole('button', { name: 'End Turn Anyway', exact: true });
  await requestEndTurn(page, optional.or(nextTurn));
  if (await optional.isVisible()) await optional.tap();
  await expect(nextTurn).toBeVisible({ timeout: 30_000 });

  await reloadAfterTurnSaved(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).tap();
  await expectCampaignReady(page);
  await expect(nextTurn).toBeVisible();
  await expect(review).toBeHidden();
  await expect(researchStatus).toBeVisible();
  await clickVisibleHex(page, { q: 19, r: 4 }, 'tap');
  await expect(currentBuild).toContainText(selectedBuild);
});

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
  const endTurn = navigation.getByRole('button', { name: 'End Turn', exact: true });
  const turnStatus = endTurn.locator('#end-turn-status');
  const warning = page.getByRole('dialog', { name: 'End turn with idle units?' });
  const selection = page.locator('#info-panel');
  await expect(navigation.locator(':scope > button')).toHaveText([
    'Map', 'Empire', 'Diplomacy', 'Journal', 'Game', /^End Turn/,
  ]);
  await expect(turnStatus).toHaveText('2 units idle');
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

  await endTurn.tap();
  await expect(warning.getByRole('listitem')).toHaveCount(2);
  await warning.getByRole('button', { name: /Warrior.*72 HP/ }).tap();
  await expect(warning).toBeHidden();
  await expect(selection).toContainText(/Warrior.*72\/100/);
  await expect(turnStatus).toHaveText('2 units idle');

  const map = navigation.getByRole('button', { name: 'Map', exact: true });
  await map.tap();
  await navigation.getByRole('button', { name: /^Next Unit/ }).tap();
  await expect(selection).toContainText(/Warrior.*Moves: 2\/2/);
  await expect(map).toHaveAttribute('aria-expanded', 'false');
  const bothHexesTappable = () => page.evaluate(hexes =>
    hexes.every(hex => window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(hex).some(point =>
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
  await expect(turnStatus).toHaveText('1 unit idle');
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
  await endTurn.tap();
  const advanced = page.locator('#hud').getByText(new RegExp(`^Turn ${initialTurn + 1} ·`));
  await expect(warning).toContainText('Unit orders are optional.');
  await warning.getByRole('button', { name: 'End Turn Anyway' }).tap();
  await expect(advanced).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

test('wide desktop toggles the optional filtered outliner and keeps it hidden on phones', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 720 });
  await startFixture(page);

  const outliner = page.locator('#desktop-outliner');
  await expect(outliner).toBeHidden();

  await page.keyboard.press('o');
  await expect(outliner).toBeVisible();
  await expect(outliner.getByRole('button', { name: /^Attention/ })).toHaveAttribute('aria-pressed', 'true');

  const allFilter = outliner.getByRole('button', { name: 'All', exact: true });
  await allFilter.click();
  await expect(allFilter).toHaveAttribute('aria-pressed', 'true');

  const firstUnit = outliner.locator('[data-outliner-unit-id]').first();
  await expect(firstUnit).toBeVisible();
  await firstUnit.click();
  await expect(page.locator('#info-panel')).toBeVisible();

  const firstCity = outliner.locator('[data-outliner-city-id]').first();
  await expect(firstCity).toBeVisible();
  await firstCity.click();
  const cityDialog = page.locator('#city-panel');
  await expect(cityDialog).toBeVisible();
  await cityDialog.getByRole('button', { name: 'Close city panel' }).tap();

  await page.setViewportSize({ width: 320, height: 568 });
  await expect(outliner).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(outliner).toBeVisible();
  await outliner.getByRole('button', { name: 'Close outliner' }).click();
  await expect(outliner).toBeHidden();
});

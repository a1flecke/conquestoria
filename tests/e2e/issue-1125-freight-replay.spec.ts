import { expect, test, type Page } from '@playwright/test';
import { auditWithAxe, findPointerOnlyControls, focusIsWithin } from './helpers/a11y-audit';
import { clickVisibleHex } from './helpers/canvas-interaction';
import { openPrimaryPanel, reloadAfterTurnSaved, requestEndTurn, revealPrimaryTask } from './helpers/primary-action-bar';
import { buildDevScenario as buildScenario } from '../../src/engine/setup/dev-scenario-builder';
import { SCENARIOS } from '../../src/engine/setup/scenarios';
import { buildSelectedUnitHighlights } from '../../src/application/map-intents/selected-unit-highlights';
import { mapDistance } from '../../src/kernel/hex-utils';

function turnLabel(page: Page, turn: number) {
  return page.locator('#hud').getByText(new RegExp(`^Turn ${turn} ·`));
}

async function advanceFreightTurn(page: Page, turn: number): Promise<void> {
  const warning = page.getByRole('button', { name: 'End Turn Anyway', exact: true });
  const next = turnLabel(page, turn);
  await requestEndTurn(page, warning.or(next));
  await expect(warning.or(next)).toBeVisible();
  if (await warning.isVisible()) await warning.click();
  await expect(next).toBeVisible();
}

async function passageColors(page: Page, coord = { q: 4, r: 5 }) {
  return page.evaluate(hex => {
    const point = window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(hex)[0];
    const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas')!;
    const gate = { amber: 0, water: 0, course: 0 };
    if (!point) return gate;
    const bounds = canvas.getBoundingClientRect();
    const x = Math.round((point.x - bounds.left) * canvas.width / bounds.width);
    const y = Math.round((point.y - bounds.top) * canvas.height / bounds.height);
    const pixels = canvas.getContext('2d')!.getImageData(x - 6, y - 6, 13, 13).data;
    for (let i = 0; i < pixels.length; i += 4) {
      const [r, g, b] = pixels.subarray(i, i + 3);
      if (r === undefined || g === undefined || b === undefined) throw new Error('Incomplete RGB pixel');
      // Surveyed tiles can be in fog. Check the solid paints and their fog tint.
      const near = (red: number, green: number, blue: number) =>
        Math.abs(r - red) <= 2 && Math.abs(g - green) <= 2 && Math.abs(b - blue) <= 2;
      if (near(255, 192, 113) || near(123, 95, 65)) gate.amber++;
      if (near(85, 187, 223) || near(47, 92, 114)) gate.water++;
      if (r > 220 && g > 212 && b > 175) gate.course++;
    }
    return gate;
  }, coord);
}

test('Greyhaven commissions its first coal connection after choosing a city build', async ({ page }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(12_000);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/?scenario=freight-coast-01');
  const investment = page.getByRole('button', { name: 'Freight investment', exact: true });
  await expect(investment).toBeVisible();
  const panel = page.getByRole('dialog', { name: 'Freight investment' });
  const city = page.locator('#city-panel');
  const openHome = async () => {
    await openPrimaryPanel(page, 'Cities', '#city-overview-panel');
    await page.locator('#city-overview-panel [data-open-city="coast-home"]').click();
    await expect(city).toBeVisible();
  };
  await openHome();
  await city.getByRole('button', { name: /^Harbor / }).click();
  await expect(city.getByText(/^Producing:/)).toContainText('Harbor');
  await city.getByRole('button', { name: 'Close city panel' }).click();
  await investment.click();
  const decision = panel.getByRole('region', { name: 'Passage', exact: true });
  await expect(decision.getByText('Cost', { exact: true })).toBeVisible();
  await expect(decision.getByText('Expected return', { exact: true })).toBeVisible();
  await expect(decision.getByText('Time', { exact: true })).toBeVisible();
  await expect(decision).toContainText('45 gold');
  await expect(decision).toContainText('Connects Greyhaven and Emberport');
  await expect(decision).toContainText('17 rounds');
  await expect(panel.getByText('Greyhaven is building Harbor', { exact: true })).toBeHidden();
  await panel.getByText('More details', { exact: true }).click();
  await expect(panel.getByText('Greyhaven is building Harbor', { exact: true })).toBeVisible();
  expect(await auditWithAxe(page, '#freight-investment-dialog')).toEqual([]);
  await panel.getByRole('button', { name: 'View passage on map' }).click();
  const gate = { q: 23, r: 10 };
  await expect.poll(async () => (await passageColors(page, gate)).amber).toBeGreaterThan(0);
  await investment.click();
  await panel.getByRole('button', { name: 'Review passage' }).click();
  await expect(panel).toContainText('Connects Greyhaven and Emberport');
  await panel.getByRole('button', { name: 'Confirm passage' }).click();
  await expect(panel.getByRole('status')).toHaveText('Investment confirmed.');
  await panel.getByRole('button', { name: 'View passage on map' }).click();
  await expect.poll(async () => (await passageColors(page, gate)).water).toBeGreaterThan(0);
  await page.reload();
  await expect(investment).toBeVisible();
  await investment.click();
  await expect(panel).toContainText('Passage opened');
  await expect(panel).toContainText('Greyhaven is building Harbor');
  await expect(panel).toContainText('Establish Route → Emberport → Coal under Bring home');
  await panel.getByRole('button', { name: 'Find Naval Trader' }).click();
  const unit = page.getByLabel('Selected unit details and actions (scroll for more)');
  await unit.getByRole('button', { name: 'Establish Route', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
  const destination = chooser.locator('[data-all-destinations] ~ [data-destination-city="coast-supplier"]');
  await expect(destination).toContainText('Emberport');
  await destination.click();
  await expect(chooser.locator('[data-route-summary]')).toContainText('Round trip: 17 rounds');
  await expect(chooser.getByLabel('Bring home')).toHaveValue('');
  await expect(chooser.getByLabel('Bring home').locator('option')).toHaveText(['Trade without buying cargo', 'Coal']);
  await expect(chooser.getByLabel('Maximum unit price')).toBeHidden();
  await chooser.getByLabel('Bring home').selectOption('resource:coal');
  await expect(chooser.locator('[data-route-summary]')).toContainText('Up to 20 gold per Coal');
  await expect(chooser.getByLabel('Maximum unit price')).toBeHidden();
  expect(await auditWithAxe(page, '#establish-route-panel')).toEqual([]);
  await chooser.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(unit).toContainText('Committed to route');
  let universityQueued = false;
  for (let turn = 101; turn <= 116; turn++) {
    const requiredChoice = page.locator('#required-choice-panel');
    if (await requiredChoice.isVisible()) {
      if (await requiredChoice.getByRole('heading', { name: 'Choose Research' }).isVisible()) {
        await requiredChoice.getByRole('button', { name: /turns$/ }).first().click();
        await expect(requiredChoice).toBeHidden();
      } else if (!universityQueued) {
        await requiredChoice.getByRole('button', { name: 'Back to map', exact: true }).click();
        await openHome();
        await city.getByRole('button', { name: /^University / }).click();
        await expect(city.getByText(/^Producing:/)).toContainText('University');
        await city.getByRole('button', { name: 'Close city panel' }).click();
        universityQueued = true;
      }
    }
    await advanceFreightTurn(page, turn);
    const eventReport = page.locator('#event-chain-conclusion-ceremony');
    if (await eventReport.isVisible()) {
      await eventReport.getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(eventReport).toBeHidden();
    }
  }

  // Choose the next project after the Harbor completes (if not already queued mid-loop).
  if (!universityQueued) {
    await openHome();
    await city.getByRole('button', { name: /^University / }).click();
    await expect(city.getByText(/^Producing:/)).toContainText('University');
    await city.getByRole('button', { name: 'Close city panel' }).click();
  }
  await advanceFreightTurn(page, 117);
  await investment.click();
  await expect(panel).toContainText('brought 5 coal from Emberport to Greyhaven');
  await expect(panel).toContainText('Coal ready for next fuel allocation');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await advanceFreightTurn(page, 118);
  await investment.click();
  await expect(panel).toContainText('Factory gained +2 production and +1 science');
  await expect(panel).toContainText(/production into University/);
  await reloadAfterTurnSaved(page);
  await investment.click();
  await expect(panel).toContainText(/production into University/);
});

test('a naval route without a coal order still has a detour and explains how to bring coal home', async ({ page }) => {
  await page.goto('/?scenario=freight-coast-08');
  const investment = page.getByRole('button', { name: 'Freight investment', exact: true });
  const panel = page.getByRole('dialog', { name: 'Freight investment' });
  await investment.click();
  await panel.getByRole('button', { name: 'Find Naval Trader' }).click();
  await page.getByRole('button', { name: 'Establish Route', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
  await chooser.locator('[data-all-destinations] ~ [data-destination-city="coast-supplier"]').click();
  await expect(chooser.locator('[data-route-summary]')).toContainText('Round trip: 18 rounds');
  await expect(chooser.getByLabel('Bring home')).toHaveValue('');
  await expect(chooser.getByLabel('Maximum unit price')).toBeHidden();
  await expect(chooser.locator('[data-route-summary]')).toContainText('0 gold');
  await chooser.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(chooser).toBeHidden();
  await investment.click();
  await expect(panel).toContainText('50 spendable gold');
  await expect(panel.getByRole('button', { name: 'Review passage' })).toBeEnabled();
  await expect(panel).toContainText('The Naval Trader has no coal order');
  await expect(panel).toContainText('Trade & Supply → Cancel and return');
  await expect(panel).not.toContainText('Awaiting the next coal delivery');
  await panel.getByRole('button', { name: 'Defer' }).click();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  const trade = page.getByRole('dialog', { name: 'Trade & Supply' });
  await expect(trade.getByRole('button', {
    name: 'Cancel and return the trade route Greyhaven → Emberport',
  })).toBeVisible();
});

test('Slate Narrows explains the disabled review while the trader returns from Redwater', async ({ page }) => {
  await page.goto('/?scenario=freight-coast-08');
  const investment = page.getByRole('button', { name: 'Freight investment', exact: true });
  const panel = page.getByRole('dialog', { name: 'Freight investment' });
  const defer = panel.getByRole('button', { name: 'Defer', exact: true });
  const review = panel.getByRole('button', { name: 'Review passage', exact: true });
  await investment.click();
  await expect(review).toBeEnabled();
  await panel.getByRole('button', { name: 'Find Naval Trader' }).click();
  await page.getByRole('button', { name: 'Establish Route', exact: true }).click();
  const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
  await chooser.getByRole('button', { name: /Redwater \(South Reach\)/ }).last().click();
  await chooser.getByRole('button', { name: 'Confirm', exact: true }).click();
  await investment.click();
  await expect(panel).toContainText('50 spendable gold');
  await expect(review).toBeDisabled();
  await expect(panel.getByText(/Naval Trader is on another route/)).toBeVisible();
  await defer.click();

  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  const trade = page.getByRole('dialog', { name: 'Trade & Supply' });
  await trade.getByRole('button', { name: 'Cancel and return the trade route Greyhaven → Redwater' }).click();
  await trade.getByRole('button', { name: 'Close Trade & Supply' }).click();
  await advanceFreightTurn(page, 101);
  await investment.click();
  await expect(panel).toContainText('53 spendable gold');
  await expect(review).toBeDisabled();
  await expect(panel.getByText(/Naval Trader has already acted/)).toBeVisible();
  await defer.click();
  await advanceFreightTurn(page, 102);
  await investment.click();
  await expect(review).toBeEnabled();
  await review.click();
  await panel.getByRole('button', { name: 'Confirm passage', exact: true }).click();
  await expect(panel).toContainText('Passage opened');
});

test.describe('Generated coast on touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('a 320px phone can move a Naval Trader and then assign its route', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 660 });
    await page.goto('/?scenario=freight-coast-01');
    const investment = page.getByRole('dialog', { name: 'Freight investment' });
    await page.getByRole('button', { name: 'Freight investment', exact: true }).tap();
    await investment.getByRole('button', { name: 'Review passage' }).tap();
    await investment.getByRole('button', { name: 'Confirm passage' }).tap();
    await investment.getByRole('button', { name: 'Find Naval Trader' }).tap();

    const selection = page.locator('#info-panel');
    const move = selection.getByRole('button', { name: 'Move', exact: true });
    const establish = selection.getByRole('button', { name: 'Establish Route', exact: true });
    await expect(selection).toContainText(/Naval Trader.*Moves: 3\/3/);
    await expect(move).toBeInViewport();
    await expect(establish).toBeInViewport();
    await expect(selection.getByRole('button', { name: 'Skip Turn', exact: true })).toBeHidden();
    await selection.getByRole('button', { name: 'Details', exact: true }).tap();
    await expect(selection.getByRole('button', { name: 'Skip Turn', exact: true })).toBeVisible();
    await move.tap();
    await expect(selection.getByRole('status')).toHaveText('Choose a blue or gold outlined tile.');
    await expect(selection.getByRole('button', { name: 'Details', exact: true })).toHaveAttribute('aria-expanded', 'false');

    const state = buildScenario(SCENARIOS['freight-coast-01']!);
    const trader = state.units['coast-trader']!;
    const destinations = buildSelectedUnitHighlights(state, trader.id).highlights
      .filter(({ coord, type }) => type === 'move' && mapDistance(state.map, trader.position, coord) === 1)
      .map(({ coord }) => coord);
    const visibleDestination = () => page.evaluate(coords => coords.find(coord =>
      window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(coord).some(point =>
        document.elementFromPoint(point.x, point.y)?.id === 'game-canvas',
      ),
    ), destinations);
    await expect.poll(visibleDestination).toBeDefined();
    const landing = (await visibleDestination())!;
    await clickVisibleHex(page, landing, 'tap');
    await expect(selection).toContainText(/Naval Trader.*Moves: 2\/3/);
    await expect(selection.getByText('Choose a blue or gold outlined tile.')).toBeHidden();

    const canvas = page.locator('#game-canvas');
    const selectedMapHeight = (await canvas.boundingBox())!.height;
    await selection.getByRole('button', { name: 'Close unit actions' }).tap();
    await expect(selection).toBeHidden();
    // The inspector's observer expands the canvas and recenters its viewport on the next frame.
    await expect.poll(async () => (await canvas.boundingBox())!.height).toBeGreaterThan(selectedMapHeight);
    await clickVisibleHex(page, landing, 'tap');
    await expect(selection).toContainText(/Naval Trader.*Moves: 2\/3/);
    await establish.tap();
    const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
    await chooser.locator('[data-all-destinations] ~ [data-destination-city="coast-supplier"]').tap();
    await chooser.getByRole('button', { name: 'Confirm', exact: true }).tap();
    await expect(selection).toContainText('Committed to route');
    await expect(move).toBeHidden();
  });

  test('the generated detour on a phone offers trade without a purchase', async ({ page }) => {
    page.setDefaultTimeout(12_000);
    await page.goto('/?scenario=freight-coast-08');
    const investment = page.getByRole('button', { name: 'Freight investment', exact: true });
    await expect(investment).toHaveText('⛵');
    await investment.tap();
    const panel = page.getByRole('dialog', { name: 'Freight investment' });
    await expect(panel.getByText('Saves 1 round per trip', { exact: true })).toBeVisible();
    await expect(panel).toContainText('17 rounds through the gate · 18 rounds around it');
    await expect(panel).toContainText('50 spendable gold');
    await panel.getByRole('button', { name: 'Find Naval Trader' }).tap();
    await page.getByRole('button', { name: 'Establish Route', exact: true }).tap();
    const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
    await chooser.locator('[data-all-destinations] ~ [data-destination-city="coast-supplier"]').tap();
    await expect(chooser.locator('[data-route-summary]')).toContainText('Round trip: 18 rounds');
    await expect(chooser.getByLabel('Bring home')).toHaveValue('');
    await chooser.getByLabel('Bring home').selectOption('resource:coal');
    const more = chooser.getByText('More options', { exact: true });
    await more.tap();
    await expect(chooser.getByLabel('Maximum unit price')).toHaveValue('20');
    await more.tap();
    await expect(chooser.getByLabel('Maximum unit price')).toBeHidden();
    await chooser.getByRole('button', { name: 'Confirm', exact: true }).tap();
    await investment.tap();
    await expect(panel).toContainText('50 spendable gold');
  });
});

async function expectSavedRouteChange(page: Page, action: 'paused' | 'resumed' | 'cancelled' | 'established'): Promise<void> {
  const open = page.getByRole('button', { name: 'Journal' });
  const log = page.getByRole('dialog', { name: 'Message log' });
  const close = log.getByRole('button', { name: 'Close message log' });
  // A prior notification may still occupy the toast. Reopen the log to read its latest entries.
  await expect.poll(async () => {
    await expect(open).toBeEnabled();
    await open.focus();
    await page.keyboard.press('Enter');
    await expect(log).toBeVisible();
    const text = await log.innerText();
    await close.click();
    return text;
  }).toMatch(new RegExp(`Trade route ${action}.*Progress saved`));
}

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`both straits frame the home ports and Expedition at ${viewport.width}px on entry and reload`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const ready = page.getByRole('button', { name: 'Freight investment', exact: true });
    const expectOpeningView = async () => {
      await expect(ready).toBeVisible();
      const game = page.getByRole('button', { name: 'Game', exact: true });
      const toolbarBackground = await game.evaluate(button => getComputedStyle(button).backgroundColor);
      await expect(ready).toHaveCSS('background-color', toolbarBackground);
      for (const [name, coord] of [
        ['Westport', { q: 0, r: 5 }],
        ['Northport', { q: 0, r: 2 }],
        ['Expedition', { q: 0, r: 7 }],
      ] as const) {
        const point = await page.evaluate(hex => window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(hex)[0], coord);
        expect(point, `${name} should have a visible map copy`).toBeDefined();
        expect(point?.x, `${name} x in viewport`).toBeGreaterThan(0);
        expect(point?.x, `${name} x in viewport`).toBeLessThan(viewport.width);
        expect(point?.y, `${name} y in viewport`).toBeGreaterThan(0);
        expect(point?.y, `${name} y in viewport`).toBeLessThan(viewport.height);
      }
    };

    for (const scenario of ['freight-strait-a', 'freight-strait-b']) {
      await page.goto(`/?scenario=${scenario}`);
      await expectOpeningView();
      await page.reload();
      await expectOpeningView();
      if (viewport.width === 1280) {
        await clickVisibleHex(page, { q: 0, r: 7 });
        await expect(page.getByLabel('Selected unit details and actions (scroll for more)')).toContainText('Expedition');
      }
    }
  });
}

test('the strait compare-and-confirm flow works with a keyboard and survives a reload', async ({ page }) => {
  test.setTimeout(60_000);
  await page.goto('/?scenario=freight-strait-a');
  const open = page.getByRole('button', { name: 'Freight investment', exact: true });
  await expect(open).toBeVisible({ timeout: 20_000 });
  const victory = page.getByRole('dialog', { name: 'Victory progress' });
  const freight = victory.getByRole('region', { name: 'Regional freight project' });
  const closeVictory = () => victory.getByRole('button', { name: 'Close', exact: true }).click();
  await openPrimaryPanel(page, 'Goals', '#victory-progress-panel');
  await expect(freight).toContainText('Passage closed');
  await expect(freight).toContainText('0 imported coal in reserve');
  await expect(freight).toContainText('No coal last round');
  await expect(victory).toContainText('last independent empire');
  await closeVictory();
  await expect(open).toBeEnabled();
  await open.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Freight investment' });
  const passage = panel.getByRole('region', { name: 'Passage', exact: true });
  const harbor = panel.getByRole('region', { name: 'Harbor', exact: true });
  await panel.getByRole('button', { name: 'View passage on map' }).click();
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await passageColors(page)).amber).toBeGreaterThan(0);
  expect((await passageColors(page)).course).toBe(0);
  await open.press('Enter');
  await expect(passage).toContainText('Westport Strait');
  await expect(passage).toContainText('45 gold');
  await expect(passage.getByText('Current', { exact: true })).toBeVisible();
  await expect(passage.getByText('8 rounds', { exact: true })).toBeVisible();
  await expect(passage.getByText('With passage', { exact: true })).toBeVisible();
  await expect(passage.getByText('4 rounds', { exact: true })).toBeVisible();
  await expect(harbor).toContainText('Northport');
  await expect(harbor).toContainText('45 gold');
  await expect(harbor).toContainText('+1 net gold');
  await expect(harbor).toContainText('+2 food');
  await expect(harbor).toContainText('Per round after completion');
  expect(await auditWithAxe(page, '#freight-investment-dialog')).toEqual([]);
  expect(await findPointerOnlyControls(page, '#freight-investment-dialog')).toEqual([]);
  await page.keyboard.press('Tab');
  expect(await focusIsWithin(page, '#freight-investment-dialog')).toBe(true);
  await expect(panel.getByRole('button', { name: 'Review passage' })).toBeEnabled();
  await panel.getByRole('button', { name: 'Review passage' }).focus();
  await page.keyboard.press('Enter');
  const confirm = panel.getByRole('button', { name: 'Confirm passage' });
  await expect(confirm).toBeVisible();
  await expect(harbor).toBeHidden();
  await expect(passage).toContainText('The coal trader can use the shortcut between Westport and Eastport.');
  await expect(passage).toContainText('Coal enters your reserves when the trader unloads at Westport.');
  await expect(passage).toContainText('The Factory can use it the following round.');
  await expect(passage).toContainText('35 gold in treasury · 30 reserved · 5 spendable');
  await expect(panel).toContainText('50 spendable gold');
  expect(await auditWithAxe(page, '#freight-investment-dialog')).toEqual([]);
  await panel.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(harbor).toBeVisible();
  await expect(confirm).toBeHidden();
  await expect(panel.getByRole('button', { name: 'Review passage' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(confirm).toBeVisible();
  await expect(confirm).toBeEnabled();
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(passage).toContainText('Passage opened');
  await expect(passage.getByText('Current', { exact: true })).toBeVisible();
  await expect(passage.getByText('4 rounds', { exact: true })).toBeVisible();
  await expect(passage.getByText('With passage', { exact: true })).toBeHidden();
  await expect(panel).toContainText('5 spendable gold');
  await expect(panel.getByRole('button', { name: 'Review Harbor' })).toBeDisabled();
  await expect(panel.getByRole('status')).toHaveText('Investment confirmed.');
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();
  await expect.poll(async () => (await passageColors(page)).water).toBeGreaterThan(0);
  await expect.poll(async () => (await passageColors(page)).course).toBeGreaterThan(0);
  await page.reload();
  await open.click();
  await expect(panel).toContainText('Passage opened');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await openPrimaryPanel(page, 'Goals', '#victory-progress-panel');
  await expect(freight).toContainText('Passage open');
  await closeVictory();

  const warning = page.getByRole('button', { name: 'End Turn Anyway', exact: true });
  for (let round = 11; round <= 15; round++) {
    const next = page.locator('#hud').getByText(new RegExp(`^Turn ${round} ·`));
    await requestEndTurn(page, warning.or(next));
    const outcome = await Promise.race([
      warning.waitFor({ state: 'visible', timeout: 10_000 }).then(() => 'warning'),
      next.waitFor({ state: 'visible', timeout: 10_000 }).then(() => 'next'),
    ]);
    if (outcome === 'warning') await warning.click();
    await expect(next).toBeVisible();
    if (round === 14 || round === 15) {
      await open.click();
      await expect(panel).toContainText(round === 14 ? '3 imported coal in reserve' : 'Fuel used last round');
      if (round === 14) await expect(panel).toContainText('Coal ready for next fuel allocation');
      await panel.getByRole('button', { name: 'Close', exact: true }).click();
      await openPrimaryPanel(page, 'Goals', '#victory-progress-panel');
      if (round === 14) {
        await expect(freight).toContainText('3 imported coal in reserve');
        await expect(freight).toContainText('Coal ready for next round');
        await expect(freight).toContainText('A freighter brought 3 coal from Eastport to Westport');
        await expect(freight).not.toContainText('Factory gained');
      } else {
        await expect(freight).toContainText('Fuel used last round');
        await expect(freight).toContainText('Westport’s Factory gained +2 production and +1 science');
      }
      await closeVictory();
    }
  }
  await open.click();
  await panel.getByRole('button', { name: 'Review Harbor' }).click();
  await panel.getByRole('button', { name: 'Confirm Harbor' }).click();
  await expect(panel.getByRole('status')).toHaveText('Investment confirmed.');
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  for (const turn of [16, 17, 18]) await advanceFreightTurn(page, turn);
  await reloadAfterTurnSaved(page);
  await expect(turnLabel(page, 18)).toBeVisible();
  await openPrimaryPanel(page, 'Goals', '#victory-progress-panel');
  await expect(freight).toContainText('Harbor completed');
  await expect(freight).toContainText('No coal last round');
  await expect(freight).toContainText('Westport’s Factory gained +2 production and +1 science');
  await expect(victory).toContainText('last independent empire');
});

test('ordinary campaign entry has no freight investment controls', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#save-panel')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freight investment', exact: true })).toHaveCount(0);
});

test('loaded freight stays paused or resumed after a same-turn reload', async ({ page }) => {
  await page.goto('/?scenario=freight-strait-a');
  await page.getByRole('button', { name: 'Freight investment', exact: true }).click();
  const investment = page.getByRole('dialog', { name: 'Freight investment' });
  await investment.getByRole('button', { name: 'Review passage' }).click();
  await investment.getByRole('button', { name: 'Confirm passage' }).click();
  await expect(investment).toContainText('Passage opened');
  const passage = investment.getByRole('region', { name: 'Passage', exact: true });
  await expect(passage).toContainText('Estimated coal round trip');
  await expect(passage.getByText('4 rounds', { exact: true })).toBeVisible();
  await investment.getByRole('button', { name: 'Close', exact: true }).click();

  const trade = page.getByRole('dialog', { name: 'Trade & Supply' });
  const selectTrader = trade.getByRole('button', { name: 'Select the trade unit on Westport → Eastport' });
  const route = selectTrader.locator('../..');
  const cargo = route.getByText(/Confirmed cargo: 3 Coal/);
  const closeTrade = trade.getByRole('button', { name: 'Close Trade & Supply' });

  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('outbound to supplier');
  await expect(route).not.toContainText('round trip 8 rounds');
  await closeTrade.click();
  for (const turn of [11, 12, 13]) await advanceFreightTurn(page, turn);

  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('homebound');
  await expect(cargo).toContainText('returning home in 1 round');
  await route.getByRole('button', { name: 'Pause the trade route Westport → Eastport' }).click();
  await expect(route).toContainText('earning 0 · paused');
  await expect(cargo).toContainText('Held on board until you resume');
  await expect(cargo).not.toContainText('returning home in');
  await expect(route).toContainText('Forecast: Paused');
  await closeTrade.click();
  await expectSavedRouteChange(page, 'paused');
  await page.reload();
  await expect(turnLabel(page, 13)).toBeVisible();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(cargo).toContainText('Held on board until you resume');
  await closeTrade.click();
  await advanceFreightTurn(page, 14);

  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(cargo).toContainText('Held on board until you resume');
  await route.getByRole('button', { name: 'Resume the trade route Westport → Eastport' }).click();
  await expect(route).toContainText('awaiting next move');
  await expect(cargo).toContainText('Awaiting next move');
  await expect(cargo).not.toContainText('Delayed');
  await closeTrade.click();
  await expectSavedRouteChange(page, 'resumed');
  await page.reload();
  await expect(turnLabel(page, 14)).toBeVisible();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(cargo).toContainText('Awaiting next move');
  await expect(route.getByRole('button', { name: 'Pause the trade route Westport → Eastport' })).toBeVisible();
  await closeTrade.click();
  await advanceFreightTurn(page, 15);

  await page.getByRole('button', { name: 'Freight investment', exact: true }).click();
  await expect(investment).toContainText('3 imported coal in reserve');
  await investment.getByRole('button', { name: 'Close', exact: true }).click();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('outbound to supplier');
  await expect(cargo).toHaveCount(0);
  await selectTrader.click();
  const unit = page.getByLabel('Selected unit details and actions (scroll for more)');
  await expect(unit).toContainText('Committed to route (outbound to supplier)');
  await expect(unit).not.toContainText('round trip');
});

test('City cancellation delivers paid cargo and allows the trader to start a new coal route', async ({ page }) => {
  // CI reached turn 20 of this 12-turn replay with two reloads in the 30-second default.
  test.setTimeout(60_000);
  await page.goto('/?scenario=freight-strait-b');
  const open = page.getByRole('button', { name: 'Freight investment', exact: true });
  const investment = page.getByRole('dialog', { name: 'Freight investment' });
  await open.click();
  const harbor = investment.getByRole('region', { name: 'Harbor', exact: true });
  await expect(harbor).toContainText('+1 net gold');
  await expect(harbor).toContainText('+2 food');
  await expect(harbor).toContainText('Per round after completion');
  await investment.getByRole('button', { name: 'Review Harbor' }).click();
  await investment.getByRole('button', { name: 'Confirm Harbor' }).click();
  await expect(investment.getByRole('status')).toHaveText('Investment confirmed.');
  await investment.getByRole('button', { name: 'Close', exact: true }).click();
  for (const turn of [11, 12, 13, 14]) await advanceFreightTurn(page, turn);

  const trade = page.getByRole('dialog', { name: 'Trade & Supply' });
  const route = trade.getByRole('button', { name: 'Select the trade unit on Westport → Eastport' }).locator('../..');
  const coal = trade.locator('[data-section="trade-supply-supplies"] [data-text^="res-name-"]')
    .filter({ hasText: /Coal$/ }).locator('../..');
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('Confirmed cargo: 5 Coal');
  await expect(route).toContainText('returning home in 1 round');
  await expect(coal).toContainText('5 incoming');
  await expect(coal).toContainText('No local extraction');
  await expect(coal).toContainText('Awaiting confirmed cargo');
  await trade.getByRole('button', { name: 'Close Trade & Supply' }).click();

  await clickVisibleHex(page, { q: 0, r: 5 });
  const city = page.locator('#city-panel');
  await expect(city).toContainText('Westport');
  await city.getByRole('button', { name: 'Cancel and return the trade route Westport → Eastport' }).click();
  await expect(city).toContainText('returning home in 1 round');
  await expect(city.locator('[data-route-procurement]')).toHaveCount(0);
  await city.getByRole('button', { name: 'Close city panel' }).click();
  await expectSavedRouteChange(page, 'cancelled');
  await page.reload();
  await expect(turnLabel(page, 14)).toBeVisible();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('cancelled');
  await expect(route).toContainText('returning home in 1 round');
  await expect(route.locator('[data-route-procurement]')).toHaveCount(0);
  await trade.getByRole('button', { name: 'Close Trade & Supply' }).click();

  await advanceFreightTurn(page, 15);
  await open.click();
  await expect(investment).toContainText('5 imported coal in reserve');
  await expect(investment).toContainText('Coal ready for next fuel allocation');
  await expect(investment).toContainText('A freighter brought 5 coal from Eastport to Westport');
  await investment.getByRole('button', { name: 'Close', exact: true }).click();

  await clickVisibleHex(page, { q: 1, r: 5 });
  const returningUnit = page.getByLabel('Selected unit details and actions (scroll for more)');
  await expect(returningUnit).toContainText('Naval Trader');
  await expect(returningUnit).toContainText('Moves: 0/3');
  await expect(returningUnit).toContainText('It can establish a route next turn.');
  await expect(returningUnit.getByRole('button', { name: 'Establish Route', exact: true })).toHaveCount(0);

  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toHaveCount(0);
  await trade.getByRole('button', { name: 'Close Trade & Supply' }).click();

  // The return has spent the trader's action. A new assignment is legal on the next turn.
  await advanceFreightTurn(page, 16);
  await open.click();
  await expect(investment).toContainText('Westport’s Factory gained +2 production and +1 science');
  await investment.getByRole('button', { name: 'Close', exact: true }).click();
  await clickVisibleHex(page, { q: 1, r: 5 });
  // Both traders can share this water tile. Choose the one released from its route.
  await page.getByRole('button', { name: /Naval Trader.*Ready/ }).click();
  const unit = page.getByLabel('Selected unit details and actions (scroll for more)');
  const establish = unit.getByRole('button', { name: 'Establish Route', exact: true });
  await expect(establish).toBeEnabled();
  await establish.press('Enter');
  const chooser = page.getByRole('dialog', { name: 'Trade Routes (Naval Trader)', exact: true });
  const destination = chooser.locator('[data-all-destinations] ~ [data-destination-city="strait-supplier"]');
  const confirm = chooser.getByRole('button', { name: 'Confirm', exact: true });
  await expect(destination).toContainText('Eastport');
  await expect(destination).not.toContainText('already acted');
  await expect(confirm).toBeDisabled();
  await expect(destination).toHaveJSProperty('tagName', 'BUTTON');
  await destination.press('Enter');
  await expect(confirm).toBeEnabled();
  await expect(destination).toHaveAttribute('aria-pressed', 'true');
  await expect(chooser.locator('[data-route-summary]')).toContainText('Round trip: 4 rounds');
  await chooser.getByLabel('Bring home').selectOption('resource:coal');
  await chooser.getByText('More options', { exact: true }).click();
  await chooser.getByLabel('Maximum unit price').fill('100');
  await chooser.getByLabel('Treasury floor').fill('30');
  await confirm.click();
  await expect(chooser).toBeHidden();
  await expect(unit).toContainText('Committed to route');
  await expectSavedRouteChange(page, 'established');
  await page.reload();
  await expect(turnLabel(page, 16)).toBeVisible();
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  await expect(route).toContainText('Coal target 10');
  await trade.getByRole('button', { name: 'Close Trade & Supply' }).click();

  for (const turn of [17, 18, 19, 20, 21]) await advanceFreightTurn(page, turn);
  await open.click();
  await expect(investment).toContainText(/[1-9]\d* imported coal in reserve/);
  await expect(investment).toContainText('Coal ready for next fuel allocation');
  await investment.getByRole('button', { name: 'Close', exact: true }).click();
  await advanceFreightTurn(page, 22);
  await open.click();
  await expect(investment).toContainText('Fuel used last round');
});

test('the two strait maps resume their own progress in the same browser', async ({ page }) => {
  const open = page.getByRole('button', { name: 'Freight investment', exact: true });
  const panel = page.getByRole('dialog', { name: 'Freight investment' });
  const choose = async (choice: 'passage' | 'Harbor') => {
    await panel.getByRole('button', { name: `Review ${choice}` }).click();
    await panel.getByRole('button', { name: `Confirm ${choice}` }).click();
    await expect(panel.getByRole('status')).toHaveText('Investment confirmed.');
    await panel.getByRole('button', { name: 'Close', exact: true }).click();
  };

  await page.goto('/?scenario=freight-strait-a');
  await open.click();
  await expect(panel.getByText('8 rounds', { exact: true })).toBeVisible();
  await expect(panel.getByText('4 rounds', { exact: true })).toBeVisible();
  await choose('passage');
  const next = page.locator('#hud').getByText(/^Turn 11 ·/);
  const warning = page.getByRole('button', { name: 'End Turn Anyway', exact: true });
  await requestEndTurn(page, warning.or(next));
  await expect(warning.or(next)).toBeVisible();
  if (await warning.isVisible()) await warning.click();
  await expect(next).toBeVisible();

  await page.goto('/?scenario=freight-strait-b');
  await open.click();
  await expect(panel.getByText('5 rounds', { exact: true })).toBeVisible();
  await expect(panel.getByText('4 rounds', { exact: true })).toBeVisible();
  await choose('Harbor');

  await page.goto('/?scenario=freight-strait-a');
  await open.click();
  await expect(next).toBeVisible();
  await expect(panel).toContainText('Passage opened');

  await page.goto('/?scenario=freight-strait-b');
  await open.click();
  await expect(panel).toContainText('Harbor completed');
  await expect(panel.getByText('5 rounds', { exact: true })).toBeVisible();
  await expect(panel.getByText('4 rounds', { exact: true })).toBeVisible();
});

test('the funded Expedition can establish its ivory outpost through the map', async ({ page }) => {
  await page.goto('/?scenario=freight-strait-b');
  await expect(page.getByRole('button', { name: 'Freight investment' })).toBeVisible();
  const warning = page.getByRole('button', { name: 'End Turn Anyway', exact: true });
  const advance = async (turn: number) => {
    const next = page.locator('#hud').getByText(new RegExp(`^Turn ${turn} ·`));
    await requestEndTurn(page, warning.or(next));
    await expect(warning.or(next)).toBeVisible();
    if (await warning.isVisible()) await warning.click();
    await expect(next).toBeVisible();
  };

  await advance(11);
  const navigation = page.getByRole('navigation', { name: 'Game navigation' });
  await navigation.getByRole('button', { name: 'Map', exact: true }).click();
  await navigation.getByRole('button', { name: /^Next Unit/ }).click();
  const unit = page.getByLabel('Selected unit details and actions (scroll for more)');
  await expect(unit).toContainText('Expedition');
  const establish = unit.getByRole('button', { name: 'Establish Outpost' });
  await expect(establish).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('Shift+ArrowDown');
  const cursor = page.locator('#keyboard-cursor-status');
  await expect(cursor).toContainText('your Expedition');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(cursor).toContainText('Forest at 0, 9');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+ArrowUp');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(cursor).toContainText('your Expedition');
  // The move spends the Expedition's movement and the game clears selection.
  await expect(unit).toBeHidden();
  // Selection is cleared on a 400 ms settle timer, but the two-hex slide lasts 440 ms and is retired
  // on the next frame, so an Enter in between is refused ("Unit is moving."). Retry only while the
  // panel is still closed, so a retry can never toggle an open selection.
  await expect(async () => {
    if (!(await unit.isVisible())) await page.keyboard.press('Enter');
    await expect(establish).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await establish.click();
  await expect(unit).toBeHidden();

  await advance(12);
  await advance(13);
  await openPrimaryPanel(page, 'Trade', '#marketplace-panel');
  const supplies = page.getByRole('dialog', { name: 'Trade & Supply' });
  const owned = supplies.getByText('✓ Owned', { exact: true });
  const ivory = owned.locator('..');
  await expect(ivory).toContainText('Ivory');
  await expect(ivory).toContainText('Local access');
});

test.describe('strait comparison on touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('can defer, reopen and authorize the Harbor on the closer detour', async ({ page }) => {
    await page.goto('/?scenario=freight-strait-b');
    const open = page.getByRole('button', { name: 'Freight investment', exact: true });
    await open.tap();
    const panel = page.getByRole('dialog', { name: 'Freight investment' });
    await expect(panel).toContainText('5 rounds');
    await expect(panel).toContainText('4 rounds');
    await panel.getByRole('button', { name: 'Defer' }).tap();
    await expect(panel).toBeHidden();
    await open.tap();
    await expect(panel).toContainText('50 spendable gold');
    await panel.getByRole('button', { name: 'Review Harbor' }).tap();
    const harbor = panel.getByRole('region', { name: 'Harbor', exact: true });
    await expect(panel.getByRole('region', { name: 'Passage', exact: true })).toBeHidden();
    await expect(harbor).toContainText('Completes the queued Harbor in Northport immediately.');
    await expect(harbor).toContainText('Food and net gold start accruing next round.');
    await expect(harbor).toContainText('35 gold in treasury · 30 reserved · 5 spendable');
    await expect(panel).toContainText('50 spendable gold');
    await panel.getByRole('button', { name: 'Confirm Harbor' }).tap();
    await expect(panel.getByRole('button', { name: 'Review passage' })).toBeDisabled();
    await expect(harbor).toBeHidden();
    await expect(panel).toContainText('Harbor completed in Northport');
    await expect(panel).toContainText('35 gold in treasury · 30 gold kept in reserve');
    const passage = panel.getByRole('region', { name: 'Passage', exact: true });
    await expect(passage).toContainText('Need 40 more spendable gold.');
    await panel.getByRole('button', { name: 'Close', exact: true }).tap();
    const { task: goals } = await revealPrimaryTask(page, 'Goals', 'tap');
    await goals.tap();
    const victory = page.getByRole('dialog', { name: 'Victory progress' });
    const freight = victory.getByRole('region', { name: 'Regional freight project' });
    await expect(freight.getByText('Harbor completed', { exact: true })).toBeInViewport();
    await expect(victory.getByRole('button', { name: 'Close', exact: true })).toBeInViewport();
    await victory.getByRole('button', { name: 'Close', exact: true }).tap();
    await expect(victory).toBeHidden();
  });
});

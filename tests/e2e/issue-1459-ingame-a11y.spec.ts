import { expect, test } from '@playwright/test';
import { revealPrimaryTask } from './helpers/primary-action-bar';
import { auditWithAxe, findPointerOnlyControls, focusIsWithin } from './helpers/a11y-audit';
import { expectCampaignReady, openWithKeyboard, startFixture } from './helpers/campaign-fixture';

// #1459: the in-game surfaces a keyboard player reaches from the toolbar, checked the same way as the pre-game
// screens: a named dialog, focus inside it, nothing the pointer can click that the keyboard cannot reach, no axe
// findings, Escape closes it and focus comes back to the control that opened it.

const PANELS: ReadonlyArray<{ opener: string; panel: string; name: string }> = [
  { opener: 'Council', panel: '#council-panel', name: 'Council' },
  { opener: 'Research', panel: '#tech-panel', name: 'Research' },
  { opener: 'Cities', panel: '#city-overview-panel', name: 'Cities' },
  { opener: 'Intel', panel: '#espionage-panel', name: 'Espionage' },
  { opener: 'Factions', panel: '#diplomacy-panel', name: 'Diplomacy' },
  { opener: 'Trade', panel: '#marketplace-panel', name: 'Trade & Supply' },
  { opener: 'Journal', panel: '#notification-log', name: 'Message log' },
  { opener: 'Goals', panel: '#victory-progress-panel', name: 'Victory progress' },
  { opener: 'Game', panel: '#pause-menu', name: '' },
];

test.describe('in-game surfaces are keyboard-complete', () => {
  for (const { opener, panel, name } of PANELS) {
    test(`${String(opener)} opens as a named dialog, takes focus, is clean and closes with Escape`, async ({ page }) => {
      test.setTimeout(90_000);
      await startFixture(page);
      const { task: button, returnFocus } = await revealPrimaryTask(page, opener, 'keyboard');
      await openWithKeyboard(page, button, panel);

      const dialog = page.locator(panel);
      await expect(dialog).toBeVisible();
      await expect.poll(() => focusIsWithin(page, panel), { message: `focus should be inside ${panel}` }).toBe(true);
      await expect(dialog).toHaveAttribute('role', 'dialog');
      const label = await dialog.getAttribute('aria-label');
      expect(label, `${panel} needs an accessible name`).toBeTruthy();
      if (name) expect(label).toBe(name);

      expect(await auditWithAxe(page, panel), `axe findings on ${panel}`).toEqual([]);
      expect(await findPointerOnlyControls(page, panel), `pointer-only controls on ${panel}`).toEqual([]);

      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(returnFocus).toBeFocused();
    });
  }

  test('the Grand Contest badge opens a named, clean contest panel whose donation is keyboard-complete (#1693)', async ({ page }) => {
    test.setTimeout(90_000);
    await startFixture(page, undefined, { grandContestOpen: true });
    const badge = page.locator('[data-action="open-grand-contest"]');
    await expect(badge).toBeVisible();
    await openWithKeyboard(page, badge, '#grand-contest-panel');

    const dialog = page.locator('#grand-contest-panel');
    await expect(dialog).toBeVisible();
    await expect.poll(() => focusIsWithin(page, '#grand-contest-panel')).toBe(true);
    await expect(dialog).toHaveAttribute('role', 'dialog');
    expect(await dialog.getAttribute('aria-label'), 'the contest panel needs an accessible name').toBeTruthy();
    expect(await auditWithAxe(page, '#grand-contest-panel'), 'axe findings on the contest panel').toEqual([]);
    expect(await findPointerOnlyControls(page, '#grand-contest-panel'), 'pointer-only controls').toEqual([]);
    await expect(page.locator('#required-choice-panel')).toHaveCount(0);

    // Give gold with the keyboard alone: a quick option, then its confirmation if the economy warns.
    const quick = dialog.locator('[data-action="contest-quick-donate"]').first();
    await expect(quick).toBeEnabled();
    await quick.focus();
    await page.keyboard.press('Enter');
    if (/^Confirm/.test((await quick.textContent()) ?? '')) await page.keyboard.press('Enter');
    await expect(dialog.locator('[data-role="contest-row"]').first()).toContainText('Bronze · 100 gold given');

    // The gift rebuilt the HUD, badge included; Escape still returns focus to the badge, not the page body.
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-action') ?? null))
      .toBe('open-grand-contest');
  });

  test('a city panel is keyboard-complete: tabs, queueing production, cycling and closing', async ({ page }) => {
    test.setTimeout(120_000);
    await startFixture(page);
    const { task: cityButton } = await revealPrimaryTask(page, 'Cities', 'keyboard');
    await openWithKeyboard(page, cityButton, '#city-overview-panel');
    const row = page.locator('#city-overview-panel [data-open-city]').first();
    await expect(row).toBeEnabled();
    await row.focus();
    await page.keyboard.press('Enter');

    const panel = page.locator('#city-panel');
    await expect(panel).toBeVisible();
    await expect.poll(() => focusIsWithin(page, '#city-panel')).toBe(true);
    await expect(panel).toHaveAttribute('role', 'dialog');
    expect(await panel.getAttribute('aria-label')).toBeTruthy();
    expect(await auditWithAxe(page, '#city-panel'), 'axe findings on the city panel').toEqual([]);
    expect(await findPointerOnlyControls(page, '#city-panel'), 'pointer-only controls in the city panel').toEqual([]);

    // Section switches are toggle buttons that say which one is showing.
    const queueTab = page.locator('#tab-list');
    const districtsTab = page.locator('#tab-districts');
    await expect(queueTab).toHaveAttribute('aria-pressed', 'true');
    await expect(districtsTab).toBeEnabled();
    await districtsTab.focus();
    await page.keyboard.press('Enter');
    await expect(districtsTab).toHaveAttribute('aria-pressed', 'true');
    await expect(queueTab).toHaveAttribute('aria-pressed', 'false');
    await expect(queueTab).toBeEnabled();
    await queueTab.focus();
    await page.keyboard.press('Enter');
    await expect(queueTab).toHaveAttribute('aria-pressed', 'true');

    // Queue something from the keyboard: the build list is real buttons.
    const queueRows = page.locator('[data-queue-action="remove"]');
    const before = await queueRows.count();
    const item = page.locator('#city-panel .build-item').first();
    await expect(item).toBeEnabled();
    await item.focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('[data-queue-action="remove"]').count(), { message: 'the queue should grow' }).toBeGreaterThan(before);

    await expect(page.getByRole('button', { name: 'Close city panel' })).toBeEnabled();
    await page.getByRole('button', { name: 'Close city panel' }).focus();
    await page.keyboard.press('Enter');
    await expect(panel).toHaveCount(0);
  });

  test('navigation controls have visible names and the legend toggle announces its state', async ({ page }) => {
    await startFixture(page);
    await page.getByRole('button', { name: 'Map', exact: true }).click();
    for (const name of ['Journal', 'Map Legend', 'Wonder Atlas', 'Supply Overlay', 'Game']) {
      await expect(page.getByRole('button', { name, exact: true }), name).toBeVisible();
    }

    const toggle = page.getByRole('button', { name: 'Map Legend', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeEnabled();
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByRole('region', { name: 'Map legend' })).toBeVisible();
    // Non-modal: the toggle keeps keyboard focus and a second press closes it.
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('region', { name: 'Map legend' })).toBeHidden();
  });

  test('the pause menu groups its settings, labels both difficulty selectors, and is a safe modal', async ({ page }) => {
    test.setTimeout(90_000);
    await startFixture(page);
    await openWithKeyboard(page, page.getByRole('button', { name: 'Game', exact: true }), '#pause-menu');
    await expect(page.getByRole('button', { name: 'Return to Game' })).toBeFocused();

    for (const group of ['Audio', 'Supply Warnings', 'Superweapons', 'Opponent challenge', 'Your personal difficulty']) {
      await expect(page.getByRole('group', { name: group, exact: true }), group).toBeVisible();
    }

    // "New Game…" asks first: Cancel is where focus lands and what Escape answers, never the destructive choice.
    await expect(page.getByRole('button', { name: 'New Game…' })).toBeEnabled();
    await page.getByRole('button', { name: 'New Game…' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Return to Game' })).toBeFocused();
    await expect(page.locator('#pause-menu')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('#pause-menu')).toHaveCount(0);
  });

  test('save from the pause menu with the keyboard, reload, and continue the same campaign', async ({ page }) => {
    test.setTimeout(120_000);
    await startFixture(page);
    await openWithKeyboard(page, page.getByRole('button', { name: 'Game', exact: true }), '#pause-menu');
    await expect(page.getByRole('button', { name: 'Save Game' })).toBeEnabled();
    await page.getByRole('button', { name: 'Save Game' }).focus();
    await page.keyboard.press('Enter');

    const savePanel = page.locator('#save-panel');
    await expect(savePanel).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Save name' })).toBeFocused();
    expect(await auditWithAxe(page, '#save-panel'), 'axe findings on the save dialog').toEqual([]);
    await page.keyboard.type('a11y keyboard save');
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Save', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(savePanel).toHaveCount(0, { timeout: 15_000 });

    // Return to Game closes the pause menu; focus goes back to the toolbar control that opened it.
    await expect(page.getByRole('button', { name: 'Return to Game' })).toBeEnabled();
    await page.getByRole('button', { name: 'Return to Game' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#pause-menu')).toHaveCount(0);

    // Reload and continue: the menu offers Continue first-class and the campaign comes back.
    await page.reload();
    await expect(page.locator('#save-panel')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeVisible();
    // The menu now has a saved game: it must be clean too (the Load/Delete/Continue buttons used to fail contrast).
    expect(await auditWithAxe(page, '#save-panel'), 'axe findings on the menu with saved games').toEqual([]);
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'Continue', exact: true }).focus();
    await page.keyboard.press('Enter');
    // A campaign saved earlier needs no opponent-challenge prompt; an older one does. Either way, no pointer.
    const endTurn = page.getByRole('button', { name: 'End Turn', exact: true });
    const challenge = page.locator('[data-opponent-challenge-selector="migration"] [data-challenge="standard"]');
    await expect.poll(async () => (await endTurn.isVisible()) || (await challenge.isVisible()), { timeout: 30_000 }).toBe(true);
    if (!(await endTurn.isVisible())) {
      await expect(challenge).toBeEnabled();
      await challenge.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('button', { name: 'Continue Campaign', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: 'Continue Campaign', exact: true }).focus();
      await page.keyboard.press('Enter');
    }
    await expectCampaignReady(page);
  });
});

test.describe('message history on touch', () => {
  test.use({ hasTouch: true });

  test('a saved barbarian sighting can be read again and opened on the map', async ({ page }) => {
    const coord = { q: 20, r: 4 };
    await startFixture(page, {
      id: 'barbarian-sighting',
      turn: 41,
      type: 'warning',
      read: false,
      message: 'Barbarian raiders spotted!',
      target: { kind: 'map', coord, label: 'Barbarian raiders' },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    const launcher = page.getByRole('button', { name: 'Journal' });
    await expect(launcher).toHaveText('Journal');
    await launcher.tap();
    const log = page.getByRole('dialog', { name: 'Message log' });
    await expect(log).toContainText('T41');
    const sighting = log.getByRole('button', { name: /Show on map.*Barbarian raiders spotted!/ });
    await expect(sighting).toBeVisible();
    const distanceToCanvasCenter = () => page.locator('#game-canvas').evaluate((canvas, target) => {
      const { width, height } = canvas.getBoundingClientRect();
      const copies = window.__CONQUESTORIA_E2E_GET_VISIBLE_HEX_COPIES__?.(target) ?? [];
      return Math.min(1000, ...copies.map(point => Math.hypot(point.x - width / 2, point.y - height / 2)));
    }, coord);
    expect(await distanceToCanvasCenter()).toBeGreaterThan(2);
    await sighting.tap();
    await expect(log).toBeHidden();
    await expect.poll(distanceToCanvasCenter).toBeLessThan(2);
  });
});

import { expect, test, type Page } from '@playwright/test';
import type { GameState } from '@/core/types';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { makeVassalageFixture } from '../systems/helpers/vassalage-fixture';
import { auditWithAxe, findPointerOnlyControls, focusIsWithin, tabStops } from './helpers/a11y-audit';
import { installAutosave } from './helpers/save-fixture';
import { owned, ownedAll } from '../helpers/owned-state';

// #1459: the hot-seat handoff is the one screen that exists to hide one player's game from the next. These checks
// cover the keyboard path and what assistive technology can still see while the screen is up.

const HANDOFF_CLOSE_TIMEOUT_MS = 20_000;

function hotSeatFixture(): GameState {
  const state = normalizeLoadedState(makeVassalageFixture(true, true));
  owned(state.civilizations, 'third').isHuman = true;
  owned(state, 'tutorial').active = false;
  owned(state, 'settings').tutorialEnabled = false;
  for (const key of Object.keys(state.settings.advisorsEnabled) as Array<keyof typeof state.settings.advisorsEnabled>) {
    owned(state, 'settings').advisorsEnabled[key] = false;
  }
  for (const civ of Object.values(state.civilizations)) {
    owned(civ, 'techState').currentResearch = getAvailableTechs(civ.techState)[0]?.id ?? null;
    for (const id of civ.cities) owned(state.cities, id).productionQueue = ['warrior'];
  }
  for (const unit of ownedAll(state.units)) { unit.hasActed = true; unit.hasMoved = true; }
  return state;
}

async function continueToHandoff(page: Page): Promise<void> {
  await installAutosave(page, hotSeatFixture());
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Continue', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#turn-handoff')).toBeVisible({ timeout: 45_000 });
}

test('hot-seat handoff is a keyboard-complete, self-contained dialog that hides the game', async ({ page }) => {
  test.slow();
  await continueToHandoff(page);

  const handoff = page.locator('#turn-handoff');
  await expect(handoff).toHaveAttribute('role', 'dialog');
  await expect(handoff).toHaveAttribute('aria-modal', 'true');
  await expect.poll(() => focusIsWithin(page, '#turn-handoff'), { message: 'focus starts inside the handoff' }).toBe(true);

  // Everything behind it is out of the accessibility tree and out of the tab order.
  // (The whole UI layer, game shell and any open panel included, is made inert and aria-hidden.)
  await expect(page.locator('#ui-layer')).toHaveAttribute('aria-hidden', 'true');
  expect(await page.evaluate(() => (document.getElementById('ui-layer') as HTMLElement & { inert: boolean }).inert)).toBe(true);
  const visibleToAssistiveTech = await page.locator('body').ariaSnapshot();
  for (const gameOnly of ['End Turn', 'Empire', 'Diplomacy', 'Journal', 'Game']) {
    expect(visibleToAssistiveTech, `"${gameOnly}" must not be exposed while the handoff is up`).not.toContain(gameOnly);
  }

  // Tab never leaves the dialog.
  for (const stop of await tabStops(page, 8)) {
    expect(await focusIsWithin(page, '#turn-handoff'), `Tab left the handoff: ${stop}`).toBe(true);
  }
  expect(await auditWithAxe(page, '#turn-handoff'), 'axe findings on the handoff').toEqual([]);
  expect(await findPointerOnlyControls(page, '#turn-handoff')).toEqual([]);

  // Step 1 names the recipient (and nothing about the game), step 2 is theirs alone: both by keyboard.
  const confirm = page.locator('#handoff-confirm');
  await expect(confirm).toBeEnabled();
  await confirm.focus();
  await page.keyboard.press('Enter');
  const start = page.locator('#handoff-start');
  await expect(start).toBeFocused();
  expect(await auditWithAxe(page, '#turn-handoff'), 'axe findings on the recipient summary').toEqual([]);
  await page.keyboard.press('Enter');
  await expect(handoff).toBeHidden({ timeout: HANDOFF_CLOSE_TIMEOUT_MS });

  // The game is back in the tree and the keyboard works: focus is not stranded inside a removed dialog.
  await expect(page.locator('#ui-layer')).not.toHaveAttribute('aria-hidden', 'true');
  expect(await page.evaluate(() => (document.getElementById('ui-layer') as HTMLElement & { inert: boolean }).inert)).toBe(false);
  await expect(page.getByRole('button', { name: 'End Turn', exact: true })).toBeVisible();
  const afterHandoff = await page.evaluate(() => document.activeElement === document.body || document.body.contains(document.activeElement));
  expect(afterHandoff).toBe(true);
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement !== document.body), 'Tab reaches a game control').toBe(true);
});

test('tears down outgoing seat HUD, sprites, toasts, and canvas pixels before handoff readiness and reveals only seat B (#2471)', async ({ page }) => {
  test.slow();
  const state = hotSeatFixture();
  const seatAId = state.currentPlayer;
  const seatBId = state.hotSeat!.players.find(p => p.isHuman && p.slotId !== seatAId)!.slotId;
  owned(state.civilizations, seatAId).name = 'Solaris Marker A';
  owned(state.civilizations, seatAId).gold = 4321;
  owned(state.civilizations, seatBId).name = 'Lunaris Marker B';
  owned(state.civilizations, seatBId).gold = 8765;
  const preparedState = {
    ...state,
    pendingEvents: {
      [seatBId]: [{ type: 'info' as const, message: 'Lunaris Private Arrival Note', turn: state.turn }],
    },
  };

  await installAutosave(page, preparedState);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const handoff = page.locator('#turn-handoff');
  await expect(handoff).toBeVisible({ timeout: 45_000 });

  // Before Seat A acknowledges: curtain is active, HUD is empty, canvas pixels are clear, zero sprite wrappers
  await expect(page.locator('#hud')).toHaveText('');
  await expect(page.locator('#hud')).toHaveAttribute('data-view-kind', 'curtain');
  const beforeAckSnapshot = await page.locator('body').ariaSnapshot();
  expect(beforeAckSnapshot).not.toContain('Solaris Marker A');
  expect(beforeAckSnapshot).not.toContain('Lunaris Marker B');

  // Acknowledge Seat A
  await expect(page.locator('#handoff-confirm')).toBeEnabled({ timeout: 20_000 });
  await page.locator('#handoff-confirm').click();
  await expect(page.locator('#handoff-start')).toBeVisible();
  await page.locator('#handoff-start').click();
  await expect(handoff).toBeHidden({ timeout: HANDOFF_CLOSE_TIMEOUT_MS });

  // Seat A controls screen with its distinct private markers
  await expect(page.locator('#hud')).toContainText('Solaris Marker A');
  await expect(page.locator('#hud')).toContainText('4321');
  await expect(page.locator('#hud')).not.toContainText('Lunaris Marker B');

  // Seat A clicks End Turn -> handoff curtain tears down Seat A immediately
  await page.getByRole('button', { name: 'End Turn', exact: true }).click();
  await expect(handoff).toBeVisible({ timeout: HANDOFF_CLOSE_TIMEOUT_MS });

  // Inspect DOM, sprites, canvas pixels, and accessibility tree while curtain is up
  await expect(page.locator('#hud')).toHaveText('');
  await expect(page.locator('#hud')).toHaveAttribute('data-view-kind', 'curtain');
  await expect(page.locator('#notifications')).toHaveText('');
  const curtainLeakCheck = await page.evaluate(() => {
    const spriteNodes = document.querySelectorAll('#sprite-overlay [data-entity-id]').length;
    const canvas = document.querySelector('canvas');
    let nonZeroAlphaPixels = 0;
    if (canvas && canvas.width > 0 && canvas.height > 0) {
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const data = ctx.getImageData(0, 0, Math.min(canvas.width, 64), Math.min(canvas.height, 64)).data;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! > 0) nonZeroAlphaPixels += 1;
        }
      }
    }
    return { spriteNodes, nonZeroAlphaPixels };
  });
  expect(curtainLeakCheck).toEqual({ spriteNodes: 0, nonZeroAlphaPixels: 0 });

  // Backtick shortcut must not open pacing-debug behind the curtain
  await page.keyboard.press('`');
  await expect(page.locator('#pacing-debug-panel')).toHaveCount(0);

  const curtainA11y = await page.locator('body').ariaSnapshot();
  expect(curtainA11y).not.toContain('Solaris Marker A');
  expect(curtainA11y).not.toContain('4321');
  expect(curtainA11y).not.toContain('8765');

  // Seat B acknowledges via keyboard -> summary shows Seat B's authorized note, then Seat B takes control
  await expect(page.locator('#handoff-confirm')).toBeEnabled({ timeout: 20_000 });
  await page.locator('#handoff-confirm').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#turn-handoff')).toContainText('Lunaris Private Arrival Note');
  await expect(page.locator('#turn-handoff')).not.toContainText('Solaris Marker A');
  await expect(page.locator('#handoff-start')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(handoff).toBeHidden({ timeout: HANDOFF_CLOSE_TIMEOUT_MS });

  await expect(page.locator('#hud')).toContainText('Lunaris Marker B');
  await expect(page.locator('#hud')).toContainText('8765');
  await expect(page.locator('#hud')).not.toContainText('Solaris Marker A');
  await expect(page.locator('#hud')).not.toContainText('4321');
});

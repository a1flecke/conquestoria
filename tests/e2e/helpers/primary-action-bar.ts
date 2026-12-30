import { expect, type Locator, type Page } from '@playwright/test';

const TASK_DESTINATIONS: Readonly<Record<string, string>> = {
  Cities: 'Empire',
  Research: 'Empire',
  Council: 'Empire',
  Trade: 'Empire',
  Goals: 'Empire',
  Factions: 'Diplomacy',
  Intel: 'Diplomacy',
};

export async function revealPrimaryTask(
  page: Page,
  taskName: string,
  input: 'click' | 'keyboard' | 'tap' = 'click',
): Promise<{ task: Locator; returnFocus: Locator }> {
  const navigation = page.getByRole('navigation', { name: 'Game navigation' });
  const task = navigation.getByRole('button', { name: taskName, exact: true });
  const destination = TASK_DESTINATIONS[taskName];
  if (!destination) return { task, returnFocus: task };

  const trigger = navigation.getByRole('button', { name: destination, exact: true });
  if (await trigger.getAttribute('aria-expanded') !== 'true') {
    if (input === 'keyboard') {
      await trigger.focus();
      await trigger.press('Enter');
    } else {
      await trigger[input]();
    }
  }
  await expect(task).toBeVisible();
  return { task, returnFocus: trigger };
}

/** Opens a primary-action panel and proves the panel, not the click task, completed. */
export async function openPrimaryPanel(
  page: Page,
  buttonName: string,
  panelSelector: string,
  timeout = 15_000,
): Promise<Locator> {
  const panel = page.locator(panelSelector);

  await expect(async () => {
    if (!await panel.isVisible()) {
      const { task } = await revealPrimaryTask(page, buttonName);
      await task.click({ timeout: 2_000 });
    }
    await expect(panel).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout });

  return panel;
}

const busyEndTurn = (page: Page): Locator => page.locator('button[aria-label="End Turn"][aria-busy="true"]');

/**
 * Requests one end turn and returns once its outcome is on screen. A resolved
 * Playwright click is not evidence that the game's callback ran.
 */
export async function requestEndTurn(
  page: Page,
  visibleOutcome: Locator,
  timeout = 30_000,
): Promise<void> {
  const button = page.getByRole('button', { name: 'End Turn', exact: true });
  const busyButton = busyEndTurn(page);
  const outcome = visibleOutcome.first();

  // The new turn is on screen before the previous End Turn has finished saving. A request made in that gap joins the
  // turn that is finishing and starts nothing, so a busy button proves nothing: wait for it, and ask again if the
  // outcome did not come. The outcome always shows before the button is free, so this never ends a second turn.
  await expect(async () => {
    if (await outcome.isVisible()) return;
    await expect(busyButton).toBeHidden({ timeout: 1_000 });
    if (await outcome.isVisible()) return;
    await button.click({ timeout: 2_000 });
    await expect(outcome).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout });
}

/**
 * Reloads once the turn on screen is the turn that is saved. The new turn shows while End Turn is still saving it, so
 * a reload in that gap resumes the turn before.
 */
export async function reloadAfterTurnSaved(page: Page): Promise<void> {
  await expect(busyEndTurn(page)).toHaveCount(0, { timeout: 30_000 });
  await page.reload();
}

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

/**
 * Requests one end turn and proves the live UI acknowledged it. A resolved
 * Playwright click is not evidence that the game's callback ran.
 */
export async function requestEndTurn(
  page: Page,
  visibleOutcome: Locator,
  timeout = 30_000,
): Promise<void> {
  const button = page.getByRole('button', { name: 'End Turn', exact: true });
  const busyButton = page.locator('button[aria-label="End Turn"][aria-busy="true"]');
  const accepted = visibleOutcome.or(busyButton).first();

  await expect(async () => {
    if (await accepted.isVisible()) return;
    await button.click({ timeout: 2_000 });
    await expect(accepted).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout });
}

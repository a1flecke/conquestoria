import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NotificationEntry } from '@/core/notification-log';
import { expect, type Locator, type Page } from '@playwright/test';
import { GRAND_CONTEST_RULES } from '@/domain/cities/grand-contests.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';

// Shared by the #1459 in-game keyboard specs: start the crowded-map fixture campaign with no pointer, and open a
// panel from its launcher without ever toggling it closed.

/** #1693: every technology up to the contest era floor, so the fixture seat qualifies for the Grand Exhibition. */
const CONTEST_ERA_TECH_IDS = TECH_TREE.filter(tech => tech.era <= GRAND_CONTEST_RULES.minEra).map(tech => tech.id);
/** A next research the seat can still pursue, so finishing its old research leaves no required research choice. */
const CONTEST_NEXT_RESEARCH = TECH_TREE.find(tech => tech.era > GRAND_CONTEST_RULES.minEra
  && tech.prerequisites.every(id => CONTEST_ERA_TECH_IDS.includes(id)))!.id;

const FIXTURE_TEXT = readFileSync(
  join(__dirname, '..', '..', 'fixtures', 'issue-365-crowded-map-save.json'),
  'utf8',
);

export async function startFixture(
  page: Page,
  notice?: NotificationEntry,
  options: { idlePlanning?: boolean; grandContestOpen?: boolean } = {},
): Promise<void> {
  await page.addInitScript(({ fixtureText, notice, idlePlanning, grandContestOpen, contestTechIds, contestResearch }) => {
    if (localStorage.getItem('conquestoria-autosave')) return;
    const fixture = JSON.parse(fixtureText);
    const civ = fixture.civilizations[fixture.currentPlayer];
    // The modal owns the keyboard, so most fixture replays start with decisions made.
    civ.techState.currentResearch = idlePlanning ? null : 'natural-philosophy';
    for (const cityId of civ.cities) fixture.cities[cityId].productionQueue = idlePlanning ? [] : ['warrior'];
    if (notice) fixture.notificationLog = { [fixture.currentPlayer]: [notice] };
    if (grandContestOpen) {
      // #1693: an open Grand Exhibition the seat has already entered, with gold to give, so the HUD badge and the
      // contest panel's donation controls are on screen without playing to the late game.
      const seat = fixture.currentPlayer;
      civ.techState.completed = [...new Set([...civ.techState.completed, ...contestTechIds])];
      civ.techState.currentResearch = contestResearch;
      civ.gold = Math.max(civ.gold ?? 0, 1000);
      fixture.grandContests = {
        active: {
          'grand-exhibition#1': {
            id: 'grand-exhibition#1', contestId: 'grand-exhibition', edition: 1,
            openedTurn: fixture.turn, closesAfterTurn: fixture.turn + 9,
            entrants: { [seat]: { civId: seat, wealth: 1000, donated: 0, joinedTurn: fixture.turn, lastDonationTurn: null } },
            published: { [seat]: { share: 0, medal: null } },
          },
        },
        history: {}, awards: [], nextOpenAfterTurn: fixture.turn + 12,
      };
    }
    localStorage.setItem('conquestoria-autosave', JSON.stringify(fixture));
  }, {
    fixtureText: FIXTURE_TEXT, notice, idlePlanning: options.idlePlanning ?? false,
    grandContestOpen: options.grandContestOpen ?? false, contestTechIds: CONTEST_ERA_TECH_IDS,
    contestResearch: CONTEST_NEXT_RESEARCH,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Continue', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-opponent-challenge-selector="migration"] [data-challenge="standard"]')).toBeEnabled();
  await page.locator('[data-opponent-challenge-selector="migration"] [data-challenge="standard"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Continue Campaign', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Continue Campaign', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expectCampaignReady(page);
}

/**
 * The toolbar is in the DOM behind the menu from the first paint, so "End Turn is visible" proves nothing about the
 * campaign having loaded; a key pressed too early lands before the toolbar is wired. Wait for the menu and the
 * opponent-challenge prompt to be gone and for the HUD to be showing a turn.
 */
export async function expectCampaignReady(page: Page): Promise<void> {
  await expect(page.locator('#save-panel')).toHaveCount(0, { timeout: 45_000 });
  await expect(page.locator('#legacy-opponent-challenge-prompt')).toHaveCount(0);
  await expect(page.locator('#hud')).toContainText(/Turn \d+/);
  await expect(page.getByRole('button', { name: 'End Turn', exact: true })).toBeVisible();
}

/**
 * Open a panel from its launcher with the keyboard. The launcher toggles, so a retry is only allowed while the panel
 * is still absent after a generous wait (a press that landed before the toolbar was wired), never as a blind repeat.
 */
export async function openWithKeyboard(page: Page, opener: Locator, panelSelector: string): Promise<void> {
  const panel = page.locator(panelSelector);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await panel.count() > 0) return;
    await expect(opener).toBeEnabled();
    await opener.focus();
    await page.keyboard.press('Enter');
    try {
      await panel.waitFor({ state: 'attached', timeout: 2_500 });
      return;
    } catch { /* not opened yet: nothing toggled, so pressing again is safe */ }
  }
  await expect(panel).toBeVisible();
}


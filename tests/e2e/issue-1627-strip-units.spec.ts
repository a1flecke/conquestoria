import { expect, test, type Page } from '@playwright/test';

// #1627: Spearman and Archer play their painted strips. Real campaign (the dev-only strip-units-showcase scenario), real
// DOM overlay: a strip unit renders as a `.cq-png` root carrying its type, the damaged archer starts on its tier-2 column
// of the standing row, the sheets answer 200, and the wrapper lets the wide cell overflow its hex.

async function openScenario(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?scenario=strip-units-showcase');
  await expect(page.locator('#hud')).toContainText(/Turn \d+/, { timeout: 60_000 });
  const choice = page.getByRole('dialog', { name: 'Choose Your Next Step' });
  // The prompt asks for a research and a production choice in turn; answer whichever is offered until it closes.
  for (let answered = 0; answered < 3 && (await choice.isVisible().catch(() => false)); answered++) {
    const option = choice.getByRole('button', { name: /turns$/ }).first();
    if (await option.isVisible().catch(() => false)) await option.click();
    await page.waitForTimeout(400);
  }
  await expect(choice).toBeHidden();
}

test.describe('strip units render with their tier and placement', () => {
  test('both roots are PNG units, the archer stands on its tier-2 column, and the sheets load', async ({ page }) => {
    test.setTimeout(120_000);
    await openScenario(page);

    const spearman = page.locator('.cq-png[data-unit-type="spearman"]').first();
    const archer = page.locator('.cq-png[data-unit-type="archer"]').first();
    await expect(spearman).toBeAttached();
    await expect(archer).toBeAttached();

    // Strip sheets are 8 columns wide; a standing pose per tier lives on row 0, so tier 2 is column 2 of 8.
    const from = async (root: typeof archer): Promise<string> =>
      root.evaluate(el => (el as HTMLElement).style.getPropertyValue('--from'));
    expect(await from(spearman)).toBe('0%');
    expect(await from(archer)).not.toBe('0%');
    expect(await archer.evaluate(el => (el as HTMLElement).style.getPropertyValue('--cols'))).toBe('8');

    // The units switched in task 9 are strips too (8-column sheets), the Horseman included now that it has its chestnut set.
    for (const unit of ['tank', 'ironclad', 'biplane', 'horseman', 'cavalry', 'rifleman', 'machine_gunner', 'pre_dreadnought', 'submarine', 'observation_balloon', 'cannon', 'artillery', 'grenadier', 'marine', 'infantry', 'paratrooper', 'mechanized_infantry', 'swordsman', 'warrior', 'axeman', 'pikeman', 'musketeer', 'crossbowman', 'scout', 'knight', 'cuirassier', 'war_elephant', 'worker', 'settler', 'missionary', 'propagandist', 'great_general', 'catapult', 'trebuchet', 'ballista', 'armored_car', 'anti_tank_gun', 'mobile_aa', 'main_battle_tank', 'rocket_artillery', 'chariot', 'merchant_wagon', 'caravan', 'exosuit_infantry', 'shadow_warden', 'beast_handler', 'rogue_handler', 'cyber_unit', 'drone_controller', 'spy_scout', 'spy_informant', 'spy_agent', 'spy_operative', 'spy_intelligence_officer', 'spy_station_chief', 'spy_hacker', 'scout_hound', 'war_hound', 'rogue_elephant', 'beast_wolf', 'beast_boar', 'beast_basilisk', 'beast_dragon', 'beast_roc', 'beast_hydra', 'beast_sea_serpent', 'beast_wurm', 'beast_stampede_herd', 'galley', 'trireme', 'pirate_galley', 'carrack', 'galleon', 'frigate', 'pirate_frigate', 'destroyer', 'battleship', 'steamship', 'troop_transport', 'container_ship', 'carrier', 'supercarrier', 'cargo_freighter', 'naval_trader', 'steamship_trader', 'transport', 'autonomous_frigate', 'missile_submarine', 'missile_cruiser', 'pirate_corsair', 'pirate_ironclad', 'pirate_fast_attack_craft', 'pirate_mothership', 'wwii_fighter', 'recon_aircraft', 'maritime_patrol_aircraft', 'stealth_bomber', 'bomber', 'jet_fighter', 'naval_strike_aircraft', 'air_freighter', 'jet_freighter', 'global_air_cargo', 'combat_drone', 'freight_convoy', 'attack_helicopter', 'expedition']) {
      const roots = page.locator(`.cq-png[data-unit-type="${unit}"]`);
      await expect(roots.first(), unit).toBeAttached();
      expect(await roots.first().evaluate(el => (el as HTMLElement).style.getPropertyValue('--cols')), `${unit} sheet columns`).toBe('8');
    }

    for (const unit of ['spearman', 'archer', 'tank', 'ironclad', 'biplane', 'horseman', 'cavalry', 'rifleman', 'machine_gunner', 'pre_dreadnought', 'submarine', 'observation_balloon', 'cannon', 'artillery', 'grenadier', 'marine', 'infantry', 'paratrooper', 'mechanized_infantry', 'swordsman', 'warrior', 'axeman', 'pikeman', 'musketeer', 'crossbowman', 'scout', 'knight', 'cuirassier', 'war_elephant', 'worker', 'settler', 'missionary', 'propagandist', 'great_general', 'catapult', 'trebuchet', 'ballista', 'armored_car', 'anti_tank_gun', 'mobile_aa', 'main_battle_tank', 'rocket_artillery', 'chariot', 'merchant_wagon', 'caravan', 'exosuit_infantry', 'shadow_warden', 'beast_handler', 'rogue_handler', 'cyber_unit', 'drone_controller', 'spy_scout', 'spy_informant', 'spy_agent', 'spy_operative', 'spy_intelligence_officer', 'spy_station_chief', 'spy_hacker', 'scout_hound', 'war_hound', 'rogue_elephant', 'beast_wolf', 'beast_boar', 'beast_basilisk', 'beast_dragon', 'beast_roc', 'beast_hydra', 'beast_sea_serpent', 'beast_wurm', 'beast_stampede_herd', 'galley', 'trireme', 'pirate_galley', 'carrack', 'galleon', 'frigate', 'pirate_frigate', 'destroyer', 'battleship', 'steamship', 'troop_transport', 'container_ship', 'carrier', 'supercarrier', 'cargo_freighter', 'naval_trader', 'steamship_trader', 'transport', 'autonomous_frigate', 'missile_submarine', 'missile_cruiser', 'pirate_corsair', 'pirate_ironclad', 'pirate_fast_attack_craft', 'pirate_mothership', 'wwii_fighter', 'recon_aircraft', 'maritime_patrol_aircraft', 'stealth_bomber', 'bomber', 'jet_fighter', 'naval_strike_aircraft', 'air_freighter', 'jet_freighter', 'global_air_cargo', 'combat_drone', 'freight_convoy', 'attack_helicopter', 'expedition']) {
      for (const file of ['sheet.png', 'mask.png']) {
        // The game is served under a base path, so resolve against the page, not the origin.
        const response = await page.request.get(new URL(`images/units/${unit}/${file}`, page.url()).href);
        expect(response.status(), `${unit}/${file}`).toBe(200);
        expect(response.headers()['content-type']).toContain('image/png');
      }
    }

    // A strip cell is wider than its hex, so the wrapper must not clip it.
    expect(await spearman.evaluate(el => getComputedStyle(el.parentElement!).overflow)).toBe('visible');
  });
});

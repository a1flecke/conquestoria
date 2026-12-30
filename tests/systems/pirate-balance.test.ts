import { describe, expect, it } from 'vitest';
import { PIRATE_STAGE_DEFINITIONS, composePirateFleet } from '@/systems/pirate-definitions';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { fixtureValue } from '../helpers/fixture-value';
import {
  ALL_ERAS,
  PIRATE_FLAGSHIP_TARGET_BAND,
  formatPirateBaselineMarkdown,
  measurePirateBaselineAcrossEras,
  resolveEraContemporaryWarship,
  resolveEraPirateStage,
} from '../helpers/threat-balance-baseline';

const BASELINE_TRIALS = 200;

describe('pirate fleet balance (#2333 F1 baseline)', () => {
  it('maps eras 1–13 to real catalog warships and pirate maritime stages', () => {
    expect(resolveEraContemporaryWarship(1)).toBeNull();
    expect(resolveEraPirateStage(1)).toBeNull();

    const warshipsByEra = Object.fromEntries(
      ALL_ERAS.slice(1).map(era => [era, resolveEraContemporaryWarship(era)]),
    );
    expect(warshipsByEra).toEqual({
      2: 'galley',
      3: 'trireme',
      4: 'trireme',
      5: 'trireme',
      6: 'frigate',
      7: 'ironclad',
      8: 'pre_dreadnought',
      9: 'battleship',
      10: 'missile_cruiser',
      11: 'missile_cruiser',
      12: 'missile_cruiser',
      13: 'missile_cruiser',
    });

    const stagesByEra = Object.fromEntries(
      ALL_ERAS.slice(1).map(era => [era, resolveEraPirateStage(era)]),
    );
    expect(stagesByEra).toEqual({
      2: 2,
      3: 3,
      4: 4,
      5: 5,
      6: 5,
      7: 5,
      8: 5,
      9: 5,
      10: 5,
      11: 5,
      12: 5,
      13: 5,
    });
  });

  it('measures 1v1 and small-group matchups across eras 2–13 and pins P1/P2 gaps before F4', () => {
    const rows = measurePirateBaselineAcrossEras(BASELINE_TRIALS);
    if (process.env.PRINT_THREAT_BASELINE === '1') {
      console.info(`\n### Pirate 13-era baseline (post-#2335, N=${BASELINE_TRIALS})\n${formatPirateBaselineMarkdown(rows)}\n`);
    }
    expect(rows.map(row => row.era)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

    for (const row of rows) {
      expect(row.solo.winRate, `era ${row.era} solo winRate`).toBeGreaterThanOrEqual(0);
      expect(row.solo.winRate, `era ${row.era} solo winRate`).toBeLessThanOrEqual(1);
      expect(row.pair.winRate, `era ${row.era} pair >= solo`).toBeGreaterThanOrEqual(row.solo.winRate);
      expect(row.trio.winRate, `era ${row.era} trio >= pair`).toBeGreaterThanOrEqual(row.pair.winRate);
      expect(row.solo.avgExchanges, `era ${row.era} exchanges`).toBeGreaterThan(0);
    }

    const byEra = new Map(rows.map(row => [row.era, row]));

    // P2: eras 4–5 spike above the Trireme (25) — solo wins collapse below the 25% target floor,
    // and in era 5 even a pair of Triremes falls below the 75% pair target against the Mothership (46).
    const era4 = fixtureValue(byEra.get(4));
    const era5 = fixtureValue(byEra.get(5));
    expect(era4.solo.winRate).toBeLessThan(PIRATE_FLAGSHIP_TARGET_BAND.soloWinRateMin);
    expect(era5.solo.winRate).toBeLessThan(PIRATE_FLAGSHIP_TARGET_BAND.soloWinRateMin);
    expect(era5.pair.winRate).toBeLessThan(PIRATE_FLAGSHIP_TARGET_BAND.pairWinRateMin);
    expect(era5.trio.winRate).toBeGreaterThanOrEqual(PIRATE_FLAGSHIP_TARGET_BAND.pairWinRateMin);

    // P1: pirate growth stops at stage 5 (strength 46), so eras 9–13 Battleships/Missile Cruisers
    // exceed the 60% solo target ceiling by a wide margin.
    for (const lateEra of [9, 10, 11, 12, 13] as const) {
      const row = fixtureValue(byEra.get(lateEra));
      expect(row.solo.winRate, `era ${lateEra} (${row.playerShip} vs ${row.pirateAnchor})`).toBeGreaterThan(
        PIRATE_FLAGSHIP_TARGET_BAND.soloWinRateMax,
      );
      expect(row.solo.winRate, `era ${lateEra} late-game triviality`).toBeGreaterThanOrEqual(0.95);
    }
  });

  it('keeps late fleets historically mixed while the anchor remains their strongest ship', () => {
    for (const stageNumber of [4, 5] as const) {
      const stage = PIRATE_STAGE_DEFINITIONS[stageNumber - 1];
      const fleets = Array.from({ length: 40 }, (_, seed) =>
        composePirateFleet(stageNumber, 'blockading', `late-${stageNumber}-${seed}`),
      );
      expect(fleets.some(fleet => new Set(fleet).size > 1)).toBe(true);
      expect(fleets.some(fleet => fleet.some(hull => hull !== fixtureValue(stage).anchorHull))).toBe(true);
      for (const fleet of fleets) {
        const anchorStrength = UNIT_DEFINITIONS[fixtureValue(stage).anchorHull].strength;
        expect(Math.max(...fleet.map(hull => UNIT_DEFINITIONS[hull].strength))).toBe(anchorStrength);
      }
    }
  });
});

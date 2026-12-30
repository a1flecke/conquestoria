import { describe, expect, it } from 'vitest';
import { PIRATE_STAGE_DEFINITIONS, composePirateFleet } from '@/systems/pirate-definitions';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { fixtureValue } from '../helpers/fixture-value';
import {
  ALL_ERAS,
  PIRATE_ESCORT_TARGET_BAND,
  PIRATE_FLAGSHIP_TARGET_BAND,
  formatPirateBaselineMarkdown,
  measurePirateBaselineAcrossEras,
  resolveEraContemporaryWarship,
  resolveEraPirateStage,
} from '../helpers/threat-balance-baseline';

const BASELINE_TRIALS = 200;

describe('pirate fleet balance (#2333 F4 13-era stages)', () => {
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
      4: 3,
      5: 3,
      6: 4,
      7: 5,
      8: 6,
      9: 7,
      10: 8,
      11: 8,
      12: 8,
      13: 9,
    });
  });

  it('keeps flagship 1v1 (35–60%), flagship 2v1 (>=85%), and escort 1v1 (55–75%) in band across eras 2–13', () => {
    const rows = measurePirateBaselineAcrossEras(BASELINE_TRIALS);
    if (process.env.PRINT_THREAT_BASELINE === '1') {
      console.info(`\n### Pirate 13-era balance (post-F4, N=${BASELINE_TRIALS})\n${formatPirateBaselineMarkdown(rows)}\n`);
    }
    expect(rows.map(row => row.era)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);

    for (const row of rows) {
      const label = `era ${row.era} (${row.playerShip}[${row.playerStrength}] vs ${row.pirateAnchor}[${row.pirateStrength}] / ${row.primaryEscort}[${row.escortStrength}])`;
      expect(row.solo.winRate, `${label} flagship 1v1 min`).toBeGreaterThanOrEqual(PIRATE_FLAGSHIP_TARGET_BAND.soloWinRateMin);
      expect(row.solo.winRate, `${label} flagship 1v1 max`).toBeLessThanOrEqual(PIRATE_FLAGSHIP_TARGET_BAND.soloWinRateMax);
      expect(row.pair.winRate, `${label} flagship 2v1 min`).toBeGreaterThanOrEqual(PIRATE_FLAGSHIP_TARGET_BAND.pairWinRateMin);
      expect(row.trio.winRate, `${label} flagship 3v1 >= 2v1`).toBeGreaterThanOrEqual(row.pair.winRate);
      expect(row.escortSolo.winRate, `${label} escort 1v1 min`).toBeGreaterThanOrEqual(PIRATE_ESCORT_TARGET_BAND.soloWinRateMin);
      expect(row.escortSolo.winRate, `${label} escort 1v1 max`).toBeLessThanOrEqual(PIRATE_ESCORT_TARGET_BAND.soloWinRateMax);
      expect(row.solo.avgExchanges, `${label} exchanges`).toBeGreaterThan(0);
    }
  });

  it('keeps mid and late fleets historically mixed while the anchor remains their strongest ship', () => {
    for (const stageNumber of [4, 5, 6, 7, 8, 9] as const) {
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

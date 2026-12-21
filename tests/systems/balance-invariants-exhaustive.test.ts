import { describe, expect, it } from 'vitest';
import { simTimeout } from '../helpers/sim-timeout';
import type { City, GameState, UnitType } from '@/core/types';
import { createNewGame } from '@/core/game-state';
import { CIV_DEFINITIONS } from '@/systems/civ-definitions';
import {
  CONCESSION_COST_MULTIPLIER,
  CONCESSION_COST_MULTIPLIER_CIVICS,
  getCityAppeaseCost,
  getConcessionCost,
} from '@/systems/faction-commands';
import {
  BUREAUCRACY_TECH_ID,
  COURTHOUSE_SPRAWL_FLOOR,
  getUnrestReliefRows,
  RAILWAY_ADMINISTRATION_TECH_ID,
  UNREST_RELIEF_SOURCES,
} from '@/systems/faction-relief';
import { hexKey } from '@/systems/hex-utils';
import { createUnrestEvaluationContext, type UnrestPressureRow } from '@/systems/faction-unrest-model';
import { FEDERALISM_TECH_ID } from '@/systems/faction-federalism';
import { resolveGeneralMechanics, type GeneralSpecialtyId } from '@/systems/great-general-specialties';
import { TECH_TREE } from '@/systems/tech-definitions';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getTrainedMovementBonus } from '@/systems/unit-trained-movement-bonus';

describe('exhaustive balance invariant proofs (#1993)', () => {
  describe('1. Unrest relief ladder: residual floor >= 2 and never exceeds raw sprawl', () => {
    // 6 sprawl-targeting rungs in UNREST_RELIEF_SOURCES:
    // Courthouse -> Road & Post -> Regional Capital -> Bureaucracy -> Railway -> Federal Autonomy
    const SPRAWL_RUNG_IDS = [
      'courthouse',
      'road-post-network',
      'regional-capital',
      'bureaucracy',
      'railway-administration',
      'federalism',
    ] as const;

    // 57,600 relief evaluations: 1.5 s solo (after collecting violations instead of one `expect` per case), 6.9 s on a
    // CI shard before that change, which broke the 5 s default (#1993).
    it('holds across all 64 active-rung subsets and all (D, O) pairs in [0..25]^2 plus extremes up to 200', () => {
      const baseState = createNewGame('rome', 'balance-relief-proof', 'small', 'Relief Proof');
      const civId = 'player';
      const capitalPos = { q: 2, r: 2 };
      const distantPos = { q: 16, r: 2 };
      const regionalPos = { q: 14, r: 2 };

      const makeCity = (id: string, position: { q: number; r: number }, buildings: string[]): City => ({
        id,
        name: id,
        owner: civId,
        position,
        population: 5,
        food: 0,
        foodNeeded: 30,
        buildings,
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [position],
        workedTiles: [position],
        focus: 'balanced',
        maturity: 'city',
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      });

      const distanceValues = [...Array.from({ length: 26 }, (_, i) => i), 40, 60, 100, 200];
      const overextensionValues = [...Array.from({ length: 26 }, (_, i) => i), 40, 60, 100, 200];

      // Pre-check that our 6 sprawl rungs match UNREST_RELIEF_SOURCES (excluding military-administration).
      const liveSprawlIds = UNREST_RELIEF_SOURCES
        .filter(s => s.targetRowLabels.includes('Distance from capital') || s.targetRowLabels.includes('Empire overextension'))
        .map(s => s.id);
      expect(liveSprawlIds).toEqual([...SPRAWL_RUNG_IDS]);

      const violations: string[] = [];
      let cases = 0;
      for (let mask = 0; mask < 64; mask++) {
        const hasCourthouse = (mask & 1) !== 0;
        const hasRoadPost = (mask & 2) !== 0;
        const hasRegionalCap = (mask & 4) !== 0;
        const hasBureaucracy = (mask & 8) !== 0;
        const hasRailway = (mask & 16) !== 0;
        const hasFederalism = (mask & 32) !== 0;

        const completedTechs: string[] = [];
        if (hasRoadPost) completedTechs.push('military-logistics');
        if (hasBureaucracy) completedTechs.push(BUREAUCRACY_TECH_ID);
        if (hasRailway) completedTechs.push(RAILWAY_ADMINISTRATION_TECH_ID);
        if (hasFederalism) completedTechs.push(FEDERALISM_TECH_ID);

        const capitalCity = makeCity('cap', capitalPos, []);
        const regCity = makeCity('reg', regionalPos, hasRegionalCap ? ['regional_capital'] : []);
        const targetCity = makeCity('target', distantPos, hasCourthouse ? ['courthouse'] : []);

        const tiles = { ...baseState.map.tiles };
        for (let q = capitalPos.q; q <= distantPos.q; q++) {
          const key = hexKey({ q, r: capitalPos.r });
          const tile = tiles[key];
          if (tile) {
            tiles[key] = {
              ...tile,
              terrain: 'grassland',
              owner: civId,
              hasRoad: hasRoadPost,
            };
          }
        }

        const state: GameState = {
          ...baseState,
          map: { ...baseState.map, tiles },
          cities: {
            cap: capitalCity,
            reg: regCity,
            target: targetCity,
          },
          civilizations: {
            ...baseState.civilizations,
            [civId]: {
              ...baseState.civilizations[civId]!,
              cities: ['cap', 'reg', 'target'],
              federalismEnabled: hasFederalism,
              techState: {
                ...baseState.civilizations[civId]!.techState,
                completed: completedTechs,
              },
            },
          },
          builtNationalProjects: hasRegionalCap
            ? { [`${civId}:regional_capital`]: { civId, cityId: 'reg', eraBuilt: 3 } }
            : {},
        };

        const context = createUnrestEvaluationContext();
        context.connectedOwnedRoadCityIdsByCivId.set(
          civId,
          hasRoadPost ? new Set(['cap', 'reg', 'target']) : new Set(),
        );

        for (const d of distanceValues) {
          for (const o of overextensionValues) {
            const positiveRows: UnrestPressureRow[] = [];
            if (d > 0) positiveRows.push({ label: 'Distance from capital', amount: d });
            if (o > 0) positiveRows.push({ label: 'Empire overextension', amount: o });

            const reliefRows = getUnrestReliefRows(targetCity, state, positiveRows, context);
            const rawSprawl = d + o;
            let totalRelief = 0;

            // Collect violations and assert once at the end: an `expect` with a formatted message per case
            // (about 250,000 of them) made this test several times slower than the work it checks.
            for (const row of reliefRows) {
              if (row.amount >= 0) violations.push(`mask=${mask} D=${d} O=${o} row=${row.label}: relief row is not negative (${row.amount})`);
              totalRelief += -row.amount;
            }

            if (totalRelief > rawSprawl) {
              violations.push(`mask=${mask} D=${d} O=${o}: relief ${totalRelief} exceeded raw sprawl ${rawSprawl}`);
            }
            if (rawSprawl >= COURTHOUSE_SPRAWL_FLOOR) {
              if (rawSprawl - totalRelief < COURTHOUSE_SPRAWL_FLOOR) {
                violations.push(`mask=${mask} D=${d} O=${o}: residual ${rawSprawl - totalRelief} breached floor ${COURTHOUSE_SPRAWL_FLOOR}`);
              }
            } else if (totalRelief !== 0) {
              violations.push(`mask=${mask} D=${d} O=${o}: relieved ${totalRelief} below floor ${COURTHOUSE_SPRAWL_FLOOR}`);
            }
            cases += 1;
          }
        }
      }
      expect(cases).toBe(64 * distanceValues.length * overextensionValues.length);
      expect(violations).toEqual([]);
    }, simTimeout(1_500));
  });

  describe('2. Concede > Appease for every city size, discounted or not (#918)', () => {
    it('holds strictly across populations 1..200 and every civics-tech era', () => {
      expect(CONCESSION_COST_MULTIPLIER_CIVICS).toBeGreaterThan(1);
      expect(CONCESSION_COST_MULTIPLIER).toBeGreaterThan(CONCESSION_COST_MULTIPLIER_CIVICS);

      const baseState = createNewGame('rome', 'balance-concede-proof', 'small', 'Concede Proof');
      const civId = 'player';
      const civicsTechs = TECH_TREE.filter(t => t.track === 'civics');
      expect(civicsTechs.length).toBeGreaterThan(0);

      // Test both undiscounted (no civics techs) and discounted (all techs completed, matching current era).
      const states: Array<{ label: string; state: GameState; discounted: boolean }> = [
        {
          label: 'undiscounted',
          discounted: false,
          state: {
            ...baseState,
            civilizations: {
              ...baseState.civilizations,
              [civId]: {
                ...baseState.civilizations[civId]!,
                techState: { ...baseState.civilizations[civId]!.techState, completed: [] },
              },
            },
          },
        },
        {
          label: 'civics-discounted',
          discounted: true,
          state: {
            ...baseState,
            civilizations: {
              ...baseState.civilizations,
              [civId]: {
                ...baseState.civilizations[civId]!,
                techState: {
                  ...baseState.civilizations[civId]!.techState,
                  completed: TECH_TREE.map(t => t.id),
                },
              },
            },
          },
        },
      ];

      for (let pop = 1; pop <= 200; pop++) {
        const city = { owner: civId, population: pop } as City;
        const appease = getCityAppeaseCost(city);
        const undiscounted = getConcessionCost(states[0]!.state, city);
        const discounted = getConcessionCost(states[1]!.state, city);

        expect(appease, `pop=${pop}`).toBeGreaterThan(0);
        expect(discounted, `pop=${pop}: discounted Concede must exceed Appease`).toBeGreaterThan(appease);
        expect(undiscounted, `pop=${pop}: undiscounted Concede must exceed discounted`).toBeGreaterThan(discounted);
      }
    });
  });

  describe('3. Great General specialty Pareto non-dominance', () => {
    const SPEC_SAMPLE: Record<GeneralSpecialtyId, string> = {
      generalist: 'gen_hannibal',
      defensive: 'gen_wellington',
      initiative: 'gen_caesar',
      logistician: 'gen_yuefei',
      mobile: 'gen_genghis',
      endurance: 'gen_shaka',
      siegemaster: 'gen_mehmed',
    };
    const baseDef = { commandRange: 2, commandCapacity: 3, maxCommandCharges: 3, cooldownTurns: 10 };

    it('no specialty strictly Pareto-dominates any other specialty across resolved mechanics', () => {
      const specialties = Object.keys(SPEC_SAMPLE) as GeneralSpecialtyId[];
      const vectors = new Map<GeneralSpecialtyId, number[]>();

      for (const spec of specialties) {
        const m = resolveGeneralMechanics({ ...baseDef, id: SPEC_SAMPLE[spec] });
        // Higher is strictly better in every dimension.
        vectors.set(spec, [
          m.commandRange,
          m.commandCapacity,
          m.maxCommandCharges,
          -m.cooldownTurns,
          m.rally.healAmount,
          m.seize.extraTargets,
          m.lastStand.defenseMultiplier,
          m.lastStand.durationTurns,
          m.breach.durationTurns,
        ]);
      }

      for (const a of specialties) {
        for (const b of specialties) {
          if (a === b) continue;
          const va = vectors.get(a)!;
          const vb = vectors.get(b)!;
          const aGeB = va.every((val, i) => val >= vb[i]!);
          const aGtB = va.some((val, i) => val > vb[i]!);
          expect(
            aGeB && aGtB,
            `Great General specialty '${a}' strictly Pareto-dominates '${b}'`,
          ).toBe(false);
        }
      }
    });
  });

  describe('4. Data-driven movement stacking cap (<= +2 across all civs, units, techs, and wonders)', () => {
    it('computes getTrainedMovementBonus from live tables for every (civ, unitType) under maximal bonuses', () => {
      const baseState = createNewGame('rome', 'balance-movement-proof', 'small', 'Movement Proof');
      const civId = 'player';
      const allTechIds = TECH_TREE.map(t => t.id);
      const allUnitTypes = Object.keys(UNIT_DEFINITIONS) as UnitType[];
      const violations: string[] = [];
      let maxObservedBonus = 0;

      for (const civDef of CIV_DEFINITIONS) {
        const state: GameState = {
          ...baseState,
          civilizations: {
            ...baseState.civilizations,
            [civId]: {
              ...baseState.civilizations[civId]!,
              civType: civDef.id,
              techState: {
                ...baseState.civilizations[civId]!.techState,
                completed: allTechIds,
              },
            },
          },
          completedLegendaryWonders: {
            'navigators-compass': {
              ownerId: civId,
              cityId: 'cap',
              turnCompleted: 1,
            },
          },
        };

        for (const unitType of allUnitTypes) {
          const bonus = getTrainedMovementBonus(state, civId, unitType);
          if (bonus > maxObservedBonus) maxObservedBonus = bonus;
          if (bonus > 2) {
            violations.push(`${civDef.id}:${unitType}=+${bonus}`);
          }
        }
      }

      expect(maxObservedBonus).toBeGreaterThanOrEqual(2);
      expect(violations).toEqual([]);
    });
  });
});

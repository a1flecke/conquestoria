import { describe, expect, it } from 'vitest';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { isPassableForParams, movementStepCostParamsForType } from '@/domain/units/movement-cost.queries';
import {
  PIRATE_BOUNTY_BASE,
  PIRATE_ECONOMY_SCALING,
  PIRATE_FACTION_CAP_BY_MAP_SIZE,
  PIRATE_FLEET_SIZE_BY_BEHAVIOR,
  PIRATE_MAX_FLOTILLA_FACTIONS,
  PIRATE_NOTORIETY,
  PIRATE_PLUNDER_CAP,
  PIRATE_PRESSURE,
  PIRATE_STAGE_DEFINITIONS,
  PIRATE_STAGE_SURCHARGE,
  PIRATE_TRIBUTE_BASE,
  composePirateFleet,
  getPirateBounty,
  getPiratePlunderCap,
  getPirateTributeCost,
} from '@/systems/pirate-definitions';
import { canPirateHullSail, PIRATE_HULL_DEFINITIONS, PIRATE_HULL_TYPES } from '@/domain/roster/pirate-hulls.catalog';

describe('pirate definitions', () => {
  it('locks activation, escalation, economy, faction caps, and fleet sizes', () => {
    expect(PIRATE_PRESSURE).toEqual({
      activationSeed: 4,
      checkInterval: 4,
      threshold: 6,
      cap: 18,
      baseGain: 2,
      tradeRouteGainCap: 2,
      wealthyCityGainCap: 2,
      wealthyGrossGold: 8,
    });
    expect(PIRATE_NOTORIETY).toEqual({ raiding: 2, blockading: 5, besieging: 9, survivalInterval: 8 });
    expect(PIRATE_FACTION_CAP_BY_MAP_SIZE).toEqual({ small: 3, medium: 4, large: 5 });
    expect(PIRATE_MAX_FLOTILLA_FACTIONS).toBe(2);
    expect(PIRATE_FLEET_SIZE_BY_BEHAVIOR).toEqual({
      patrolling: { min: 1, max: 2 },
      raiding: { min: 2, max: 3 },
      blockading: { min: 3, max: 4 },
      besieging: { min: 3, max: 4 },
    });
    expect(PIRATE_TRIBUTE_BASE).toEqual({ patrolling: 15, raiding: 30, blockading: 50, besieging: 60 });
    expect(PIRATE_STAGE_SURCHARGE).toEqual([0, 0, 5, 10, 15, 20, 25, 30, 35, 40]);
    expect(PIRATE_PLUNDER_CAP).toEqual([0, 5, 8, 12, 16, 20, 24, 28, 32, 36]);
    expect(PIRATE_BOUNTY_BASE).toEqual({ patrolling: 10, raiding: 25, blockading: 45, besieging: 55 });
  });

  it('defines nine stages and twelve dedicated hulls without unlocking them for cities', () => {
    expect(PIRATE_HULL_TYPES).toEqual([
      'pirate_galley',
      'pirate_corsair',
      'pirate_brig',
      'pirate_frigate',
      'pirate_corvette',
      'pirate_galleon',
      'pirate_ironclad',
      'pirate_armored_raider',
      'pirate_fast_attack_craft',
      'pirate_mothership',
      'pirate_missile_boat',
      'pirate_drone_carrier',
    ]);
    expect(PIRATE_STAGE_DEFINITIONS.map(stage => ({
      stage: stage.stage,
      triggerTechId: stage.triggerTechId,
      anchorHull: stage.anchorHull,
      allowedHulls: stage.allowedHulls,
    }))).toEqual([
      { stage: 1, triggerTechId: 'galleys', anchorHull: 'pirate_galley', allowedHulls: ['pirate_galley'] },
      { stage: 2, triggerTechId: 'navigation', anchorHull: 'pirate_corsair', allowedHulls: ['pirate_corsair', 'pirate_galley'] },
      { stage: 3, triggerTechId: 'triremes', anchorHull: 'pirate_frigate', allowedHulls: ['pirate_frigate', 'pirate_brig', 'pirate_corsair'] },
      { stage: 4, triggerTechId: 'frigate-construction', anchorHull: 'pirate_galleon', allowedHulls: ['pirate_galleon', 'pirate_corvette', 'pirate_frigate'] },
      { stage: 5, triggerTechId: 'ironclad-warships', anchorHull: 'pirate_ironclad', allowedHulls: ['pirate_ironclad', 'pirate_galleon', 'pirate_corvette'] },
      { stage: 6, triggerTechId: 'naval-armor', anchorHull: 'pirate_armored_raider', allowedHulls: ['pirate_armored_raider', 'pirate_ironclad', 'pirate_galleon'] },
      { stage: 7, triggerTechId: 'dreadnought-construction', anchorHull: 'pirate_mothership', allowedHulls: ['pirate_mothership', 'pirate_fast_attack_craft', 'pirate_armored_raider'] },
      { stage: 8, triggerTechId: 'carrier-warfare', anchorHull: 'pirate_missile_boat', allowedHulls: ['pirate_missile_boat', 'pirate_mothership', 'pirate_fast_attack_craft'] },
      { stage: 9, triggerTechId: 'ocean-robotics', anchorHull: 'pirate_drone_carrier', allowedHulls: ['pirate_drone_carrier', 'pirate_mothership', 'pirate_missile_boat'] },
    ]);

    const trainable = new Set(TRAINABLE_UNITS.map(unit => unit.type));
    const techUnlocks = new Set(TECH_TREE.flatMap(tech => tech.unlocksUnits ?? []));
    for (const hull of PIRATE_HULL_TYPES) {
      expect(trainable.has(hull), `${hull} must not be city-trainable`).toBe(false);
      expect(techUnlocks.has(hull), `${hull} must not be tech-unlocked`).toBe(false);
    }
  });

  it('keeps stage metadata and unit definitions in lockstep', () => {
    for (const stage of PIRATE_STAGE_DEFINITIONS) {
      const definition = UNIT_DEFINITIONS[stage.anchorHull];
      expect(definition.strength, stage.anchorHull).toBe(stage.stats.strength);
      expect(definition.movementPoints, stage.anchorHull).toBe(stage.stats.movementPoints);
      expect(definition.visionRange, stage.anchorHull).toBe(stage.stats.visionRange);
      expect(stage.spriteId).toBe(PIRATE_HULL_DEFINITIONS[stage.anchorHull].spriteId);
      expect(stage.mapIcon.length).toBeGreaterThan(0);
      expect(stage.sfxFamily.length).toBeGreaterThan(0);
    }

    for (const hull of PIRATE_HULL_TYPES) {
      const canonical = PIRATE_HULL_DEFINITIONS[hull];
      expect(UNIT_DEFINITIONS[hull]).toMatchObject({
        type: hull,
        name: canonical.name,
        strength: canonical.strength,
        movementPoints: canonical.movementPoints,
        visionRange: canonical.visionRange,
        domain: 'naval',
        productionCost: 0,
        attackProfile: { targets: ['unit'] },
      });
    }
  });

  it('quotes tribute and destruction bounties from behavior and stage', () => {
    expect(getPirateTributeCost('patrolling', 1)).toBe(15);
    expect(getPirateTributeCost('raiding', 3)).toBe(40);
    expect(getPirateTributeCost('blockading', 5)).toBe(70);
    expect(getPirateBounty('patrolling', 1)).toBe(15);
    expect(getPirateBounty('raiding', 3)).toBe(40);
    expect(getPirateBounty('blockading', 5)).toBe(70);
  });

  it('scales tribute, plunder cap, and bounties with gross gold per turn within min/max bounds (#2333 F6)', () => {
    // Low or non-finite gross income returns exact stage/behavior floor.
    expect(getPirateTributeCost('raiding', 5, 0)).toBe(50);
    expect(getPirateTributeCost('raiding', 5, Number.NaN)).toBe(50);
    expect(getPiratePlunderCap(5, 0)).toBe(20);
    expect(getPirateBounty('blockading', 5, 10)).toBe(70);

    // Mid/late-game income scales smoothly above base floor.
    expect(getPirateTributeCost('raiding', 5, 60)).toBe(150);
    expect(getPiratePlunderCap(5, 100)).toBe(45);
    expect(getPirateBounty('blockading', 5, 80)).toBe(280);

    // Extreme income clamps cleanly to the configured max multiplier.
    expect(getPirateTributeCost('raiding', 5, 10_000)).toBe(50 * PIRATE_ECONOMY_SCALING.tributeMaxMultiplier);
    expect(getPiratePlunderCap(5, 10_000)).toBe(20 * PIRATE_ECONOMY_SCALING.plunderMaxMultiplier);
    expect(getPirateBounty('blockading', 5, 10_000)).toBe(70 * PIRATE_ECONOMY_SCALING.bountyMaxMultiplier);
  });

  it('composes deterministic mixed fleets with one guaranteed anchor hull', () => {
    for (const stage of PIRATE_STAGE_DEFINITIONS) {
      for (const behavior of ['patrolling', 'raiding', 'blockading'] as const) {
        const first = composePirateFleet(stage.stage, behavior, 'fleet-seed');
        const second = composePirateFleet(stage.stage, behavior, 'fleet-seed');
        expect(first).toEqual(second);
        expect(first[0]).toBe(stage.anchorHull);
        expect(first.length).toBeGreaterThanOrEqual(PIRATE_FLEET_SIZE_BY_BEHAVIOR[behavior].min);
        expect(first.length).toBeLessThanOrEqual(PIRATE_FLEET_SIZE_BY_BEHAVIOR[behavior].max);
        expect(first.every(hull => stage.allowedHulls.includes(hull))).toBe(true);
      }
    }
  });

  it('retires early hulls in late stages while retaining contemporary escorts', () => {
    const sampled = new Set(
      Array.from({ length: 100 }, (_, seed) => composePirateFleet(7, 'blockading', `stage-7-${seed}`)).flat(),
    );
    expect(sampled.has('pirate_galley')).toBe(false);
    expect(sampled.has('pirate_corsair')).toBe(false);
    expect(sampled.has('pirate_armored_raider')).toBe(true);
    expect(sampled.has('pirate_fast_attack_craft')).toBe(true);
    expect(sampled.has('pirate_mothership')).toBe(true);
  });
});

describe('pirate hulls follow the same water rules as every ship', () => {
  it('canPirateHullSail agrees with the movement step-cost model for every hull and terrain', () => {
    for (const hull of PIRATE_HULL_TYPES) {
      for (const terrain of ['coast', 'ocean', 'plains', 'mountain']) {
        expect(canPirateHullSail(hull, terrain), `${hull} on ${terrain}`)
          .toBe(isPassableForParams(movementStepCostParamsForType(hull), terrain));
      }
    }
  });

  it('crews an ocean fleet only with ocean-going hulls, and the galley and corsair eras have none', () => {
    for (const stage of [1, 2] as const) {
      expect(composePirateFleet(stage, 'blockading', 'ocean-seed', 'ocean')).toEqual([]);
    }
    for (const stage of [3, 4, 5, 6, 7, 8, 9] as const) {
      for (let index = 0; index < 20; index++) {
        const fleet = composePirateFleet(stage, 'blockading', `ocean-${index}`, 'ocean');
        expect(fleet.length).toBeGreaterThan(0);
        expect(fleet.every(hull => canPirateHullSail(hull, 'ocean')), `stage ${stage}: ${fleet.join(',')}`).toBe(true);
      }
    }
    const stage3Ocean = new Set(composePirateFleet(3, 'blockading', 'frigates', 'ocean'));
    expect(stage3Ocean.has('pirate_frigate')).toBe(true);
    expect(stage3Ocean.has('pirate_corsair')).toBe(false);
    expect([...stage3Ocean].every(hull => hull === 'pirate_frigate' || hull === 'pirate_brig')).toBe(true);
  });

  it('leaves an all-ocean roster (the final stage) drawing exactly as before', () => {
    for (let index = 0; index < 20; index++) {
      expect(composePirateFleet(5, 'raiding', `same-${index}`, 'ocean'))
        .toEqual(composePirateFleet(5, 'raiding', `same-${index}`));
    }
  });
});

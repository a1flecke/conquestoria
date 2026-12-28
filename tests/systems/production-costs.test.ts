import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { getCatalogProductionCost, getProductionCostForItem, getSettlerProductionCost } from '@/domain/production/production-cost.queries';
import { civilizationEraFromNumber } from '@/domain/civs/era.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { getResourceAdvantageMultiplier } from '@/domain/production/resource-advantages.queries';

describe('production cost catalog', () => {
  it('keeps the five intrinsic Oil/Uranium inputs hard-gated', () => {
    expect(fixtureValue(BUILDINGS.oil_refinery).resourceRequired).toEqual(['oil']);
    expect(fixtureValue(BUILDINGS.nuclear_power_plant).resourceRequired).toEqual(['uranium']);
    expect(fixtureValue(BUILDINGS.nuclear_arsenal).resourceRequired).toEqual(['uranium']);
    expect(fixtureValue(BUILDINGS.manhattan_project).resourceRequired).toEqual(['uranium']);
    expect(TRAINABLE_UNITS.find(unit => unit.type === 'missile_submarine')?.resourceRequired).toEqual(['uranium']);
  });

  it('nuclear_arsenal absorbs the production Manhattan Project can no longer carry (#545)', () => {
    expect(fixtureValue(BUILDINGS.nuclear_arsenal).yields.production).toBe(9);
  });

  it('applies generic resource advantages multiplicatively with a 25% cap', () => {
    expect(getResourceAdvantageMultiplier('tank', new Set(['oil']))).toBe(0.85);
    expect(getResourceAdvantageMultiplier('combat_drone', new Set(['aluminum', 'rare-earth-elements', 'battery-minerals']))).toBe(0.75);
    expect(getProductionCostForItem('tank', { availableResources: new Set(['oil']) })).toBe(Math.ceil(185 * 0.85));
  });

  it('gives War Elephant a live-Ivory-only production discount without making Ivory a gate', () => {
    expect(getProductionCostForItem('war_elephant')).toBe(110);
    expect(getProductionCostForItem('war_elephant', { availableResources: new Set(['ivory']) })).toBe(94);
    expect(getProductionCostForItem('war_elephant', { materialSubstitution: 'ivory' })).toBe(110);
    expect(getResourceAdvantageMultiplier('war_elephant', new Set(['ivory']))).toBe(0.85);
    expect(getResourceAdvantageMultiplier('war_elephant', new Set(), 'ivory')).toBe(1);
    expect(getProductionCostForItem('horseman', { availableResources: new Set(['ivory']) })).toBe(55);
  });
  it('keeps Herbalist in the Era 1 starter window for a new capital', () => {
    expect(fixtureValue(BUILDINGS.herbalist).productionCost).toBe(16);
    expect(fixtureValue(BUILDINGS.herbalist).pacing?.band).toBe('starter');
    expect(getCatalogProductionCost('herbalist', 1)).toBe(16);
  });

  it('scales Settler cost upward by era as cities get more complex', () => {
    expect(getSettlerProductionCost(1)).toBe(24);
    expect(getSettlerProductionCost(2)).toBe(24);
    expect(getSettlerProductionCost(3)).toBe(40);
    expect(getSettlerProductionCost(4)).toBe(48);
    expect(getSettlerProductionCost(5)).toBe(56);
    expect(getSettlerProductionCost(6)).toBe(64);
    expect(getSettlerProductionCost(7)).toBe(72);
    expect(getSettlerProductionCost(8)).toBe(80);
    expect(getSettlerProductionCost(9)).toBe(88);
    expect(getSettlerProductionCost(10)).toBe(96);
    expect(getSettlerProductionCost(11)).toBe(104);
    expect(getSettlerProductionCost(12)).toBe(112);
    expect(getSettlerProductionCost(13)).toBe(120);
    expect(getSettlerProductionCost(99)).toBe(120);
  });

  it('treats invalid Settler era input as Era 1 instead of returning undefined', () => {
    expect(getSettlerProductionCost(Number.NaN)).toBe(24);
  });

  it('uses the current era for Settler catalog cost and raw cost for other units', () => {
    expect(getCatalogProductionCost('settler', 1)).toBe(24);
    expect(getCatalogProductionCost('settler', 4)).toBe(48);
    expect(getCatalogProductionCost('worker', 4)).toBe(12);
  });

  it('applies Safehouse discounts only to spy units after resolving the canonical base cost', () => {
    const cityWithSafehouse = { buildings: ['safehouse'] };
    const cityWithoutSafehouse = { buildings: [] };

    expect(getProductionCostForItem('spy_scout', { city: cityWithSafehouse, era: civilizationEraFromNumber(1) })).toBe(23);
    expect(getProductionCostForItem('spy_scout', { city: cityWithoutSafehouse, era: civilizationEraFromNumber(1) })).toBe(30);
    expect(getProductionCostForItem('settler', { city: cityWithSafehouse, era: civilizationEraFromNumber(2) })).toBe(24);
  });

  it('keeps trainable unit costs aligned with unit definitions', () => {
    for (const unit of TRAINABLE_UNITS) {
      expect(UNIT_DEFINITIONS[unit.type].productionCost).toBe(unit.cost);
    }
  });

  it('applies vaulted-ceilings -10% to a building', () => {
    expect(fixtureValue(BUILDINGS.observatory).productionCost).toBe(70);
    expect(getProductionCostForItem('observatory', { completedTechs: ['vaulted-ceilings'] })).toBe(63);
    expect(getProductionCostForItem('observatory', { completedTechs: [] })).toBe(70);
  });

  it('does not apply the buildings-only vaulted-ceilings discount to units', () => {
    const baseline = getProductionCostForItem('settler', { era: civilizationEraFromNumber(1) });
    expect(getProductionCostForItem('settler', { era: civilizationEraFromNumber(1), completedTechs: ['vaulted-ceilings'] })).toBe(baseline);
  });

  it('stacks vaulted-ceilings multiplicatively with the masonry-works walls discount', () => {
    expect(fixtureValue(BUILDINGS.walls).productionCost).toBe(60);
    const cost = getProductionCostForItem('walls', {
      city: { buildings: ['masonry-works'] },
      completedTechs: ['vaulted-ceilings'],
    });
    expect(cost).toBe(Math.ceil(60 * 0.8 * 0.9));
  });

  it('applies cannon-casting -15% only to cannon', () => {
    const withoutTech = getProductionCostForItem('cannon', {});
    const withTech = getProductionCostForItem('cannon', { completedTechs: ['cannon-casting'] });
    expect(withTech).toBe(Math.ceil(withoutTech * 0.85));
    expect(getProductionCostForItem('catapult', { completedTechs: ['cannon-casting'] })).toBe(getProductionCostForItem('catapult', {}));
  });

  it('applies manifest-destiny -20% only to settlers', () => {
    const baseline = getProductionCostForItem('settler', { era: civilizationEraFromNumber(3) });
    expect(getProductionCostForItem('settler', { era: civilizationEraFromNumber(3), completedTechs: ['manifest-destiny'] })).toBe(Math.ceil(baseline * 0.8));
    expect(getProductionCostForItem('worker', { era: civilizationEraFromNumber(3), completedTechs: ['manifest-destiny'] })).toBe(getProductionCostForItem('worker', { era: civilizationEraFromNumber(3) }));
  });

  it('applies general-mobilization -15% to a military unit (musketeer)', () => {
    const baseline = getProductionCostForItem('musketeer', { era: civilizationEraFromNumber(8) });
    expect(getProductionCostForItem('musketeer', { era: civilizationEraFromNumber(8), completedTechs: ['general-mobilization'] })).toBe(Math.ceil(baseline * 0.85));
  });

  it('does not apply general-mobilization to civilian or spy units', () => {
    expect(getProductionCostForItem('settler', { era: civilizationEraFromNumber(8), completedTechs: ['general-mobilization'] })).toBe(getProductionCostForItem('settler', { era: civilizationEraFromNumber(8) }));
    expect(getProductionCostForItem('worker', { era: civilizationEraFromNumber(8), completedTechs: ['general-mobilization'] })).toBe(getProductionCostForItem('worker', { era: civilizationEraFromNumber(8) }));
    expect(getProductionCostForItem('spy_scout', { era: civilizationEraFromNumber(8), completedTechs: ['general-mobilization'] })).toBe(getProductionCostForItem('spy_scout', { era: civilizationEraFromNumber(8) }));
  });

  it('stacks general-mobilization multiplicatively with mass-production', () => {
    const baseline = getProductionCostForItem('musketeer', { era: civilizationEraFromNumber(8) });
    const stacked = getProductionCostForItem('musketeer', {
      era: civilizationEraFromNumber(8),
      completedTechs: ['general-mobilization', 'mass-production'],
    });
    expect(stacked).toBe(Math.ceil(baseline * 0.85 * 0.95));
  });
});

// #1604: pricing one item used to scan the whole trainable-unit catalogue up to four times. This pins the
// shape, not a time: the number of catalogue scans for a full sweep must not grow with the catalogue.
describe('production pricing does not scan the unit catalogue per item (#1604)', () => {
  it('prices every catalogued unit without a single TRAINABLE_UNITS.find', () => {
    const original = TRAINABLE_UNITS.find;
    let catalogueScans = 0;
    TRAINABLE_UNITS.find = function patched(this: typeof TRAINABLE_UNITS, ...args: Parameters<typeof original>) {
      catalogueScans++;
      return original.apply(this, args);
    } as typeof original;
    try {
      for (const unit of TRAINABLE_UNITS) getProductionCostForItem(unit.type);
    } finally {
      TRAINABLE_UNITS.find = original;
    }
    expect(catalogueScans).toBe(0);
  });
});

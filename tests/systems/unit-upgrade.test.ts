import { makeSpyFixture, type SpyFixtureOverrides } from '../helpers/espionage-mission';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import {
  applyUnitUpgradeToState,
  canUpgradeUnit,
  getUpgradeCost,
  evaluateUnitUpgrade,
} from '@/systems/unit-upgrade-system';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState, ResourceType, Spy, Unit } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { createProductionCostContext, type ProductionCostContext } from '@/domain/production/production-cost.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { grantTestResourceAccess } from '../helpers/resource-access-fixtures';
import { assertAirBaseIntegrity, assertCargoReciprocity } from '../helpers/save-state-invariants';
import { owned } from '../helpers/owned-state';

const TECH_ERA_BY_ID = new Map(TECH_TREE.map(tech => [tech.id, tech.era]));

function makeUnit(type: string, position = { q: 0, r: 0 }): Draft<Unit> {
  return { id: 'u1', type: type as any, owner: 'player', position, health: 70, movementPointsLeft: 2, hasActed: false, hasMoved: false, experience: 0, isResting: false };
}

/**
 * These tests exercise upgrade eligibility with synthetic units and cities, not a
 * full `GameState`, so they build the production-cost context directly -- the
 * documented test escape hatch from `createProductionCostContext` (#984).
 */
function upgradeContext(overrides: Partial<ProductionCostContext>): ProductionCostContext {
  const completedTechs = overrides.completedTechs ?? [];
  return createProductionCostContext({
    era: resolveCivilizationEra(completedTechs),
    ...overrides,
    completedTechs,
  });
}

describe('canUpgradeUnit', () => {
  it('spy_scout upgrades to spy_informant when espionage-informants researched', () => {
    const unit = makeUnit('spy_scout', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['espionage-scouting', 'espionage-informants'] }),
    );
    expect(result.canUpgrade).toBe(true);
    expect(result.targetType).toBe('spy_informant');
  });

  it('spy_scout does not upgrade when espionage-informants not researched', () => {
    const unit = makeUnit('spy_scout', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(unit, 'c1', { 'c1': city }, upgradeContext({ completedTechs: ['espionage-scouting'] }));
    expect(result.canUpgrade).toBe(false);
  });

  it('cannot upgrade unit not standing on the city tile', () => {
    const unit = makeUnit('spy_scout', { q: 5, r: 5 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['espionage-scouting', 'espionage-informants'] }),
    );
    expect(result.canUpgrade).toBe(false);
  });

  it('reports canUpgrade:false when civGold is below cost', () => {
    const unit = makeUnit('spy_scout', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['espionage-scouting', 'espionage-informants'] }),
      10,
    );
    expect(result.canUpgrade).toBe(false);
  });

  it('reports canUpgrade:true when civGold exactly meets cost', () => {
    const unit = makeUnit('spy_scout', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['espionage-scouting', 'espionage-informants'] }),
      25,
    );
    expect(result.canUpgrade).toBe(true);
    expect(result.cost).toBe(25);
  });

  it('allows upgrading an Operative to an Intelligence Officer once covert-operations is researched', () => {
    const unit = makeUnit('spy_operative', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['cryptography', 'covert-operations'] }),
      200,
    );
    expect(result.canUpgrade).toBe(true);
    expect(result.targetType).toBe('spy_intelligence_officer');
    expect(result.cost).toBe(70); // 50% of Intelligence Officer's 140 production cost
  });

  it('allows upgrading an Intelligence Officer to a Station Chief once counterintelligence is researched', () => {
    const unit = makeUnit('spy_intelligence_officer', { q: 0, r: 0 });
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(
      unit,
      'c1',
      { 'c1': city },
      upgradeContext({ completedTechs: ['covert-operations', 'counterintelligence'] }),
      200,
    );
    expect(result.canUpgrade).toBe(true);
    expect(result.targetType).toBe('spy_station_chief');
    expect(result.cost).toBe(93); // ceil(50% of Station Chief's 185 production cost)
  });
});

describe('explicit upgrade chains', () => {
  it('Knight upgrades only to Cuirassier when both technologies and resources are present', () => {
    const knight = makeUnit('knight');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;

    expect(canUpgradeUnit(
      knight,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['iron-forging', 'rifle-tactics'], availableResources: new Set<ResourceType>(['horses', 'iron']) }),
    ).targetType).toBeNull();
    expect(canUpgradeUnit(
      knight,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['iron-forging', 'rifle-tactics', 'professional-army'], availableResources: new Set<ResourceType>(['horses', 'iron']) }),
    ).targetType).toBe('cuirassier');
  });

  it('#855: no longer leapfrogs cryptography+cyber-warfare straight to spy_hacker', () => {
    // Before the #855 plateau fix, spy_operative's obsoletedByTech was 'cyber-warfare'
    // directly, so a civ with only cryptography+cyber-warfare (skipping every intermediate
    // espionage tech) could upgrade straight to spy_hacker. The chain now routes through
    // spy_intelligence_officer (gated on covert-operations) — this is the fix working as
    // intended, not a regression. See 'allows upgrading an Operative to an Intelligence
    // Officer...' above for the new intended path.
    const unit = makeUnit('spy_operative');

    const result = canUpgradeUnit(
      unit,
      'c1',
      { c1: { id: 'c1', owner: 'player', position: unit.position, buildings: [] } as any },
      upgradeContext({ completedTechs: ['cryptography', 'cyber-warfare'] }),
    );

    expect(result.targetType).toBeNull();
  });

  it('does not infer cross-role upgrades merely because a tech ID matches', () => {
    const steamship = makeUnit('steamship');
    const tank = makeUnit('tank');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;

    expect(canUpgradeUnit(
      steamship,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['caravels', 'ironclad-warships'] }),
    ).targetType).toBeNull();
    // Terminal unit (no obsoletedByTech/upgradesTo) — researching a later tech must not
    // conjure an upgrade target out of thin air.
    expect(canUpgradeUnit(
      tank,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['tank-warfare', 'armored-tactics'] }),
    ).targetType).toBeNull();
  });

  it('archer -> crossbowman upgrade is blocked without Copper (negative), allowed with Copper', () => {
    const archer = makeUnit('archer');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;

    const withoutCopper = canUpgradeUnit(
      archer,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['tactics'], availableResources: new Set<ResourceType>() }),
    );
    expect(withoutCopper.targetType).toBeNull();

    const withCopper = canUpgradeUnit(
      archer,
      city.id,
      { [city.id]: city },
      upgradeContext({ completedTechs: ['tactics'], availableResources: new Set<ResourceType>(['copper']) }),
    );
    expect(withCopper.targetType).toBe('crossbowman');
  });

  it('keeps every explicit upgrade target catalog-backed and tech-aligned', () => {
    for (const unit of TRAINABLE_UNITS) {
      if (!unit.upgradesTo) continue;
      const target = TRAINABLE_UNITS.find(candidate => candidate.type === unit.upgradesTo);
      if (!target?.techRequired) continue; // ungated target — always available, no gap possible
      if (!unit.obsoletedByTech) {
        // No obsoleting tech (e.g. steamship -> troop_transport): the source unit never
        // disappears, so the target just needs to unlock no later — same rule as below.
        expect(TECH_ERA_BY_ID.get(target.techRequired), `${unit.type} upgrade tech`).toBeGreaterThan(0);
        continue;
      }
      // Most pairs unlock/obsolete on the exact same tech; a few (e.g. steamship's civilian
      // line -> troop_transport) unlock the target earlier, which is fine — no upgrade gap.
      const obsoletingEra = TECH_ERA_BY_ID.get(unit.obsoletedByTech);
      const targetEra = TECH_ERA_BY_ID.get(target.techRequired);
      expect(targetEra!, `${unit.type} upgrade tech`).toBeLessThanOrEqual(obsoletingEra!);
    }
  });
});

describe('trainedFromBuilding upgrade gate (Stealth Airbase)', () => {
  const completedTechs = ['nuclear-weapons', 'stealth-technology'];

  it('blocks bomber -> stealth_bomber upgrade in a city without stealth_airbase, with reason missing-building', () => {
    const unit = makeUnit('bomber');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(unit, 'c1', { c1: city }, upgradeContext({ completedTechs: completedTechs }));
    expect(result.canUpgrade).toBe(false);
    expect(result.targetType).toBeNull();
    expect(result.reason).toBe('missing-building');
  });

  it('allows bomber -> stealth_bomber upgrade in a city with stealth_airbase and deducts gold', () => {
    const unit = makeUnit('bomber');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: ['stealth_airbase'] } as any;
    const result = canUpgradeUnit(unit, 'c1', { c1: city }, upgradeContext({ completedTechs: completedTechs }), 1000);
    expect(result.canUpgrade).toBe(true);
    expect(result.targetType).toBe('stealth_bomber');
  });

  it('regression: musketeer -> rifleman (no trainedFromBuilding) is unaffected by building gate', () => {
    const unit = makeUnit('musketeer');
    const city = { id: 'c1', owner: 'player', position: { q: 0, r: 0 }, buildings: [] } as any;
    const result = canUpgradeUnit(unit, 'c1', { c1: city }, upgradeContext({ completedTechs: ['tactics', 'rifled-infantry'] }));
    expect(result.canUpgrade).toBe(true);
    expect(result.targetType).toBe('rifleman');
  });

  it('applyUnitUpgradeToState rejects the upgrade when the host city lacks the required building', () => {
    const state = createNewGame(undefined, 'building-gate-upgrade', 'small');
    const civ = owned(state.civilizations, 'player');
    const source = owned(state.units, civ.units.find(id => state.units[id])!);
    const city = foundCity(civ.id, source.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    source.id = 'upgrade-unit';
    source.type = 'bomber';
    state.units = { [source.id]: source };
    civ.units = [source.id];
    owned(civ, 'techState').completed = completedTechs;
    civ.gold = 1000;

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'stealth_bomber');

    expect(result).toEqual({ state, upgraded: false, reason: 'tech-unavailable' });
  });

  it('applyUnitUpgradeToState allows the upgrade once stealth_airbase is present in the host city', () => {
    const state = createNewGame(undefined, 'building-gate-upgrade-ok', 'small');
    const civ = owned(state.civilizations, 'player');
    const source = owned(state.units, civ.units.find(id => state.units[id])!);
    const city = foundCity(civ.id, source.position, state.map, state.idCounters);
    city.buildings = [...city.buildings, 'stealth_airbase'];
    state.cities[city.id] = city;
    civ.cities = [city.id];
    source.id = 'upgrade-unit';
    source.type = 'bomber';
    state.units = { [source.id]: source };
    civ.units = [source.id];
    owned(civ, 'techState').completed = completedTechs;
    civ.gold = 1000;

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'stealth_bomber');

    expect(result.upgraded).toBe(true);
    expect(fixtureValue(result.state.units['upgrade-unit']).type).toBe('stealth_bomber');
  });
});

describe('getUpgradeCost', () => {
  it('returns half of the target unit production cost from the canonical catalog', () => {
    const cost = getUpgradeCost('spy_informant', upgradeContext({}));
    expect(cost).toBe(25);
  });

  it('uses the retuned worker production cost for upgrade math', () => {
    expect(getUpgradeCost('worker', upgradeContext({}))).toBe(6);
  });
});

describe('applyUnitUpgradeToState', () => {
  function setup() {
    const state = createNewGame(undefined, 'whole-state-upgrade', 'small');
    const civ = owned(state.civilizations, 'player');
    const source = owned(state.units, civ.units.find(id => state.units[id])!);
    const city = foundCity(civ.id, source.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    source.id = 'upgrade-unit';
    source.type = 'spy_scout';
    source.health = 41;
    state.units = { [source.id]: source };
    civ.units = [source.id];
    owned(civ, 'techState').completed = ['espionage-scouting', 'espionage-informants'];
    civ.gold = 100;
    return { state, city, source };
  }

  it('an upgrade changes the type, preserves health/experience/identity, consumes the action, AND pays the cost in one step (#1014)', () => {
    // The unpaid primitive (`applyUpgrade`, "caller is responsible for deducting civ.gold") is no
    // longer exported: the only way to upgrade a unit is the command that takes the gold with it.
    const { state, source } = setup();
    owned(state.units, 'upgrade-unit').experience = 3;
    const goldBefore = fixtureValue(state.civilizations.player).gold;

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant');

    expect(result.upgraded).toBe(true);
    const upgraded = result.state.units['upgrade-unit'];
    expect(fixtureValue(upgraded).type).toBe('spy_informant');
    expect(fixtureValue(upgraded).health).toBe(41);
    expect(fixtureValue(upgraded).experience).toBe(3);
    expect(fixtureValue(upgraded).hasActed).toBe(true);
    expect(fixtureValue(upgraded).movementPointsLeft).toBe(0);
    expect(fixtureValue(upgraded).id).toBe(source.id);
    expect(fixtureValue(upgraded).owner).toBe(source.owner);
    expect(fixtureValue(upgraded).position).toEqual(source.position);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(goldBefore - 25);
  });

  it('a refused upgrade takes no gold and changes nothing', () => {
    const { state } = setup();
    owned(state.civilizations, 'player').gold = 1;

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant');

    expect(result.upgraded).toBe(false);
    expect(result.state).toBe(state);
  });

  it('the unpaid primitive is not exported', async () => {
    const mod = await import('@/systems/unit-upgrade-system');
    expect(mod).not.toHaveProperty('applyUpgrade');
  });

  it('evaluates a legal upgrade with its cost and preserved-state preview', () => {
    const { state } = setup();
    owned(state.units, 'upgrade-unit').experience = 3;

    expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'spy_informant')).toMatchObject({
      canUpgrade: true,
      sourceType: 'spy_scout',
      targetType: 'spy_informant',
      cost: 25,
      preserved: {
        health: 41,
        experience: 3,
        movementPointsLeft: 0,
        hasActed: true,
      },
      missing: [],
    });
  });

  it.each(['explorer', 'standard', 'veteran'] as const)('keeps human upgrade legality identical on %s', challenge => {
    const { state } = setup();
    state.opponentChallenge = challenge;

    expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'spy_informant'))
      .toMatchObject({ canUpgrade: true, missing: [] });
  });

  it.each(['explorer', 'standard', 'veteran'] as const)('keeps Knight -> Cuirassier legality identical on %s', challenge => {
    const { state } = setup();
    state.opponentChallenge = challenge;
    owned(state.units, 'upgrade-unit').type = 'knight';
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'animal-husbandry', 'bronze-working', 'iron-forging', 'rifle-tactics', 'professional-army',
    ];
    grantTestResourceAccess(state, 'player', ['horses', 'iron']);
    // #1506 MR09: the upgrade now pays the target's full hard recipe, so the fixture carries stock.
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      player: {
        balances: {
          'resource:horses': { native: 10, imported: 0 },
          'resource:iron': { native: 10, imported: 0 },
        },
        reservations: [],
        incoming: [],
      },
    };

    expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'cuirassier'))
      .toMatchObject({ canUpgrade: true, targetType: 'cuirassier', missing: [] });
  });

  it('reports exact missing materials instead of a generic tech failure', () => {
    const { state } = setup();
    owned(state.units, 'upgrade-unit').type = 'knight';
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'animal-husbandry', 'bronze-working', 'iron-forging', 'rifle-tactics', 'professional-army',
    ];
    grantTestResourceAccess(state, 'player', ['horses', 'iron']);
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      player: {
        balances: {
          'resource:horses': { native: 4, imported: 0 },
          'resource:iron': { native: 2, imported: 0 },
        },
        reservations: [],
        incoming: [],
      },
    };

    const evaluation = evaluateUnitUpgrade(state, 'upgrade-unit', 'cuirassier');
    expect(evaluation.canUpgrade).toBe(false);
    expect(evaluation.missing).toContainEqual({
      kind: 'material', goodId: 'resource:horses', required: 10, available: 4, missing: 6,
    });
    expect(evaluation.missing).toContainEqual({
      kind: 'material', goodId: 'resource:iron', required: 10, available: 2, missing: 8,
    });
    expect(applyUnitUpgradeToState(state, 'upgrade-unit', 'cuirassier')).toEqual({
      state, upgraded: false, reason: 'missing-materials',
    });
  });

  it('pays a finite coal soft term on upgrade and leaves normal cost without coal', () => {
    const { state } = setup();
    owned(state.units, 'upgrade-unit').type = 'frigate';
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'steam-power', 'ironclad-warships',
    ];
    grantTestResourceAccess(state, 'player', ['coal']);
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      player: {
        balances: { 'resource:coal': { native: 5, imported: 0 } },
        reservations: [],
        incoming: [],
      },
    };

    const withCoal = evaluateUnitUpgrade(state, 'upgrade-unit', 'ironclad');
    expect(withCoal.canUpgrade).toBe(true);
    const upgraded = applyUnitUpgradeToState(state, 'upgrade-unit', 'ironclad');
    expect(upgraded.upgraded).toBe(true);
    expect(fixtureValue(upgraded.state.materialReservesByCiv!.player).balances['resource:coal'])
      .toEqual({ native: 0, imported: 0 });

    const noCoal = setup();
    owned(noCoal.state.units, 'upgrade-unit').type = 'frigate';
    owned(noCoal.state.civilizations, 'player').gold = 1000;
    owned(owned(noCoal.state.civilizations, 'player'), 'techState').completed = ['steam-power', 'ironclad-warships'];
    const withoutCoal = evaluateUnitUpgrade(noCoal.state, 'upgrade-unit', 'ironclad');
    expect(withoutCoal.cost).toBeGreaterThan(withCoal.cost);
  });

  it('spends the full target recipe and half-cost gold exactly once', () => {
    const { state } = setup();
    owned(state.units, 'upgrade-unit').type = 'knight';
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'animal-husbandry', 'bronze-working', 'iron-forging', 'rifle-tactics', 'professional-army',
    ];
    grantTestResourceAccess(state, 'player', ['horses', 'iron']);
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      player: {
        balances: {
          'resource:horses': { native: 10, imported: 0 },
          'resource:iron': { native: 10, imported: 0 },
        },
        reservations: [],
        incoming: [],
      },
    };

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'cuirassier');
    expect(result.upgraded).toBe(true);
    expect(fixtureValue(result.state.units['upgrade-unit']).type).toBe('cuirassier');
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(925);
    expect(fixtureValue(result.state.materialReservesByCiv!.player).balances).toEqual({
      'resource:horses': { native: 0, imported: 0 },
      'resource:iron': { native: 0, imported: 0 },
    });
    // The source state is untouched.
    expect(fixtureValue(state.units['upgrade-unit']).type).toBe('knight');
    expect(fixtureValue(state.civilizations.player).gold).toBe(1000);
  });

  it('reports every missing conjunctive target technology', () => {
    const { state } = setup();
    const target = TRAINABLE_UNITS.find(entry => entry.type === 'spy_informant')!;
    const original = target.requiredTechs;
    target.requiredTechs = ['disguise'];
    try {
      expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'spy_informant').missing)
        .toContainEqual({ kind: 'technology', techId: 'disguise' });
    } finally {
      target.requiredTechs = original;
    }
  });

  it('reports an overlapping source and target technology requirement only once', () => {
    const { state, city } = setup();
    owned(state.units, 'upgrade-unit').type = 'archer';
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    city.buildings = [];

    const missing = evaluateUnitUpgrade(state, 'upgrade-unit', 'crossbowman').missing;

    expect(missing.filter(requirement => requirement.kind === 'technology' && requirement.techId === 'tactics'))
      .toHaveLength(1);
    expect(missing).toContainEqual({ kind: 'resource', resource: 'copper' });
  });

  it('reports a full helicopter base for an explicit cross-domain upgrade fixture', () => {
    const { state, city } = setup();
    const definitions = TRAINABLE_UNITS.map(entry => entry.type === 'tank'
      ? { ...entry, obsoletedByTech: 'armored-tactics', upgradesTo: 'attack_helicopter' as const }
      : entry);
    owned(state.units, 'upgrade-unit').type = 'tank';
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['tank-warfare', 'armored-tactics', 'helicopter-warfare'];
    city.buildings = ['helicopter_base'];
    for (const id of ['helicopter-1', 'helicopter-2']) {
      state.units[id] = {
        ...fixtureValue(state.units['upgrade-unit']), id, type: 'attack_helicopter',
        airBase: { kind: 'city', cityId: city.id },
      };
      owned(state.civilizations, 'player').units.push(id);
    }

    expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'attack_helicopter', definitions).missing)
      .toContainEqual({ kind: 'air-base', reason: 'base-full' });
  });

  it('blocks the real Armored Car transition when the host Helicopter Base is full', () => {
    const { state, city } = setup();
    owned(state.units, 'upgrade-unit').type = 'armored_car' as any;
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['motorized-transport', 'helicopter-warfare'];
    city.buildings = ['helicopter_base'];
    for (const id of ['helicopter-1', 'helicopter-2']) {
      state.units[id] = { ...fixtureValue(state.units['upgrade-unit']), id, type: 'attack_helicopter', airBase: { kind: 'city', cityId: city.id } };
      owned(state.civilizations, 'player').units.push(id);
    }
    expect(evaluateUnitUpgrade(state, 'upgrade-unit', 'attack_helicopter').missing)
      .toContainEqual({ kind: 'air-base', reason: 'base-full' });
  });

  it('bases the real Armored Car successor at its host Helicopter Base', () => {
    const { state, city } = setup();
    owned(state.units, 'upgrade-unit').type = 'armored_car' as any;
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['motorized-transport', 'helicopter-warfare'];
    city.buildings = ['helicopter_base'];
    expect(applyUnitUpgradeToState(state, 'upgrade-unit', 'attack_helicopter').state.units['upgrade-unit'])
      .toMatchObject({ type: 'attack_helicopter', airBase: { kind: 'city', cityId: city.id } });
  });

  it('does not turn a land unit riding a docked transport into an aircraft still aboard it', () => {
    const { state, city } = setup();
    owned(state.units, 'upgrade-unit').type = 'armored_car' as any;
    owned(state.civilizations, 'player').gold = 1000;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['motorized-transport', 'helicopter-warfare'];
    city.buildings = ['helicopter_base'];
    owned(state.units, 'upgrade-unit').transportId = 'ship-1';
    state.units['ship-1'] = {
      ...fixtureValue(state.units['upgrade-unit']), id: 'ship-1', type: 'transport', transportId: undefined,
      cargoUnitIds: ['upgrade-unit'],
    };
    owned(state.civilizations, 'player').units.push('ship-1');
    assertCargoReciprocity(state);

    const evaluation = evaluateUnitUpgrade(state, 'upgrade-unit', 'attack_helicopter');
    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'attack_helicopter');

    // The aircraft is based at the city it was re-equipped in and leaves the ship's hold.
    expect(evaluation.canUpgrade).toBe(true);
    expect(result.upgraded).toBe(true);
    expect(fixtureValue(result.state.units['upgrade-unit']).transportId).toBeUndefined();
    expect(fixtureValue(result.state.units['upgrade-unit']).airBase).toEqual({ kind: 'city', cityId: city.id });
    expect(fixtureValue(result.state.units['ship-1']).cargoUnitIds).toEqual([]);
    assertCargoReciprocity(result.state);
    assertAirBaseIntegrity(result.state);
  });

  it('detaches an embarked land unit ashore when the docked transport would exceed cargo capacity after upgrade', () => {
    const { state } = setup();
    owned(state.units, 'upgrade-unit').transportId = 'ship-1';
    // A docked galley has cargoCapacity 0, so keeping the upgraded land unit aboard would violate capacity.
    state.units['ship-1'] = {
      ...fixtureValue(state.units['upgrade-unit']),
      id: 'ship-1',
      type: 'galley',
      transportId: undefined,
      cargoUnitIds: ['upgrade-unit'],
    };
    owned(state.civilizations, 'player').units.push('ship-1');

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant');

    expect(result.upgraded).toBe(true);
    expect(fixtureValue(result.state.units['upgrade-unit']).type).toBe('spy_informant');
    expect(fixtureValue(result.state.units['upgrade-unit']).transportId).toBeUndefined();
    expect(fixtureValue(result.state.units['ship-1']).cargoUnitIds).toEqual([]);
    assertCargoReciprocity(result.state);
  });

  it('upgrades canonically, deducts exact gold, preserves health, and consumes the action', () => {
    const { state } = setup();

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant');

    expect(result.upgraded).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(75);
    expect(result.state.units['upgrade-unit']).toMatchObject({
      type: 'spy_informant',
      health: 41,
      hasActed: true,
      movementPointsLeft: 0,
    });
  });

  it('rejects a noncanonical target and insufficient treasury without changing state', () => {
    const { state } = setup();
    expect(applyUnitUpgradeToState(state, 'upgrade-unit', 'tank')).toEqual({
      state,
      upgraded: false,
      reason: 'invalid-target',
    });
    owned(state.civilizations, 'player').gold = 24;
    expect(applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant')).toEqual({
      state,
      upgraded: false,
      reason: 'insufficient-gold',
    });
  });

  it('synchronizes a matching spy record and does not mutate its input', () => {
    const { state } = setup();
    owned(state.espionage, 'player').spies['upgrade-unit'] = makeTestSpy({
      id: 'upgrade-unit',
      unitType: 'spy_scout',
    });
    const before = structuredClone(state);

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'spy_informant');

    expect(state).toEqual(before);
    expect(fixtureValue(fixtureValue(result.state.espionage!.player).spies['upgrade-unit']).unitType)
      .toBe('spy_informant');
  });
});

// ─── Obsolescence helpers ───────────────────────────────────────────────────

function makeTestSpy(overrides: SpyFixtureOverrides = {}): Draft<Spy> {
  return draftOf(makeSpyFixture('spy1', 'player', { name: 'Agent Fox', status: 'embedded', ...overrides }));
}

// Minimal GameState where espionage-informants completes this turn.
// researchProgress = 80 = cost, so 80 + 0 >= 80 → completes with 0 science.
function makeObsolescenceState(overrides: {
  unitOnMap?: boolean;
  spyStatus?: 'embedded' | 'stationed' | 'on_mission';
} = {}): GameState {
  const civId = 'player';
  const status = overrides.spyStatus ?? 'embedded';
  const spy = status === 'on_mission'
    ? makeTestSpy({
      status, targetCivId: 'rival', targetCityId: 'rival-capital',
      currentMission: { type: 'scout_area', turnsRemaining: 1, turnsTotal: 1, targetCivId: 'rival', targetCityId: 'rival-capital' },
    })
    : makeTestSpy({ status });
  const mapUnit = {
    id: 'u1', type: 'spy_scout' as const, owner: civId,
    position: { q: 0, r: 0 }, health: 100, movementPointsLeft: 2,
    hasActed: false, hasMoved: false, experience: 0, isResting: false,
  };
  const settler = {
    id: 'survival-settler', type: 'settler' as const, owner: civId,
    position: { q: 1, r: 1 }, health: 100, movementPointsLeft: 0,
    hasActed: true, hasMoved: true, experience: 0, isResting: false,
  };
  return {
    turn: 1, era: 1, currentPlayer: civId, hotSeat: false,
    gameOver: false, winner: null,
    map: { width: 5, height: 5, tiles: {}, wrapsHorizontally: false, rivers: [] },
    units: overrides.unitOnMap ? { u1: mapUnit, [settler.id]: settler } : { [settler.id]: settler },
    cities: {},
    civilizations: {
      [civId]: {
        id: civId, name: 'Rome', color: '#c00', isHuman: true, civType: 'rome',
        cities: [], units: overrides.unitOnMap ? ['u1', settler.id] : [settler.id],
        techState: {
          completed: ['espionage-scouting'],
          currentResearch: 'espionage-informants',
          researchProgress: 80, // at cost threshold — completes with 0 science
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 },
        },
      },
    },
    espionage: {
      [civId]: { spies: { spy1: spy }, maxSpies: 2, counterIntelligence: {} },
    },
    barbarianCamps: {}, minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    embargoes: [], defensiveLeagues: [],
  } as unknown as GameState;
}

describe('obsolescence notifications', () => {
  it('emits unit:obsolete for map spy_scout when espionage-informants completes', () => {
    const state = makeObsolescenceState({ unitOnMap: true });
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('unit:obsolete', e => events.push(e));
    processTurn(state, bus);
    expect(events.length).toBeGreaterThan(0);
  });

  it('silently removes embedded spy_scout when espionage-informants completes', () => {
    const state = makeObsolescenceState({ spyStatus: 'embedded' });
    const bus = new EventBus();
    const next = processTurn(state, bus);
    const spies = Object.values(next.espionage?.['player']?.spies ?? {});
    expect(spies.filter(s => s.unitType === 'spy_scout')).toHaveLength(0);
  });

  it('silently removes stationed spy_scout when espionage-informants completes', () => {
    const state = makeObsolescenceState({ spyStatus: 'stationed' });
    const bus = new EventBus();
    const next = processTurn(state, bus);
    const spies = Object.values(next.espionage?.['player']?.spies ?? {});
    expect(spies.filter(s => s.unitType === 'spy_scout')).toHaveLength(0);
  });

  it('silently removes on_mission spy_scout when espionage-informants completes', () => {
    const state = makeObsolescenceState({ spyStatus: 'on_mission' });
    const bus = new EventBus();
    const next = processTurn(state, bus);
    const spies = Object.values(next.espionage?.['player']?.spies ?? {});
    expect(spies.filter(s => s.unitType === 'spy_scout')).toHaveLength(0);
  });
});

describe('an upgrade carries only the bonuses its new type would be trained with', () => {
  /** A player city on the starting tile holding one unit of `type`; every tech known, gold to spare. */
  function upgradeWorld(seed: string, type: Unit['type'], civType = 'mongolia') {
    const state = createNewGame(undefined, seed, 'small');
    const civ = owned(state.civilizations, 'player');
    civ.civType = civType;
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!;
    const city = foundCity(civ.id, anchor.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const unit = { ...anchor, id: 'upgrade-unit', type, movementBonus: undefined, hasActed: false };
    state.units = { [unit.id]: unit };
    civ.units = [unit.id];
    owned(civ, 'techState').completed = TECH_TREE.map(tech => tech.id);
    civ.gold = 100_000;
    return { state, city };
  }

  it('a Mongol horseman upgraded to a tank loses the mounted +1 (tanks are not mounted)', () => {
    const { state } = upgradeWorld('upgrade-mongol-tank', 'horseman');
    state.units['upgrade-unit'] = { ...state.units['upgrade-unit']!, movementBonus: 1 };

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'tank');

    expect(result.upgraded).toBe(true);
    expect(result.state.units['upgrade-unit']!.movementBonus ?? 0).toBe(0);
  });

  it('a Mongol beast handler upgraded to a war elephant gains the mounted +1 a trained one has', () => {
    const { state } = upgradeWorld('upgrade-mongol-elephant', 'beast_handler');

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'war_elephant');

    expect(result.upgraded).toBe(true);
    expect(result.state.units['upgrade-unit']!.movementBonus).toBe(1);
  });

  it('a non-Mongol upgrade gains no mounted bonus', () => {
    const { state } = upgradeWorld('upgrade-plain-elephant', 'beast_handler', 'egypt');
    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'war_elephant');
    expect(result.upgraded).toBe(true);
    expect(result.state.units['upgrade-unit']!.movementBonus ?? 0).toBe(0);
  });

  it('upgrades an aircraft in place even when its airfield is full', () => {
    const { state, city } = upgradeWorld('upgrade-full-airfield', 'biplane', 'egypt');
    state.cities[city.id] = { ...city, buildings: [...city.buildings, 'airfield'] };
    const base = { kind: 'city' as const, cityId: city.id };
    for (const id of ['upgrade-unit', 'wing-2', 'wing-3']) {
      state.units[id] = { ...state.units['upgrade-unit']!, id, airBase: base };
      if (!owned(state.civilizations, 'player').units.includes(id)) owned(state.civilizations, 'player').units.push(id);
    }

    const result = applyUnitUpgradeToState(state, 'upgrade-unit', 'wwii_fighter');

    // Three of three slots are taken, one of them by the very aircraft being upgraded.
    expect(result).toMatchObject({ upgraded: true });
    expect(result.state.units['upgrade-unit']).toMatchObject({ type: 'wwii_fighter', airBase: base });
  });

  it('rejects unit upgrade when the owning civilization is eliminated', () => {
    const { state } = upgradeWorld('upgrade-eliminated-civ', 'horseman');
    owned(state.civilizations, 'player').isEliminated = true;

    const evaluation = evaluateUnitUpgrade(state, 'upgrade-unit', 'tank');
    expect(evaluation.canUpgrade).toBe(false);
    expect(evaluation.missing).toEqual([{ kind: 'invalid-target' }]);
  });

  it('rejects unit upgrade when the unit is dead', async () => {
    const { canUpgradeUnit } = await import('@/systems/unit-upgrade-system');
    const { buildProductionCostContext } = await import('@/domain/cities/city-production-cost.queries');
    const { state: deadState, city: deadCity } = upgradeWorld('upgrade-dead-unit', 'horseman');
    owned(deadState.units, 'upgrade-unit').health = 0;
    expect(evaluateUnitUpgrade(deadState, 'upgrade-unit', 'tank')).toMatchObject({
      canUpgrade: false,
      missing: [{ kind: 'invalid-target' }],
    });
    expect(canUpgradeUnit(
      deadState.units['upgrade-unit']!,
      deadCity.id,
      deadState.cities,
      buildProductionCostContext(deadState, 'player', deadCity.id),
      1000,
    ).canUpgrade).toBe(false);

    const { state: nanGoldState, city: nanGoldCity } = upgradeWorld('upgrade-nan-gold', 'horseman');
    owned(nanGoldState.civilizations, 'player').gold = Number.NaN;
    const nanEval = evaluateUnitUpgrade(nanGoldState, 'upgrade-unit', 'tank');
    expect(nanEval.canUpgrade).toBe(false);
    expect(nanEval.missing.some(req => req.kind === 'gold' && req.available === 0)).toBe(true);
    expect(canUpgradeUnit(
      nanGoldState.units['upgrade-unit']!,
      nanGoldCity.id,
      nanGoldState.cities,
      buildProductionCostContext(nanGoldState, 'player', nanGoldCity.id),
      Number.NaN,
    ).canUpgrade).toBe(false);

    owned(deadState.units, 'upgrade-unit').health = Number.NaN;
    expect(evaluateUnitUpgrade(deadState, 'upgrade-unit', 'tank')).toMatchObject({
      canUpgrade: false,
      missing: [{ kind: 'invalid-target' }],
    });
    expect(canUpgradeUnit(
      deadState.units['upgrade-unit']!,
      deadCity.id,
      deadState.cities,
      buildProductionCostContext(deadState, 'player', deadCity.id),
      1000,
    ).canUpgrade).toBe(false);
  });
});


import { announced, EventBus, publish } from '@/kernel/event-bus';
import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, GameState, UnitType } from '@/core/types';
import {
  applyEconomyTurn,
  calculateCityBuildingMaintenance,
  calculateCivEconomy,
  calculateCivUnitMaintenance,
  calculateMaintenance,
  ECONOMY_RULES,
  economyStrainNotices,
  formatGoldHudText,
  getBuildingUpkeep,
  getEconomyStatusForCiv,
  getRushBuyQuote,
  getUnitUpkeep,
  normalizeEconomyStatus,
  projectCivGrossGold,
  settleGoldTransfers,
} from '@/domain/economy/economy.queries';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { addGoldBonuses } from '@/engine/turn/round-phases/per-civ/gold-bonuses';
import type { CivTurn } from '@/engine/turn/round-phases/per-civ/types';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { getEmpireFlatTechYields } from '@/domain/cities/tech-yields.queries';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import * as cityOutput from '@/domain/cities/city-output.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { getMajorCivBlockadeCityIds } from '@/domain/economy/blockade.queries';
import { CITY_LEVY_GOLD_BONUS } from '@/domain/governance/city-levy.queries';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function makeState(): WorkingState {
  const state = createNewGame(undefined, 'economy-test', 'small');
  const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
  city.id = 'capital';
  city.name = 'Capital';
  city.population = 2;
  city.maturity = 'outpost';
  city.buildings = [];
  city.productionQueue = [];
  city.productionProgress = 0;

  state.cities = { capital: city };
  owned(state.civilizations, 'player').cities = ['capital'];
  owned(state.civilizations, 'player').units = [];
  owned(state.civilizations, 'player').gold = 20;
  state.units = {};
  return state;
}

function city(state: GameState): Draft<City> {
  return owned(state.cities, 'capital');
}

function addUnitOfType(state: WorkingState, type: UnitType, id?: string): string {
  const unit = createUnit(type, 'player', city(state).position, state.idCounters);
  unit.id = id ?? unit.id;
  state.units[unit.id] = unit;
  owned(state.civilizations, 'player').units.push(unit.id);
  return unit.id;
}

function addUnits(state: WorkingState, count: number, type: UnitType = 'warrior'): void {
  for (let index = 0; index < count; index++) {
    addUnitOfType(state, type, `${type}-${index}`);
  }
}

describe('#1508 MR11 — atomic gold settlement', () => {
  it('applies every debit and credit only when all balances can cover them', () => {
    const state = createNewGame(undefined, 'market-settlement', 'small');
    const civs = Object.keys(state.civilizations);
    const buyer = civs[0]!;
    const seller = civs[1]!;
    owned(state.civilizations, buyer).gold = 50;
    owned(state.civilizations, seller).gold = 10;

    const settled = settleGoldTransfers(state, { [buyer]: 20 }, { [seller]: 15, [buyer]: 2 });
    expect(settled!.civilizations[buyer]!.gold).toBe(32);
    expect(settled!.civilizations[seller]!.gold).toBe(25);
    expect(state.civilizations[buyer]!.gold).toBe(50);

    expect(settleGoldTransfers(state, { [buyer]: 51 }, { [seller]: 51 })).toBeNull();
    expect(state.civilizations[buyer]!.gold).toBe(50);
  });
});

describe('economy maintenance', () => {
  it('keeps core buildings exempt; gives one free slot to first non-exempt building', () => {
    const state = makeState();
    city(state).buildings = [
      'herbalist',
      'workshop',
      'shrine',
      'barracks',
      'library',
      'granary',
      'marketplace',
      'forum',
      'temple',
      'monument',
    ];
    addUnits(state, 6);

    const maintenance = calculateMaintenance(state, 'player');
    const cityBreakdown = calculateCityBuildingMaintenance(state, 'capital');
    const unitBreakdown = calculateCivUnitMaintenance(state, 'player');

    // outpost pop=2 → 1 free slot: marketplace (lowest priority) covered, forum/temple/monument paid
    expect(maintenance.buildingUpkeep).toBe(3);
    expect(maintenance.paidBuildings).toBe(3);
    expect(maintenance.freeBuildings).toBe(7); // 6 exempt + 1 supported
    expect(maintenance.unitUpkeep).toBe(0);
    expect(maintenance.freeUnits).toBe(6);
    expect(cityBreakdown.supportUsed).toBe(1);
    expect(unitBreakdown.defenderSlotsUsed).toBe(2);
    expect(unitBreakdown.supportUsed).toBe(4);
  });

  it('exempts an obsolete building from upkeep with reason "obsolete" (#443)', () => {
    const state = makeState();
    city(state).buildings = ['cavalry-academy'];
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('tank-warfare');

    const breakdown = calculateCityBuildingMaintenance(state, 'capital');
    const row = breakdown.rows.find(r => r.id === 'cavalry-academy');

    expect(row?.upkeep).toBe(0);
    expect(row?.reason).toBe('obsolete');
  });

  it('charges normal upkeep for cavalry-academy before tank-warfare completes', () => {
    const state = makeState();
    city(state).buildings = ['cavalry-academy'];

    const breakdown = calculateCityBuildingMaintenance(state, 'capital');
    const row = breakdown.rows.find(r => r.id === 'cavalry-academy');

    expect(row?.reason).not.toBe('obsolete');
  });

  it('charges upkeep for all non-exempt buildings beyond the single free slot', () => {
    const state = makeState();
    city(state).buildings = [
      'herbalist',
      'workshop',
      'shrine',
      'barracks',
      'library',
      'granary',
      'marketplace',
      'forum',
      'temple',
      'monument',
      'forge',
      'observatory',
      'harbor',
    ];
    addUnits(state, 10);

    const maintenance = calculateMaintenance(state, 'player');

    // marketplace covered by 1 free slot; 6 non-exempt paid (forum+temple+monument@1 + forge+harbor+observatory@2)
    expect(maintenance.paidBuildings).toBe(6);
    expect(maintenance.buildingUpkeep).toBe(9);
    expect(maintenance.paidUnits).toBe(4);
    expect(maintenance.unitUpkeep).toBe(4);
  });

  it('spends free unit support on basic defenders before advanced specialists', () => {
    const state = makeState();
    addUnitOfType(state, 'war_hound', 'war-hound');
    addUnitOfType(state, 'shadow_warden', 'shadow-warden');
    addUnitOfType(state, 'musketeer', 'musketeer');
    addUnitOfType(state, 'swordsman', 'swordsman');
    addUnitOfType(state, 'pikeman', 'pikeman');
    addUnitOfType(state, 'warrior', 'warrior-extra');
    addUnitOfType(state, 'warrior', 'warrior');
    addUnitOfType(state, 'archer', 'archer');

    const breakdown = calculateCivUnitMaintenance(state, 'player');

    expect(breakdown.freeDefenderUnits.map(row => row.id)).toEqual(['archer', 'warrior']);
    expect(breakdown.paidUnits.map(row => row.id)).toContain('war-hound');
    expect(breakdown.paidUnits.map(row => row.id)).toContain('shadow-warden');
    expect(breakdown.upkeep).toBe(4);
  });

  it('treats Beast Handler Company as an advanced detection specialist for upkeep', () => {
    const state = makeState();
    addUnits(state, 2, 'warrior');
    addUnits(state, 8, 'musketeer');
    addUnitOfType(state, 'beast_handler', 'beast-handler');

    const breakdown = calculateCivUnitMaintenance(state, 'player');

    expect(breakdown.paidUnits).toContainEqual(expect.objectContaining({ id: 'beast-handler', upkeep: 2 }));
  });

  it('#1126: does not compute the unused base gold projection when grossGoldPerTurn is not overridden', () => {
    // calculateCivEconomy's own baseProjectedGross (projectCivGrossGold with no
    // pirate modifiers) is only ever READ to compute a delta when the caller
    // supplies options.grossGoldPerTurn -- every real production call site
    // (getRushBuyQuote, city-panel.ts, hud-controller.ts, quest-objective-
    // system.ts, pirate-actions.ts) omits it, so today that projection is
    // computed and immediately discarded on every single call. This counts
    // calculateProjectedCityYields calls (the cross-module function
    // projectCivGrossGold's own per-city loop calls) as a proxy, since
    // projectCivGrossGold itself is same-module to calculateCivEconomy and
    // cannot be spied on directly here.
    const state = makeState();
    addUnits(state, 3);
    let calls = 0;
    const orig = cityOutput.calculateProjectedCityYields;
    const spy = vi.spyOn(cityOutput, 'calculateProjectedCityYields').mockImplementation((...args) => {
      calls += 1;
      return orig(...args);
    });

    calculateCivEconomy(state, 'player');

    spy.mockRestore();
    // Exactly 1 city, so 1 call per projectCivGrossGold invocation. The
    // unused base projection must not run at all -- only the real one.
    expect(calls).toBe(1);
  });

  it('#1126: still computes both projections when grossGoldPerTurn IS overridden, for the delta', () => {
    const state = makeState();
    addUnits(state, 3);
    let calls = 0;
    const orig = cityOutput.calculateProjectedCityYields;
    const spy = vi.spyOn(cityOutput, 'calculateProjectedCityYields').mockImplementation((...args) => {
      calls += 1;
      return orig(...args);
    });

    calculateCivEconomy(state, 'player', { grossGoldPerTurn: 42 });

    spy.mockRestore();
    expect(calls).toBe(2);
  });

  it('projects and applies compact economy status without mutating the input state', () => {
    const state = makeState();
    city(state).buildings = ['marketplace'];
    addUnits(state, 10);

    const status = calculateCivEconomy(state, 'player');
    const result = applyEconomyTurn(state, 'player', status.grossGoldIncome);

    expect(fixtureValue(state.civilizations.player).gold).toBe(20);
    expect(fixtureValue(result.civilizations.player).gold).toBe(status.endingGold);
    expect(result.economyStatusByCiv?.player).toEqual({
      turn: state.turn,
      grossGoldIncome: status.grossGoldIncome,
      buildingMaintenance: status.buildingMaintenance,
      unitMaintenance: status.unitMaintenance,
      netGoldPerTurn: status.netGoldPerTurn,
      unpaidMaintenance: status.unpaidMaintenance,
      strainLevel: status.strainLevel,
    });
  });

  it('normalizes legacy status into the compact current save shape', () => {
    const status = normalizeEconomyStatus({
      grossGoldPerTurn: 1,
      maintenanceGoldPerTurn: 20,
      netGoldPerTurn: -19,
      unpaidMaintenance: 7,
      strainLevel: 'high',
      rushBuyDisabled: true,
      turn: 4,
    }, 'player', 9);

    expect(status).toEqual({
      turn: 4,
      grossGoldIncome: 1,
      buildingMaintenance: 20,
      unitMaintenance: 0,
      netGoldPerTurn: -19,
      unpaidMaintenance: 7,
      strainLevel: 'high',
    });
  });

  it('uses low, high, and critical strain thresholds consistently', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 17;

    const low = calculateCivEconomy(state, 'player', {
      grossGoldPerTurn: 0,
      maintenanceOverride: { buildingUpkeep: 0, unitUpkeep: 20 },
    });
    const high = calculateCivEconomy({ ...state, civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), gold: 15 } } }, 'player', {
      grossGoldPerTurn: 0,
      maintenanceOverride: { buildingUpkeep: 0, unitUpkeep: 20 },
    });
    const critical = calculateCivEconomy({ ...state, civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), gold: 10 } } }, 'player', {
      grossGoldPerTurn: 0,
      maintenanceOverride: { buildingUpkeep: 0, unitUpkeep: 20 },
    });

    expect(low.strainLevel).toBe('low');
    expect(high.strainLevel).toBe('high');
    expect(critical.strainLevel).toBe('critical');
  });

  it('emits strain events once per changed level or amount', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 0;
    addUnits(state, 40);
    const status = calculateCivEconomy(state, 'player', { grossGoldPerTurn: 0 });
    const bus = new EventBus();
    const listener = vi.fn();
    bus.on('economy:treasury-strain', listener);

    publish(bus, economyStrainNotices(undefined, status, 'player'));
    publish(bus, economyStrainNotices(status, status, 'player'));

    expect(status.strainLevel).toBe('critical');
    expect(status.unpaidMaintenance).toBeGreaterThan(0);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({
      civId: 'player',
      level: 'critical',
      netGoldPerTurn: status.netGoldPerTurn,
      unpaidMaintenance: status.unpaidMaintenance,
    });
  });
});

describe('rush buy', () => {
  it('blocks rush buy during high or critical treasury strain with a stable reason', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 0;
    city(state).productionQueue = ['workshop'];
    city(state).productionProgress = 2;
    addUnits(state, 40);

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('treasury-strain-too-high');
    expect(quote.status.strainLevel).toBe('critical');
  });

  it('allows low strain rush buy when the player can afford it', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 30;
    city(state).productionQueue = ['workshop'];
    city(state).productionProgress = 2;
    addUnits(state, 40);

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.status.strainLevel).toBe('low');
    expect(quote.available).toBe(true);
    expect(quote.itemId).toBe('workshop');
    expect(quote.cost).toBe(25);
  });

  it('#926: quotes the production-derived rush-buy price for Military Administration', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 113;
    city(state).productionQueue = ['military-administration'];

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(true);
    expect(quote.itemId).toBe('military-administration');
    expect(quote.cost).toBe(113);
  });

  it('#926: reduces the Military Administration quote when the queue has real progress', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 100;
    city(state).productionQueue = ['military-administration'];
    city(state).productionProgress = 5;

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(true);
    expect(quote.cost).toBe(100);
  });

  it('#926: refuses an unaffordable Military Administration rush buy without changing its quote', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 112;
    city(state).productionQueue = ['military-administration'];

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('not-enough-gold');
    expect(quote.cost).toBe(113);
  });

  it('blocks legendary wonder production regardless of treasury', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 999;
    city(state).productionQueue = ['legendary:oracle-of-delphi'];

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('wonders-cannot-be-bought');
  });

  it('blocks rush buying production in cities owned by another civilization', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 999;
    city(state).owner = 'ai-1';
    city(state).productionQueue = ['workshop'];

    const quote = getRushBuyQuote(state, 'player', 'capital');

    expect(quote.available).toBe(false);
    expect(quote.reason).toBe('not-owner');
  });

  it('records a bought national project exactly as a built one, so it cannot be queued twice (#1704)', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 9999;
    city(state).productionQueue = ['tribal_muster_ground'];
    const bus = new EventBus();
    const built = vi.fn();
    bus.on('city:national-project-built', built);

    const result = announced(bus, rushBuyActiveProduction(state, 'player', 'capital'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.cities.capital).buildings).toContain('tribal_muster_ground');
    expect(result.state.builtNationalProjects?.['player:tribal_muster_ground']).toMatchObject({ civId: 'player', cityId: 'capital' });
    expect(built).toHaveBeenCalledWith(expect.objectContaining({ civId: 'player', cityId: 'capital', buildingId: 'tribal_muster_ground' }));
    // The input state is untouched.
    expect(state.builtNationalProjects?.['player:tribal_muster_ground']).toBeUndefined();
  });

  it('executes rush buy through the shared economy system and refreshes economy status', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 100;
    city(state).productionQueue = ['workshop'];
    city(state).productionProgress = 2;
    const originalCounter = state.idCounters.nextUnitId;
    const bus = new EventBus();
    const buildingListener = vi.fn();
    bus.on('city:building-complete', buildingListener);

    const result = announced(bus, rushBuyActiveProduction(state, 'player', 'capital'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cost).toBe(25);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(75);
    expect(fixtureValue(result.state.cities.capital).buildings).toContain('workshop');
    expect(result.state.economyStatusByCiv?.player).toEqual(getEconomyStatusForCiv(result.state, 'player'));
    expect(fixtureValue(state.civilizations.player).gold).toBe(100);
    expect(state.idCounters.nextUnitId).toBe(originalCounter);
    expect(buildingListener).toHaveBeenCalledWith({ cityId: 'capital', buildingId: 'workshop' });
  });

  it('executes rush-bought unit training through the shared economy system', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 100;
    city(state).productionQueue = ['warrior'];
    const bus = new EventBus();
    const unitListener = vi.fn();
    bus.on('city:unit-trained', unitListener);

    const result = announced(bus, rushBuyActiveProduction(state, 'player', 'capital'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const trainedUnitIds = fixtureValue(result.state.civilizations.player).units;
    expect(trainedUnitIds).toHaveLength(1);
    expect(fixtureValue(result.state.units[fixtureValue(trainedUnitIds[0])]).type).toBe('warrior');
    expect(fixtureValue(result.state.cities.capital).productionQueue).toEqual([]);
    expect(unitListener).toHaveBeenCalledWith({ cityId: 'capital', unitType: 'warrior' });
  });

  // #1202: the buy path used to be a second, partial copy of unit completion. Everything the turn path applies at
  // completion (charges, barracks XP, wonder/tech adjustments, air basing, spy record) now comes from the same
  // `completeUnitProduction`, so a bought unit is the same unit.
  it('a rush-bought missionary carries its charges, exactly like a trained one (#1202)', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 500;
    city(state).productionQueue = ['missionary'];
    // A missionary trains from a temple; the turn drops one queued without it, so rush-buy refuses it too (#1934).
    city(state).buildings.push('temple');

    const result = rushBuyActiveProduction(state, 'player', 'capital');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const unit = result.state.units[fixtureValue(fixtureValue(result.state.civilizations.player).units[0])];
    expect(fixtureValue(unit).type).toBe('missionary');
    expect(fixtureValue(unit).chargesRemaining ?? 0).toBeGreaterThan(0);
  });

  it('a rush-bought land unit gets the barracks veteran bonus a trained one gets (#1202)', () => {
    const state = makeState();
    owned(state.civilizations, 'player').gold = 500;
    city(state).buildings = [...city(state).buildings, 'barracks'];
    city(state).productionQueue = ['warrior'];

    const result = rushBuyActiveProduction(state, 'player', 'capital');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.units[fixtureValue(fixtureValue(result.state.civilizations.player).units[0])]).experience).toBeGreaterThanOrEqual(10);
  });

  it('formats the HUD around net gold, not gross income', () => {
    const state = makeState();
    const status = calculateCivEconomy(state, 'player', {
      grossGoldPerTurn: 7,
      maintenanceOverride: { buildingUpkeep: 1, unitUpkeep: 1 },
    });

    expect(formatGoldHudText(status, 42)).toBe('42 (+5 net)');
  });
});

describe('#591 MR4 — Tithes gold', () => {
  it('adds +1 gold per foreign city following the tithes-boon religion, capped at TITHES_CAP', () => {
    const state = makeState();
    const withTithes: GameState = {
      ...state,
      religions: { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'tithes', foundedTurn: 1 } },
      cities: {
        ...state.cities,
        'foreign-1': { ...fixtureValue(state.cities.capital), id: 'foreign-1', owner: 'rival' },
        'foreign-2': { ...fixtureValue(state.cities.capital), id: 'foreign-2', owner: 'rival' },
      },
      cityFaith: {
        'foreign-1': { religionId: 'religion-player' },
        'foreign-2': { religionId: 'religion-player' },
      },
    };
    const withoutTithes = { ...withTithes, religions: {} };
    const gold = projectCivGrossGold(withTithes, 'player');
    const baseline = projectCivGrossGold(withoutTithes, 'player');
    expect(gold - baseline).toBe(2);
  });

  it('does not count own-civ follower cities toward Tithes', () => {
    const state = makeState();
    const withTithes: GameState = {
      ...state,
      religions: { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'tithes', foundedTurn: 1 } },
      cityFaith: { capital: { religionId: 'religion-player', isHolyCity: true } },
    };
    const withoutTithes = { ...withTithes, religions: {} };
    expect(projectCivGrossGold(withTithes, 'player') - projectCivGrossGold(withoutTithes, 'player')).toBe(0);
  });

  it('contributes 0 when the boon is not tithes', () => {
    const state = makeState();
    const withSerenity: GameState = {
      ...state,
      religions: { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'serenity', foundedTurn: 1 } },
      cities: { ...state.cities, 'foreign-1': { ...fixtureValue(state.cities.capital), id: 'foreign-1', owner: 'rival' } },
      cityFaith: { 'foreign-1': { religionId: 'religion-player' } },
    };
    const withoutReligion = { ...withSerenity, religions: {} };
    expect(projectCivGrossGold(withSerenity, 'player') - projectCivGrossGold(withoutReligion, 'player')).toBe(0);
  });

  it('caps at TITHES_CAP even with many foreign follower cities', () => {
    const state = makeState();
    const foreignCities: WorkingState['cities'] = {};
    const cityFaith: WorkingState['cityFaith'] = {};
    for (let i = 0; i < 15; i++) {
      foreignCities[`foreign-${i}`] = { ...fixtureValue(state.cities.capital), id: `foreign-${i}`, owner: 'rival' };
      cityFaith[`foreign-${i}`] = { religionId: 'religion-player' };
    }
    const withTithes: GameState = {
      ...state,
      religions: { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'tithes', foundedTurn: 1 } },
      cities: { ...state.cities, ...foreignCities },
      cityFaith,
    };
    const withoutTithes = { ...withTithes, religions: {} };
    expect(projectCivGrossGold(withTithes, 'player') - projectCivGrossGold(withoutTithes, 'player')).toBe(10);
  });
});

describe('the round credits the civ-wide gold the economy projection promises', () => {
  /**
   * The economy phase settles `grossGoldByCiv` (what the per-civ steps credited), not the
   * projection: any income the projection displays but no step credits is a phantom that
   * never reaches the treasury, while every economy surface (city panel, HUD projection,
   * rush-buy strain gate) claims it is being paid. These four were phantom — national-project
   * civ-wide gold, the Tithes boon, postal-service road gold, and connected-city rail gold —
   * each already counted by `projectCivGrossGold` and each never credited by `addGoldBonuses`.
   */
  function makeTurn(state: GameState, completedTechs: string[] = []): CivTurn {
    owned(owned(state.civilizations, 'player'), 'techState').completed = completedTechs;
    const civ = fixtureValue(state.civilizations.player);
    return {
      civId: 'player',
      civ,
      currentCivState: fixtureValue(civ),
      civDef: resolveCivDefinition(state, fixtureValue(civ).civType ?? ''),
      unitIdsAtTurnStart: [],
    };
  }

  function makeIncome(state: GameState) {
    return {
      totalGold: 0,
      authoritativeCityScience: {},
      baseGoldByCityId: {},
      empireFlatTechYields: getEmpireFlatTechYields(fixtureValue(state.civilizations.player).techState.completed),
    };
  }

  it('credits national-project civ-wide gold into the round income (road_corps: +1 gold)', () => {
    const state = makeState();
    state.builtNationalProjects = { 'player:road_corps': { civId: 'player', cityId: 'capital', eraBuilt: 1 } };
    const turn = makeTurn(state);

    // Prerequisite: the projection displays the promised income.
    const withoutNp = { ...state, builtNationalProjects: {} };
    const promised = projectCivGrossGold(state, 'player') - projectCivGrossGold(withoutNp, 'player');
    expect(promised).toBe(1);

    const income = makeIncome(state);
    addGoldBonuses(state, turn, income);
    expect(income.totalGold).toBe(promised);
  });

  it('credits the Tithes boon gold into the round income', () => {
    const state = makeState();
    const withTithes: GameState = {
      ...state,
      religions: { 'religion-player': { id: 'religion-player', name: 'Order of Test', ownerCivId: 'player', boon: 'tithes', foundedTurn: 1 } },
      cities: {
        ...state.cities,
        'foreign-1': { ...fixtureValue(state.cities.capital), id: 'foreign-1', owner: 'rival' },
        'foreign-2': { ...fixtureValue(state.cities.capital), id: 'foreign-2', owner: 'rival' },
      },
      cityFaith: {
        'foreign-1': { religionId: 'religion-player' },
        'foreign-2': { religionId: 'religion-player' },
      },
    };
    const turn = makeTurn(withTithes);

    // Prerequisite: the projection displays the promised income.
    const withoutTithes = { ...withTithes, religions: {} };
    const promised = projectCivGrossGold(withTithes, 'player') - projectCivGrossGold(withoutTithes, 'player');
    expect(promised).toBe(2);

    const income = makeIncome(withTithes);
    addGoldBonuses(withTithes, turn, income);
    expect(income.totalGold).toBe(promised);
  });

  it('credits postal-service road-tile gold into the round income', () => {
    const state = makeState();
    let roaded = 0;
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (roaded >= 3) break;
      tile.hasRoad = true;
      tile.owner = 'player';
      roaded++;
    }
    const turn = makeTurn(state, ['postal-service']);

    // Prerequisite: the projection displays the promised income.
    const withoutTech = { ...state, civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), techState: { ...fixtureValue(state.civilizations.player).techState, completed: [] } } } };
    const promised = projectCivGrossGold(state, 'player') - projectCivGrossGold(withoutTech, 'player');
    expect(promised).toBe(3);

    const income = makeIncome(state);
    addGoldBonuses(state, turn, income);
    expect(income.totalGold).toBe(promised);
  });

  it('credits connected-city rail gold into the round income', () => {
    const state = makeState();
    const second = foundCity('player', { q: 5, r: 2 }, state.map, state.idCounters);
    second.id = 'second';
    state.cities.second = second;
    owned(state.civilizations, 'player').cities.push('second');
    owned(state, 'map').tiles['3,2']!.hasRoad = true;
    owned(state, 'map').tiles['4,2']!.hasRoad = true;
    const turn = makeTurn(state, ['courier-network']);

    // Prerequisite: the projection displays the promised income (+1 per connected city).
    const withoutTech = { ...state, civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), techState: { ...fixtureValue(state.civilizations.player).techState, completed: [] } } } };
    const promised = projectCivGrossGold(state, 'player') - projectCivGrossGold(withoutTech, 'player');
    expect(promised).toBe(1);

    const income = makeIncome(state);
    addGoldBonuses(state, turn, income);
    expect(income.totalGold).toBe(promised);
  });

  it('credits the Imperial Levy gold into the round income (its unrest cost is already real)', () => {
    const state = makeState();
    city(state).buildings = ['marketplace'];
    state.cities.capital = { ...fixtureValue(state.cities.capital), levy: 'light' };
    const turn = makeTurn(state);

    // Prerequisite: the projection displays the promised income, and the levy's
    // unrest row is real (faction-pressure.ts), so the flat gold must settle too —
    // otherwise placing the levy pays unrest for nothing.
    const withoutLevy = { ...state, cities: { ...state.cities, capital: { ...fixtureValue(state.cities.capital), levy: undefined } } };
    const promised = projectCivGrossGold(state, 'player') - projectCivGrossGold(withoutLevy, 'player');
    expect(promised).toBe(CITY_LEVY_GOLD_BONUS);

    const income = makeIncome(state);
    addGoldBonuses(state, turn, income);
    expect(income.totalGold).toBe(promised);
  });
});

describe('pirate economy modifiers', () => {
  it('zeros routes involving a blockaded city and reduces that city gold once without changing food or production', () => {
    const state = makeState();
    city(state).buildings = ['marketplace'];
    const second = foundCity('player', { q: 7, r: 7 }, state.map, state.idCounters);
    second.id = 'second';
    state.cities.second = second;
    owned(state.civilizations, 'player').cities.push('second');
    owned(state, 'marketplace').tradeRoutes = [{
      id: 'route-1', fromCityId: 'second', toCityId: 'capital', goldPerTrip: 8, turnsPerTrip: 4,
    }];
    const yieldsBefore = calculateProjectedCityYields(state, 'capital');
    const base = projectCivGrossGold(state, 'player');
    const blockaded = projectCivGrossGold(state, 'player', {
      plunderByCiv: {}, blockadedCityIds: ['capital', 'capital'],
    });
    const routeIncome = 2;

    expect(base - blockaded).toBe(routeIncome + yieldsBefore.gold * 0.25);
    expect(calculateProjectedCityYields(state, 'capital')).toMatchObject({
      food: yieldsBefore.food,
      production: yieldsBefore.production,
    });
  });

  it('applies plunder to available treasury in both projection and settlement', () => {
    const state = makeState();
    const modifiers = { plunderByCiv: { player: 7 }, blockadedCityIds: [] };
    const status = calculateCivEconomy(state, 'player', { grossGoldPerTurn: 0, pirateModifiers: modifiers });
    const settled = applyEconomyTurn(state, 'player', 0, modifiers);

    expect(status.startingGold).toBe(13);
    expect(status.endingGold).toBe(13);
    expect(fixtureValue(settled.civilizations.player).gold).toBe(13);
    expect(fixtureValue(state.civilizations.player).gold).toBe(20);
  });
});

describe('major-civ naval blockade economy reuse (#1333)', () => {
  it('the derived major-civ blockade feeds the same blockadedCityIds consequence', () => {
    const state = makeState();
    city(state).buildings = ['marketplace'];
    for (const coord of [{ q: 3, r: 2 }, { q: 4, r: 2 }]) {
      const key = hexKey(coord);
      if (state.map.tiles[key]) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]), terrain: 'ocean' };
    }
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    for (const [id, position] of [['e1', { q: 3, r: 2 }], ['e2', { q: 4, r: 2 }]] as const) {
      const ship = createUnit('frigate', 'ai-1', position, state.idCounters);
      ship.id = id;
      state.units[id] = ship;
      owned(state.civilizations, 'ai-1').units.push(id);
    }

    const derivedIds = getMajorCivBlockadeCityIds(state);
    expect(derivedIds).toEqual(['capital']);
    const unblockaded = projectCivGrossGold(state, 'player', { plunderByCiv: {}, blockadedCityIds: [] });
    const derived = projectCivGrossGold(state, 'player', { plunderByCiv: {}, blockadedCityIds: derivedIds });
    const canonical = projectCivGrossGold(state, 'player', { plunderByCiv: {}, blockadedCityIds: ['capital'] });
    expect(derived).toBe(canonical);
    expect(derived).toBeLessThan(unblockaded);
  });
});

describe('Imperial Levy gold (#1338)', () => {
  it('adds the flat levy bonus through the one economy seam', () => {
    const state = makeState();
    city(state).buildings = ['marketplace'];
    const base = projectCivGrossGold(state, 'player');
    state.cities.capital = { ...fixtureValue(state.cities.capital), levy: 'light' };
    expect(projectCivGrossGold(state, 'player') - base).toBe(CITY_LEVY_GOLD_BONUS);
  });
});

describe('late-era unit and building upkeep scaling (#1830)', () => {
  const techEraById = new Map(TECH_TREE.map(tech => [tech.id, tech.era]));
  const unlockEraOf = (techRequired?: string | null, requiredTechs?: readonly string[], homeEra?: number): number => {
    let era = Math.max(1, homeEra ?? 1, techRequired ? (techEraById.get(techRequired) ?? 1) : 1);
    for (const req of requiredTechs ?? []) {
      era = Math.max(era, techEraById.get(req) ?? 1);
    }
    return era;
  };

  it('charges advanced upkeep for every Era 4+ trainable unit (never cheaper than a Swordsman)', () => {
    const swordsmanUpkeep = getUnitUpkeep('swordsman');
    expect(swordsmanUpkeep).toBe(ECONOMY_RULES.unitUpkeep.advanced);

    for (const sample of [
      'tank',
      'main_battle_tank',
      'battleship',
      'supercarrier',
      'stealth_bomber',
      'jet_fighter',
      'rocket_artillery',
      'missile_submarine',
      'spy_intelligence_officer',
      'spy_station_chief',
      'cyber_unit',
    ] as const) {
      expect(getUnitUpkeep(sample), `${sample} must pay advanced upkeep`).toBe(ECONOMY_RULES.unitUpkeep.advanced);
    }

    for (const unit of TRAINABLE_UNITS) {
      if (ECONOMY_RULES.freeUnitTypes.has(unit.type)) continue;
      if (unlockEraOf(unit.techRequired, unit.requiredTechs) >= ECONOMY_RULES.advancedMinEra) {
        expect(getUnitUpkeep(unit.type), `Era 4+ unit ${unit.type} must not drop to default upkeep`)
          .toBeGreaterThanOrEqual(swordsmanUpkeep);
      }
    }
  });

  it('charges advanced upkeep for every Era 4+ building outside coreFreeBuildings', () => {
    const forgeUpkeep = getBuildingUpkeep('forge');
    expect(forgeUpkeep).toBe(ECONOMY_RULES.buildingUpkeep.advanced);

    for (const building of Object.values(BUILDINGS)) {
      if (ECONOMY_RULES.coreFreeBuildings.has(building.id)) continue;
      if (unlockEraOf(building.techRequired, building.requiredTechs, building.nationalProject?.homeEra) >= ECONOMY_RULES.advancedMinEra) {
        expect(getBuildingUpkeep(building.id), `Era 4+ building ${building.id} must not drop to default upkeep`)
          .toBeGreaterThanOrEqual(forgeUpkeep);
      }
    }
  });

  it('bills paid late-era units and buildings at advanced upkeep in city/civ maintenance breakdowns', () => {
    const state = makeState();
    // Fill free unit slots (2 basic defenders + 4 general slots = 6) so modern units are paid.
    addUnits(state, 6, 'warrior');
    addUnitOfType(state, 'tank', 'modern-tank');
    addUnitOfType(state, 'stealth_bomber', 'modern-bomber');
    const unitBreakdown = calculateCivUnitMaintenance(state, 'player');
    expect(unitBreakdown.paidUnits).toContainEqual(expect.objectContaining({ id: 'modern-tank', upkeep: 2 }));
    expect(unitBreakdown.paidUnits).toContainEqual(expect.objectContaining({ id: 'modern-bomber', upkeep: 2 }));

    // Fill the 1 free building slot with marketplace, then check modern buildings pay 2 gold each.
    city(state).buildings = ['marketplace', 'bank', 'stock_exchange'];
    const buildingBreakdown = calculateCityBuildingMaintenance(state, 'capital');
    expect(buildingBreakdown.paidBuildings).toContainEqual(expect.objectContaining({ id: 'bank', upkeep: 2 }));
    expect(buildingBreakdown.paidBuildings).toContainEqual(expect.objectContaining({ id: 'stock_exchange', upkeep: 2 }));
  });

  it('rejects gold transfers involving an eliminated civilization or non-finite treasury', () => {
    const state = makeState();
    owned(state.civilizations, 'ai-1').isEliminated = true;
    expect(settleGoldTransfers(state, { player: 5 }, { 'ai-1': 5 })).toBeNull();
    expect(settleGoldTransfers(state, { 'ai-1': 5 }, { player: 5 })).toBeNull();

    const nanState = makeState();
    owned(nanState.civilizations, 'player').gold = Number.NaN;
    expect(settleGoldTransfers(nanState, { player: 10 }, { 'ai-1': 10 })).toBeNull();

    city(nanState).productionQueue = ['warrior'];
    city(nanState).productionProgress = Number.NaN;
    const rushQuote = getRushBuyQuote(nanState, 'player', 'capital');
    expect(rushQuote.available).toBe(false);
    expect(rushQuote.reason).toBe('not-enough-gold');
    expect(Number.isFinite(rushQuote.cost)).toBe(true);

    const econ = calculateCivEconomy(nanState, 'player', {
      pirateModifiers: { plunderByCiv: { player: Number.NaN }, blockadedCityIds: [] },
    });
    expect(Number.isFinite(econ.endingGold)).toBe(true);

    city(nanState).population = Number.NaN;
    city(nanState).buildings = ['marketplace', 'bank'];
    const nanPopBuilding = calculateCityBuildingMaintenance(nanState, 'capital');
    expect(Number.isFinite(nanPopBuilding.upkeep)).toBe(true);
    expect(normalizeEconomyStatus(undefined, 'player', Number.NaN).turn).toBe(0);
  });
});

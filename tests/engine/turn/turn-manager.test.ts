import { isWholeState } from '../../helpers/whole-state';
import { completeCivs } from '../../helpers/complete-civs';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { deriveGeneralCandidateSeed, finalizeOpponentRoundState, processTurn } from '@/engine/turn/turn-manager';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { CustomCivDefinition, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { createVisibilityMap } from '@/domain/visibility/sight.commands';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { getAvailableTechs, getEffectiveTechCost, getTechById } from '@/domain/research/tech.queries';
import { hexKey } from '@/kernel/hex-utils';
import * as movementModule from '@/domain/units/movement.commands';
import { getLegendaryWonderDefinition } from '@/domain/production/legendary-wonders.queries';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { calculateCityYields } from '@/domain/cities/city-yields.queries';
import { makeBreakawayFixture } from '../../systems/helpers/breakaway-fixture';
import { makeAutoExploreFixture } from '../../systems/helpers/auto-explore-fixture';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { planJourneyPath } from '@/domain/units/journey.queries';
import { deterministicCombatSeed, resolveCombat } from '@/domain/combat/combat.queries';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { createTechState } from '@/domain/research/research.commands';
import { processIndependentThreatPressure } from '@/systems/threat-pressure-system';
import { resolveCombatEra } from '@/domain/research/era-resolution.queries';
import { isWithinRangeOfNeuralRehabilitationCenter } from '@/domain/units/healing-bonus.queries';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { simTimeout } from '../../helpers/sim-timeout';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { owned, ownedAll, ownedAutonomy, ownedDiplomacy, ownedOpponentAI } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

const customCiv: CustomCivDefinition = {
  id: 'custom-sunfolk',
  name: 'Sunfolk',
  color: '#d9a441',
  leaderName: 'Aurelia',
  cityNames: ['Solara', 'Embergate', 'Sunspire', 'Goldmere', 'Dawnwatch', 'Auric'],
  primaryTrait: 'scholarly',
  temperamentTraits: ['diplomatic', 'trader'],
};

function createWrappedGrasslandMap(width: number, height: number): Draft<GameState['map']> {
  const tiles: Draft<GameState['map']['tiles']> = {};
  for (let q = 0; q < width; q++) {
    for (let r = 0; r < height; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r },
        terrain: 'grassland',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }
  }

  return {
    width,
    height,
    wrapsHorizontally: true,
    tiles,
    rivers: [],
  };
}

describe('processTurn', () => {
  // 2.3 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('leaves its frozen input untouched and never copies the whole state (#1934, #1976)', () => {
    let state = createNewGame({
      civType: 'rome', mapSize: 'small', opponentCount: 3, gameTitle: 'Owned world turn', seed: 'owned-world-turn',
    });
    for (let round = 0; round < 8; round += 1) {
      const before = structuredClone(state);
      const input = deepFreeze(state);
      const clone = vi.spyOn(globalThis, 'structuredClone');
      const result = processTurn(input, new EventBus());
      const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
      clone.mockRestore();
      expect(wholeStateCopies, `round ${round}`).toBe(0);
      assertSimulationEquivalent(input, before, `round ${round}: input untouched`);
      state = workingStateOf(result);
    }
    expect(state.turn).toBe(9);
  }, simTimeout(1_140));

  it('records a stable NetworkPlan resolution through the live owner-turn loop for player and AI owners', () => {
    const state = createNewGame('rome', 'network-plan-history-turn-loop', 'small');
    state.cities = {};
    for (const [civId, position] of [['player', { q: 2, r: 2 }], ['ai-1', { q: 5, r: 2 }]] as const) {
      const civ = owned(state.civilizations, civId);
      const city = foundCity(civId, position, state.map, state.idCounters);
      city.buildings = ['network_operations_center'];
      city.workedTiles = [];
      city.productionQueue = [];
      state.cities[city.id] = city;
      civ.cities = [city.id];
      owned(civ, 'techState').completed = ['quantum-computing'];
      ownedAutonomy(state, civId).plans[`${civId}-mesh`] = {
        id: `${civId}-mesh`, ownerCivId: civId, definitionId: 'research-mesh',
        source: { kind: 'city', cityId: city.id }, target: { kind: 'city', cityId: city.id },
        status: 'active', createdTurn: state.turn, nextResolutionTurn: state.turn, warnedTurn: null,
      };
    }

    const result = processTurn(state, new EventBus());

    expect(result.legendaryWonderHistory?.networkPlanResolutions).toEqual(expect.arrayContaining([
      expect.objectContaining({ civId: 'player', planId: 'player-mesh', stable: true, turn: 1 }),
      expect.objectContaining({ civId: 'ai-1', planId: 'ai-1-mesh', stable: true, turn: 1 }),
    ]));
  });

  it('applies Precision Gene Editing healing from a nearby Neural Rehabilitation Center during the owner turn', () => {
    const state = createNewGame('rome', 'precision-gene-healing', 'small');
    const civ = owned(state.civilizations, 'player');
    const unitId = civ.units[0]!;
    const city = foundCity('player', state.units[unitId]!.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    owned(state, 'map').tiles[hexKey(city.position)]!.owner = 'player';
    city.buildings = [...city.buildings, 'neural_rehabilitation_center'];
    owned(civ, 'techState').completed = ['precision-gene-editing'];
    state.units[unitId] = { ...state.units[unitId]!, position: city.position, health: 50 };
    expect(isWithinRangeOfNeuralRehabilitationCenter(state, 'player', city.position, 1)).toBe(true);

    const next = processTurn(state, new EventBus());

    expect(fixtureValue(next.civilizations.player).techState.completed).toContain('precision-gene-editing');
    expect(isWithinRangeOfNeuralRehabilitationCenter(next, 'player', city.position, 1)).toBe(true);
    expect(next.units[unitId]!.health).toBe(75);
  });
  it('a degraded unit does not receive passive healing even when idle (#544)', () => {
    const state = createNewGame('rome', 'land-supply-heal-gate', 'small');
    const civ = state.civilizations.player;
    const unitId = fixtureValue(civ).units[0]!;
    state.units[unitId] = {
      ...state.units[unitId]!,
      health: 50,
      hasMoved: false,
      hasActed: false,
      landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    };

    const next = processTurn(state, new EventBus());

    expect(next.units[unitId]!.health).toBe(50);
  });

  it('a fully-supplied idle unit still receives normal passive healing (no regression from the #544 gate)', () => {
    const state = createNewGame('rome', 'land-supply-heal-gate-control', 'small');
    const civ = state.civilizations.player;
    const unitId = fixtureValue(civ).units[0]!;
    state.units[unitId] = { ...state.units[unitId]!, health: 50, hasMoved: false, hasActed: false };

    const next = processTurn(state, new EventBus());

    expect(next.units[unitId]!.health).toBeGreaterThan(50);
  });

  it('clears a submarine\'s revealedThisTurn flag through a real processTurn cycle (#542)', () => {
    const state = createNewGame('rome', 'submarine-reveal-turn-reset', 'small');
    const civ = owned(state.civilizations, 'player');
    const unitId = civ.units[0]!;
    state.units[unitId] = {
      ...state.units[unitId]!,
      type: 'submarine',
      revealedThisTurn: true,
    };
    const settler = createUnit('settler', 'player', { q: 1, r: 1 }, state.idCounters);
    state.units[settler.id] = settler;
    civ.units.push(settler.id);

    const next = processTurn(state, new EventBus());

    expect(next.units[unitId]?.revealedThisTurn).toBeUndefined();
  });

  it('heals qualifying armor only in each two-human hot-seat player’s own Tank Depot city', () => {
    const state = createNewGame('rome', 'tank-depot-healing', 'small');
    owned(state.civilizations, 'ai-1').isHuman = true;
    for (const [civId, position] of [['player', { q: 2, r: 2 }], ['ai-1', { q: 5, r: 2 }]] as const) {
      const civ = owned(state.civilizations, civId);
      const city = foundCity(civId, position, state.map, state.idCounters);
      city.buildings = ['tank_depot'];
      state.cities[city.id] = city;
      civ.cities = [city.id];
      owned(state, 'map').tiles[hexKey(position)]!.owner = civId;
      const unitId = civ.units[0]!;
      state.units[unitId] = { ...state.units[unitId]!, type: 'tank', position, health: 50 };
    }
    const result = processTurn(state, new EventBus());
    expect(result.civilizations['ai-1']!.isHuman).toBe(true);
    expect(result.units[fixtureValue(state.civilizations.player).units[0]!]!.health).toBe(75);
    expect(result.units[state.civilizations['ai-1']!.units[0]!]!.health).toBe(75);
  });
  it('uses per-human pressure only on the enabled completed-round path', () => {
    const state = createNewGame(undefined, 'per-human-pressure', 'small');
    state.turn = 30;
    state.era = 3;
    state.barbarianCamps = {};
    state.units = {};
    state.map = {
      width: 20,
      height: 1,
      wrapsHorizontally: false,
      rivers: [],
      tiles: Object.fromEntries(Array.from({ length: 20 }, (_, q) => [
        `${q},0`,
        {
          coord: { q, r: 0 },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: q < 5 ? 'player' : q > 9 && q < 15 ? 'ai-1' : null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
          regionKey: 'continent-0',
        },
      ])),
    };
    const secondHuman = owned(state.civilizations, 'ai-1');
    secondHuman.isHuman = true;
    secondHuman.isEliminated = false;
    const playerCity = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    const secondCity = foundCity('ai-1', { q: 10, r: 0 }, state.map, state.idCounters);
    playerCity.workedTiles = [];
    playerCity.productionQueue = [];
    secondCity.workedTiles = [];
    secondCity.productionQueue = [];
    state.cities = { [playerCity.id]: playerCity, [secondCity.id]: secondCity };
    state.resurgentCampCooldownByCivLandmass = { 'player:continent-0': 999 };
    owned(state.civilizations, 'player').cities = [playerCity.id];
    owned(state.civilizations, 'player').units = [];
    secondHuman.cities = [secondCity.id];
    secondHuman.units = [];
    for (const civ of ownedAll(state.civilizations)) {
      const regionKeys = civ.cities.flatMap(cityId => {
        const city = state.cities[cityId];
        const regionKey = city ? state.map.tiles[hexKey(city.position)]?.regionKey : undefined;
        return regionKey ? [regionKey] : [];
      });
      civ.lastCombatTurnByLandmass = Object.fromEntries(
        regionKeys.map(regionKey => [regionKey, civ.id === 'ai-1' ? 0 : state.turn]),
      );
    }
    expect(Object.values(processIndependentThreatPressure(
      structuredClone(state),
      new EventBus(),
    ).barbarianCamps).some(camp => camp.resurgent)).toBe(true);

    const result = processTurn(structuredClone(state), new EventBus());

    expect(Object.values(result.barbarianCamps).some(camp => camp.resurgent)).toBe(true);
    expect(fixtureValue(result.opponentAI!.pressureByCiv['ai-1']).activeIndependentThreatIds)
      .toEqual(expect.arrayContaining([expect.stringMatching(/^barbarian:camp-/)]));
  });

  it('increments the turn counter', () => {
    const state = createNewGame(undefined, 'turn-test');
    const bus = new EventBus();
    const newState = processTurn(state, bus);
    expect(newState.turn).toBe(2);
  });

  it('resets unit movement points', () => {
    const state = createNewGame(undefined, 'turn-test');
    const bus = new EventBus();
    const unitId = Object.keys(state.units)[0];
    owned(state.units, fixtureValue(unitId)).movementPointsLeft = 0;
    owned(state.units, fixtureValue(unitId)).hasMoved = true;

    const newState = processTurn(state, bus);
    const unit = fixtureValue(newState.units[fixtureValue(unitId)]);
    expect(unit.hasMoved).toBe(false);
    expect(unit.movementPointsLeft).toBeGreaterThan(0);
  });

  it('emits turn:start and turn:end events', () => {
    const state = createNewGame(undefined, 'turn-test');
    const bus = new EventBus();
    const startListener = vi.fn();
    const endListener = vi.fn();
    bus.on('turn:start', startListener);
    bus.on('turn:end', endListener);

    processTurn(state, bus);
    expect(endListener).toHaveBeenCalled();
    expect(startListener).toHaveBeenCalled();
  });

  it('processes city production', () => {
    const state = createNewGame(undefined, 'turn-test');
    const bus = new EventBus();

    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    state.cities[city.id] = { ...city, productionQueue: ['warrior'], productionProgress: 999 };
    owned(state.civilizations, 'player').cities.push(city.id);
    const warriors = (units: typeof state.units) => Object.values(units)
      .filter(unit => unit.owner === 'player' && unit.type === 'warrior').length;

    const newState = processTurn(state, bus);
    expect(warriors(newState.units)).toBe(warriors(state.units) + 1);
    expect(newState.cities[city.id]!.productionQueue).toEqual([]);
  });

  it('stores net economy status and applies maintenance during turn processing', () => {
    const state = createNewGame(undefined, 'turn-economy', 'small');
    const bus = new EventBus();
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    city.id = 'capital';
    city.population = 2;
    city.buildings = ['marketplace'];
    city.workedTiles = [];
    city.productionQueue = [];
    state.cities = { capital: city };
    owned(state.civilizations, 'player').cities = ['capital'];
    owned(state.civilizations, 'player').units = [];
    state.units = {};
    owned(state.civilizations, 'player').gold = 20;

    const result = processTurn(state, bus);
    const status = result.economyStatusByCiv?.player;

    expect(status).toBeDefined();
    expect(status!.netGoldPerTurn).toBe(status!.grossGoldIncome - status!.buildingMaintenance - status!.unitMaintenance);
    expect(fixtureValue(result.civilizations.player).gold).toBe(Math.max(0, 20 + status!.netGoldPerTurn));
    expect(fixtureValue(state.civilizations.player).gold).toBe(20);
  });

  it('caps gold at zero and emits critical treasury strain when upkeep cannot be paid', () => {
    const state = createNewGame(undefined, 'turn-economy-critical', 'small');
    const bus = new EventBus();
    const listener = vi.fn();
    bus.on('economy:treasury-strain', listener);
    const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
    city.id = 'capital';
    city.population = 1;
    city.workedTiles = [];
    city.productionQueue = [];
    state.cities = { capital: city };
    owned(state.civilizations, 'player').cities = ['capital'];
    owned(state.civilizations, 'player').units = [];
    state.units = {};
    owned(state.civilizations, 'player').gold = 0;
    for (let index = 0; index < 40; index++) {
      const unit = createUnit('warrior', 'player', city.position, state.idCounters);
      state.units[unit.id] = unit;
      owned(state.civilizations, 'player').units.push(unit.id);
    }

    const result = processTurn(state, bus);

    expect(fixtureValue(result.civilizations.player).gold).toBe(0);
    expect(fixtureValue(result.economyStatusByCiv?.player).strainLevel).toBe('critical');
    expect(fixtureValue(result.economyStatusByCiv?.player).unpaidMaintenance).toBeGreaterThan(0);
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ civId: 'player', level: 'critical' }));
  }, simTimeout(300));

  it('applies occupied-city penalties and decrements the occupation timer during turn processing', () => {
    const state = createNewGame(undefined, 'occupied-turn', 'small');
    const bus = new EventBus();
    const city = foundCity('player', { q: 1, r: 0 }, state.map, mkC());
    city.id = 'athens';
    city.population = 4;
    city.buildings = ['granary'];
    city.productionQueue = ['library'];
    city.productionProgress = 0;
    city.occupation = { originalOwnerId: 'ai-1', turnsRemaining: 8 };
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];

    const baseProduction = calculateCityYields(city, state.map).production;
    const result = processTurn(state, bus);

    expect(fixtureValue(result.cities.athens).occupation?.turnsRemaining).toBe(7);
    expect(fixtureValue(result.cities.athens).productionProgress).toBe(Math.floor(baseProduction * 0.5));
  });

  it('emits city:production-item-dropped once per dropped item, including a coastal double-drop in one call', () => {
    const state = createNewGame(undefined, 'turn-dropped-item', 'small');
    const bus = new EventBus();
    const listener = vi.fn();
    bus.on('city:production-item-dropped', listener);

    const inlandTile = Object.values(state.map.tiles).find(t =>
      t.terrain === 'grassland' &&
      !Object.values(state.map.tiles).some(n =>
        Math.abs(n.coord.q - t.coord.q) <= 1 &&
        Math.abs(n.coord.r - t.coord.r) <= 1 &&
        (n.terrain === 'ocean' || n.terrain === 'coast')
      )
    )!;
    const city = foundCity('player', inlandTile.coord, state.map, mkC());
    city.id = 'inland-city';
    city.productionQueue = ['harbor', 'transport'];
    city.productionProgress = 0;
    state.cities = { [city.id]: city };
    owned(state.civilizations, 'player').cities = [city.id];
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('harbor-tech', 'galleys');

    processTurn(state, bus);

    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenNthCalledWith(1, {
      cityId: 'inland-city', itemId: 'harbor', itemKind: 'building', reason: 'coastal-access-lost',
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      cityId: 'inland-city', itemId: 'transport', itemKind: 'unit', reason: 'coastal-access-lost',
    });
  });

  it('does not emit city:production-item-dropped when nothing drops (negative)', () => {
    const state = createNewGame(undefined, 'turn-no-drop', 'small');
    const bus = new EventBus();
    const listener = vi.fn();
    bus.on('city:production-item-dropped', listener);
    const city = foundCity('player', { q: 2, r: 2 }, state.map, mkC());
    city.id = 'capital';
    city.productionQueue = [];
    state.cities = { capital: city };
    owned(state.civilizations, 'player').cities = ['capital'];

    processTurn(state, bus);

    expect(listener).not.toHaveBeenCalled();
  });

  it('processes minor civ turn phase', () => {
    const state = createNewGame(undefined, 'turn-mc', 'small');
    const bus = new EventBus();
    expect(Object.keys(state.minorCivs).length).toBeGreaterThan(0);

    const result = processTurn(state, bus);
    expect(Object.keys(result.minorCivs).length).toBeGreaterThan(0);
  });

  it('emits territory tile-flipped events during turn territory recalculation', () => {
    const state = createNewGame(undefined, 'turn-territory-flip-event', 'small');
    state.cities = {};
    state.units = {};
    state.barbarianCamps = {};
    state.minorCivs = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];
    owned(state.civilizations, 'ai-1').cities = [];
    owned(state.civilizations, 'ai-1').units = [];
    const holder = foundCity('player', { q: 6, r: 6 }, state.map, mkC());
    const challenger = foundCity('ai-1', { q: 9, r: 6 }, state.map, mkC());
    holder.id = 'holder-city';
    challenger.id = 'challenger-city';
    const overlap = { q: 8, r: 6 };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 6, maturity: 'town', buildings: ['shrine'], ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [holder.id];
    owned(state.civilizations, 'ai-1').cities = [challenger.id];
    owned(state, 'map').tiles[hexKey(overlap)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])),
      terrain: 'grassland',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };
    const bus = new EventBus();
    const tileFlipped = vi.fn();
    bus.on('territory:tile-flipped', tileFlipped);

    processTurn(state, bus);

    expect(tileFlipped).toHaveBeenCalledWith(expect.objectContaining({
      coord: overlap,
      previousOwner: 'player',
      newOwner: 'ai-1',
      improvement: 'farm',
      constructionCancelled: false,
    }));
  });

  it('advances cultural frontier pressure during turn processing before a tile flips', () => {
    const state = createNewGame(undefined, 'turn-territory-frontier-progress', 'small');
    state.cities = {};
    state.units = {};
    state.barbarianCamps = {};
    state.minorCivs = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];
    owned(state.civilizations, 'ai-1').cities = [];
    owned(state.civilizations, 'ai-1').units = [];
    const holder = foundCity('player', { q: 6, r: 6 }, state.map, mkC());
    const challenger = foundCity('ai-1', { q: 9, r: 6 }, state.map, mkC());
    holder.id = 'frontier-holder';
    challenger.id = 'frontier-challenger';
    const overlap = { q: 8, r: 6 };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [holder.id];
    owned(state.civilizations, 'ai-1').cities = [challenger.id];
    owned(state, 'map').tiles[hexKey(overlap)] = { ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])), terrain: 'grassland', owner: 'player' };

    const result = processTurn(state, new EventBus());

    expect(result.territoryFrontiers?.[hexKey(overlap)]).toEqual(expect.objectContaining({
      holderCivId: 'player',
      challengerCivId: 'ai-1',
      holderCityId: holder.id,
      challengerCityId: challenger.id,
    }));
  });

  it('emits a territory event when frontier progress reaches a tile flip', () => {
    const state = createNewGame(undefined, 'turn-territory-frontier-flip-event', 'small');
    state.cities = {};
    state.units = {};
    state.barbarianCamps = {};
    state.minorCivs = {};
    owned(state.civilizations, 'player').cities = [];
    owned(state.civilizations, 'player').units = [];
    owned(state.civilizations, 'ai-1').cities = [];
    owned(state.civilizations, 'ai-1').units = [];
    const holder = foundCity('player', { q: 6, r: 6 }, state.map, mkC());
    const challenger = foundCity('ai-1', { q: 9, r: 6 }, state.map, mkC());
    holder.id = 'frontier-event-holder';
    challenger.id = 'frontier-event-challenger';
    const overlap = { q: 8, r: 6 };
    state.cities[holder.id] = { ...holder, population: 2, maturity: 'outpost', ownedTiles: [overlap] };
    state.cities[challenger.id] = { ...challenger, population: 3, maturity: 'outpost', ownedTiles: [] };
    owned(state.civilizations, 'player').cities = [holder.id];
    owned(state.civilizations, 'ai-1').cities = [challenger.id];
    owned(state, 'map').tiles[hexKey(overlap)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(overlap)])),
      terrain: 'grassland',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };
    state.territoryFrontiers = {
      [hexKey(overlap)]: {
        coord: overlap,
        holderCivId: 'player',
        challengerCivId: 'ai-1',
        holderCityId: holder.id,
        challengerCityId: challenger.id,
        progress: 9,
        trend: 'likely-to-flip',
        reason: 'ai-1 cultural pressure is challenging player.',
      },
    };
    const bus = new EventBus();
    const tileFlipped = vi.fn();
    bus.on('territory:tile-flipped', tileFlipped);

    const result = processTurn(state, bus);

    expect(fixtureValue(result.map.tiles[hexKey(overlap)]).owner).toBe('ai-1');
    expect(tileFlipped).toHaveBeenCalledWith(expect.objectContaining({
      coord: overlap,
      previousOwner: 'player',
      newOwner: 'ai-1',
      improvement: 'farm',
      constructionCancelled: false,
    }));
  });

  it('awards barbarian units experience when they defeat a player unit during turn processing', () => {
    const state = createNewGame(undefined, 'barbarian-reward', 'small');
    state.turn = 5;
    state.units = {
      'barb-1': {
        id: 'barb-1',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 1, r: 0 },
        movementPointsLeft: 2,
        health: 60,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
      'player-1': {
        id: 'player-1',
        type: 'warrior',
        owner: 'player',
        position: { q: 0, r: 0 },
        movementPointsLeft: 0,
        health: 1,
        experience: 0,
        hasMoved: true,
        hasActed: false,
        isResting: false,
      },
    };
    owned(state.civilizations, 'player').units = ['player-1'];
    const survivalSettler = createUnit('settler', 'player', { q: 0, r: 1 }, state.idCounters);
    survivalSettler.id = 'player-survival-settler';
    survivalSettler.hasActed = true;
    survivalSettler.movementPointsLeft = 0;
    state.units[survivalSettler.id] = survivalSettler;
    owned(state.civilizations, 'player').units.push(survivalSettler.id);
    state.barbarianCamps = {
      camp: { id: 'camp', position: { q: 2, r: 0 }, strength: 5, spawnCooldown: 99 },
    };

    const result = processTurn(state, new EventBus());

    expect(result.units['player-1']).toBeUndefined();
    expect(fixtureValue(result.units['barb-1']).experience).toBeGreaterThan(0);
    expect(fixtureValue(result.civilizations.player).units).not.toContain('player-1');
  });

  it('persists wrapped minor-civ proximity reveal on the returned turn state', () => {
    const state = createNewGame(undefined, 'minor-civ-wrap-visibility', 'small');
    state.map = createWrappedGrasslandMap(5, 4);
    state.units = {};
    state.cities = {};
    state.minorCivs = {};

    for (const civ of ownedAll(state.civilizations)) {
      civ.units = [];
      civ.cities = [];
      civ.visibility = createVisibilityMap();
    }
    const settler = createUnit('settler', 'player', { q: 1, r: 1 }, state.idCounters);
    state.units[settler.id] = settler;
    owned(state.civilizations, 'player').units = [settler.id];

    owned(owned(state.civilizations, 'player'), 'visibility').tiles['4,1'] = 'fog';

    const minorCity = foundCity('mc-geneva', { q: 0, r: 1 }, state.map, mkC());
    minorCity.id = 'city-geneva';
    minorCity.name = 'Geneva';
    minorCity.owner = 'mc-geneva';
    state.cities[minorCity.id] = minorCity;
    state.minorCivs['mc-geneva'] = {
      id: 'mc-geneva',
      definitionId: 'geneva',
      cityId: minorCity.id,
      units: [],
      diplomacy: createDiplomacyState(['player', 'mc-geneva'], 'mc-geneva'),
      activeQuests: {},
      chainStatusByCiv: {},
      questCooldownUntilByCiv: {},
      lastNotifiedStatusByCiv: {},
      isDestroyed: false,
      garrisonCooldown: 0,
      lastEraUpgrade: 0,
    };

    const result = processTurn(state, new EventBus());

    expect(getVisibility(fixtureValue(result.civilizations.player).visibility, { q: 0, r: 1 })).toBe('visible');
  });

  it('advances research progress when a city exists and tech is selected', () => {
    const state = createNewGame(undefined, 'turn-research', 'small');
    const bus = new EventBus();

    // Found a city for the player so they produce science
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = city;
    fixtureValue(playerCiv).cities.push(city.id);

    // Select the first available tech
    const available = getAvailableTechs(fixtureValue(playerCiv).techState);
    owned(fixtureValue(playerCiv), 'techState').currentResearch = fixtureValue(available[0]).id;
    owned(fixtureValue(playerCiv), 'techState').researchProgress = 0;

    const newState = processTurn(state, bus);
    expect(fixtureValue(newState.civilizations.player).techState.researchProgress).toBeGreaterThan(0);
  });

  it('carries research overflow into the queued successor and emits exactly one completion per turn (MR4, #917)', () => {
    let state = createNewGame(undefined, 'turn-research-overflow', 'small');
    state.currentPlayer = 'player';
    const bus = new EventBus();
    const completions: string[] = [];
    const events: Array<{ techId: string; carriedProgress?: number; carriedIntoTechId?: string | null }> = [];
    bus.on('tech:completed', p => {
      if (p.civId !== 'player') return;
      completions.push(p.techId);
      events.push({ techId: p.techId, carriedProgress: p.carriedProgress, carriedIntoTechId: p.carriedIntoTechId });
    });

    const playerCiv = owned(state.civilizations, 'player');
    const city = foundCity('player', fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position, state.map, mkC());
    state.cities[city.id] = city;
    fixtureValue(playerCiv).cities.push(city.id);

    const fireCost = getEffectiveTechCost(getTechById('fire')!, []);
    owned(fixtureValue(playerCiv), 'techState').currentResearch = 'fire';
    // Sits above cost going in, as it would after a strong science turn, so the
    // carried overflow is deterministic regardless of this small city's rate.
    owned(fixtureValue(playerCiv), 'techState').researchProgress = fireCost + 10;
    owned(fixtureValue(playerCiv), 'techState').researchQueue = ['writing', 'wheel'];

    // Turn 1: fire completes; leftover science carries into writing immediately.
    state = workingStateOf(processTurn(state, bus));
    let techState = fixtureValue(state.civilizations.player).techState;
    expect(completions).toEqual(['fire']);
    expect(techState.completed).toContain('fire');
    expect(techState.currentResearch).toBe('writing');
    expect(techState.researchQueue).toEqual(['wheel']);
    expect(techState.researchProgress).toBeGreaterThanOrEqual(10); // carried overflow visible now
    expect(completions).not.toContain('writing');
    // The completion event reports where the overflow went, so presentation can
    // tell the player their science was not wasted.
    expect(fixtureValue(events[0]).carriedProgress).toBe(techState.researchProgress);
    expect(fixtureValue(events[0]).carriedProgress).toBeGreaterThan(0);
    expect(fixtureValue(events[0]).carriedIntoTechId).toBe('writing');

    // Simulate many turns of accumulated progress on writing, then run one turn:
    // exactly one more completion fires, for writing only — never a second event.
    const writingCost = getEffectiveTechCost(getTechById('writing')!, techState.completed);
    owned(state.civilizations, 'player').techState = draftOf({ ...techState, researchProgress: writingCost - 1 });
    state = workingStateOf(processTurn(state, bus));
    techState = fixtureValue(state.civilizations.player).techState;
    expect(completions).toEqual(['fire', 'writing']); // no duplicate 'fire', no early 'wheel'
    expect(techState.currentResearch).toBe('wheel');
    expect(techState.researchQueue).toEqual([]);

    // Steady state: wheel is nowhere near done — no completion event may recur.
    state = workingStateOf(processTurn(state, bus));
    expect(completions).toEqual(['fire', 'writing']);
  });

  it('banks overflow on the completion event when the finished tech has no queued successor (#1942)', () => {
    let state = createNewGame(undefined, 'turn-research-no-carry', 'small');
    state.currentPlayer = 'player';
    const bus = new EventBus();
    const events: Array<{ carriedProgress?: number; carriedIntoTechId?: string | null }> = [];
    bus.on('tech:completed', p => {
      if (p.civId === 'player') events.push({ carriedProgress: p.carriedProgress, carriedIntoTechId: p.carriedIntoTechId });
    });

    const playerCiv = owned(state.civilizations, 'player');
    const city = foundCity('player', fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position, state.map, mkC());
    state.cities[city.id] = city;
    fixtureValue(playerCiv).cities.push(city.id);

    owned(fixtureValue(playerCiv), 'techState').currentResearch = 'fire';
    owned(fixtureValue(playerCiv), 'techState').researchProgress = getEffectiveTechCost(getTechById('fire')!, []) + 25; // overshoot with…
    owned(fixtureValue(playerCiv), 'techState').researchQueue = []; // …nothing queued; overflow is banked for next chosen tech.

    state = workingStateOf(processTurn(state, bus));

    expect(fixtureValue(state.civilizations.player).techState.completed).toContain('fire');
    expect(fixtureValue(state.civilizations.player).techState.currentResearch).toBeNull();
    expect(fixtureValue(state.civilizations.player).techState.researchProgress).toBeGreaterThan(25);
    expect(events).toEqual([{
      carriedProgress: fixtureValue(state.civilizations.player).techState.researchProgress,
      carriedIntoTechId: null,
    }]);
  });

  it('advances each human hot-seat owner by that owner\'s canonical final research only', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'england', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'germany', isHuman: true },
        { name: 'Rome', slotId: 'ai-1', civType: 'rome', isHuman: false },
      ],
    }, 'research-hot-seat-owner-parity');
    state.currentPlayer = 'player-1';

    for (const [civId, techId, buildings] of [
      ['player-1', 'fire', ['shrine']],
      ['player-2', 'gathering', []],
    ] as const) {
      const civ = owned(state.civilizations, civId);
      const city = foundCity(civId, state.units[civ.units[0]!]!.position, state.map, state.idCounters);
      city.buildings = [...buildings];
      state.cities[city.id] = city;
      civ.cities = [city.id];
      owned(civ, 'techState').currentResearch = techId;
      owned(civ, 'techState').researchProgress = 0;
      owned(civ, 'techState').researchQueue = [];
    }
    owned(state.civilizations, 'player-2').researchPenaltyTurns = 1;
    owned(state.civilizations, 'player-2').researchPenaltyMultiplier = 0.5;

    const before = new Map(['player-1', 'player-2'].map(civId => [
      civId,
      calculateCivResearchOutput(state, civId).finalScience,
    ]));
    const result = processTurn(state, new EventBus());

    for (const civId of ['player-1', 'player-2']) {
      expect(result.civilizations[civId]!.techState.researchProgress).toBe(before.get(civId));
    }
    expect(before.get('player-1')).not.toBe(before.get('player-2'));
  });

  it('keeps one hot-seat owner\'s queue overflow from touching another owner (MR4, #917)', () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player-1', civType: 'england', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'germany', isHuman: true },
        { name: 'Rome', slotId: 'ai-1', civType: 'rome', isHuman: false },
      ],
    }, 'research-hot-seat-overflow-isolation');
    state.currentPlayer = 'player-1';

    for (const civId of ['player-1', 'player-2'] as const) {
      const civ = owned(state.civilizations, civId);
      const city = foundCity(civId, state.units[civ.units[0]!]!.position, state.map, state.idCounters);
      state.cities[city.id] = city;
      civ.cities = [city.id];
    }
    // Alice finishes 'fire' with a big overshoot and 'writing' queued.
    const p1 = owned(state.civilizations, 'player-1');
    owned(p1, 'techState').currentResearch = 'fire';
    owned(p1, 'techState').researchProgress = getEffectiveTechCost(getTechById('fire')!, []) + 40;
    owned(p1, 'techState').researchQueue = ['writing'];
    // Bob is mid-'gathering' with 'pottery' queued and untouched progress.
    const p2 = owned(state.civilizations, 'player-2');
    owned(p2, 'techState').currentResearch = 'gathering';
    owned(p2, 'techState').researchProgress = 5;
    owned(p2, 'techState').researchQueue = ['pottery'];

    const events: string[] = [];
    const bus = new EventBus();
    bus.on('tech:completed', p => events.push(p.civId));

    const result = processTurn(state, bus);

    // Alice advanced into her queued successor with carried overflow.
    expect(result.civilizations['player-1']!.techState.currentResearch).toBe('writing');
    expect(result.civilizations['player-1']!.techState.researchProgress).toBeGreaterThan(0);
    // Bob's research is exactly his own +finalScience — no leaked overflow, no queue change.
    const p2Rate = calculateCivResearchOutput(state, 'player-2').finalScience;
    expect(result.civilizations['player-2']!.techState.currentResearch).toBe('gathering');
    expect(result.civilizations['player-2']!.techState.researchProgress).toBe(5 + p2Rate);
    expect(result.civilizations['player-2']!.techState.researchQueue).toEqual(['pottery']);
    expect(events).not.toContain('player-2');
  });

  it('updates city maturity and grid size from population plus qualifying techs during turn processing', () => {
    const state = createNewGame(undefined, 'turn-city-maturity', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = {
      ...city,
      population: 5,
      food: 0,
      maturity: 'outpost',
      workedTiles: [],
      focus: 'balanced',
    };
    fixtureValue(playerCiv).cities.push(city.id);
    owned(fixtureValue(playerCiv), 'techState').completed = ['early-empire', 'engineering'];

    const result = processTurn(state, bus);

    expect(fixtureValue(result.cities[city.id]).maturity).toBe('town');
  });

  it('assigns focused worked tiles before calculating city yields', () => {
    const state = createNewGame(undefined, 'focused-work-before-yields', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    const hills = { q: startPos.q + 1, r: startPos.r };

    fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]).owner = 'player';
    owned(state, 'map').tiles[hexKey(hills)] = {
      ...draftOf(state.map.tiles[hexKey(hills)]),
      coord: hills,
      terrain: 'hills',
      elevation: 'highland',
      owner: 'player',
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
      resource: null,
    };

    state.cities[city.id] = {
      ...city,
      population: 1,
      focus: 'production',
      workedTiles: [],
      ownedTiles: [city.position, hills],
      productionQueue: ['warrior'],
    };
    fixtureValue(playerCiv).cities.push(city.id);

    const result = processTurn(state, bus);
    const updated = result.cities[city.id];

    expect(fixtureValue(updated).workedTiles).toContainEqual(hills);
    expect(fixtureValue(updated).productionProgress).toBe(3);
  });

  it('recalculates cultural territory before marketplace supply counts city territory', () => {
    const state = createNewGame(undefined, 'turn-territory-growth', 'small');
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    const radius3 = state.map.wrapsHorizontally
      ? { q: (city.position.q + 3) % state.map.width, r: city.position.r }
      : { q: city.position.q + 3, r: city.position.r };
    const key = hexKey(radius3);
    owned(state, 'map').tiles[key] = {
      ...draftOf(state.map.tiles[key]),
      coord: radius3,
      terrain: 'grassland',
      elevation: 'lowland',
      owner: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      hasRiver: false,
      wonder: null,
      resource: 'horses',
    };
    state.cities[city.id] = { ...city, population: 4, ownedTiles: [city.position] };
    fixtureValue(playerCiv).cities = [city.id];

    const next = processTurn(state, new EventBus());

    expect(fixtureValue(next.cities[city.id]).ownedTiles.map(hexKey)).toContain(key);
    expect(fixtureValue(next.map.tiles[key]).owner).toBe('player');
  });

  it('reassigns focused city worked tiles after growth without working the city center', () => {
    const state = createNewGame(undefined, 'focused-growth-worked-tiles', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    const workable = [
      { q: startPos.q + 1, r: startPos.r },
      { q: startPos.q, r: startPos.r + 1 },
      { q: startPos.q + 1, r: startPos.r - 1 },
    ];

    fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]).owner = 'player';
    for (const coord of workable) {
      owned(state, 'map').tiles[hexKey(coord)] = {
        ...draftOf(state.map.tiles[hexKey(coord)]),
        coord,
        terrain: 'grassland',
        elevation: 'lowland',
        owner: 'player',
        improvement: 'none',
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
        resource: null,
      };
    }

    state.cities[city.id] = {
      ...city,
      population: 1,
      food: city.foodNeeded,
      focus: 'food',
      workedTiles: [],
      ownedTiles: [city.position, ...workable],
    };
    fixtureValue(playerCiv).cities.push(city.id);

    const result = processTurn(state, bus);
    const updated = result.cities[city.id];

    expect(fixtureValue(updated).population).toBe(2);
    expect(fixtureValue(updated).focus).toBe('food');
    expect(fixtureValue(updated).workedTiles.length).toBeGreaterThan(0);
    expect(fixtureValue(updated).workedTiles.length).toBeLessThanOrEqual(fixtureValue(updated).population);
    expect(fixtureValue(updated).workedTiles.map(hexKey)).not.toContain(hexKey(fixtureValue(updated).position));
  });

  it('spawns a unit when city completes unit training', () => {
    const state = createNewGame(undefined, 'unit-spawn-test', 'small');
    const bus = new EventBus();

    // Found a city for player
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);

    // Queue a warrior and set progress to nearly complete
    city.productionQueue = ['warrior'];
    city.productionProgress = 24; // warrior costs 25, +1 production from city center will complete it

    const unitCountBefore = Object.values(state.units).filter(u => u.owner === 'player').length;
    const newState = processTurn(state, bus);
    const unitCountAfter = Object.values(newState.units).filter(u => u.owner === 'player').length;

    expect(unitCountAfter).toBe(unitCountBefore + 1);
    expect(fixtureValue(newState.civilizations.player).units.length).toBe(unitCountBefore + 1);
  });

  it('grants +10 experience to a land combat unit trained in a city with Barracks', () => {
    const state = createNewGame(undefined, 'barracks-xp-test', 'small');
    const bus = new EventBus();

    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = [...city.buildings, 'barracks'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);

    city.productionQueue = ['warrior'];
    city.productionProgress = 24;

    const before = new Set(Object.keys(state.units));
    const newState = processTurn(state, bus);
    const newUnitId = Object.keys(newState.units).find(id => !before.has(id));

    expect(newUnitId).toBeDefined();
    expect(fixtureValue(newState.units[newUnitId!]).experience).toBe(10);
  });

  it('applies Terracotta Army training once through the live city-production path', () => {
    const state = createNewGame(undefined, 'terracotta-training-turn-loop', 'small');
    const bus = new EventBus();
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    state.completedLegendaryWonders = {
      'terracotta-army': { ownerId: 'player', cityId: city.id, turnCompleted: state.turn },
    };
    city.productionQueue = ['warrior'];
    city.productionProgress = 24;

    const before = new Set(Object.keys(state.units));
    const next = processTurn(state, bus);
    const unitId = Object.keys(next.units).find(id => !before.has(id));

    expect(next.units[unitId!]?.experience).toBe(10);
    expect(next.legendaryWonderTacticalEffects?.trainingGrantsByCiv.player?.grantedRoles).toEqual(['frontline']);
  });

  it('does not grant Barracks XP when the training city has no Barracks', () => {
    const state = createNewGame(undefined, 'no-barracks-xp-test', 'small');
    const bus = new EventBus();

    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);

    city.productionQueue = ['warrior'];
    city.productionProgress = 24;

    const before = new Set(Object.keys(state.units));
    const newState = processTurn(state, bus);
    const newUnitId = Object.keys(newState.units).find(id => !before.has(id));

    expect(newUnitId).toBeDefined();
    expect(fixtureValue(newState.units[newUnitId!]).experience).toBe(0);
  });

  it('does not grant Barracks XP to a settler (civilian) trained in a Barracks city', () => {
    const state = createNewGame(undefined, 'barracks-xp-settler-test', 'small');
    const bus = new EventBus();

    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = [...city.buildings, 'barracks'];
    city.population = 3;
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);

    city.productionQueue = ['settler'];
    city.productionProgress = 23; // settler cost is 24 (MR13/#481 Part E retune) — 1 short so this turn's production completes it

    const before = new Set(Object.keys(state.units));
    const newState = processTurn(state, bus);
    const newUnitId = Object.keys(newState.units).find(id => !before.has(id));

    expect(newUnitId).toBeDefined();
    expect(fixtureValue(newState.units[newUnitId!]).experience).toBe(0);
  });

  it('does not grant Barracks XP to a spy unit trained in a Barracks city', () => {
    const state = createNewGame(undefined, 'barracks-xp-spy-test', 'small');
    const bus = new EventBus();

    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations.player).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = [...city.buildings, 'barracks'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('espionage-scouting');

    city.productionQueue = ['spy_scout'];
    city.productionProgress = 29;

    const before = new Set(Object.keys(state.units));
    const newState = processTurn(state, bus);
    const newUnitId = Object.keys(newState.units).find(id => !before.has(id));

    expect(newUnitId).toBeDefined();
    expect(fixtureValue(newState.units[newUnitId!]).experience).toBe(0);
  });

  it('#592 MR5: missionary gets 2 charges by default, 3 if missionary-zeal was completed at build time', () => {
    const stateWithoutZeal = createNewGame(undefined, 'missionary-charges-base', 'small');
    const startPos = fixtureValue(stateWithoutZeal.units[fixtureValue(fixtureValue(stateWithoutZeal.civilizations.player).units[0])]).position;
    const cityNoZeal = foundCity('player', startPos, stateWithoutZeal.map, mkC());
    cityNoZeal.buildings = [...cityNoZeal.buildings, 'temple'];
    stateWithoutZeal.cities[cityNoZeal.id] = cityNoZeal;
    owned(stateWithoutZeal.civilizations, 'player').cities.push(cityNoZeal.id);
    cityNoZeal.productionQueue = ['missionary'];
    cityNoZeal.productionProgress = 15; // missionary cost is 16 — 1 short so this turn completes it

    const beforeNoZeal = new Set(Object.keys(stateWithoutZeal.units));
    const afterNoZeal = processTurn(stateWithoutZeal, new EventBus());
    const missionaryNoZealId = Object.keys(afterNoZeal.units).find(id => !beforeNoZeal.has(id) && fixtureValue(afterNoZeal.units[id]).type === 'missionary');
    expect(missionaryNoZealId).toBeDefined();
    expect(fixtureValue(afterNoZeal.units[missionaryNoZealId!]).chargesRemaining).toBe(2);

    const stateWithZeal = createNewGame(undefined, 'missionary-charges-zeal', 'small');
    owned(owned(stateWithZeal.civilizations, 'player'), 'techState').completed.push('missionary-zeal');
    const startPosZeal = fixtureValue(stateWithZeal.units[fixtureValue(fixtureValue(stateWithZeal.civilizations.player).units[0])]).position;
    const cityZeal = foundCity('player', startPosZeal, stateWithZeal.map, mkC());
    cityZeal.buildings = [...cityZeal.buildings, 'temple'];
    stateWithZeal.cities[cityZeal.id] = cityZeal;
    owned(stateWithZeal.civilizations, 'player').cities.push(cityZeal.id);
    cityZeal.productionQueue = ['missionary'];
    cityZeal.productionProgress = 15;

    const beforeZeal = new Set(Object.keys(stateWithZeal.units));
    const afterZeal = processTurn(stateWithZeal, new EventBus());
    const missionaryZealId = Object.keys(afterZeal.units).find(id => !beforeZeal.has(id) && fixtureValue(afterZeal.units[id]).type === 'missionary');
    expect(missionaryZealId).toBeDefined();
    expect(fixtureValue(afterZeal.units[missionaryZealId!]).chargesRemaining).toBe(3);
  });

  it('advances World Age after a strict majority reaches the next personal era', () => {
    const state = createNewGame(undefined, 'turn-era', 'small');
    const bus = new EventBus();
    state.era = 1;

    const era2Techs = TECH_TREE.filter(t => t.era === 2 && t.countsForEraAdvancement !== false);
    const needed = Math.ceil(era2Techs.length * 0.5);
    const active = Object.values(state.civilizations).filter(civ => !civ.isEliminated).sort((a, b) => a.id.localeCompare(b.id));
    for (const civ of active.slice(0, Math.floor(active.length / 2) + 1)) {
      owned(civ, 'techState').completed = era2Techs.slice(0, needed).map(t => t.id);
    }

    const result = processTurn(state, bus);
    expect(result.era).toBe(2);
  });

  it('matures breakaway secessions during normal turn processing', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 62 });
    const bus = new EventBus();

    const result = processTurn(state, bus);

    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.status).toBe('established');
  });

  it('applies auto-explore orders during turn processing', () => {
    const { state, unitId } = makeAutoExploreFixture({ safeFogNorth: true });
    const bus = new EventBus();
    // #1066: the fixture's `east` tile is unconditionally also `unexplored`, tied with
    // `north` for hex-distance. Pre-#1066, the local tieBreaker (favors lower r) happened
    // to prefer north; post-#1066, the bounded nearest-unexplored-tile search is the
    // primary signal and finds whichever direction `hexNeighbors` enumerates first
    // (east). Mark `east` already-known so this test still isolates "does auto-explore
    // move onto a real unexplored tile" rather than depending on that tie-break.
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,1'] = 'fog';

    const result = processTurn(state, bus);

    expect(fixtureValue(result.units[unitId]).position).toEqual({ q: 1, r: 0 });
    expect((result.units[unitId] as any).automation).toBeDefined();
  });

  it('auto-explore processes village and wonder side effects during turn processing', () => {
    const { state, unitId } = makeAutoExploreFixture({ villageNorth: true, wonderNorth: 'grand_canyon', safeFogNorth: true });
    const bus = new EventBus();
    // #1066: see the comment in the test above -- avoid the incidental north/east tie.
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,1'] = 'fog';

    const result = processTurn(state, bus);

    expect(fixtureValue(result.units[unitId]).position).toEqual({ q: 1, r: 0 });
    expect(Object.keys(result.discoveredWonders)).toContain('grand_canyon');
    expect(Object.keys(result.tribalVillages)).toHaveLength(0);
  });

  it('moves a legendary wonder project from questing to ready_to_build once all steps complete', () => {
    const state = makeLegendaryWonderFixture();
    const bus = new EventBus();

    owned(state.legendaryWonderProjects, 'oracle-of-delphi').questSteps.forEach(step => {
      step.completed = true;
    });

    const result = processTurn(state, bus);

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).phase).toBe('ready_to_build');
  });

  it('completes a legendary wonder and clears the city queue once enough production is invested', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const bus = new EventBus();
    const oracle = getLegendaryWonderDefinition('oracle-of-delphi');

    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = (oracle?.productionCost ?? 0) - 1;

    const result = processTurn(state, bus);

    expect(fixtureValue(result.legendaryWonderProjects!['oracle-of-delphi']).phase).toBe('completed');
    expect(fixtureValue(result.cities['city-river']).productionQueue).toEqual([]);
    expect(fixtureValue(result.cities['city-river']).productionProgress).toBe(0);
  });

  it('emits a legendary-completed event when a wonder finishes during turn processing', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const bus = new EventBus();
    const completedEvents: Array<{ civId: string; cityId: string; wonderId: string; turnCompleted: number }> = [];
    const oracle = getLegendaryWonderDefinition('oracle-of-delphi');

    bus.on('wonder:legendary-completed', event => completedEvents.push(event));
    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = (oracle?.productionCost ?? 0) - 1;

    processTurn(state, bus);

    expect(completedEvents).toEqual([
      { civId: 'player', cityId: 'city-river', wonderId: 'oracle-of-delphi', turnCompleted: 40 },
    ]);
  });

  it('persists completed legendary wonder ownership through turn processing', () => {
    const state = makeLegendaryWonderFixture({ oracleStepsCompleted: 2, resources: ['stone'] });
    const bus = new EventBus();
    const oracle = getLegendaryWonderDefinition('oracle-of-delphi');

    owned(state.legendaryWonderProjects, 'oracle-of-delphi').phase = 'building';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = oracle!.productionCost;

    const result = processTurn(state, bus);

    expect(result.completedLegendaryWonders?.['oracle-of-delphi']).toEqual({
      ownerId: 'player',
      cityId: 'city-river',
      turnCompleted: 40,
    });
  });

  it('shuts down city production for exactly 3 turns after a cyber attack', () => {
    const state = createNewGame(undefined, 'cyber-turn-test', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = ['workshop'];
    city.productionQueue = ['worker'];
    city.productionProgress = 4;
    state.cities[city.id] = city;
    fixtureValue(playerCiv).cities.push(city.id);
    owned(state.cities, city.id).productionDisabledTurns = 3;

    const turn1 = processTurn(state, bus);
    expect(fixtureValue(turn1.cities[city.id]).productionProgress).toBe(4);
    expect(fixtureValue(turn1.cities[city.id]).productionDisabledTurns).toBe(2);

    const turn2 = processTurn(turn1, bus);
    expect(fixtureValue(turn2.cities[city.id]).productionProgress).toBe(4);
    expect(fixtureValue(turn2.cities[city.id]).productionDisabledTurns).toBe(1);

    const turn3 = processTurn(turn2, bus);
    expect(fixtureValue(turn3.cities[city.id]).productionDisabledTurns).toBe(0);
    expect(fixtureValue(turn3.cities[city.id]).productionProgress).toBe(4);

    const turn4 = processTurn(turn3, bus);
    expect(fixtureValue(turn4.cities[city.id]).productionProgress).toBeGreaterThan(4);
  });

  it('applies misinformation research penalties for exactly 10 turns', () => {
    const state = createNewGame(undefined, 'misinfo-turn-test', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(playerCiv).units[0])]).position;
    const city = foundCity('player', startPos, state.map, mkC());
    city.buildings = ['library'];
    state.cities[city.id] = city;
    fixtureValue(playerCiv).cities.push(city.id);

    owned(fixtureValue(playerCiv), 'techState').currentResearch = 'cyber-warfare';
    owned(fixtureValue(playerCiv), 'techState').researchProgress = 0;
    fixtureValue(playerCiv).researchPenaltyTurns = 10;
    fixtureValue(playerCiv).researchPenaltyMultiplier = 0.2;

    const controlState = structuredClone(state);
    owned(controlState.civilizations, 'player').researchPenaltyTurns = 0;
    owned(controlState.civilizations, 'player').researchPenaltyMultiplier = 0;

    let next = processTurn(state, bus);
    const control = processTurn(controlState, new EventBus());
    expect(fixtureValue(next.civilizations.player).techState.researchProgress).toBeGreaterThan(0);
    expect(fixtureValue(control.civilizations.player).techState.researchProgress).toBeGreaterThan(
      fixtureValue(next.civilizations.player).techState.researchProgress,
    );
    expect(fixtureValue(next.civilizations.player).researchPenaltyTurns).toBe(9);

    for (let i = 0; i < 8; i++) {
      next = processTurn(next, bus);
    }

    expect(fixtureValue(next.civilizations.player).researchPenaltyTurns).toBe(1);

    next = processTurn(next, bus);
    expect(fixtureValue(next.civilizations.player).researchPenaltyTurns).toBe(0);
    expect(fixtureValue(next.civilizations.player).researchPenaltyMultiplier).toBe(0);
  });

  it('grants Narnia alliance yield bonuses during turn processing', () => {
    const state = createNewGame(undefined, 'narnia-alliance-test', 'small');
    const bus = new EventBus();
    const playerCiv = owned(state.civilizations, 'player');
    playerCiv.civType = 'narnia';
    playerCiv.gold = 0;
    owned(playerCiv, 'techState').currentResearch = 'cyber-warfare';
    owned(playerCiv, 'techState').researchProgress = 0;
    ownedDiplomacy(playerCiv).treaties.push({
      type: 'alliance',
      civA: 'player',
      civB: 'ai-1',
      turnsRemaining: -1,
    });

    const controlState = structuredClone(state);
    owned(controlState.civilizations, 'player').civType = 'egypt';
    ownedDiplomacy(owned(controlState.civilizations, 'player')).treaties = [];

    const result = processTurn(state, bus);
    const control = processTurn(controlState, new EventBus());

    expect(fixtureValue(result.civilizations.player).gold).toBeGreaterThan(fixtureValue(control.civilizations.player).gold);
    expect(fixtureValue(result.civilizations.player).techState.researchProgress).toBeGreaterThan(
      fixtureValue(control.civilizations.player).techState.researchProgress,
    );
  });

  describe('electric-telegraph allied shared vision (#524 MR1)', () => {
    function setUpAlliedCivs() {
      const state = createNewGame(undefined, 'electric-telegraph-vision', 'small');
      state.map = { ...createWrappedGrasslandMap(20, 20), wrapsHorizontally: false };
      state.units = {};
      state.cities = {};
      state.minorCivs = {};

      for (const civ of ownedAll(state.civilizations)) {
        civ.units = [];
        civ.cities = [];
        civ.visibility = createVisibilityMap();
      }

      const counters = mkC();
      const allyCity = foundCity('ai-1', { q: 0, r: 0 }, state.map, counters);
      state.cities[allyCity.id] = allyCity;
      owned(state.civilizations, 'ai-1').cities = [allyCity.id];

      const playerCity = foundCity('player', { q: 15, r: 15 }, state.map, counters);
      state.cities[playerCity.id] = playerCity;
      owned(state.civilizations, 'player').cities = [playerCity.id];

      ownedDiplomacy(owned(state.civilizations, 'player')).treaties.push({
        type: 'alliance', civA: 'player', civB: 'ai-1', turnsRemaining: -1,
      });

      return state;
    }

    it('reveals the ally city when the tech holder has both electric-telegraph and an alliance', () => {
      const state = setUpAlliedCivs();
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('electric-telegraph');

      const result = processTurn(state, new EventBus());

      expect(getVisibility(fixtureValue(result.civilizations.player).visibility, { q: 0, r: 0 })).toBe('visible');
    });

    it('does not reveal the ally city without electric-telegraph researched', () => {
      const state = setUpAlliedCivs();

      const result = processTurn(state, new EventBus());

      expect(getVisibility(fixtureValue(result.civilizations.player).visibility, { q: 0, r: 0 })).not.toBe('visible');
    });

    it('does not reveal an allied civ with the tech but no alliance', () => {
      const state = setUpAlliedCivs();
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('electric-telegraph');
      ownedDiplomacy(owned(state.civilizations, 'player')).treaties = [];

      const result = processTurn(state, new EventBus());

      expect(getVisibility(fixtureValue(result.civilizations.player).visibility, { q: 0, r: 0 })).not.toBe('visible');
    });

    it('does not leak vision back to the ally, who has no electric-telegraph of their own', () => {
      const state = setUpAlliedCivs();
      owned(owned(state.civilizations, 'player'), 'techState').completed.push('electric-telegraph');

      const result = processTurn(state, new EventBus());

      expect(getVisibility(fixtureValue(result.civilizations['ai-1']).visibility, { q: 15, r: 15 })).not.toBe('visible');
    });
  });

  // #1066 follow-up (see docs/superpowers/specs/2026-09-17-issue-1066-auto-explore-recency-trap-design.md
  // §7.5): contact discovery must run AFTER every late-applying vision source
  // in the same round's per-civ block, not before -- otherwise a contact only
  // ever revealed through one of those sources can never be caught live: the
  // next round's updateVisibility resets that tile to 'fog' before sync runs
  // again, and the late source only re-promotes it to 'visible' after sync has
  // already passed. Uses satellite surveillance specifically because, unlike
  // mass-surveillance (gated on already being at war -- itself sufficient
  // contact evidence) or telegraph (gated on an alliance treaty -- also itself
  // sufficient evidence), it needs no pre-existing diplomatic relationship, so
  // this isolates the vision-only discovery path the reordering fixes.
  describe('satellite surveillance first contact (#1066 follow-up)', () => {
    function setUpSurveillanceTarget() {
      const state = createNewGame(undefined, 'satellite-surveillance-contact', 'small');
      state.map = { ...createWrappedGrasslandMap(20, 20), wrapsHorizontally: false };
      state.units = {};
      state.cities = {};
      state.minorCivs = {};

      for (const civ of ownedAll(state.civilizations)) {
        civ.units = [];
        civ.cities = [];
        civ.visibility = createVisibilityMap();
        civ.knownCivilizations = [];
        ownedDiplomacy(civ).atWarWith = [];
        ownedDiplomacy(civ).treaties = [];
      }

      const counters = mkC();
      const targetCity = foundCity('ai-1', { q: 0, r: 0 }, state.map, counters);
      state.cities[targetCity.id] = targetCity;
      owned(state.civilizations, 'ai-1').cities = [targetCity.id];
      // Satellite surveillance operates on tile.owner directly (unlike telegraph's
      // city-position check) -- claim the city's own tile immediately rather than
      // relying on this round's own territory recompute to do it first.
      owned(state, 'map').tiles['0,0']!.owner = 'ai-1';

      const playerCity = foundCity('player', { q: 15, r: 15 }, state.map, counters);
      state.cities[playerCity.id] = playerCity;
      owned(state.civilizations, 'player').cities = [playerCity.id];
      owned(state, 'map').tiles['15,15']!.owner = 'player';

      owned(state.civilizations, 'player').satelliteSurveillanceTargets = { 'ai-1': 5 };

      return state;
    }

    it('records first contact the same round satellite surveillance reveals the target', () => {
      const state = setUpSurveillanceTarget();
      expect(fixtureValue(state.civilizations.player).knownCivilizations ?? []).not.toContain('ai-1');

      const result = processTurn(state, new EventBus());

      expect(getVisibility(fixtureValue(result.civilizations.player).visibility, { q: 0, r: 0 })).toBe('visible');
      expect(fixtureValue(result.civilizations.player).knownCivilizations).toContain('ai-1');
    });

    it('does not record contact without an active surveillance target', () => {
      const state = setUpSurveillanceTarget();
      owned(state.civilizations, 'player').satelliteSurveillanceTargets = {};

      const result = processTurn(state, new EventBus());

      expect(fixtureValue(result.civilizations.player).knownCivilizations ?? []).not.toContain('ai-1');
    });
  });

  it('processTurn can still resolve a saved custom civ definition after JSON round-trip', () => {
    const state = createNewGame({
      civType: 'custom-sunfolk',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Runtime Custom Civ',
      seed: 'runtime-custom-civ',
      customCivilizations: [customCiv],
    });

    const roundTrip = JSON.parse(JSON.stringify(state)) as GameState;
    expect(resolveCivDefinition(roundTrip, 'custom-sunfolk')?.name).toBe('Sunfolk');
    expect(() => processTurn(roundTrip, new EventBus())).not.toThrow();
  });

  it('per-turn CI accumulates for an embedded spy each turn', () => {
    const state = createNewGame(undefined, 'ci-embed-test', 'small');
    const bus = new EventBus();

    // Player starts with a settler, not a city — found one so targetCityId is valid
    const city = foundCity('player', { q: 1, r: 0 }, state.map, mkC());
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];

    const cityId = city.id;
    const startCi = 10;
    state.espionage!['player'] = {
      ...state.espionage!['player']!,
      counterIntelligence: { [cityId]: startCi },
      spies: {
        'test-spy-embed': {
          id: 'test-spy-embed',
          owner: 'player',
          name: 'Test Spy',
          targetCivId: null,
          targetCityId: cityId,
          position: null,
          status: 'embedded',
          experience: 0,
          currentMission: null,
          cooldownTurns: 0,
          promotionAvailable: false,
          unitType: 'spy_scout' as UnitType,
          stolenTechFrom: {},
        },
      },
    };

    const result = processTurn(state, bus);

    const afterCi = result.espionage!['player']!.counterIntelligence[cityId] ?? 0;
    expect(afterCi).toBe(startCi + 2); // perTurnBonus = 2 + floor(0 * 0.1) = 2
  });

  it('deducts 2 gold per completed outpost from the owning civ each turn', () => {
    const state = createNewGame(undefined, 'outpost-upkeep-test', 'small');
    const bus = new EventBus();
    const civId = 'player';

    // Zero out income/maintenance for the player so gold change is purely upkeep
    owned(state.civilizations, civId).cities = [];
    owned(state.civilizations, civId).units = [];
    owned(state.civilizations, civId).gold = 100;

    // 2 completed outposts owned by player
    owned(state, 'map').tiles['20,20'] = {
      coord: { q: 20, r: 20 }, terrain: 'hills', elevation: 'lowland',
      resource: 'iron', improvement: 'resource_outpost', improvementTurnsLeft: 0,
      owner: civId, hasRiver: false, wonder: null,
    };
    owned(state, 'map').tiles['21,21'] = {
      coord: { q: 21, r: 21 }, terrain: 'hills', elevation: 'lowland',
      resource: 'iron', improvement: 'resource_outpost', improvementTurnsLeft: 0,
      owner: civId, hasRiver: false, wonder: null,
    };
    // In-progress outpost — must NOT charge upkeep
    owned(state, 'map').tiles['22,22'] = {
      coord: { q: 22, r: 22 }, terrain: 'hills', elevation: 'lowland',
      resource: 'iron', improvement: 'resource_outpost', improvementTurnsLeft: 1,
      owner: civId, hasRiver: false, wonder: null,
    };

    const result = processTurn(state, bus);

    // 2 completed outposts × 2 gold = 4 deducted; no income/maintenance → 100 - 4 = 96
    expect(fixtureValue(result.civilizations[civId]).gold).toBe(96);
  });

  it('#927 Rung 6: Federal Autonomy deducts 20% of this turn\'s positive gold income, once, at the canonical revenue point', () => {
    function buildState(federalismEnabled: boolean): GameState {
      const state = createNewGame(undefined, 'federalism-remittance-test', 'small');
      const city = foundCity('player', { q: 2, r: 2 }, state.map, state.idCounters);
      city.id = 'capital';
      city.population = 4;
      city.buildings = ['marketplace'];
      city.workedTiles = [];
      city.productionQueue = [];
      state.cities = { capital: city };
      owned(state.civilizations, 'player').cities = ['capital'];
      owned(state.civilizations, 'player').units = [];
      state.units = {};
      owned(state.civilizations, 'player').gold = 500;
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'decolonization'];
      owned(state.civilizations, 'player').federalismEnabled = federalismEnabled;
      return state;
    }

    const baseline = processTurn(buildState(false), new EventBus());
    const withFederalism = processTurn(buildState(true), new EventBus());
    const baselineIncome = fixtureValue(baseline.civilizations.player).gold - 500;
    expect(baselineIncome).toBeGreaterThan(0); // sanity: the fixture actually earns gold this turn

    const expectedGold = 500 + baselineIncome - Math.floor(baselineIncome * 0.2);
    expect(fixtureValue(withFederalism.civilizations.player).gold).toBe(expectedGold);
    expect(fixtureValue(withFederalism.civilizations.player).gold).toBeLessThan(fixtureValue(baseline.civilizations.player).gold);
  });

  it('#927 Rung 6: Federal Autonomy never creates a reverse subsidy on negative gold income', () => {
    // No cities (no income) + a handful of units (unit maintenance only) ->
    // totalGold is negative this turn but starting gold (500) is high enough
    // that the result isn't also clamped at zero by the unrelated downstream
    // treasury floor, so a reverse-subsidy regression (a missing
    // Math.max(0, ...) guard turning the deduction into a gain) is directly
    // observable as a gold difference between the two runs below.
    function buildState(federalismEnabled: boolean): GameState {
      const state = createNewGame(undefined, `federalism-deficit-test-${federalismEnabled}`, 'small');
      owned(state.civilizations, 'player').cities = [];
      owned(state.civilizations, 'player').units = [];
      state.units = {};
      for (let index = 0; index < 5; index++) {
        const unit = createUnit('warrior', 'player', { q: 0, r: 0 }, state.idCounters);
        state.units[unit.id] = unit;
        owned(state.civilizations, 'player').units.push(unit.id);
      }
      const survivalSettler = createUnit('settler', 'player', { q: 0, r: 1 }, state.idCounters);
      survivalSettler.id = 'player-survival-settler';
      survivalSettler.hasActed = true;
      survivalSettler.movementPointsLeft = 0;
      state.units[survivalSettler.id] = survivalSettler;
      owned(state.civilizations, 'player').units.push(survivalSettler.id);
      owned(state.civilizations, 'player').gold = 500;
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'decolonization'];
      owned(state.civilizations, 'player').federalismEnabled = federalismEnabled;
      return state;
    }

    const baseline = processTurn(buildState(false), new EventBus());
    const withFederalism = processTurn(buildState(true), new EventBus());
    expect(fixtureValue(baseline.civilizations.player).gold).toBeLessThan(500); // sanity: genuinely a deficit turn
    expect(fixtureValue(withFederalism.civilizations.player).gold).toBe(fixtureValue(baseline.civilizations.player).gold);
  });

  it('no longer rewrites legacy purchasedResources during a turn; the load migration owns them (#1516)', () => {
    const state = createNewGame(undefined, 'purchased-expiry-test', 'small');
    const bus = new EventBus();
    const legacy = [
      { civId: 'player', resource: 'silk' as never, expiresOnTurn: state.turn },
      { civId: 'player', resource: 'wine' as never, expiresOnTurn: state.turn + 5 },
    ];

    // state.turn starts at 1 for a new game
    state.marketplace = { ...(state.marketplace ?? { tradeRoutes: [] }), purchasedResources: legacy } as GameState['marketplace'];

    const result = processTurn(state, bus);

    // The retired per-turn cleanup branch is gone: `retired-market-access` consumes the list once on
    // load, so a turn phase must not reinterpret or drop entries behind the player's back.
    expect((result.marketplace as { purchasedResources?: typeof legacy } | undefined)?.purchasedResources).toEqual(legacy);
  });

  // Adapted from the working `processPurposefulBarbarians` fixture in
  // tests/systems/barbarian-system.test.ts ("attacks an undefended city normally when
  // adjacent (garrison regression)"): processTurn always routes barbarians through
  // processPurposefulBarbarians (not the lower-level processBarbarians the plan's draft
  // assumed), which only produces a cityAttackOrders entry once a camp's plan commits to
  // a `target: { kind: 'city' }` -- that requires flattened map terrain (the default
  // 'small' map's random terrain can block distance-sensing/movement) and the raider
  // ADJACENT to, not co-located with, the city.
  function flattenMapToPlains(state: GameState): void {
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'plains';
      tile.elevation = 'lowland';
      tile.resource = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
    }
  }

  it('applies counter-fire to a barbarian raider attacking a walled, ungarrisoned city (#522)', () => {
    const state = createNewGame(undefined, 'barbarian-counterfire', 'small');
    flattenMapToPlains(state);
    state.turn = 30;
    state.era = 3;
    // #1089: 'camp-a' resolves to the 'warlord' archetype for this gameId, which requires
    // mobilizing 4+ assigned units before it will ever advance on a city -- this test's single
    // raider would sit at camp forever, never attacking. 'camp-a-search-0' resolves to
    // 'raider', which raids a weak city unconditionally, matching this test's actual intent.
    state.barbarianCamps = {
      'camp-a-search-0': { id: 'camp-a-search-0', position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    state.cities = {
      town: {
        // hp: 50 (not 100) -- processPurposefulBarbarians only assigns a barbarian
        // camp's raid plan to a city when city.hp <= max(40, campStrength*10); at
        // campStrength 6 that ceiling is 60, so a full-health city is silently never
        // targeted (a bug in the plan's own draft fixture, found while implementing).
        id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 50,
        buildings: ['walls'], population: 20, ownedTiles: [], productionQueue: [],
      } as never,
    };
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = [];
    state.opponentAI = undefined;

    const before = raider.health;
    const result = processTurn(completeCivs(state), new EventBus());

    expect(result.units.raider?.health ?? 0).toBeLessThan(before);
  });

  it('emits city:counter-fire so the player gets feedback that their walls fought back (#522)', () => {
    const state = createNewGame(undefined, 'barbarian-counterfire-event', 'small');
    flattenMapToPlains(state);
    state.turn = 30;
    state.era = 3;
    state.barbarianCamps = {
      'camp-a': { id: 'camp-a', position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    state.units = { raider };
    state.cities = {
      town: {
        id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 50,
        buildings: ['walls'], population: 20, ownedTiles: [], productionQueue: [],
      } as never,
    };
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = [];
    state.opponentAI = undefined;

    const bus = new EventBus();
    const onCounterFire = vi.fn();
    bus.on('city:counter-fire', onCounterFire);
    processTurn(completeCivs(state), bus);

    expect(onCounterFire).toHaveBeenCalledWith(expect.objectContaining({ cityId: 'town', source: 'barbarian' }));
  });

  it('does not counter-fire when the barbarian city order is blocked by a garrison', () => {
    const state = createNewGame(undefined, 'barbarian-counterfire-blocked', 'small');
    flattenMapToPlains(state);
    state.turn = 30;
    state.era = 3;
    state.barbarianCamps = {
      'camp-a': { id: 'camp-a', position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const garrison = createUnit('warrior', 'player', { q: 12, r: 5 }, state.idCounters);
    garrison.id = 'garrison';
    state.units = { raider, garrison };
    state.cities = {
      town: {
        id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 50,
        buildings: ['walls'], population: 20, ownedTiles: [], productionQueue: [],
      } as never,
    };
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = ['garrison'];
    state.opponentAI = undefined;

    // Health alone can't isolate city counter-fire here: a garrisoned city routes the
    // barbarian into normal unit-vs-unit combat against the garrison (attackOrders, not
    // cityAttackOrders), and the garrison's own counter-damage legitimately changes the
    // raider's health too. Assert the counter-fire EVENT specifically instead -- the
    // thing this test is actually about (getCityCounterFireDamage's hasGarrison gate).
    const bus = new EventBus();
    const onCounterFire = vi.fn();
    bus.on('city:counter-fire', onCounterFire);
    processTurn(completeCivs(state), bus);

    expect(onCounterFire).not.toHaveBeenCalled();
  });

  it('applies the same city-defense context to a barbarian attack as the player attack path (#519)', () => {
    const state = createNewGame(undefined, 'barbarian-combat-context', 'small');
    flattenMapToPlains(state);
    state.turn = 30;
    state.era = 3;
    state.barbarianCamps = {
      'camp-a': { id: 'camp-a', position: { q: 5, r: 5 }, strength: 6, spawnCooldown: 4 },
    };
    const raider = createUnit('warrior', 'barbarian', { q: 11, r: 5 }, state.idCounters);
    raider.id = 'raider';
    const garrison = createUnit('warrior', 'player', { q: 12, r: 5 }, state.idCounters);
    garrison.id = 'garrison';
    // Hurt enough that the raider takes the fight behind the walls (#2312: it weighs the odds).
    garrison.health = 40;
    // It marched this turn, so it has not healed by the time the raider strikes.
    garrison.hasMoved = true;
    state.units = { raider, garrison };
    state.cities = {
      town: {
        id: 'town', owner: 'player', position: { q: 12, r: 5 }, hp: 50,
        buildings: ['walls'], population: 20, ownedTiles: [], productionQueue: [],
      } as never,
    };
    owned(state.civilizations, 'player').cities = ['town'];
    owned(state.civilizations, 'player').units = ['garrison'];
    state.opponentAI = undefined;

    const combatSeed = deterministicCombatSeed(state.gameId, state.turn, raider.id, garrison.id);
    const expectedWithContext = resolveCombat(
      raider,
      garrison,
      state.map,
      combatSeed,
      buildCombatContextForDefender(state, raider, garrison),
      resolveCombatEra(state, raider, garrison),
    );
    const expectedWithoutContext = resolveCombat(raider, garrison, state.map, combatSeed, undefined, resolveCombatEra(state, raider, garrison));
    expect(expectedWithContext).not.toEqual(expectedWithoutContext);

    const bus = new EventBus();
    const combatResults: ReturnType<typeof resolveCombat>[] = [];
    bus.on('combat:resolved', event => combatResults.push(event.result));

    processTurn(completeCivs(state), bus);

    expect(combatResults).toContainEqual(expectedWithContext);
  });
});

describe('opponent round finalization', () => {
  it('applies pending challenge and decrements migration grace once per completed round', () => {
    const state = createNewGame(undefined, 'opponent-finalize', 'small');
    state.pendingOpponentChallenge = 'explorer';
    ownedOpponentAI(state).migrationGraceRoundsRemaining = 2;

    const first = finalizeOpponentRoundState(state);
    const duplicate = finalizeOpponentRoundState(first);
    const nextRound = finalizeOpponentRoundState({ ...first, turn: first.turn + 1 });

    expect(first.opponentChallenge).toBe('explorer');
    expect(first.pendingOpponentChallenge).toBeUndefined();
    expect(first.opponentAI?.migrationGraceRoundsRemaining).toBe(1);
    expect(duplicate).toBe(first);
    expect(nextRound.opponentAI?.migrationGraceRoundsRemaining).toBe(0);
  });
});

describe('espionage post-loop snapshot', () => {
  it('spy city-vision tiles get lastSeen snapshots so they show correct terrain in fog', () => {
    const state = createNewGame(undefined, 'spy-snapshot', 'small');
    const bus = new EventBus();

    // Create an enemy city at a far tile — outside normal player vision range
    const enemyPos = { q: 5, r: 3 };
    const tileKey = `${enemyPos.q},${enemyPos.r}`;
    const enemyCityId = 'spy-test-enemy-city';

    // Ensure the tile exists on the map and set a distinctive terrain
    if (!state.map.tiles[tileKey]) {
      owned(state, 'map').tiles[tileKey] = {
        coord: enemyPos,
        terrain: 'desert',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
      };
    } else {
      owned(state, 'map').tiles[tileKey]!.terrain = 'desert';
    }

    state.cities[enemyCityId] = {
      id: enemyCityId,
      name: 'Enemy Outpost',
      owner: 'ai-1',
      position: enemyPos,
      population: 1,
      buildings: [],
      productionQueue: [],
      productionProgress: 0,
      food: 0,
      foodNeeded: 10,
      workedTiles: [],
      ownedTiles: [enemyPos],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 0,
      unrestTurns: 0,
      spyUnrestBonus: 0,
    };

    // Ensure the tile is outside normal visibility so only the spy makes it visible
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[tileKey] = 'fog';
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {};

    // Place a spy with active city-vision at that city
    state.espionage!['player'] = {
      ...state.espionage!['player']!,
      spies: {
        'test-spy-vision': {
          id: 'test-spy-vision',
          owner: 'player',
          name: 'Shadow',
          targetCivId: 'ai-1',
          targetCityId: enemyCityId,
          position: enemyPos,
          status: 'stationed',
          experience: 0,
          currentMission: null,
          cooldownTurns: 0,
          promotionAvailable: false,
          unitType: 'spy_scout' as UnitType,
          stolenTechFrom: {},
          infiltrationCityId: enemyCityId,
          cityVisionTurnsLeft: 2,
        },
      },
    };

    const result = processTurn(state, bus);

    // The spy city-vision section makes the tile 'visible'; the post-espionage snapshot
    // must have captured its terrain before processTurn returns.
    expect(fixtureValue(result.civilizations.player).visibility.lastSeen?.[tileKey]?.terrain).toBe('desert');
  });
});

describe('intercept_courier turn-manager wiring (#442 MR1)', () => {
  it('actually removes the intercepted trade route via processTurn, end to end', async () => {
    const { createEspionageCivState } = await import('@/systems/espionage-system');
    const { startMissionState } = await import('../../helpers/espionage-mission');

    let succeeded = false;
    for (let attempt = 1; attempt <= 200 && !succeeded; attempt++) {
      let state = createNewGame(undefined, `intercept-courier-turnmgr-${attempt}`, 'small');
      const targetCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      const startPos = fixtureValue(state.units[fixtureValue(fixtureValue(state.civilizations[targetCivId]).units[0])]).position;
      const city = foundCity(targetCivId, startPos, state.map, state.idCounters);
      const otherCity = foundCity(targetCivId, { q: startPos.q + 6, r: startPos.r }, state.map, state.idCounters);

      state = {
        ...state,
        turn: attempt,
        cities: { ...state.cities, [city.id]: city, [otherCity.id]: otherCity },
        civilizations: {
          ...state.civilizations,
          [targetCivId]: { ...fixtureValue(state.civilizations[targetCivId]), cities: [city.id, otherCity.id] },
        },
        marketplace: {
          ...state.marketplace!,
          tradeRoutes: [
            { id: 'route-only', fromCityId: city.id, toCityId: otherCity.id, goldPerTrip: 40, turnsPerTrip: 4 },
          ],
        },
        espionage: {
          player: {
            ...createEspionageCivState(),
            spies: {
              'spy-1': {
                id: 'spy-1', owner: 'player', name: 'Agent Shadow', unitType: 'spy_scout' as UnitType,
                targetCivId, targetCityId: city.id, position: city.position,
                status: 'stationed', experience: 0, currentMission: null, cooldownTurns: 0,
                promotionAvailable: false, feedsFalseIntel: false, stolenTechFrom: {},
              },
            },
          },
          [targetCivId]: createEspionageCivState(),
        },
      };
      owned(state.espionage, 'player').spies['spy-1'] = draftOf(fixtureValue(startMissionState(owned(state.espionage, 'player'), 'spy-1', 'intercept_courier').spies['spy-1']));
      fixtureValue(owned(state.espionage, 'player').spies['spy-1']).currentMission!.turnsRemaining = 1;

      const bus = new EventBus();
      const result = processTurn(state, bus);

      if (result.marketplace!.tradeRoutes.find(r => r.id === 'route-only') === undefined
          && result.marketplace!.tradeRoutes.length === 0) {
        succeeded = true;
      }
    }
    expect(succeeded).toBe(true);
  }, simTimeout(300));
});

describe('journey automation', () => {
  function makeJourneyFixture(start: HexCoord, destination: HexCoord): { state: WorkingState; unitId: string } {
    const map = createWrappedGrasslandMap(6, 3);
    map.wrapsHorizontally = false;

    const unit: Unit = {
      id: 'scout-1',
      type: 'scout',
      owner: 'player',
      position: start,
      movementPointsLeft: 3,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
      automation: { mode: 'journey', destination },
    };
    const settler: Unit = {
      ...unit,
      id: 'settler-1',
      type: 'settler',
      position: { q: 0, r: 0 },
      automation: undefined,
    };

    const civ = {
      id: 'player',
      name: 'Player',
      color: '#4a90d9',
      isHuman: true,
      civType: 'generic' as const,
      cities: [],
      units: ['scout-1', 'settler-1'],
      techState: createTechState(),
      gold: 0,
      visibility: {
        tiles: Object.fromEntries(
          Object.keys(map.tiles).map(k => [k, 'visible' as const]),
        ),
      },
      knownCivilizations: [],
      score: 0,
      diplomacy: createDiplomacyState(['player'], 'player'),
    };

    const state: WorkingState = {
      turn: 1,
      era: 1,
      gameId: 'journey-test',
      gameTitle: 'Journey Test',
      civilizations: { player: civ },
      map,
      units: { 'scout-1': unit, 'settler-1': settler },
      cities: {},
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      currentPlayer: 'player',
      gameOver: false,
      winner: null,
      settings: {
        mapSize: 'small', soundEnabled: false, musicEnabled: false,
        musicVolume: 0, sfxVolume: 0, tutorialEnabled: false,
        advisorsEnabled: {
          builder: true, explorer: true, chancellor: true, warchief: true,
          treasurer: true, scholar: true, spymaster: true, artisan: true,
        },
        councilTalkLevel: 'normal',
      },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 2, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    };

    return { state, unitId: 'scout-1' };
  }

  it('advances unit toward destination each turn', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 5, r: 1 });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    const unit = result.units[unitId];
    expect(unit).toBeDefined();
    expect(unit!.position.q).toBeGreaterThan(0);
    expect(unit!.automation).toBeDefined();
  });

  it('spends the whole turn of movement on the journey, not one step', () => {
    // A scout has 3 movement points and grassland costs 1: a journey used to take one step a turn whatever the unit
    // had left, so a scout crossed the map at a third of its speed and a settler at half (#1866).
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    const result = processTurn(state, new EventBus());
    const unit = result.units[unitId]!;
    expect(unit.position).toEqual({ q: 3, r: 1 });
    expect(unit.automation).toBeUndefined();
  });

  it('stops for the turn when the unit runs out of movement, and keeps the journey', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 5, r: 1 });
    const result = processTurn(state, new EventBus());
    const unit = result.units[unitId]!;
    expect(unit.position).toEqual({ q: 3, r: 1 });
    expect(unit.movementPointsLeft).toBe(0);
    expect(unit.automation).toEqual({ mode: 'journey', destination: { q: 5, r: 1 } });
  });

  it('clears automation when destination is reached', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 1, r: 1 });
    const bus = new EventBus();
    const result = processTurn(state, bus);
    const unit = result.units[unitId];
    expect(unit!.position).toEqual({ q: 1, r: 1 });
    expect(unit!.automation).toBeUndefined();
  });

  it('emits unit:journey-blocked and clears automation when path is unreachable', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 5, r: 1 });
    // Block all paths by making intermediate tiles ocean (impassable for land units)
    owned(state, 'map').tiles['1,1'] = { ...draftOf(state.map.tiles['1,1']!), terrain: 'ocean' };
    owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'ocean' };
    owned(state, 'map').tiles['1,2'] = { ...draftOf(state.map.tiles['1,2']!), terrain: 'ocean' };

    const bus = new EventBus();
    const blockedEvents: { unitId: string }[] = [];
    bus.on('unit:journey-blocked', (payload) => blockedEvents.push(payload));

    const result = processTurn(state, bus);
    expect(blockedEvents).toHaveLength(1);
    expect(fixtureValue(blockedEvents[0]).unitId).toBe(unitId);
    expect(result.units[unitId]!.automation).toBeUndefined();
  });

  it('walks around a tile it may not enter, instead of into it (#1934)', () => {
    // A path planned through a camp or a foreign city was refused at that step every turn, and the order was never
    // cleared: an AI scout sent beside a rival's city stood next to it for 100 rounds.
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    state.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 2, r: 1 }, strength: 1, spawnCooldown: 99 } };
    let next = processTurn(state, new EventBus());
    next = processTurn(next, new EventBus());
    expect(next.units[unitId]!.position).toEqual({ q: 3, r: 1 });
    expect(next.units[unitId]!.automation).toBeUndefined();
  });

  it('walks around a unit standing in its way (#1934)', () => {
    // lh-standard-large: a scout's path ran through a tile another civ's unit held, so its first step was refused
    // every round and the journey never started.
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    const squatter = { ...createUnit('warrior', 'barbarian', { q: 1, r: 1 }, state.idCounters), id: 'squatter' };
    state.units[squatter.id] = squatter;
    let next = processTurn(state, new EventBus());
    next = processTurn(next, new EventBus());
    expect(next.units[unitId]!.position).toEqual({ q: 3, r: 1 });
  });

  it('plans its path around a unit its owner can see, not into it (#1934)', () => {
    // The walk used to plan over the bare map and learn about the unit only when the step into it was refused: 377
    // refused steps in three matrix campaigns, which the AI action tally never saw.
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    state.units.squatter = { ...createUnit('warrior', 'barbarian', { q: 1, r: 1 }, state.idCounters), id: 'squatter' };
    const path = planJourneyPath(state, state.units[unitId]!, { q: 3, r: 1 }, new Set())!;
    expect(path.map(hexKey)).not.toContain('1,1');
    expect(path.at(-1)).toEqual({ q: 3, r: 1 });
  });

  it('plans straight through a unit its owner cannot see, so the path gives nothing away (#1934)', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    state.units.squatter = { ...createUnit('warrior', 'barbarian', { q: 1, r: 1 }, state.idCounters), id: 'squatter' };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,1'] = 'fog';
    const path = planJourneyPath(state, state.units[unitId]!, { q: 3, r: 1 }, new Set())!;
    expect(path.map(hexKey)).toEqual(['0,1', '1,1', '2,1', '3,1']);
  });

  it('plans to a destination its owner sees held, and leaves the refusal to the step (#1934)', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    state.units.squatter = { ...createUnit('warrior', 'barbarian', { q: 3, r: 1 }, state.idCounters), id: 'squatter' };
    const path = planJourneyPath(state, state.units[unitId]!, { q: 3, r: 1 }, new Set())!;
    expect(path.at(-1)).toEqual({ q: 3, r: 1 });
  });

  it('waits, keeping its order, while another unit holds the only way through (#1934)', () => {
    // lh-veteran-medium: another civ's scout stood on a one-tile land bridge. The settler's journey found no path
    // around it, ended, and was ordered again every round: 26 rounds of a settler standing at the bridge, its order
    // cleared each morning. A unit in the way moves; the way itself does not.
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 3, r: 1 });
    owned(state, 'map').tiles['1,0'] = { ...draftOf(state.map.tiles['1,0']!), terrain: 'ocean' };
    owned(state, 'map').tiles['1,2'] = { ...draftOf(state.map.tiles['1,2']!), terrain: 'ocean' };
    const squatter = { ...createUnit('warrior', 'barbarian', { q: 1, r: 1 }, state.idCounters), id: 'squatter' };
    state.units[squatter.id] = squatter;
    const bus = new EventBus();
    const blocked: string[] = [];
    bus.on('unit:journey-blocked', payload => blocked.push(payload.unitId));
    const waited = processTurn(state, bus);
    expect(waited.units[unitId]!.position).toEqual({ q: 0, r: 1 });
    expect(waited.units[unitId]!.automation).toEqual({ mode: 'journey', destination: { q: 3, r: 1 } });
    expect(blocked).toEqual([]);

    const { squatter: _gone, ...rest } = waited.units;
    const crossed = processTurn({ ...waited, units: rest }, bus);
    expect(crossed.units[unitId]!.position).toEqual({ q: 3, r: 1 });
  });

  it('walks up to a unit it sees holding the only way through, and waits there (#1934)', () => {
    // A journey planned around the units its owner sees found no way past a held land bridge and stood where it was,
    // however far off the bridge lay. It walks the open way as far as the tile before the one held, ready to cross.
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 4, r: 1 });
    for (const key of ['2,0', '2,2']) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'ocean' };
    const squatter = { ...createUnit('warrior', 'barbarian', { q: 2, r: 1 }, state.idCounters), id: 'squatter' };
    state.units[squatter.id] = squatter;
    const bus = new EventBus();
    const blocked: string[] = [];
    bus.on('unit:journey-blocked', payload => blocked.push(payload.unitId));
    const refusals = vi.spyOn(movementModule, 'executeValidatedUnitMove');

    const waited = processTurn(state, bus);

    expect(waited.units[unitId]!.position).toEqual({ q: 1, r: 1 });
    expect(waited.units[unitId]!.automation).toEqual({ mode: 'journey', destination: { q: 4, r: 1 } });
    expect(blocked).toEqual([]);
    expect(refusals.mock.results.filter(result => result.type === 'return' && !result.value.ok)).toEqual([]);
    refusals.mockRestore();
  });

  it('two journeys that meet head-on in a one-tile-wide pass: one steps aside and both arrive (#1934)', () => {
    // lh-veteran-medium: ai-4's scout and ai-1's settler met on a land bridge, each journey waiting for the other unit to
    // move. Both waited from round 44 until a war killed the scout at round 68. The unit with the lower id gives way.
    const { state, unitId } = makeJourneyFixture({ q: 1, r: 1 }, { q: 5, r: 1 });
    for (const key of ['2,0', '2,2', '3,0', '3,2']) owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'ocean' };
    const other = structuredClone(state.civilizations.player!);
    state.civilizations.other = { ...other, id: 'other', name: 'Other', isHuman: false, units: ['other-scout', 'other-settler'],
      diplomacy: createDiplomacyState(['player', 'other'], 'other') };
    state.units['other-settler'] = { ...state.units['settler-1']!, id: 'other-settler', owner: 'other', position: { q: 0, r: 2 } };
    owned(state.civilizations, 'player').diplomacy = createDiplomacyState(['player', 'other'], 'player');
    state.units['other-scout'] = { ...state.units[unitId]!, id: 'other-scout', owner: 'other', position: { q: 3, r: 1 },
      automation: { mode: 'journey', destination: { q: 0, r: 1 } } };
    let next = state;
    for (let turn = 0; turn < 6; turn += 1) next = workingStateOf(processTurn(next, new EventBus()));
    expect(next.units[unitId]!.position).toEqual({ q: 5, r: 1 });
    expect(next.units['other-scout']!.position).toEqual({ q: 0, r: 1 });
  });

  it('ends a journey whose next step is refused, and says so (#1934)', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 1, r: 1 });
    const squatter = { ...createUnit('warrior', 'barbarian', { q: 1, r: 1 }, state.idCounters), id: 'squatter' };
    state.units[squatter.id] = squatter;
    const bus = new EventBus();
    const blocked: string[] = [];
    bus.on('unit:journey-blocked', payload => blocked.push(payload.unitId));
    const result = processTurn(state, bus);
    expect(result.units[unitId]!.position).toEqual({ q: 0, r: 1 });
    expect(result.units[unitId]!.automation).toBeUndefined();
    expect(blocked).toEqual([unitId]);
  });

  it('#751: journey planning respects hull class — a coastal-only ship never plans a path across ocean', () => {
    const { state, unitId } = makeJourneyFixture({ q: 0, r: 1 }, { q: 5, r: 1 });
    const galley: Unit = { ...state.units[unitId]!, type: 'galley' };
    state.units[unitId] = galley;
    // The whole map between start and destination is ocean apart from a strip of coast at the
    // start — a coastal-only hull can never reach column 5, so this must behave exactly like
    // the "unreachable" case above, not silently accept a domain-only path through ocean.
    for (let q = 1; q <= 5; q += 1) {
      for (const r of [0, 1, 2]) {
        owned(state, 'map').tiles[`${q},${r}`] = { ...draftOf(state.map.tiles[`${q},${r}`]!), terrain: 'ocean' };
      }
    }
    owned(state, 'map').tiles['0,1'] = { ...draftOf(state.map.tiles['0,1']!), terrain: 'coast' };

    const bus = new EventBus();
    const blockedEvents: { unitId: string }[] = [];
    bus.on('unit:journey-blocked', (payload) => blockedEvents.push(payload));

    const result = processTurn(state, bus);
    expect(blockedEvents).toHaveLength(1);
    expect(fixtureValue(blockedEvents[0]).unitId).toBe(unitId);
    expect(result.units[unitId]!.automation).toBeUndefined();
    // The unit must not have silently taken a step into ocean before being caught.
    expect(result.units[unitId]!.position).toEqual({ q: 0, r: 1 });
  });

  it('#591 MR4: processTurn advances religion spread (processReligionTurn is wired in)', () => {
    const state = createNewGame(undefined, 'religion-turn-wiring', 'small');
    const civId = 'player';
    const capitalPos = { q: 0, r: 0 };
    const neighborPos = { q: 1, r: 0 };
    state.map = {
      width: 20, height: 20, wrapsHorizontally: false, rivers: [],
      tiles: Object.fromEntries([capitalPos, neighborPos].map(pos => [
        hexKey(pos),
        {
          coord: pos, terrain: 'grassland', elevation: 'lowland', resource: null,
          improvement: 'none', owner: civId, improvementTurnsLeft: 0, hasRiver: false,
          wonder: null, regionKey: 'continent-0',
        },
      ])),
    };
    const capital = foundCity(civId, capitalPos, state.map, state.idCounters);
    const neighbor = foundCity(civId, neighborPos, state.map, state.idCounters);
    capital.workedTiles = []; capital.productionQueue = [];
    neighbor.workedTiles = []; neighbor.productionQueue = [];
    state.cities = { [capital.id]: capital, [neighbor.id]: neighbor };
    owned(state.civilizations, civId).cities = [capital.id, neighbor.id];
    state.units = {};
    state.barbarianCamps = {};

    const religionId = `religion-${civId}`;
    state.religions = { [religionId]: { id: religionId, name: 'Order of Test', ownerCivId: civId, foundedTurn: 1 } };
    state.cityFaith = { [capital.id]: { religionId, isHolyCity: true } };

    const next = processTurn(state, new EventBus());
    expect(next.cityFaith?.[neighbor.id]?.conversionProgress?.[religionId]).toBeGreaterThan(0);
  });

  it('#593 MR6: processTurn advances religious loyalty pressure (processLoyaltyTurn is wired in)', () => {
    const state = createNewGame(undefined, 'loyalty-turn-wiring', 'small');
    const civId = 'player';
    const aiId = 'ai-1';
    const playerPos = { q: 0, r: 0 };
    const playerEdge = { q: 2, r: 0 };
    const aiPos = { q: 3, r: 0 };
    state.map = {
      width: 20, height: 20, wrapsHorizontally: false, rivers: [],
      tiles: Object.fromEntries([playerPos, playerEdge, aiPos].map(pos => [
        hexKey(pos),
        {
          coord: pos, terrain: 'grassland', elevation: 'lowland', resource: null,
          improvement: 'none', owner: pos === aiPos ? aiId : civId, improvementTurnsLeft: 0,
          hasRiver: false, wonder: null, regionKey: 'continent-0',
        },
      ])),
    };
    const capital = foundCity(civId, playerPos, state.map, state.idCounters);
    capital.ownedTiles = [playerPos, playerEdge];
    capital.workedTiles = []; capital.productionQueue = [];
    const aiCity = foundCity(aiId, aiPos, state.map, state.idCounters);
    aiCity.ownedTiles = [aiPos];
    aiCity.workedTiles = []; aiCity.productionQueue = [];
    state.cities = { [capital.id]: capital, [aiCity.id]: aiCity };
    owned(state.civilizations, civId).cities = [capital.id];
    owned(state.civilizations, aiId).cities = [aiCity.id];
    state.units = {};
    state.barbarianCamps = {};

    const religionId = `religion-${civId}`;
    state.religions = { [religionId]: { id: religionId, name: 'Order of Test', ownerCivId: civId, foundedTurn: 1 } };
    // One tick (10) short of the standard threshold (180) -- processTurn's single call to
    // processLoyaltyTurn must both advance the tick AND complete the flip this turn.
    state.cityFaith = { [aiCity.id]: { religionId, loyaltyProgress: { toCivId: civId, points: 170, sinceOwnerId: aiId } } };
    state.opponentChallenge = 'standard';

    const next = processTurn(state, new EventBus());
    expect(fixtureValue(next.cities[aiCity.id]).owner).toBe(civId);
    expect(next.cityFaith?.[aiCity.id]?.loyaltyProgress).toBeUndefined();
  });

  it('#591 MR4: completing Sacred Council founds a religion at the building city', () => {
    const state = createNewGame(undefined, 'sacred-council-completion', 'small');
    const civId = 'player';
    const pos = { q: 0, r: 0 };
    owned(state, 'map').tiles[hexKey(pos)] = {
      coord: pos, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: civId, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    const city = foundCity(civId, pos, state.map, state.idCounters);
    city.workedTiles = [];
    city.buildings = ['temple'];
    city.productionQueue = ['sacred_council'];
    city.productionProgress = 119; // 1 short of the 120 cost -- completes with even minimal production this turn
    state.cities = { [city.id]: city };
    owned(state.civilizations, civId).cities = [city.id];
    owned(owned(state.civilizations, civId), 'techState').completed = ['philosophy'];
    state.units = {};
    state.barbarianCamps = {};

    const next = processTurn(state, new EventBus());
    const religionId = `religion-${civId}`;
    expect(next.religions?.[religionId]).toMatchObject({ ownerCivId: civId });
    expect(next.cityFaith?.[city.id]).toMatchObject({ religionId, isHolyCity: true });
  });

  it('#545: completing a warhead increments strategicArsenal via the real turn-processing path, never persists into city.buildings', () => {
    const state = createNewGame(undefined, 'warhead-completion', 'small');
    const civId = 'player';
    const pos = { q: 0, r: 0 };
    owned(state, 'map').tiles[hexKey(pos)] = {
      coord: pos, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: civId, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    const city = foundCity(civId, pos, state.map, state.idCounters);
    city.workedTiles = [];
    city.productionQueue = ['warhead'];
    city.productionProgress = 259; // 1 short of the 260 cost -- completes this turn
    state.cities = { [city.id]: city };
    owned(state.civilizations, civId).cities = [city.id];
    // nuclear-physics gates the uranium resource definition itself
    // (RESOURCE_DEFINITIONS) -- needed for the marketplace purchase below to count.
    owned(owned(state.civilizations, civId), 'techState').completed = ['nuclear-weapons', 'nuclear-physics'];
    state.builtNationalProjects = {
      [`${civId}:manhattan_project`]: { civId, cityId: city.id, eraBuilt: 10 },
    };
    state.marketplace = {
      ...(state.marketplace ?? { tradeRoutes: [] }),
    };
    // #1506 MR09: a warhead now carries a hard uranium recipe. Give the civ the stock so the
    // commerce-resources phase can fund the active occurrence and completion can spend it.
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      [civId]: {
        balances: { 'resource:uranium': { native: 10, imported: 0 } },
        reservations: [],
        incoming: [],
        lastAccruedTurn: -1,
      },
    };
    state.units = {};
    state.barbarianCamps = {};

    const next = processTurn(state, new EventBus());

    expect(fixtureValue(next.civilizations[civId]).strategicArsenal).toBe(1);
    expect(next.cities[city.id]!.buildings).not.toContain('warhead');
  });

  describe('Great General candidate queueing (#544 MR3)', () => {
    it('queues a candidate choice for a human civ that has crossed its threshold by round end', () => {
      const state = createNewGame('rome', 'great-general-queue-1', 'small');
      owned(state.civilizations, 'player').generalProgress = { points: 999, generalsEarned: 0 };

      const next = processTurn(state, new EventBus());

      expect(next.pendingGeneralCandidateChoices).toHaveLength(1);
      expect(next.pendingGeneralCandidateChoices![0]!.civId).toBe('player');
    });

    it('does NOT queue a candidate choice for an AI civ, even if it has crossed its threshold', () => {
      const state = createNewGame('rome', 'great-general-queue-2', 'small');
      owned(state.civilizations, 'ai-1').generalProgress = { points: 999, generalsEarned: 0 };

      const next = processTurn(state, new EventBus());

      expect(next.pendingGeneralCandidateChoices ?? []).toHaveLength(0);
    });

    it('does not queue below the threshold', () => {
      const state = createNewGame('rome', 'great-general-queue-3', 'small');
      owned(state.civilizations, 'player').generalProgress = { points: 5, generalsEarned: 0 };

      const next = processTurn(state, new EventBus());

      expect(next.pendingGeneralCandidateChoices ?? []).toHaveLength(0);
    });
  });

  describe('#544 MR4 — General retirement (Final Command)', () => {
    it('a General who spent all 3 charges is retired during end-of-round processing', () => {
      const state = createNewGame('rome', 'general-retire-1', 'small');
      state.units['gen-1'] = {
        id: 'gen-1', type: 'great_general', owner: 'player', position: { q: 0, r: 0 },
        movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
        generalDefinitionId: 'gen_caesar', generalCommandChargesUsed: 3,
      } as Unit;
      owned(state.civilizations, 'player').units.push('gen-1');
      owned(state.civilizations, 'player').generalHistory = [{ unitId: 'gen-1', generalDefinitionId: 'gen_caesar', spawnedTurn: 1 }];

      const result = processTurn(state, new EventBus());

      expect(result.units['gen-1']).toBeUndefined();
    });

    it('emits general:retired through the bus when a General retires during a real round', () => {
      const state = createNewGame('rome', 'general-retire-2', 'small');
      state.units['gen-1'] = {
        id: 'gen-1', type: 'great_general', owner: 'player', position: { q: 0, r: 0 },
        movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
        generalDefinitionId: 'gen_caesar', generalCommandChargesUsed: 3,
      } as Unit;
      owned(state.civilizations, 'player').units.push('gen-1');
      owned(state.civilizations, 'player').generalHistory = [{ unitId: 'gen-1', generalDefinitionId: 'gen_caesar', spawnedTurn: 1 }];
      const bus = new EventBus();
      const onRetired = vi.fn();
      bus.on('general:retired', onRetired);

      processTurn(state, bus);

      expect(onRetired).toHaveBeenCalledWith(expect.objectContaining({ civId: 'player' }));
    });
  });
});

describe('deriveGeneralCandidateSeed — candidate-draw isolation across playthroughs (#932)', () => {
  it('is deterministic for a fixed (gameId, turn, civId) tuple', () => {
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'player'))
      .toBe(deriveGeneralCandidateSeed('game-abc', 5, 'player'));
  });

  it('folds in gameId: two playthroughs at the same turn for the same civ get different seeds', () => {
    const a = deriveGeneralCandidateSeed('game-abc', 5, 'player');
    const b = deriveGeneralCandidateSeed('game-xyz', 5, 'player');
    expect(a).not.toBe(b);
  });

  it('still varies with turn and with civId', () => {
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'player'))
      .not.toBe(deriveGeneralCandidateSeed('game-abc', 6, 'player'));
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'player'))
      .not.toBe(deriveGeneralCandidateSeed('game-abc', 5, 'ai-1'));
  });

  it('folds in gameId for the AI (non-human) path too, not just the human civ', () => {
    // turn-manager runs this per-civ for every civ (MR5 AI parity), so an AI
    // civ must get game-isolated draws as well.
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'ai-1'))
      .not.toBe(deriveGeneralCandidateSeed('game-xyz', 5, 'ai-1'));
  });

  it('gameId does not blur two civs together within one game (hot-seat / AI stay distinct)', () => {
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'player'))
      .not.toBe(deriveGeneralCandidateSeed('game-abc', 5, 'ai-1'));
    expect(deriveGeneralCandidateSeed('game-abc', 5, 'player-2'))
      .not.toBe(deriveGeneralCandidateSeed('game-abc', 5, 'player-3'));
  });

  it('a missing gameId (legacy save) still produces a stable non-negative integer seed', () => {
    const legacy = deriveGeneralCandidateSeed(undefined, 5, 'player');
    expect(Number.isInteger(legacy)).toBe(true);
    expect(legacy).toBeGreaterThanOrEqual(0);
    expect(deriveGeneralCandidateSeed(undefined, 5, 'player')).toBe(legacy);
  });

  it('end-to-end: different game seeds no longer draw the identical authored candidate set at the same turn', () => {
    const idSequences = ['pt-alpha', 'pt-bravo', 'pt-charlie', 'pt-delta', 'pt-echo'].map(seed => {
      const state = createNewGame('rome', seed, 'small');
      owned(state.civilizations, 'player').generalProgress = { points: 999, generalsEarned: 0 };
      const next = processTurn(state, new EventBus());
      return next.pendingGeneralCandidateChoices![0]!.candidateDefinitionIds.join(',');
    });

    // Before #932 every one of these would be byte-identical (seed derived from
    // (turn, civId) only). Deterministic per game, distinct across games.
    expect(new Set(idSequences).size).toBeGreaterThan(1);

    const repeat = (() => {
      const state = createNewGame('rome', 'pt-alpha', 'small');
      owned(state.civilizations, 'player').generalProgress = { points: 999, generalsEarned: 0 };
      return processTurn(state, new EventBus())
        .pendingGeneralCandidateChoices![0]!.candidateDefinitionIds.join(',');
    })();
    expect(repeat).toBe(idSequences[0]);
  });
});

describe('resource outposts survive the turn', () => {
  it('an Expedition outpost outside city territory completes, stays owned and grants its resource', async () => {
    const { resolveOutpostFounding, getCivAvailableResources } = await import('@/domain/resources/resource-access.queries');
    const { performEstablishOutpost } = await import('@/domain/units/outpost.commands');
    const { mapDistance } = await import('@/kernel/hex-utils');
    let state = createNewGame(undefined, 'outpost-survives-turns', 'small');
    const civId = state.currentPlayer;
    const anchors = [
      ...Object.values(state.cities).map(city => city.position),
      ...Object.values(state.units).map(unit => unit.position),
    ];
    const key = Object.keys(state.map.tiles).sort().find(candidate => {
      const tile = state.map.tiles[candidate]!;
      return !tile.owner && tile.terrain === 'hills' && !tile.wonder
        && anchors.every(position => mapDistance(state.map, position, tile.coord) > 6);
    })!;
    const coord = state.map.tiles[key]!.coord;
    owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), resource: 'iron', improvement: 'none', improvementTurnsLeft: 0 };
    owned(owned(state.civilizations, civId), 'techState').completed.push('bronze-working');
    const expedition = createUnit('expedition', civId, coord, state.idCounters);
    state.units[expedition.id] = expedition;
    owned(state.civilizations, civId).units.push(expedition.id);

    const intent = { civId, unitId: expedition.id };
    expect(resolveOutpostFounding(state, intent).ok).toBe(true);
    const outpost = performEstablishOutpost(state, intent);
    if (!outpost.ok) throw new Error(outpost.reason);
    state = workingStateOf(outpost.state);
    // The app's round runs the improvement countdown, then the world turn (turn-round-replay.ts).
    const { processImprovementTurns } = await import('@/domain/units/improvements.turn');
    const { published } = await import('@/kernel/event-bus');
    for (let round = 0; round < 3; round++) {
      const bus = new EventBus();
      state = workingStateOf(processTurn(published(bus, processImprovementTurns(state)), bus));
    }

    expect(state.map.tiles[key]).toMatchObject({ improvement: 'resource_outpost', improvementTurnsLeft: 0, owner: civId });
    expect(getCivAvailableResources(state, civId).has('iron')).toBe(true);
  }, simTimeout(2000));
});

import { orderCauseKeys } from '@/engine/ai/ai-decision-trace';
import { shortOf } from '../../helpers/force-demand';
import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { applyAIFuelConservation, applyAIProductionWithReport, economyValue, generateAIProductionCandidates } from '@/engine/ai/ai-production';
import { applyAIProduction } from '../../helpers/ai-production';
import type {
  GameState,
  PersonalityTraits,
  ResourceType,
} from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { getFuelConservationPolicy } from '@/domain/resources/fuel.queries';
import { grantTestResourceAccess, revokeTestResourceAccess } from '../../helpers/resource-access-fixtures';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getAvailableBuildings, getTrainableUnitsForCity } from '@/domain/cities/availability.queries';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { RESOURCE_DEFINITIONS } from '@/domain/resources/resource-definitions.catalog';
import * as researchOutput from '@/domain/economy/research-output.queries';
import * as economy from '@/domain/economy/economy.queries';
import { calculateMaintenance } from '@/domain/economy/economy.queries';
import { projectedBuildingMaintenanceImpact } from '@/engine/ai/ai-production-scoring';
import { createMicroBoard } from '../../helpers/micro-board';
import { workingStateOf } from '@/core/working-state';
import { computeUnrestPressure } from '@/domain/governance/faction-pressure.queries';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import { getAIStrategicRoles } from '@/domain/units/strategic-roles.queries';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { createEspionageCivState } from '@/systems/espionage-system';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { getProductionCostForCivItem } from '@/domain/cities/city-production-cost.queries';
import { buildReferenceEconomyCity } from '../../systems/helpers/pacing-reference-economy';
import { getReservedNationalProjectKeys } from '@/domain/cities/national-projects.queries';
import { getStrategicArsenal, getStrategicArsenalCapacity, hasManhattanProject } from '@/domain/superweapons/arsenal.queries';
import { getCapitalCityId } from '@/domain/civs/capital.queries';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { cityDistance } from '@/domain/cities/city-coords.queries';
import { isCityCenterTerrain, MIN_CITY_CENTER_DISTANCE } from '@/domain/world/city-sites.queries';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const aggressive: PersonalityTraits = {
  traits: ['aggressive'],
  warLikelihood: 1,
  diplomacyFocus: 0,
  expansionDrive: 0,
};

const expansionist: PersonalityTraits = {
  traits: ['expansionist'],
  warLikelihood: 0,
  diplomacyFocus: 0,
  expansionDrive: 1,
};

function demand(
  role: AIForceDemand['role'],
  missing = 1,
  priority = 100,
  sources = ['primary'],
): AIForceDemand {
  return {
    role,
    desired: missing,
    assigned: 0,
    missing,
    priority,
    shortfallBySource: shortOf(sources),
  };
}

function setupState(
  completed: string[] = [],
  cityIds = ['city-a'],
): WorkingState {
  const state = createNewGame(undefined, `ai-production-${cityIds.join('-')}`, 'small');
  const civ = owned(state.civilizations, 'ai-1');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  civ.cities = [];
  for (const [index, cityId] of cityIds.entries()) {
    const city = foundCity(
      civ.id,
      index === 0
        ? settler.position
        : { q: settler.position.q + index * 3, r: settler.position.r },
      state.map,
      state.idCounters,
    );
    city.id = cityId;
    city.population = 4;
    city.productionQueue = [];
    state.cities[cityId] = city;
    civ.cities.push(cityId);
    for (const coord of [city.position, ...hexNeighbors(city.position)]) {
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) {
        tile.terrain = 'plains';
      }
    }
  }
  owned(civ, 'techState').completed = [...completed];
  civ.gold = 500;
  return state;
}

function matureCityState(): WorkingState {
  const reference = buildReferenceEconomyCity(9);
  const state = setupState(reference.completedTechs);
  state.map = reference.map;
  const city = state.cities['city-a'] = { ...reference.city, id: 'city-a', owner: 'ai-1' };
  for (const tile of Object.values(owned(state, 'map').tiles)) tile.owner = 'ai-1';
  city.productionProgress = calculateProjectedCityYields(state, city.id).production;
  return state;
}

function grantResources(state: GameState, resources: ResourceType[]): void {
  grantTestResourceAccess(state, 'ai-1', resources);
}

/** Real native stock for a material good; #1506 selection needs the recipe funded, not just access. */
function grantStock(state: WorkingState, resource: ResourceType, amount = 10): void {
  const goodId = resourceGoodId(resource);
  const ledger = state.materialReservesByCiv?.['ai-1'] ?? {
    balances: {}, reservations: [], incoming: [], lastAccruedTurn: -1,
  };
  state.materialReservesByCiv = {
    ...(state.materialReservesByCiv ?? {}),
    'ai-1': { ...ledger, balances: { ...ledger.balances, [goodId]: { native: amount, imported: 0 } } },
  };
}

function makeCoastal(state: GameState, cityId = 'city-a'): void {
  const city = state.cities[cityId];
  const neighbor = hexNeighbors(fixtureValue(city).position)[0];
  const key = hexKey(fixtureValue(neighbor));
  if (state.map.tiles[key]) owned(state, 'map').tiles[key]!.terrain = 'coast';
}

describe('strategicArsenalValueScore (#545)', () => {
  it('scores warhead 0 with no strategic arsenal signal at peace, positive once at war', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };
    grantResources(state, ['uranium']);

    const atPeace = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'warhead')!;
    expect(atPeace.strategicArsenalValueScore).toBe(0);

    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    const atWar = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'warhead')!;
    expect(atWar.strategicArsenalValueScore).toBeGreaterThan(0);
    expect(atWar.score).toBeGreaterThan(atPeace.score);
  });

  it('bounds strategicArsenalValueScore at 3 simultaneous wars', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };
    grantResources(state, ['uranium']);
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player', 'civ-c', 'civ-d'];

    const atThreeWars = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'warhead')!;

    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player', 'civ-c', 'civ-d', 'civ-e', 'civ-f'];
    const atFiveWars = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'warhead')!;

    expect(atFiveWars.strategicArsenalValueScore).toBe(atThreeWars.strategicArsenalValueScore);
  });

  it('is 0 for a building with no arsenalCapacityGated capability, even at war', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    grantResources(state, ['uranium']);
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    const nuclearArsenal = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'nuclear_arsenal')!;
    expect(nuclearArsenal.strategicArsenalValueScore).toBe(0);
  });

  it('nets a positive total score for warhead when at war, unlike the reliably-negative score it would get with no signal', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };
    grantResources(state, ['uranium']);
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    // A believable era-10/11 production city, not this fixture's bare freshly-founded
    // default (near-zero yields) -- matches the ~22/turn baseline
    // era-pacing-profiles.catalog.ts calibrates marquee-band items like warhead against.
    owned(state.cities, 'city-a').buildings.push('nuclear_arsenal', 'workshop');

    const warhead = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'warhead')!;
    expect(warhead.score).toBeGreaterThan(0);
  });

  it('warhead appears among AI building candidates once eligible, scored by the generic pipeline', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };
    grantResources(state, ['uranium']);

    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'warhead')).toBe(true);

    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [];
    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'warhead')).toBe(false);
  });

  it('warhead drops out of AI building candidates once an arms-control pact caps the arsenal, even with physical capacity remaining (#545 MR6)', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };
    grantResources(state, ['uranium']);
    // Give physical capacity real headroom (base 1 + nuclear_arsenal 2 = 3) so
    // this genuinely proves the treaty cap (1) is the binding constraint --
    // without this, physical capacity alone (base 1) would already equal
    // strategicArsenal (1) and the test would pass for the wrong reason.
    owned(state.cities, 'city-a').buildings.push('nuclear_arsenal');
    owned(state.civilizations, 'ai-1').strategicArsenal = 1;
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).treaties = [
      { type: 'arms_control_pact', civA: 'ai-1', civB: 'ai-2', turnsRemaining: -1, arsenalCap: 1 },
    ];

    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'warhead')).toBe(false);
  });

  it('warhead never reaches strategicArsenalValueScore when superweapons is off (#545 MR7) -- confirms Task 3\'s getArsenalStatus gate alone is sufficient here', () => {
    // arsenalCapacityGated is set on warhead ONLY (verified directly against
    // BUILDINGS in buildings.catalog.ts -- nuclear_arsenal/missile_silo do not
    // carry it, contrary to an earlier design-review assumption). Since
    // getArsenalStatus (Task 3) already forces atCapacity: true when off,
    // getAvailableBuildings excludes warhead before this file's scoring loop
    // ever computes strategicArsenalValueScore for it -- there is no
    // reachable path left for a phantom AI incentive to leak through, so no
    // separate gate was added to strategicArsenalValueScore itself.
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    grantResources(state, ['uranium']);
    owned(state, 'settings').superweapons = 'off';
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player', 'ai-2', 'ai-3'];
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    expect(candidates.find(c => c.itemId === 'warhead')).toBeUndefined();
  });
});

describe('AI strategic production', () => {
  it('trains a land unit for a demand only in a city whose land units can reach the plan (#1934)', () => {
    const state = setupState(['archery'], ['city-a', 'city-b']);
    const demands = [{ ...demand('ranged', 1, 560, ['defend-island']), landUnitExcludedCityIds: ['city-a'] }];
    const fills = (cityId: string) => generateAIProductionCandidates(state, 'ai-1', cityId, demands, aggressive)
      .some(candidate => candidate.fulfilledRole === 'ranged');

    expect(fills('city-a')).toBe(false);
    expect(fills('city-b')).toBe(true);
  });

  it('generates SAM Site only from the AI city with both research and local prerequisites', () => {
    const state = setupState(['radar-systems', 'rocketry']);
    owned(state.cities, 'city-a').buildings = ['anti_air_battery', 'radar_station'];

    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'sam_site')).toBe(true);

    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['radar-systems'];
    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'sam_site')).toBe(false);
  });

  it.each(['explorer', 'standard', 'veteran'] as const)('keeps SAM Site legality identical for AI %s difficulty', difficulty => {
    const state = setupState(['radar-systems', 'rocketry']);
    state.opponentChallenge = difficulty;
    owned(state.cities, 'city-a').buildings = ['anti_air_battery', 'radar_station'];

    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'sam_site')).toBe(true);
  });

  it('does not let an AI use a rival city\'s hidden SAM prerequisites', () => {
    const state = setupState(['radar-systems', 'rocketry'], ['city-a', 'rival-city']);
    state.cities['rival-city'] = {
      ...state.cities['rival-city']!,
      owner: 'player',
      buildings: ['anti_air_battery', 'radar_station'],
    };
    owned(state.civilizations, 'player').cities = ['rival-city'];

    expect(generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .some(candidate => candidate.itemId === 'sam_site')).toBe(false);
  });

  it('scores typed air defense only against a visible hostile strike threat that can reach the city', () => {
    const state = setupState(['radar-systems', 'rocketry']);
    const city = owned(state.cities, 'city-a');
    city.buildings = ['anti_air_battery', 'radar_station'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    const bomber = createUnit('bomber', 'player', city.position, state.idCounters);
    bomber.id = 'visible-hostile-bomber';
    state.units[bomber.id] = bomber;
    owned(state.civilizations, 'player').units.push(bomber.id);
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(bomber.position)] = 'visible';

    const visibleThreat = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'sam_site')!;
    expect(visibleThreat.airDefenseThreatScore).toBe(120);

    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(bomber.position)] = 'fog';
    const hiddenThreat = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'sam_site')!;
    expect(hiddenThreat.airDefenseThreatScore).toBe(0);
    expect(visibleThreat.score).toBeGreaterThan(hiddenThreat.score);
  });

  it('boosts destroyer production score when a hostile submarine has been sighted (remembered) (#542)', () => {
    const state = setupState(['carrier-warfare']);
    makeCoastal(state);
    const observed = { q: 8, r: 4 };
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(observed)] = 'fog';
    const tile = state.map.tiles[hexKey(observed)];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').lastSeen = {
      [hexKey(observed)]: {
        coord: { ...observed },
        terrain: fixtureValue(tile).terrain,
        elevation: fixtureValue(tile).elevation,
        resource: fixtureValue(tile).resource,
        improvement: fixtureValue(tile).improvement,
        improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
        owner: fixtureValue(tile).owner,
        hasRiver: fixtureValue(tile).hasRiver,
        wonder: fixtureValue(tile).wonder,
        observedTurn: state.turn,
        source: 'observed',
        units: [{ id: 'rival-sub', type: 'submarine', owner: 'player', healthBand: 'healthy' }],
      },
    };

    const withThreat = generateAIProductionCandidates(state, 'ai-1', 'city-a', [demand('escort')], aggressive);
    const destroyerWithThreat = withThreat.find(candidate => candidate.itemId === 'destroyer')!;
    expect(destroyerWithThreat.submarineThreatScore).toBeGreaterThan(0);

    const withoutThreatState = { ...state, civilizations: { ...state.civilizations, 'ai-1': { ...state.civilizations['ai-1']!, visibility: { ...state.civilizations['ai-1']!.visibility, lastSeen: {} } } } };
    const withoutThreat = generateAIProductionCandidates(withoutThreatState, 'ai-1', 'city-a', [demand('escort')], aggressive);
    const destroyerWithoutThreat = withoutThreat.find(candidate => candidate.itemId === 'destroyer')!;
    expect(destroyerWithoutThreat.submarineThreatScore).toBe(0);

    expect(destroyerWithThreat.score).toBeGreaterThan(destroyerWithoutThreat.score);
  });

  it('does not boost non-destroyer unit candidates from a submarine sighting (#542)', () => {
    const state = setupState(['carrier-warfare']);
    makeCoastal(state);
    const observed = { q: 8, r: 4 };
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(observed)] = 'fog';
    const tile = state.map.tiles[hexKey(observed)];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').lastSeen = {
      [hexKey(observed)]: {
        coord: { ...observed },
        terrain: fixtureValue(tile).terrain,
        elevation: fixtureValue(tile).elevation,
        resource: fixtureValue(tile).resource,
        improvement: fixtureValue(tile).improvement,
        improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
        owner: fixtureValue(tile).owner,
        hasRiver: fixtureValue(tile).hasRiver,
        wonder: fixtureValue(tile).wonder,
        observedTurn: state.turn,
        source: 'observed',
        units: [{ id: 'rival-sub', type: 'submarine', owner: 'player', healthBand: 'healthy' }],
      },
    };

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [demand('frontline')], aggressive);
    const warrior = candidates.find(candidate => candidate.itemId === 'warrior');
    expect(warrior?.submarineThreatScore ?? 0).toBe(0);
  });

  it('offers Cuirassier for mobile demand only when the AI owns Horses and Iron', () => {
    const state = setupState([
      'animal-husbandry', 'bronze-working', 'rifle-tactics', 'professional-army',
    ]);
    grantResources(state, ['horses', 'iron']);

    const available = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('mobile')], aggressive,
    );
    expect(available.find(candidate => candidate.itemId === 'cuirassier')?.roles)
      .toEqual(expect.arrayContaining(['mobile', 'capture']));

    revokeTestResourceAccess(state, 'ai-1', ['iron']);
    const ironBlocked = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('mobile')], aggressive,
    );
    expect(ironBlocked.some(candidate => candidate.itemId === 'cuirassier')).toBe(false);
  });

  it('values the Cavalry Academy heavy-mounted discount through the canonical candidate ETA', () => {
    const state = setupState([
      'animal-husbandry', 'bronze-working', 'rifle-tactics', 'professional-army',
    ]);
    grantResources(state, ['horses', 'iron']);
    const undiscounted = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('mobile')], aggressive,
    ).find(candidate => candidate.itemId === 'cuirassier');

    owned(state.cities, 'city-a').buildings = ['cavalry-academy'];
    const discounted = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('mobile')], aggressive,
    ).find(candidate => candidate.itemId === 'cuirassier');

    expect(discounted?.productionTurns).toBeLessThan(undiscounted!.productionTurns);
  });

  it('does not generate a partially unlocked conjunctive unit candidate', () => {
    const state = setupState(['archery']);
    const archer = TRAINABLE_UNITS.find(unit => unit.type === 'archer')!;
    const original = archer.requiredTechs;
    archer.requiredTechs = ['bronze-working'];
    try {
      const candidates = generateAIProductionCandidates(
        state,
        'ai-1',
        'city-a',
        [demand('ranged')],
        aggressive,
      );
      expect(candidates.map(candidate => candidate.itemId)).not.toContain('archer');
    } finally {
      archer.requiredTechs = original;
    }
  });

  it('prioritizes a defensive espionage building only for a live detected city threat', () => {
    const state = setupState(['cold-war-networks', 'writing']);
    owned(state.cities, 'city-a').buildings = Object.keys(BUILDINGS)
      .filter(id => id !== 'security-bureau' && id !== 'library');
    state.espionage = {
      ...state.espionage,
      'ai-1': {
        ...createEspionageCivState(),
        detectedThreats: {
          hostile: {
            cityId: 'city-a', foreignCivId: 'player', detectedTurn: state.turn, expiresOnTurn: state.turn + 5,
          },
        },
      },
    };

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    const security = candidates.find(candidate => candidate.itemId === 'security-bureau')!;
    const library = candidates.find(candidate => candidate.itemId === 'library')!;
    expect(security.defensiveEspionageScore).toBe(40);
    expect(security.score).toBeGreaterThan(library.score);
    expect(fixtureValue(applyAIProduction(state, 'ai-1', [], aggressive).cities['city-a']).productionQueue)
      .toEqual(['security-bureau']);

    const withoutThreat = { ...state, espionage: { ...state.espionage, 'ai-1': createEspionageCivState() } };
    const noThreatCandidates = generateAIProductionCandidates(withoutThreat, 'ai-1', 'city-a', [], aggressive);
    expect(noThreatCandidates.find(candidate => candidate.itemId === 'security-bureau')!.defensiveEspionageScore).toBe(0);
    expect(fixtureValue(applyAIProduction(withoutThreat, 'ai-1', [], aggressive).cities['city-a']).productionQueue)
      .toEqual(['library']);
  });

  it('#1335: the scoped counter-intelligence building is valued through the same generic defensive-espionage score', () => {
    const state = setupState(['internet']);
    owned(state.cities, 'city-a').buildings = Object.keys(BUILDINGS)
      .filter(id => id !== 'cyber_defense_center');
    state.espionage = {
      ...state.espionage,
      'ai-1': {
        ...createEspionageCivState(),
        detectedThreats: {
          hostile: {
            cityId: 'city-a', foreignCivId: 'player', detectedTurn: state.turn, expiresOnTurn: state.turn + 5,
          },
        },
      },
    };

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    const cdc = candidates.find(candidate => candidate.itemId === 'cyber_defense_center')!;
    expect(cdc.defensiveEspionageScore).toBe(40);
  });

  it('selects an eligible catapult for missing siege demand', () => {
    const state = setupState(['gathering', 'siege-warfare']);
    grantResources(state, ['stone']);
    grantStock(state, 'stone');

    const result = applyAIProduction(state, 'ai-1', [demand('siege')], aggressive);

    expect(fixtureValue(result.cities['city-a']).productionQueue).toEqual(['catapult']);
  });

  it('preserves a non-empty city queue byte-for-byte', () => {
    const state = setupState(['gathering', 'siege-warfare']);
    grantResources(state, ['stone']);
    owned(state.cities, 'city-a').productionQueue = ['library', 'warrior'];
    const before = structuredClone(fixtureValue(state.cities['city-a']).productionQueue);

    const result = applyAIProduction(state, 'ai-1', [demand('siege')], aggressive);

    expect(fixtureValue(result.cities['city-a']).productionQueue).toEqual(before);
  });

  it('fills one missing siege slot only once across two idle cities', () => {
    const state = setupState(['gathering', 'siege-warfare'], ['city-a', 'city-b']);
    grantResources(state, ['stone']);
    grantStock(state, 'stone');

    const result = applyAIProduction(state, 'ai-1', [demand('siege')], aggressive);

    const queuedSiege = Object.values(result.cities)
      .flatMap(city => city.productionQueue)
      .filter(item =>
        TRAINABLE_UNITS.some(unit => unit.type === item)
        && getAIStrategicRoles(item as never).includes('siege'));
    expect(queuedSiege).toHaveLength(1);
  });

  it('scores each idle-city state once: one research baseline per state, the ranking reused until a queue changes (#1934)', () => {
    const deepFreeze = <T,>(value: T, seen = new WeakSet<object>()): T => {
      if (!value || typeof value !== 'object' || seen.has(value as object)) return value;
      seen.add(value as object);
      for (const child of Object.values(value as object)) deepFreeze(child, seen);
      return Object.freeze(value);
    };
    const state = setupState(['gathering', 'siege-warfare'], ['city-a', 'city-b', 'city-c']);
    grantResources(state, ['stone']);
    grantStock(state, 'stone');
    const baseline = vi.spyOn(researchOutput, 'computeResearchScoringBaseline');
    try {
      // Frozen: reusing results is only exact while nothing writes to the state they were computed from.
      const result = applyAIProduction(deepFreeze(state), 'ai-1', [demand('siege')], aggressive);
      const queued = ['city-a', 'city-b', 'city-c'].filter(id => fixtureValue(result.cities[id]).productionQueue.length > 0);
      expect(queued).toHaveLength(3);
      // The ranking pass scores all three cities against one state (one baseline). The first city filled takes
      // its ranking choice unchanged (no scoring), and each later city scores the state the previous enqueue
      // produced (one baseline each). Before #1934 every city computed its own baseline in both passes: six.
      expect(baseline).toHaveBeenCalledTimes(3);
    } finally {
      baseline.mockRestore();
    }
  });

  it('excludes resource-blocked and non-coastal naval candidates', () => {
    const state = setupState(['siege-warfare', 'galleys']);

    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('siege'), demand('naval-combat')],
      aggressive,
    );

    expect(candidates.map(candidate => candidate.itemId)).not.toContain('catapult');
    expect(candidates.map(candidate => candidate.itemId)).not.toContain('galley');
  });

  it('restricts critical and high strain to emergency defense or recovery', () => {
    const state = setupState(['gathering', 'siege-warfare']);
    grantResources(state, ['stone']);
    state.economyStatusByCiv = {
      'ai-1': {
        turn: state.turn,
        grossGoldIncome: 0,
        buildingMaintenance: 5,
        unitMaintenance: 5,
        netGoldPerTurn: -10,
        unpaidMaintenance: 10,
        strainLevel: 'critical',
      },
    };

    const offensive = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('siege')],
      aggressive,
    );
    const emergency = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('frontline', 1, 700, ['defense-overflow:city-a'])],
      aggressive,
    );

    expect(offensive.some(candidate => candidate.roles.includes('siege'))).toBe(false);
    expect(emergency.some(candidate => candidate.roles.includes('frontline'))).toBe(true);
  });

  it('lets emergency city defense outrank a slower offensive preference', () => {
    const state = setupState(['gathering', 'siege-warfare']);
    grantResources(state, ['stone']);

    const result = applyAIProduction(state, 'ai-1', [
      demand('siege', 1, 200),
      demand('frontline', 1, 700, ['defense-overflow:city-a']),
    ], aggressive);

    expect(fixtureValue(result.cities['city-a']).productionQueue[0]).toBe('warrior');
  });

  it('builds a transport for an explicit transport demand alone (#1066 amphibious routing)', () => {
    const state = setupState(['galleys']);
    makeCoastal(state);

    const transportOnly = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('transport')],
      expansionist,
    );
    const paired = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('transport'), demand('capture')],
      expansionist,
    );
    const unrelatedDemandOnly = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('worker')],
      expansionist,
    );

    expect(transportOnly.map(candidate => candidate.itemId)).toContain('transport');
    expect(paired.map(candidate => candidate.itemId)).toContain('transport');
    expect(unrelatedDemandOnly.map(candidate => candidate.itemId)).not.toContain('transport');
  });

  it('classifies carrier as naval combat and escort rather than transport', () => {
    expect(getAIStrategicRoles('carrier')).toEqual(['naval-combat', 'escort']);
  });

  it('uses city production ETA in candidate ranking', () => {
    const state = setupState([], ['city-a', 'city-b']);
    owned(state.cities, 'city-b').buildings = ['workshop'];

    const slow = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('frontline')],
      aggressive,
    ).find(candidate => candidate.itemId === 'warrior')!;
    const fast = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-b',
      [demand('frontline')],
      aggressive,
    ).find(candidate => candidate.itemId === 'warrior')!;

    expect(fast.productionTurns).toBeLessThan(slow.productionTurns);
    expect(fast.score).toBeGreaterThan(slow.score);
  });

  it('counts production carried over from the last completion in an empty queue, and only there (#1426)', () => {
    const state = setupState([], ['city-a']);
    const etaFor = (s: GameState) => generateAIProductionCandidates(
      s, 'ai-1', 'city-a', [demand('frontline')], aggressive,
    ).find(candidate => candidate.itemId === 'warrior')!.productionTurns;

    owned(state.cities, 'city-a').productionQueue = [];
    owned(state.cities, 'city-a').productionProgress = 0;
    const fromNothing = etaFor(state);

    const carried = structuredClone(state);
    owned(carried.cities, 'city-a').productionProgress = 1000; // more than any warrior costs
    expect(etaFor(carried)).toBe(1);
    expect(fromNothing).toBeGreaterThanOrEqual(1);

    // With something already queued the candidate would not inherit the stored progress, so it is not counted.
    const queued = structuredClone(carried);
    owned(queued.cities, 'city-a').productionQueue = ['shrine']; // a building, so the demand is still open
    expect(etaFor(queued)).toBe(fromNothing);
  });

  it('uses mature city capacity for a useful building before a low-priority worker', () => {
    const state = matureCityState();
    const city = state.cities['city-a'];
    const demands = [demand('worker', 1, 40, ['worker-infrastructure'])];
    const price = (id: string) => getProductionCostForCivItem(state, 'ai-1', fixtureValue(city).id, id);
    const workerCost = price('worker');
    expect(fixtureValue(city).productionProgress - workerCost).toBeGreaterThan(30);
    const useful = generateAIProductionCandidates(state, 'ai-1', fixtureValue(city).id, [], expansionist)
      .filter(candidate => candidate.kind === 'building' && candidate.fundableNow
        && candidate.score > 0 && price(candidate.itemId) >= fixtureValue(city).productionProgress);
    expect(useful.length).toBeGreaterThan(0);

    const result = applyAIProduction(state, 'ai-1', demands, expansionist);
    expect(useful.map(candidate => candidate.itemId)).toContain(fixtureValue(result.cities['city-a']).productionQueue[0]);
  });

  it('estimates a proposed build using the output available after idle conversion goes dormant', () => {
    const state = matureCityState();
    const city = owned(state.cities, 'city-a');
    city.productionProgress = 0;
    const workerETA = () => generateAIProductionCandidates(state, 'ai-1', city.id, [demand('worker')], expansionist)
      .find(candidate => candidate.itemId === 'worker')!.productionTurns;
    const before = workerETA();
    expect(before).toBe(1);
    city.idleProduction = 'science';
    expect(calculateProjectedCityYields(state, city.id).production).toBe(0);
    expect(workerETA()).toBe(before);
  });

  it('keeps routine worker demand ahead in a small city and when stored progress fits the cap', () => {
    const demands = [demand('worker', 1, 40, ['worker-infrastructure'])];
    const small = setupState();
    expect(fixtureValue(applyAIProduction(small, 'ai-1', demands, expansionist).cities['city-a']).productionQueue).toEqual(['worker']);

    const mature = matureCityState();
    const city = owned(mature.cities, 'city-a');
    const workerCost = getProductionCostForCivItem(mature, 'ai-1', fixtureValue(city).id, 'worker');
    for (const progress of [0, workerCost]) {
      fixtureValue(city).productionProgress = progress;
      expect(fixtureValue(applyAIProduction(mature, 'ai-1', demands, expansionist).cities[fixtureValue(city).id]).productionQueue).toEqual(['worker']);
    }
  });

  it.each([
    [60, 'home-guard'],
    [700, 'defense-overflow:city-a'],
  ])('preserves frontline demand at priority %i despite the carry at stake', (priority, source) => {
    const state = matureCityState();
    const resources = RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType);
    grantResources(state, resources);
    for (const resource of resources) grantStock(state, resource, 100);
    const demands = [demand('frontline', 1, priority, [source])];
    const defenders = generateAIProductionCandidates(state, 'ai-1', 'city-a', demands, aggressive)
      .filter(candidate => candidate.fundableNow && candidate.fulfilledRole === 'frontline');
    expect(defenders.length).toBeGreaterThan(0);
    expect(defenders.some(candidate => candidate.roles.includes('frontline'))).toBe(false);
    const result = applyAIProduction(state, 'ai-1', demands, aggressive);
    expect(defenders.map(candidate => candidate.itemId)).toContain(fixtureValue(result.cities['city-a']).productionQueue[0]);
  });

  it('uses a needed cheap worker when the only larger option lacks its hard recipe', () => {
    const state = matureCityState();
    const city = owned(state.cities, 'city-a');
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed.push('nuclear-weapons', 'nuclear-physics');
    state.builtNationalProjects = { 'ai-1:manhattan_project': { civId: 'ai-1', cityId: fixtureValue(city).id, eraBuilt: 10 } };
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    grantResources(state, ['uranium']);
    fixtureValue(city).buildings = Object.keys(BUILDINGS).filter(id => id !== 'warhead');
    const demands = [demand('worker', 1, 40, ['worker-infrastructure'])];
    const candidates = generateAIProductionCandidates(state, 'ai-1', fixtureValue(city).id, demands, aggressive);
    expect(candidates.find(candidate => candidate.itemId === 'warhead')).toMatchObject({ fundableNow: false });
    expect(candidates.filter(candidate => candidate.fundableNow).map(candidate => candidate.itemId)).toEqual(['worker']);
    expect(fixtureValue(applyAIProduction(state, 'ai-1', demands, aggressive).cities[fixtureValue(city).id]).productionQueue).toEqual(['worker']);
  });

  it('uses idle conversion when its only legal build is an unneeded repeatable item', () => {
    const state = setupState(['nuclear-weapons', 'nuclear-physics']);
    const city = owned(state.cities, 'city-a');
    city.buildings = Object.keys(BUILDINGS).filter(id => id !== 'warhead');
    state.builtNationalProjects = { 'ai-1:manhattan_project': { civId: 'ai-1', cityId: city.id, eraBuilt: 10 } };
    grantResources(state, ['uranium']);
    grantStock(state, 'uranium');
    expect(generateAIProductionCandidates(state, 'ai-1', city.id, [], aggressive))
      .toMatchObject([{ itemId: 'warhead', fundableNow: true }]);

    const result = applyAIProductionWithReport(state, 'ai-1', [], aggressive);
    expect(fixtureValue(result.state.cities[city.id]).productionQueue).toEqual([]);
    expect(result.report.converted[city.id]).toBe(fixtureValue(result.state.cities[city.id]).idleProduction);
    expect(result.report.converted[city.id]).toMatch(/^(gold|science)$/);
  });

  it('banks carried progress for future work when a developed city has only a low-value build', () => {
    const state = matureCityState();
    const city = owned(state.cities, 'city-a');
    city.buildings = Object.keys(BUILDINGS).filter(id => id !== 'barracks');
    const candidates = generateAIProductionCandidates(state, 'ai-1', city.id, [], expansionist);
    expect(candidates.filter(candidate => candidate.fundableNow).map(candidate => candidate.itemId)).toEqual(['barracks']);
    expect(city.productionProgress - getProductionCostForCivItem(state, 'ai-1', city.id, 'barracks'))
      .toBeGreaterThan(city.productionProgress / 2);

    const next = applyAIProduction(state, 'ai-1', [], expansionist);
    expect(fixtureValue(next.cities[city.id]).productionQueue).toEqual([]);
    expect(fixtureValue(next.cities[city.id]).idleProduction).toBe('science');
    expect(fixtureValue(next.cities[city.id]).productionProgress).toBe(city.productionProgress);
  });

  it('does not duplicate unique recon or detection support without visible demand', () => {
    const state = setupState(['balloon-corps', 'lookouts']);
    owned(state.cities, 'city-a').productionQueue = ['observation_balloon'];

    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('recon')],
      aggressive,
    );

    expect(candidates.map(candidate => candidate.itemId)).not.toContain('observation_balloon');
    expect(candidates.map(candidate => candidate.itemId)).not.toContain('scout_hound');
  });

  it('counts valid queued units as forecast role supply', () => {
    const state = setupState(['gathering', 'siege-warfare'], ['city-a', 'city-b']);
    grantResources(state, ['stone']);
    grantStock(state, 'stone');
    owned(state.cities, 'city-a').productionQueue = ['catapult'];

    const result = applyAIProduction(state, 'ai-1', [demand('siege')], aggressive);

    expect(fixtureValue(result.cities['city-a']).productionQueue).toEqual(['catapult']);
    expect(fixtureValue(result.cities['city-b']).productionQueue).not.toContain('catapult');
  });

  it('generates every currently trainable catalog unit including era-12 units', () => {
    const state = setupState(TECH_TREE.map(tech => tech.id));
    makeCoastal(state);
    owned(state.cities, 'city-a').buildings.push('stealth_airbase');
    grantResources(
      state,
      RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType),
    );

    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [
        demand('frontline', 99),
        demand('anti-armor', 99),
        demand('ranged', 99),
        demand('siege', 99),
        demand('mobile', 99),
        demand('air-combat', 99),
        demand('air-defense', 99),
        demand('naval-combat', 99),
        demand('transport', 99),
        demand('escort', 99),
        demand('recon', 99),
        demand('detection', 99),
        demand('settlement', 99),
        demand('worker', 99),
        demand('resource-expedition', 99),
        demand('trade', 99),
        demand('espionage', 99),
        demand('capture', 99),
      ],
      aggressive,
    );
    const generated = new Set(candidates.filter(candidate => candidate.kind === 'unit').map(candidate => candidate.itemId));

    const currentlyTrainable = getTrainableUnitsForCity(
      fixtureValue(state.cities['city-a']),
      fixtureValue(state.civilizations['ai-1']).techState.completed,
      state.map,
      fixtureValue(state.civilizations['ai-1']).civType,
      new Set(RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType)),
    );
    for (const unit of currentlyTrainable) {
      expect(generated, unit.type).toContain(unit.type);
    }
    expect(TRAINABLE_UNITS.map(unit => unit.type)).toContain('cyber_unit');
    expect(TRAINABLE_UNITS.map(unit => unit.type)).toContain('stealth_bomber');
    expect(generated).toContain('cyber_unit');
    expect(generated).toContain('stealth_bomber');
  });

  it('satisfies spy procurement with spy units even when a propagandist is already queued', () => {
    const state = setupState(['cyber-warfare', 'synthetic-media-operations'], ['city-a', 'city-b']);
    grantResources(state, RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType));
    const candidateUnits = (entry: AIForceDemand) =>
      generateAIProductionCandidates(state, 'ai-1', 'city-a', [entry], aggressive)
        .filter(candidate => candidate.kind === 'unit')
        .map(candidate => candidate.itemId);
    const procurement = demand('espionage', 1, 35, ['espionage-procurement']);

    expect(candidateUnits(demand('espionage')))
      .toEqual(expect.arrayContaining(['cyber_unit', 'propagandist', 'spy_hacker']));
    expect(candidateUnits(procurement)).toEqual(['spy_hacker']);

    owned(state.cities, 'city-b').productionQueue = ['propagandist'];
    expect(candidateUnits(procurement)).toEqual(['spy_hacker']);
  });

  it('generates every currently available building without hardcoded AI branches', () => {
    const state = setupState(TECH_TREE.map(tech => tech.id));
    state.era = 11;
    makeCoastal(state);
    grantResources(
      state,
      RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType),
    );
    // #545: warhead is arsenalCapacityGated -- researching nuclear-weapons alone
    // isn't enough, Manhattan Project must actually be built (this fixture grants
    // every tech but doesn't build anything), or it's correctly excluded from AI
    // candidates even though this maximal-availability fixture expects everything
    // researchable to also be a real candidate.
    state.builtNationalProjects = {
      'ai-1:manhattan_project': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 10 },
    };

    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [],
      aggressive,
    );
    const generated = new Set(
      candidates
        .filter(candidate => candidate.kind === 'building')
        .map(candidate => candidate.itemId),
    );
    const available = getAvailableBuildings(
      fixtureValue(state.cities['city-a']),
      fixtureValue(state.civilizations['ai-1']).techState.completed,
      state.map,
      new Set(RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType)),
      resolveCivilizationEra(fixtureValue(state.civilizations['ai-1']).techState.completed),
      getReservedNationalProjectKeys(state, 'ai-1'),
      'ai-1',
      {
        hasManhattanProject: hasManhattanProject(state, 'ai-1'),
        atCapacity: getStrategicArsenal(fixtureValue(state.civilizations['ai-1'])) >= getStrategicArsenalCapacity(state, 'ai-1'),
      },
      getCapitalCityId(state, 'ai-1'),
    );

    for (const building of available) {
      expect(generated, building.id).toContain(building.id);
    }
  });

  it('offers Bunker to an AI city with Walls and Reinforced Concrete through the shared building catalog', () => {
    const state = setupState(['reinforced-concrete']);
    owned(state.cities, 'city-a').buildings = ['walls'];

    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [],
      aggressive,
    );

    expect(candidates).toContainEqual(expect.objectContaining({
      itemId: 'bunker', kind: 'building', productionTurns: expect.any(Number),
    }));
  });

  it('counts empire-wide national-project yields in economy scoring', () => {
    const state = setupState(['gathering']);
    state.era = 1;
    const candidate = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [],
      aggressive,
    ).find(entry => entry.itemId === 'communal_stores');

    expect(candidate?.economyScore).toBeGreaterThan(0);
  });

  it('never queues one empire-unique national project in multiple cities', () => {
    const state = setupState(['gathering'], ['city-a', 'city-b']);
    state.era = 1;
    // Both cities hold every other building (~200+ advanced buildings), so keep treasury
    // unstrained so production isn't paused before testing unique-project deduplication.
    owned(state.civilizations, 'ai-1').gold = 2000;
    const allOtherBuildings = Object.keys(BUILDINGS)
      .filter(buildingId => buildingId !== 'communal_stores');
    owned(state.cities, 'city-a').buildings = [...allOtherBuildings];
    owned(state.cities, 'city-b').buildings = [...allOtherBuildings];

    const result = applyAIProduction(state, 'ai-1', [], aggressive);
    const queued = ['city-a', 'city-b']
      .flatMap(cityId => fixtureValue(result.cities[cityId]).productionQueue)
      .filter(itemId => itemId === 'communal_stores');

    expect(queued).toHaveLength(1);
  });

  it('fills missing capture capacity before pure siege even at lower priority', () => {
    const state = setupState(['gathering', 'siege-warfare']);
    grantResources(state, ['stone']);
    state.units = {};
    owned(state.civilizations, 'ai-1').units = [];

    const result = applyAIProduction(state, 'ai-1', [
      demand('siege', 1, 900),
      demand('capture', 1, 100),
    ], aggressive);

    expect(fixtureValue(result.cities['city-a']).productionQueue[0]).toBe('warrior');
  });

  it('lets personality affect a real tie and uses stable IDs for equal scores', () => {
    const state = setupState([]);

    const aggressiveCandidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('frontline'), demand('settlement')],
      aggressive,
    );
    const expansionCandidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('frontline'), demand('settlement')],
      expansionist,
    );

    expect(fixtureValue(aggressiveCandidates[0]).itemId).toBe('warrior');
    expect(fixtureValue(expansionCandidates[0]).itemId).toBe('settler');
    const equal = aggressiveCandidates
      .filter(candidate => candidate.itemId === 'settler' || candidate.itemId === 'warrior')
      .map(candidate => ({ ...candidate, score: 10 }))
      .sort((left, right) => right.score - left.score || left.itemId.localeCompare(right.itemId));
    expect(equal.map(candidate => candidate.itemId)).toEqual(['settler', 'warrior']);
  });
});

describe('happiness building AI scoring (#552)', () => {
  it('values a library by its non-negative marginal net research in the city that builds it', () => {
    const state = setupState(['writing'], ['city-a', 'city-b']);
    // Keep city-a securely first in the coordinated-science ordering so the
    // same library has a larger net empire effect there than in city-b.
    owned(state.cities, 'city-a').buildings.push('shrine', 'archive', 'observatory');

    const strongestCityLibrary = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'library')!;
    const marginalCityLibrary = generateAIProductionCandidates(state, 'ai-1', 'city-b', [], aggressive)
      .find(candidate => candidate.itemId === 'library')!;

    expect(strongestCityLibrary.researchValueScore).toBeGreaterThan(marginalCityLibrary.researchValueScore);
    expect(marginalCityLibrary.researchValueScore).toBeGreaterThanOrEqual(0);

    const eraTwoTechs = TECH_TREE
      .filter(tech => tech.era <= 2 && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
    const projectState = setupState([...eraTwoTechs, 'mathematics']);
    const scribesHall = generateAIProductionCandidates(projectState, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'scribes_hall')!;
    expect(scribesHall.researchValueScore).toBeGreaterThan(0);
  });

  it('economyValue scores a temple higher than an otherwise-identical zero-happiness building', () => {
    // temple: yields { science: 1 }, happiness: 1 → economyValue = 1*1.25 + 1*1.5 = 2.75
    // shrine: yields { science: 1 }, no happiness → economyValue = 1*1.25 = 1.25
    // Testing economyValue directly (rather than full candidate .score) isolates
    // the happiness term: candidate-level score also factors in productionCost
    // (via productionTurns), and temple/shrine costs differ substantially (45 vs
    // 8), which would dominate the comparison and mask the happiness delta.
    expect(economyValue('temple')).toBeGreaterThan(economyValue('shrine'));
    expect(economyValue('temple') - economyValue('shrine')).toBe(1.5);
  });

  it('a temple appears as a production candidate once philosophy is researched', () => {
    const state = setupState(['philosophy']);
    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    const temple = candidates.find(c => c.itemId === 'temple');
    expect(temple).toBeDefined();
    expect(temple!.economyScore).toBe(economyValue('temple', undefined, state.opponentChallenge));
  });
});

describe('#919 MR2 — AI values unrest relief (Courthouse)', () => {
  const era2Techs = TECH_TREE.filter(tech => tech.era <= 2 && tech.countsForEraAdvancement !== false)
    .map(tech => tech.id);

  // Twelve cities. `city-a` is placed far from `cap` (distance row) when `far` is set,
  // else clustered (no sprawl on city-a). Same city count/cost/production in both, so a
  // courthouse's productionTurns/maintenance terms are identical between them — only the
  // pressure-conditioned relief term differs.
  function empire(opts: { far: boolean; warCount: number }): GameState {
    const state = setupState([...era2Techs, 'magistracy'], ['cap', 'city-a']);
    const civ = owned(state.civilizations, 'ai-1');
    // A flat map: on the 30-wide small map, q 30 wraps onto the capital's own column.
    state.map = { ...state.map, wrapsHorizontally: false };
    owned(state.cities, 'cap').position = { q: 0, r: 0 };
    owned(state.cities, 'cap').buildings = [];
    owned(state.cities, 'city-a').position = opts.far ? { q: 30, r: 0 } : { q: 1, r: 0 };
    owned(state.cities, 'city-a').buildings = [];
    owned(state.cities, 'city-a').population = 6;
    for (let i = 3; i <= 12; i++) {
      const clone = { ...fixtureValue(state.cities['city-a']), id: `c${i}`, position: { q: i, r: 6 }, buildings: [] as string[] };
      state.cities[`c${i}`] = clone;
      fixtureValue(civ).cities.push(`c${i}`);
    }
    ownedDiplomacy(fixtureValue(civ)).atWarWith = Array.from({ length: opts.warCount }, (_, i) => `enemy-${i}`);
    fixtureValue(civ).gold = 5000;
    return state;
  }

  function candidate(state: GameState, id: string) {
    return generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === id)!;
  }

  it('scores courthouse relief only for a city a courthouse would actually help, and feeds it into .score', () => {
    const pressured = empire({ far: true, warCount: 2 });   // city-a: overextension + distance
    const calm = empire({ far: false, warCount: 0 });        // 12 cities but city-a clustered

    // city-a is genuinely over the unrest trigger in the pressured empire.
    expect(computeUnrestPressure('city-a', pressured, 0)).toBeGreaterThan(40);

    const chP = candidate(pressured, 'courthouse');
    const monP = candidate(pressured, 'monument');
    const chC = candidate(calm, 'courthouse');

    // monument (+1 gold, era 1, not in UNREST_RELIEF_SOURCES) never gets relief — proves
    // the term is keyed to the relief table, not to "cheap culture building".
    expect(monP.unrestReliefScore).toBe(0);
    // A courthouse in the clustered city still sees an empire-overextension row (12 cities),
    // so it gets SOME relief — but strictly less than the far city that also pays distance.
    expect(chP.unrestReliefScore).toBeGreaterThan(chC.unrestReliefScore);
    expect(chC.unrestReliefScore).toBeGreaterThan(0);

    // The relief term is a real positive contributor to the final score, not discarded.
    const reconstruct = (c: typeof chP, includeRelief: boolean) =>
      c.economyScore * 2 + c.personalityScore + c.citySpecializationScore
      + c.defensiveEspionageScore + c.airDefenseThreatScore + c.strategicArsenalValueScore
      + c.growthScore
      + (includeRelief ? c.unrestReliefScore : 0)
      - c.productionTurns * 1.5 - c.maintenanceRisk * 3;
    expect(reconstruct(chP, true)).toBeCloseTo(chP.score, 6);
    expect(reconstruct(chP, false)).toBeLessThan(chP.score);

    // Delta-of-deltas: courthouse-vs-monument gap is larger in the pressured empire, and
    // the extra gap is exactly the pressured courthouse's relief score (monument relief is
    // 0 both sides; productionTurns/maintenance are identical across the two fixtures).
    const monC = candidate(calm, 'monument');
    const gapPressured = chP.score - monP.score;
    const gapCalm = chC.score - monC.score;
    expect(gapPressured - gapCalm).toBeCloseTo(chP.unrestReliefScore - chC.unrestReliefScore, 4);
  });

  it('a tall, low-pressure AI city assigns courthouse zero relief score', () => {
    const state = setupState([...era2Techs, 'magistracy'], ['city-a', 'c2', 'c3']);
    owned(state.cities, 'city-a').buildings = [];
    // city-a is cities[0] => the capital => distance row 0; only 3 cities => no overextension row.
    expect(computeUnrestPressure('city-a', state, 0)).toBe(0);

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    const courthouse = candidates.find(c => c.itemId === 'courthouse');
    expect(courthouse?.unrestReliefScore ?? 0).toBe(0);
  });

  it('#927: values a Regional Capital at a non-capital seat for the pressure it relieves across the empire', () => {
    const era4Techs = TECH_TREE.filter(tech => tech.era <= 4 && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
    const state = setupState([...era4Techs, 'political-philosophy'], ['cap', 'city-a']);
    const civ = owned(state.civilizations, 'ai-1');
    // A flat map: on the 30-wide small map, q 30 wraps onto the capital's own column.
    state.map = { ...state.map, wrapsHorizontally: false };
    owned(state.cities, 'cap').position = { q: 0, r: 0 };
    owned(state.cities, 'city-a').position = { q: 30, r: 0 };
    for (let i = 3; i <= 12; i++) {
      const clone = { ...fixtureValue(state.cities['city-a']), id: `regional-${i}`, position: { q: 24 + i, r: 0 }, buildings: [] as string[] };
      state.cities[clone.id] = clone;
      fixtureValue(civ).cities.push(clone.id);
    }

    const regionalCapital = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(candidate => candidate.itemId === 'regional_capital');

    expect(regionalCapital).toBeDefined();
    expect(regionalCapital?.unrestReliefScore).toBeGreaterThan(0);
  });

  it.each(['explorer', 'standard', 'veteran'] as const)(
    '#926: values Military Administration identically for %s difficulty when war and conquest pressure apply',
    difficulty => {
      const completed = TECH_TREE.filter(tech => tech.era <= 3 && tech.countsForEraAdvancement !== false)
        .map(tech => tech.id);
      const state = setupState([...completed, 'civil-service']);
      state.opponentChallenge = difficulty;
      owned(state.cities, 'city-a').conquestTurn = state.turn;
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['enemy-1', 'enemy-2', 'enemy-3'];

      const administration = candidate(state, 'military-administration');

      expect(administration.unrestReliefScore).toBeGreaterThan(0);
      expect(administration.unrestReliefScore).toBe(27);
    },
  );
});

describe('#591 MR4 — milestone national project AI scoring', () => {
  it('economyValue treats a milestone NP as comparable to a normal same-era NP, not worthless', () => {
    // sacred_council has civYieldBonus: undefined (its effect is a one-time state
    // mutation, not a yield) -- without a milestone-specific floor, economyValue would
    // score it 0, deeply undercutting its 120-production-turn cost in the candidate
    // score formula (score = economyScore*2 - productionTurns*1.5 - ...) and making the
    // AI functionally never build it. Compare against philosophers_circle (era 3 NP,
    // civYieldBonus: { science: 3 } -> economyValue 3.75) as a same-era reference point.
    expect(economyValue('sacred_council')).toBeGreaterThan(0);
    expect(economyValue('sacred_council')).toBeGreaterThanOrEqual(economyValue('iron_legion'));
  });

  it('sacred_council scores comparably to a same-cost, same-era normal NP (not singled out as worthless)', () => {
    // Absolute score floors are meaningless here -- productionTurns dominates the
    // formula and swings hugely with this fixture's (low, unrealistic-for-era-3)
    // production rate. The real fairness check is RELATIVE: does sacred_council score
    // in the same ballpark as iron_legion, an equal-cost (120) era-3 NP, under the
    // identical city/production conditions -- proving the milestone floor actually
    // closed the gap, not just made the number less negative in isolation.
    const state = setupState(['philosophy', 'iron-forging']);
    state.era = 3;
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = TECH_TREE
      .filter(tech => tech.era <= 3 && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
    owned(state.cities, 'city-a').buildings = ['temple'];
    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    const sacredCouncil = candidates.find(c => c.itemId === 'sacred_council');
    const ironLegion = candidates.find(c => c.itemId === 'iron_legion');
    expect(sacredCouncil).toBeDefined();
    expect(ironLegion).toBeDefined();
    expect(Math.abs(sacredCouncil!.score - ironLegion!.score)).toBeLessThan(5);
  });
});

describe('#992 world race AI production scoring', () => {
  const era11Techs = TECH_TREE.filter(tech => tech.era <= 11 && tech.countsForEraAdvancement !== false)
    .map(tech => tech.id);

  it('scores the component (Space Program Initiative) positively once reachable', () => {
    const state = setupState(era11Techs);
    const candidate = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'space_program_initiative');
    expect(candidate).toBeDefined();
    expect(candidate!.worldRaceScore).toBeGreaterThan(0);
  });

  it('scores the launch attempt zero until the component is actually built, positive once it is', () => {
    const state = setupState(era11Techs);
    grantResources(state, ['aluminum']);

    const beforeComponent = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'first_satellite_launch');
    expect(beforeComponent?.worldRaceScore ?? 0).toBe(0);

    owned(state.cities, 'city-a').buildings = [...state.cities['city-a']!.buildings, 'space_program_initiative'];
    state.builtNationalProjects = { 'ai-1:space_program_initiative': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 11 } };

    const afterComponent = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'first_satellite_launch');
    expect(afterComponent).toBeDefined();
    expect(afterComponent!.worldRaceScore).toBeGreaterThan(0);
  });

  it('scores the launch attempt zero once a rival has already won the race', () => {
    const state = setupState(era11Techs);
    grantResources(state, ['aluminum']);
    owned(state.cities, 'city-a').buildings = [...state.cities['city-a']!.buildings, 'space_program_initiative'];
    state.builtNationalProjects = { 'ai-1:space_program_initiative': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 11 } };
    state.worldRaces = { 'first-satellite': { kind: 'first-satellite', winnerCivId: 'someone-else', completedTurn: 5 } };

    const candidate = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'first_satellite_launch');
    expect(candidate?.worldRaceScore ?? 0).toBe(0);
  });

  it('still scores the launch attempt positively when THIS civ is already the recorded winner', () => {
    const state = setupState(era11Techs);
    grantResources(state, ['aluminum']);
    owned(state.cities, 'city-a').buildings = [...state.cities['city-a']!.buildings, 'space_program_initiative'];
    state.builtNationalProjects = { 'ai-1:space_program_initiative': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 11 } };
    state.worldRaces = { 'first-satellite': { kind: 'first-satellite', winnerCivId: 'ai-1', completedTurn: 5 } };

    const candidate = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'first_satellite_launch');
    expect(candidate?.worldRaceScore ?? 0).toBeGreaterThan(0);
  });
});

describe('#986 Science Victory (Interstellar Colony) AI production scoring', () => {
  const era13Techs = TECH_TREE.filter(tech => tech.era <= 13 && tech.countsForEraAdvancement !== false)
    .map(tech => tech.id);

  it('scores the component (Mars Robotics Initiative) positively once reachable', () => {
    const state = setupState(era13Techs);
    const candidate = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'mars_robotics_initiative');
    expect(candidate).toBeDefined();
    expect(candidate!.worldRaceScore).toBeGreaterThan(0);
  });

  it('scores the launch attempt zero until the component is built, positive once it is, zero again once a rival wins', () => {
    const state = setupState(era13Techs);
    grantResources(state, ['uranium']);

    const beforeComponent = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'interstellar_launch_program');
    expect(beforeComponent?.worldRaceScore ?? 0).toBe(0);

    owned(state.cities, 'city-a').buildings = [...state.cities['city-a']!.buildings, 'mars_robotics_initiative'];
    state.builtNationalProjects = { 'ai-1:mars_robotics_initiative': { civId: 'ai-1', cityId: 'city-a', eraBuilt: 13 } };

    const afterComponent = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'interstellar_launch_program');
    expect(afterComponent!.worldRaceScore).toBeGreaterThan(0);

    state.worldRaces = { 'interstellar-colony': { kind: 'interstellar-colony', winnerCivId: 'someone-else', completedTurn: 5 } };
    const afterRivalWon = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'interstellar_launch_program');
    expect(afterRivalWon?.worldRaceScore ?? 0).toBe(0);
  });
});

describe('#592 MR5 — missionary production scoring', () => {
  function withFoundedReligion(state: WorkingState, cityId: string, boon?: 'serenity' | 'tithes' | 'fervor'): GameState {
    const religionId = 'religion-ai-1';
    state.religions = { [religionId]: { id: religionId, name: 'Test Faith', ownerCivId: 'ai-1', foundedTurn: 1, boon } };
    state.cityFaith = { [cityId]: { religionId } };
    owned(state.cities, cityId).buildings = [...state.cities[cityId]!.buildings, 'temple'];
    discoverFriendlyMinors(state, [cityId]);
    return state;
  }

  /** Every city-state is known, on the civ's own landmass and not yet of its faith: work for a missionary. */
  function discoverFriendlyMinors(state: GameState, cityIds: string[]): void {
    const home = state.map.tiles[hexKey(state.cities[cityIds[0]!]!.position)]!;
    for (const minor of Object.values(state.minorCivs)) {
      const position = state.cities[minor.cityId]!.position;
      owned(state, 'map').tiles[hexKey(position)]!.regionKey = home.regionKey;
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(position)] = 'visible';
    }
  }

  it('missionary is NOT a candidate without a founded religion + own-faith Temple city', () => {
    const state = setupState(['philosophy']);
    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    expect(candidates.find(c => c.itemId === 'missionary')).toBeUndefined();
  });

  it('missionary IS a candidate once religion + own faith + Temple all hold', () => {
    const state = withFoundedReligion(setupState(['philosophy']), 'city-a');
    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', [], aggressive);
    expect(candidates.find(c => c.itemId === 'missionary')).toBeDefined();
  });

  it('scores missionary higher for a civ with the Fervor boon than one without, all else equal', () => {
    const stateFervor = withFoundedReligion(setupState(['philosophy']), 'city-a', 'fervor');
    const stateNoBoon = withFoundedReligion(setupState(['philosophy']), 'city-a');
    const fervorScore = generateAIProductionCandidates(stateFervor, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'missionary')?.score ?? -Infinity;
    const baseScore = generateAIProductionCandidates(stateNoBoon, 'ai-1', 'city-a', [], aggressive)
      .find(c => c.itemId === 'missionary')?.score ?? -Infinity;
    expect(fervorScore).toBeGreaterThan(baseScore);
  });

  // #1480: the candidate used to be unbounded -- one missionary per city per round, forever,
  // because its flat score never decreased and nothing counted what the civ already owned.
  describe('#1480 missionary supply cap', () => {
    function withOwnFaith(cityIds: string[]): WorkingState {
      const state = setupState(['philosophy'], cityIds);
      const religionId = 'religion-ai-1';
      state.religions = {
        [religionId]: { id: religionId, name: 'Test Faith', ownerCivId: 'ai-1', foundedTurn: 1 },
      };
      for (const cityId of cityIds) {
        state.cityFaith = { ...(state.cityFaith ?? {}), [cityId]: { religionId } };
        owned(state.cities, cityId).buildings = [...state.cities[cityId]!.buildings, 'temple'];
      }
      discoverFriendlyMinors(state, cityIds);
      return state;
    }

    function giveMissionary(state: WorkingState, cityId: string): void {
      const civ = owned(state.civilizations, 'ai-1');
      const unit = createUnit('missionary', civ.id, state.cities[cityId]!.position, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }

    const missionaryCandidate = (state: GameState, cityId = 'city-a') =>
      generateAIProductionCandidates(state, 'ai-1', cityId, [], aggressive)
        .find(candidate => candidate.itemId === 'missionary');

    it('still offers a missionary while the city-count cap has room', () => {
      const state = withOwnFaith(['city-a', 'city-b']);
      giveMissionary(state, 'city-a');

      expect(missionaryCandidate(state)).toBeDefined();
    });

    it('offers none when every city it could walk to already follows its faith (#1934)', () => {
      const state = withOwnFaith(['city-a', 'city-b']);
      for (const minor of Object.values(state.minorCivs)) {
        state.cityFaith = { ...state.cityFaith, [minor.cityId]: { religionId: 'religion-ai-1' } };
      }

      expect(missionaryCandidate(state)).toBeUndefined();
    });

    it('offers none when the only cities left to convert lie on another landmass (#1934)', () => {
      const state = withOwnFaith(['city-a', 'city-b']);
      for (const minor of Object.values(state.minorCivs)) {
        owned(state, 'map').tiles[hexKey(state.cities[minor.cityId]!.position)]!.regionKey = 'far-island';
      }

      expect(missionaryCandidate(state)).toBeUndefined();
    });

    it('stops offering missionaries once the civ already holds one per city', () => {
      const state = withOwnFaith(['city-a', 'city-b']);
      giveMissionary(state, 'city-a');
      giveMissionary(state, 'city-b');

      expect(missionaryCandidate(state)).toBeUndefined();
    });

    it('counts a missionary already queued, so one round cannot overshoot the cap', () => {
      const state = withOwnFaith(['city-a']);
      owned(state.cities, 'city-a').productionQueue = ['missionary'];

      expect(missionaryCandidate(state)).toBeUndefined();
    });

    it('ignores a queued missionary in a city the civ no longer owns', () => {
      const state = withOwnFaith(['city-a']);
      // A stale roster entry: `civ.cities` names a city that is not owned by this civ.
      state.cities['city-stale'] = {
        ...state.cities['city-a']!,
        id: 'city-stale',
        owner: 'player',
        productionQueue: ['missionary'],
      };
      owned(state.civilizations, 'ai-1').cities = [...state.civilizations['ai-1']!.cities, 'city-stale'];

      expect(missionaryCandidate(state)).toBeDefined();
    });
  });

  it('Attack Helicopter production candidate is byte-identical whether or not its airAssault capability field is present (regression for the "no production reweighting" design decision, #543 Phase 2)', () => {
    const state = setupState(['helicopter-warfare']);
    owned(state.cities, 'city-a').buildings = ['helicopter_base'];
    const demands = [demand('ranged')];

    const withCapability = generateAIProductionCandidates(state, 'ai-1', 'city-a', demands, aggressive)
      .find(c => c.itemId === 'attack_helicopter');
    expect(withCapability).toBeDefined();

    const originalAirAssault = UNIT_DEFINITIONS.attack_helicopter.airAssault;
    delete UNIT_DEFINITIONS.attack_helicopter.airAssault;
    try {
      const withoutCapability = generateAIProductionCandidates(state, 'ai-1', 'city-a', demands, aggressive)
        .find(c => c.itemId === 'attack_helicopter');
      expect(withoutCapability).toEqual(withCapability);
    } finally {
      UNIT_DEFINITIONS.attack_helicopter.airAssault = originalAirAssault;
    }
  });
});

describe('AI carrier deck composition nudging (#582)', () => {
  it('discounts a candidate role already well-represented on a specific carrier\'s current air wing', () => {
    const stackedState = setupState(['jet-aviation', 'carrier-warfare']);
    const stackedCity = owned(stackedState.cities, 'city-a');
    stackedCity.buildings = ['airfield'];
    const carrier = { ...createUnit('carrier', 'ai-1', stackedCity.position, stackedState.idCounters), id: 'carrier-1' };
    stackedState.units[carrier.id] = carrier;
    owned(stackedState.civilizations, 'ai-1').units.push(carrier.id);
    const aboardFighter = { ...createUnit('jet_fighter', 'ai-1', stackedCity.position, stackedState.idCounters), id: 'fighter-aboard', airBase: { kind: 'carrier' as const, unitId: carrier.id } };
    stackedState.units[aboardFighter.id] = aboardFighter;
    owned(stackedState.civilizations, 'ai-1').units.push(aboardFighter.id);

    const stackedCandidate = generateAIProductionCandidates(stackedState, 'ai-1', 'city-a', [demand('air-combat')], aggressive)
      .find(c => c.itemId === 'jet_fighter')!;

    const emptyState = setupState(['jet-aviation', 'carrier-warfare']);
    const emptyCity = owned(emptyState.cities, 'city-a');
    emptyCity.buildings = ['airfield'];
    const emptyCarrier = { ...createUnit('carrier', 'ai-1', emptyCity.position, emptyState.idCounters), id: 'carrier-1' };
    emptyState.units[emptyCarrier.id] = emptyCarrier;
    owned(emptyState.civilizations, 'ai-1').units.push(emptyCarrier.id);

    const emptyCandidate = generateAIProductionCandidates(emptyState, 'ai-1', 'city-a', [demand('air-combat')], aggressive)
      .find(c => c.itemId === 'jet_fighter')!;

    expect(stackedCandidate.carrierCompositionScore).toBeLessThan(emptyCandidate.carrierCompositionScore);
    expect(stackedCandidate.score).toBeLessThan(emptyCandidate.score);
  });

  it('boosts patrol-aircraft candidate scoring when a remembered hostile submarine sighting exists near a civ-owned carrier', () => {
    const state = setupState(['carrier-warfare', 'radar-systems']);
    const city = owned(state.cities, 'city-a');
    city.buildings = ['airfield'];
    const carrier = { ...createUnit('carrier', 'ai-1', city.position, state.idCounters), id: 'carrier-1' };
    state.units[carrier.id] = carrier;
    owned(state.civilizations, 'ai-1').units.push(carrier.id);

    const observed = { q: 8, r: 4 };
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(observed)] = 'fog';
    const tile = state.map.tiles[hexKey(observed)];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').lastSeen = {
      [hexKey(observed)]: {
        coord: { ...observed },
        terrain: fixtureValue(tile).terrain,
        elevation: fixtureValue(tile).elevation,
        resource: fixtureValue(tile).resource,
        improvement: fixtureValue(tile).improvement,
        improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
        owner: fixtureValue(tile).owner,
        hasRiver: fixtureValue(tile).hasRiver,
        wonder: fixtureValue(tile).wonder,
        observedTurn: state.turn,
        source: 'observed',
        units: [{ id: 'rival-sub', type: 'submarine', owner: 'player', healthBand: 'healthy' }],
      },
    };

    const withThreat = generateAIProductionCandidates(state, 'ai-1', 'city-a', [demand('recon')], aggressive)
      .find(c => c.itemId === 'maritime_patrol_aircraft')!;
    expect(withThreat.carrierCompositionScore).toBeGreaterThan(0);

    const withoutThreatState = { ...state, civilizations: { ...state.civilizations, 'ai-1': { ...state.civilizations['ai-1']!, visibility: { ...state.civilizations['ai-1']!.visibility, lastSeen: {} } } } };
    const withoutThreat = generateAIProductionCandidates(withoutThreatState, 'ai-1', 'city-a', [demand('recon')], aggressive)
      .find(c => c.itemId === 'maritime_patrol_aircraft')!;
    expect(withoutThreat.carrierCompositionScore).toBe(0);

    expect(withThreat.score).toBeGreaterThan(withoutThreat.score);
  });

  it('scales the patrol submarine-threat bonus by difficulty, matching submarineThreatScore\'s own submarineEscortWeight convention', () => {
    function makeThreatenedState(challenge: 'explorer' | 'veteran') {
      const state = setupState(['carrier-warfare', 'radar-systems']);
      state.opponentChallenge = challenge;
      const city = owned(state.cities, 'city-a');
      city.buildings = ['airfield'];
      const carrier = { ...createUnit('carrier', 'ai-1', city.position, state.idCounters), id: 'carrier-1' };
      state.units[carrier.id] = carrier;
      owned(state.civilizations, 'ai-1').units.push(carrier.id);

      const observed = { q: 8, r: 4 };
      owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(observed)] = 'fog';
      const tile = state.map.tiles[hexKey(observed)];
      owned(owned(state.civilizations, 'ai-1'), 'visibility').lastSeen = {
        [hexKey(observed)]: {
          coord: { ...observed },
          terrain: fixtureValue(tile).terrain,
          elevation: fixtureValue(tile).elevation,
          resource: fixtureValue(tile).resource,
          improvement: fixtureValue(tile).improvement,
          improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
          owner: fixtureValue(tile).owner,
          hasRiver: fixtureValue(tile).hasRiver,
          wonder: fixtureValue(tile).wonder,
          observedTurn: state.turn,
          source: 'observed',
          units: [{ id: 'rival-sub', type: 'submarine', owner: 'player', healthBand: 'healthy' }],
        },
      };
      return state;
    }

    const explorerScore = generateAIProductionCandidates(makeThreatenedState('explorer'), 'ai-1', 'city-a', [demand('recon')], aggressive)
      .find(c => c.itemId === 'maritime_patrol_aircraft')!.carrierCompositionScore;
    const veteranScore = generateAIProductionCandidates(makeThreatenedState('veteran'), 'ai-1', 'city-a', [demand('recon')], aggressive)
      .find(c => c.itemId === 'maritime_patrol_aircraft')!.carrierCompositionScore;

    expect(explorerScore).toBeGreaterThan(0);
    expect(veteranScore).toBeGreaterThan(explorerScore);
  });

  it('does not boost patrol scoring when no submarine has actually been perceived by this civ (no hidden information)', () => {
    const state = setupState(['carrier-warfare', 'radar-systems']);
    const city = owned(state.cities, 'city-a');
    city.buildings = ['airfield'];
    const carrier = { ...createUnit('carrier', 'ai-1', city.position, state.idCounters), id: 'carrier-1' };
    state.units[carrier.id] = carrier;
    owned(state.civilizations, 'ai-1').units.push(carrier.id);

    // A real hostile submarine exists in raw GameState, far from any AI
    // detector, with no visibility.lastSeen entry -- genuinely unscouted.
    const hiddenSub = { ...createUnit('submarine', 'player', { q: 20, r: 20 }, state.idCounters), id: 'unseen-sub' };
    state.units[hiddenSub.id] = hiddenSub;
    owned(state.civilizations, 'player').units.push(hiddenSub.id);

    const candidate = generateAIProductionCandidates(state, 'ai-1', 'city-a', [demand('recon')], aggressive)
      .find(c => c.itemId === 'maritime_patrol_aircraft')!;
    expect(candidate.carrierCompositionScore).toBe(0);
  });
});

describe('#1064 production selection invariants', () => {
  it('enqueues the top-ranked item even when every candidate scores negative', () => {
    // The score is a RANKING, not a veto. A one-city AI with low production
    // legitimately has all-negative candidates, and idling is strictly worse --
    // idling is the production-idle finding this work exists to remove.
    const state = createNewGame(undefined, 'production-negative-scores', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    // createNewGame starts every civ cityless (settler + warrior only) -- found one on
    // a real, legally spaced tile before referencing civ.cities[0].
    const startingPosition = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const home = foundCity(civ.id, startingPosition, state.map, state.idCounters);
    state.cities[home.id] = home;
    civ.cities.push(home.id);
    home.productionQueue = [];

    const next = applyAIProduction(state, civ.id, [], aggressive);

    expect(next.cities[home.id]!.productionQueue.length).toBeGreaterThan(0);
  });

  it('queues at most one settler empire-wide per round', () => {
    const state = createNewGame(undefined, 'production-one-settler', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    // Real, legally spaced tiles: a city whose map tile does not exist breaks the
    // yield projection every production candidate is priced against.
    const taken = Object.values(state.cities).map(city => city.position);
    for (const tile of Object.values(state.map.tiles)) {
      if (fixtureValue(civ).cities.length >= 4) break;
      if (!isCityCenterTerrain(tile.terrain)) continue;
      if (taken.some(p => cityDistance(tile.coord, p, state.map) < MIN_CITY_CENTER_DISTANCE)) continue;
      const city = foundCity(fixtureValue(civ).id, tile.coord, state.map, state.idCounters);
      state.cities[city.id] = city;
      fixtureValue(civ).cities.push(city.id);
      taken.push(tile.coord);
    }
    for (const cityId of fixtureValue(civ).cities) owned(state.cities, cityId).productionQueue = [];

    const next = applyAIProduction(state, fixtureValue(civ).id, [{
      role: 'settlement', desired: 1, assigned: 0, missing: 1,
      priority: 90, shortfallBySource: shortOf(['objective-readiness']),
    }], aggressive);
    const settlers = fixtureValue(civ).cities
      .filter(cityId => next.cities[cityId]?.productionQueue[0] === 'settler');

    expect(settlers).toHaveLength(1);
  });
});

// #1113: production-idle root cause. A civ that researches `tactics` without owning
// `copper` used to lose `archer` (obsoleted) with no way to build `crossbowman` (its
// successor, resource-gated) -- leaving a `ranged` force demand permanently
// unsatisfiable and, if nothing else is legally buildable that round, the city idle.
// `.claude/rules/game-systems.md`'s `isUnitObsolete` fix keeps archer trainable until
// copper is actually available; these tests prove the AI production layer picks it up.
describe('#1113 — production-idle: resource-locked successor no longer starves a role', () => {
  it('proposes archer for an unsatisfiable ranged demand when copper is unavailable', () => {
    const state = setupState(['archery', 'tactics']);
    const candidates = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('ranged', 3, 580)], aggressive,
    );
    expect(candidates.some(c => c.itemId === 'archer')).toBe(true);
    expect(candidates.some(c => c.itemId === 'crossbowman')).toBe(false);
  });

  it('proposes crossbowman instead once copper is available, not archer', () => {
    const state = setupState(['archery', 'tactics', 'stone-weapons']);
    grantResources(state, ['copper']);
    grantStock(state, 'copper');
    const candidates = generateAIProductionCandidates(
      state, 'ai-1', 'city-a', [demand('ranged', 3, 580)], aggressive,
    );
    expect(candidates.some(c => c.itemId === 'crossbowman')).toBe(true);
    expect(candidates.some(c => c.itemId === 'archer')).toBe(false);
  });

  it('actually queues archer (not left idle) for a city with only a ranged demand and no copper', () => {
    const state = setupState(['archery', 'tactics']);
    const next = applyAIProduction(state, 'ai-1', [demand('ranged', 3, 580)], aggressive);
    expect(next.cities['city-a']!.productionQueue[0]).toBe('archer');
  });

  it('emergency-priority demand still outranks a resource-locked-successor role in the same city', () => {
    // A frontline demand (unaffected by any resource lock) is emergency-priority
    // (isEmergencyDemand requires priority >= 500) and must still win over a
    // low-priority, non-emergency ranged demand's own (now-available) candidate --
    // whichever specific frontline unit the AI's cost/turns scoring prefers.
    const state = setupState(['archery', 'tactics', 'fortification']);
    const next = applyAIProduction(
      state,
      'ai-1',
      [demand('frontline', 1, 900), demand('ranged', 3, 100)],
      aggressive,
    );
    const selected = next.cities['city-a']!.productionQueue[0];
    expect(getAIStrategicRoles(selected as never)).toContain('frontline');
  });
});

// Fuel conservation hands scarce fuel first to the buildings that lose the most production without it;
// "balanced" hands it out by city name. With no shortage they are identical, so conserve is never worse,
// and the AI never switched to it: in a shortage it fuelled its buildings in alphabetical order.
describe('applyAIFuelConservation', () => {
  it('switches to conserve once the civ has a fuel-burning building', () => {
    const state = setupState([]);
    owned(state.cities, 'city-a').buildings.push('factory');

    expect(getFuelConservationPolicy(applyAIFuelConservation(state, 'ai-1'), 'ai-1')).toBe('conserve');
  });

  it('leaves a civ with no fuel demand on its current policy', () => {
    const state = setupState([]);
    expect(applyAIFuelConservation(state, 'ai-1')).toBe(state);
  });

  it('never changes a human civilization\'s choice', () => {
    const state = setupState([]);
    owned(state.cities, 'city-a').buildings.push('factory');
    owned(state.civilizations, 'ai-1').isHuman = true;
    expect(applyAIFuelConservation(state, 'ai-1')).toBe(state);
  });
});

describe('land reconnaissance production (#1866)', () => {
  const landRecon = () => demand('recon', 1, 45, ['land-reconnaissance']);
  const reconCandidates = (state: GameState) =>
    generateAIProductionCandidates(state, 'ai-1', 'city-a', [landRecon()], expansionist)
      .filter(candidate => candidate.fulfilledRole === 'recon')
      .map(candidate => candidate.itemId);

  it('is met only by the scout, not an armored car, balloon or expedition', () => {
    const state = setupState(['foraging', 'motorized-transport', 'balloon-corps']);
    expect(reconCandidates(state)).toEqual(['scout']);
  });

  it('is skipped by a city whose queue is not empty', () => {
    const state = setupState();
    owned(state.cities, 'city-a').productionQueue = ['warrior'];
    expect(reconCandidates(state)).toEqual([]);
  });

  it('queues a scout in an idle city', () => {
    const state = setupState();
    const result = applyAIProduction(state, 'ai-1', [landRecon()], expansionist);
    expect(result.cities['city-a']!.productionQueue).toEqual(['scout']);
  });
});

describe('peacetime force-lifecycle cap & retirement (#2254)', () => {
  it('withholds non-emergency military unit candidates once the peacetime soft army envelope is reached, while still offering settlers', () => {
    const state = setupState(['bronze_working', 'pottery']);
    const civ = owned(state.civilizations, 'ai-1');
    const city = fixtureValue(state.cities['city-a']);
    // 1 city -> soft envelope = 5 * 1 + 4 = 9 units (strictly below scorecard's 6 * 1 + 6 = 12).
    while (civ.units.filter(id => state.units[id]?.owner === 'ai-1').length < 9) {
      const unit = createUnit('warrior', 'ai-1', city.position, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }
    const candidates = generateAIProductionCandidates(
      state,
      'ai-1',
      'city-a',
      [demand('frontline', 2, 100), demand('settlement', 1, 95)],
      aggressive,
    );
    expect(candidates.some(c => c.kind === 'unit' && c.fulfilledRole === 'frontline')).toBe(false);
    expect(candidates.some(c => c.kind === 'unit' && c.fulfilledRole === 'settlement')).toBe(true);
  });

  it('retires obsolete/weakest unassigned units at peace while preserving city garrison, civilians, and plan units', async () => {
    const { prepareMajorCivStrategicPlan } = await import('@/engine/ai/ai-prepared-turn');
    const { retireSurplusUnits } = await import('@/engine/ai/ai-force-lifecycle');
    const state = setupState(['bronze_working', 'iron_working']);
    const civ = owned(state.civilizations, 'ai-1');
    const city = fixtureValue(state.cities['city-a']);
    // Clear starting units and build a deterministic 12-unit roster (> soft envelope 9 for 1 city):
    // 1 modern swordsman garrisoning the city, 1 worker, 1 settler, and 9 extra warriors out in the field.
    for (const id of [...civ.units]) {
      delete state.units[id];
    }
    civ.units = [];
    const addOwned = (type: Parameters<typeof createUnit>[0], offsetQ: number) => {
      const pos = { q: (city.position.q + offsetQ) % state.map.width, r: city.position.r };
      const unit = createUnit(type, 'ai-1', pos, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
      return unit;
    };
    const garrison = addOwned('swordsman', 0);
    const worker = addOwned('worker', 1);
    const settler = addOwned('settler', 1);
    const fieldWarriors = Array.from({ length: 9 }, (_, i) => addOwned('warrior', (i % 3) + 1));

    const prepared = prepareMajorCivStrategicPlan(structuredClone(state), 'ai-1');
    // Ensure pure peacetime test condition (no active offensive/defensive plan).
    const peacefulPrepared = {
      ...prepared,
      portfolio: {
        ...prepared.portfolio,
        primaryPlan: null,
        secondaryPlans: undefined,
        defensePlansByCityId: {},
      },
      assignments: {
        ...prepared.assignments,
        assignmentsByPlanId: {},
      },
    };

    const next = retireSurplusUnits(state, 'ai-1', peacefulPrepared);
    const remainingIds = new Set(fixtureValue(next.civilizations['ai-1']).units);
    // Retires at most 2 surplus warriors per turn (12 -> 10).
    expect(remainingIds.size).toBe(10);
    expect(remainingIds.has(garrison.id)).toBe(true);
    expect(remainingIds.has(worker.id)).toBe(true);
    expect(remainingIds.has(settler.id)).toBe(true);
    const retiredWarriors = fieldWarriors.filter(w => !remainingIds.has(w.id));
    expect(retiredWarriors).toHaveLength(2);
  });
});

describe('self-diagnosing computer-player production & refusal attribution (#2250)', () => {
  it('records the cause of each unit on candidates, empty-queue fills, and rush-buy refills', async () => {
    const { captureComputerPlayerAttribution } = await import('../../helpers/computer-player-attribution');
    const { applyAIGoldSpending } = await import('@/engine/ai/ai-treasury');
    const { refillAIQueuesEmptiedByPurchaseWithReport } = await import('@/engine/ai/ai-production');
    const { processNonHumanMajorRound } = await import('@/engine/ai/ai-round-scheduler');
    const { EventBus } = await import('@/kernel/event-bus');

    const state = setupState(['bronze-working'], ['city-a', 'city-b']);
    owned(state.civilizations, 'ai-1').gold = 5_000;
    const demands: AIForceDemand[] = [
      demand('frontline', 1, 90, ['crisis-response-readiness']),
      demand('recon', 1, 45, ['land-reconnaissance']),
    ];

    const candidates = generateAIProductionCandidates(state, 'ai-1', 'city-a', demands, aggressive);
    const frontlineCandidate = candidates.find(c => c.fulfilledRole === 'frontline');
    expect(orderCauseKeys(frontlineCandidate?.cause)).toEqual(['crisis-response-readiness']);

    const initialFill = applyAIProductionWithReport(state, 'ai-1', demands, aggressive);
    expect(initialFill.report.enqueued.map(e => orderCauseKeys(e.cause))).toEqual(
      expect.arrayContaining([['crisis-response-readiness'], ['land-reconnaissance']]),
    );

    const beforeHeads = ['city-a', 'city-b'].flatMap(cityId => {
      const head = initialFill.state.cities[cityId]?.productionQueue[0];
      return head ? [{ cityId, purchasedItemId: head }] : [];
    });
    const spent = applyAIGoldSpending(initialFill.state, 'ai-1', new EventBus());
    const emptied = beforeHeads.filter(entry => spent.cities[entry.cityId]?.productionQueue.length === 0);
    const refilled = refillAIQueuesEmptiedByPurchaseWithReport(
      spent,
      'ai-1',
      emptied,
      [demand('worker', 1, 40, ['worker-infrastructure'])],
      expansionist,
    );
    expect(refilled.enqueued).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          trigger: 'purchase-refill',
          fulfilledRole: 'worker',
          cause: { kind: 'demand', shortfallBySource: shortOf(['worker-infrastructure']) },
        }),
      ]),
    );

    // Also verify captureComputerPlayerAttribution intercepts a real round-scheduler pass end-to-end.
    const liveTurnState = setupState(['bronze-working'], ['city-a']);
    owned(liveTurnState.civilizations, 'ai-1').gold = 5_000;
    const { attribution } = captureComputerPlayerAttribution(() =>
      processNonHumanMajorRound(liveTurnState, new EventBus()).state,
    );
    expect(attribution.enqueued.length).toBeGreaterThan(0);
    expect(Object.keys(attribution.unitCountsByDemandSource).length).toBeGreaterThan(0);
  });

  it('captures world-actor executor refusals (such as barbarian move denials) with actorKind', async () => {
    const { captureComputerPlayerAttribution } = await import('../../helpers/computer-player-attribution');
    const movementModule = await import('@/domain/units/movement.commands');

    const state = setupState();
    const raider = createUnit('warrior', 'barbarian', { q: 4, r: 4 }, state.idCounters);
    raider.movementPointsLeft = 0;
    state.units[raider.id] = raider;

    const { attribution } = captureComputerPlayerAttribution(() =>
      movementModule.executeUnitMove(state, raider.id, { q: 5, r: 4 }, { actor: 'world' }),
    );

    expect(attribution.executorRefusals).toEqual([
      expect.objectContaining({
        actorKind: 'barbarian',
        ownerId: 'barbarian',
        entityId: raider.id,
        action: 'move',
        foreseeable: true,
      }),
    ]);
  });
});

describe('economyValue challenge scaling (#1956)', () => {
  it('keeps explorer identical to default while weighting food and science higher on standard and veteran', () => {
    const granaryDefault = economyValue('granary');
    expect(economyValue('granary', undefined, 'explorer')).toBe(granaryDefault);
    expect(economyValue('granary', undefined, 'standard')).toBeGreaterThan(granaryDefault);
    expect(economyValue('granary', undefined, 'veteran')).toBeGreaterThan(economyValue('granary', undefined, 'standard'));

    const libraryDefault = economyValue('library');
    expect(economyValue('library', undefined, 'explorer')).toBe(libraryDefault);
    expect(economyValue('library', undefined, 'standard')).toBeGreaterThan(libraryDefault);
    expect(economyValue('library', undefined, 'veteran')).toBeGreaterThan(economyValue('library', undefined, 'standard'));
  });
});

describe('foundational science building bootstrap (#2271)', () => {
  function lateEraCapitalState(): WorkingState {
    const era9Techs = Object.values(TECH_TREE)
      .filter(tech => tech.era <= 8)
      .map(tech => tech.id);
    const state = setupState(era9Techs, ['city-a']);
    const city = owned(state.cities, 'city-a');
    city.buildings = ['airfield'];
    city.population = 6;
    const resources = RESOURCE_DEFINITIONS.map(definition => definition.id as ResourceType);
    grantTestResourceAccess(state, 'ai-1', resources);
    return state;
  }

  it('queues a science building in an unthreatened late-era capital before further routine units', () => {
    const state = lateEraCapitalState();
    const routineDemands = [
      demand('frontline', 1, 100, ['primary']),
      demand('ranged', 1, 85, ['secondary']),
      demand('recon', 1, 60, ['land-recon']),
    ];

    const after = applyAIProduction(state, 'ai-1', routineDemands, aggressive);
    const queued = fixtureValue(after.cities['city-a']).productionQueue[0];
    expect(queued).toBeDefined();
    expect(BUILDINGS[queued!]?.category).toBe('science');
  });

  it('still chooses a defender over a science building when the capital faces an emergency defense demand', () => {
    const state = lateEraCapitalState();
    const emergencyDemands = [
      demand('frontline', 1, 520, ['defend:city-a']),
    ];

    const after = applyAIProduction(state, 'ai-1', emergencyDemands, aggressive);
    const queued = fixtureValue(after.cities['city-a']).productionQueue[0];
    expect(queued).toBeDefined();
    expect(BUILDINGS[queued!]).toBeUndefined();
  });

  it('still chooses a defender over a science building when a visible hostile combatant is within strike reach', () => {
    const state = lateEraCapitalState();
    const city = state.cities['city-a']!;
    const enemyPos = hexNeighbors(city.position)[0]!;
    const raider = { ...createUnit('tank', 'player', enemyPos, state.idCounters), id: 'enemy-raider' };
    state.units[raider.id] = raider;
    owned(state.civilizations, 'player').units.push(raider.id);
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(enemyPos)] = 'visible';

    const after = applyAIProduction(state, 'ai-1', [demand('frontline', 1, 100, ['primary'])], aggressive);
    const queued = fixtureValue(after.cities['city-a']).productionQueue[0];
    expect(queued).toBeDefined();
    expect(BUILDINGS[queued!]).toBeUndefined();
  });

  it('resumes routine unit production once the capital has a school and a market', () => {
    const state = lateEraCapitalState();
    owned(state.cities, 'city-a').buildings.push('library', 'marketplace');

    const after = applyAIProduction(state, 'ai-1', [demand('frontline', 1, 100, ['primary'])], aggressive);
    const queued = fixtureValue(after.cities['city-a']).productionQueue[0];
    expect(queued).toBeDefined();
    expect(BUILDINGS[queued!]).toBeUndefined();
  });
});


describe('#2303 — the building upkeep forecast prices only the city that changes', () => {
  it('equals a full recalculation for every city and building without repricing the empire', () => {
    const board = createMicroBoard({
      width: 20,
      height: 10,
      civs: {
        player: { cities: [{ q: 16, r: 5 }] },
        'ai-1': {
          cities: [{ q: 2, r: 2 }, { q: 7, r: 2 }, { q: 12, r: 2 }],
          units: [['warrior', { q: 2, r: 5 }], ['archer', { q: 3, r: 5 }]],
          // A maintenance discount, so rounding of one city's total is covered too.
          techs: ['green-architecture'],
        },
      },
    });
    const state = workingStateOf(board);
    const cityIds = state.civilizations['ai-1']!.cities;
    const catalog = Object.keys(BUILDINGS);
    // Different building counts per city, past every free-support allowance.
    cityIds.forEach((cityId, index) => {
      owned(state.cities, cityId).buildings.push(...catalog.filter((_, at) => at % (index + 3) === 0));
    });
    const withOneMore = (cityId: string, buildingId: string): GameState => {
      const city = state.cities[cityId]!;
      return { ...state, cities: { ...state.cities, [cityId]: { ...city, buildings: [...city.buildings, buildingId] } } };
    };
    const total = (from: GameState) => {
      const upkeep = calculateMaintenance(from, 'ai-1');
      return upkeep.buildingUpkeep + upkeep.unitUpkeep;
    };
    const cityPricing = vi.spyOn(economy, 'calculateCityBuildingMaintenance');
    const empirePricing = vi.spyOn(economy, 'calculateMaintenance');
    try {
      let raised = 0;
      for (const cityId of cityIds) {
        for (const buildingId of catalog) {
          const expected = Math.max(0, total(withOneMore(cityId, buildingId)) - total(state));
          cityPricing.mockClear();
          empirePricing.mockClear();
          expect(projectedBuildingMaintenanceImpact(state, 'ai-1', cityId, buildingId), `${cityId} ${buildingId}`)
            .toBe(expected);
          expect(empirePricing).not.toHaveBeenCalled();
          expect(cityPricing).toHaveBeenCalledTimes(2);
          if (expected > 0) raised += 1;
        }
      }
      expect(raised, 'the board must have buildings that raise upkeep').toBeGreaterThan(0);
      expect(projectedBuildingMaintenanceImpact(state, 'ai-1', state.civilizations.player!.cities[0]!, 'library')).toBe(0);
    } finally {
      cityPricing.mockRestore();
      empirePricing.mockRestore();
    }
  });
});

describe('#2303 — one queue pass checks the reserve once', () => {
  it('fills every idle city while reading the economy of the empire once', () => {
    const board = createMicroBoard({
      width: 20,
      height: 10,
      civs: {
        'ai-1': { cities: [{ q: 2, r: 2 }, { q: 7, r: 2 }, { q: 12, r: 2 }] },
        player: { cities: [{ q: 16, r: 5 }] },
      },
    });
    const state = workingStateOf(board);
    const upkeep = vi.spyOn(economy, 'calculateMaintenance');
    const status = vi.spyOn(economy, 'getEconomyStatusForCiv');
    try {
      const { report } = applyAIProductionWithReport(state, 'ai-1', [], aggressive);
      expect(report.enqueued.length, 'the board must queue work in more than one city').toBeGreaterThan(1);
      expect(upkeep).toHaveBeenCalledTimes(1);
      // One read for the reserve check, one for the strain of the whole pass.
      expect(status.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      upkeep.mockRestore();
      status.mockRestore();
    }
  });
});

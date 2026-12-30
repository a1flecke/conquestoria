import { workingStateOf } from '@/core/working-state';
import { completeCivs } from '../helpers/complete-civs';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import {
  chooseMinorCivQueueItem,
  evaluateMinorCivEconomyPosture,
  MINOR_CIV_THREAT_STAND_DOWN_TURNS,
  evaluateMinorCivEmergencyLevy,
  getMinorCivAvailableResources,
  getMinorCivBuildCandidates,
  getMinorCivCompletedTechBand,
  getMinorCivPopulationCeiling,
  getMinorCivUnitCap,
  MINOR_CIV_LEVY_COOLDOWN_TURNS,
  MINOR_CIV_LEVY_MIN_DEFENSIVE_FORCE,
  MINOR_CIV_LEVY_MIN_POPULATION,
  normalizeMinorCivEconomyState,
  processMinorCivEconomyTurn,
  SAFE_MINOR_CIV_UNIT_TYPES,
} from '@/domain/minor-civs/minor-civ-economy.queries';
import { getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { hexKey } from '@/kernel/hex-utils';
import { getWrappedHexNeighbors, hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { advancePlayerCivToEra as setPlayerCivEra, fixtureCoastal } from './helpers/minor-civ-scenario-fixtures';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedDiplomacy, ownedFirst } from '../helpers/owned-state';

describe('minor-civ economy normalization', () => {
  it('does not change city queue, production progress, units, or regional grievance', () => {
    const state = createNewGame(undefined, 'minor-economy-normalize-system', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    city.productionQueue = ['walls'];
    city.productionProgress = 7;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 45,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    const beforeUnits = structuredClone(state.units);

    const result = normalizeMinorCivEconomyState(state);

    expect(fixtureValue(result.cities[city.id]).productionQueue).toEqual(['walls']);
    expect(fixtureValue(result.cities[city.id]).productionProgress).toBe(7);
    expect(result.units).toEqual(beforeUnits);
    expect(fixtureValue(result.minorCivs[fixtureValue(minorCiv).id]).regionalGrievanceByCiv).toEqual(fixtureValue(minorCiv).regionalGrievanceByCiv);
    expect(fixtureValue(result.minorCivs[fixtureValue(minorCiv).id]).economy).toMatchObject({ policy: 'balanced', posture: 'settled' });
  });
});

describe('minor-civ economy helpers', () => {
  it('derives minor-civ tech bands from nearby civilization pressure without needing a Civilization record', () => {
    const state = createNewGame(undefined, 'minor-economy-tech-band', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    state.era = 2;
    owned(owned(state.civilizations, 'player'), 'techState').completed = getEraAdvancementTechs(2)
      .slice(0, Math.ceil(getEraAdvancementTechs(2).length * 0.5))
      .map(tech => tech.id);
    const city = state.cities[fixtureValue(minorCiv).cityId];
    state.cities['pressure-source'] = {
      id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
    } as never;
    owned(state.civilizations, 'player').cities = ['pressure-source'];

    const techs = getMinorCivCompletedTechBand(state, fixtureValue(minorCiv).id);

    expect(state.civilizations[fixtureValue(minorCiv).id]).toBeUndefined();
    expect(techs).toContain('bronze-working');
    expect(techs.every(techId => typeof techId === 'string')).toBe(true);
  });

  it('reads city-state resources from owned improved tiles and does not use major-civ resource lookup', () => {
    const state = createNewGame(undefined, 'minor-economy-resource-band', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = fixtureValue(state.cities[fixtureValue(minorCiv).cityId]);
    const resourceTile = city.ownedTiles.find(coord => hexKey(coord) !== hexKey(city.position)) ?? city.position;
    const key = hexKey(resourceTile);
    owned(state, 'map').tiles[key] = {
      ...draftOf(fixtureValue(state.map.tiles[key])),
      owner: fixtureValue(minorCiv).id,
      resource: 'copper',
      improvement: 'mine',
      improvementTurnsLeft: 0,
    };
    state.era = 1;

    expect(getCivAvailableResources(state, fixtureValue(minorCiv).id).has('copper')).toBe(false);
    expect(getMinorCivAvailableResources(state, fixtureValue(minorCiv).id).has('copper')).toBe(true);
  });

  it('does not reveal resource-gated candidates before the era band reveals their resource', () => {
    const state = createNewGame(undefined, 'minor-economy-resource-negative', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = state.cities[fixtureValue(minorCiv).cityId];
    state.era = 1;
    owned(state, 'map').tiles[hexKey(fixtureValue(city).position)] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey(fixtureValue(city).position)])),
      owner: fixtureValue(minorCiv).id,
      resource: 'iron',
    };

    const candidates = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id);

    expect(candidates.units.map(unit => unit.type)).not.toContain('swordsman');
  });

  it('filters city-state unsafe candidates', () => {
    const state = createNewGame(undefined, 'minor-economy-safe-candidates', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];

    const candidates = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id);
    const ids = [...candidates.buildings.map(building => building.id), ...candidates.units.map(unit => unit.type)];

    expect(ids).not.toContain('settler');
    expect(ids).not.toContain('worker');
    expect(ids).not.toContain('spy_scout');
    expect(ids).not.toContain('caravan');
    expect(candidates.buildings.every(building => !building.nationalProject && !building.uniquePerEmpire)).toBe(true);
  });

  it('maps regional grievance pressure into a mobilizing posture', () => {
    const state = createNewGame(undefined, 'minor-economy-posture', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 50,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    expect(evaluateMinorCivEconomyPosture(state, minorCiv.id)).toBe('mobilizing');
  });

  it('holds the guard for a few turns after the last raider left, then stands down (#1692)', () => {
    const state = createNewGame(undefined, 'minor-economy-stand-down', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    state.turn = 20;
    const base = { policy: 'defense' as const, posture: 'mobilizing' as const, lastProcessedTurn: 19 };

    fixtureValue(minorCiv).economy = { ...base, lastImmediateThreatTurn: 20 - MINOR_CIV_THREAT_STAND_DOWN_TURNS };
    expect(evaluateMinorCivEconomyPosture(state, fixtureValue(minorCiv).id)).toBe('mobilizing');

    fixtureValue(minorCiv).economy = { ...base, lastImmediateThreatTurn: 20 - MINOR_CIV_THREAT_STAND_DOWN_TURNS - 1 };
    expect(evaluateMinorCivEconomyPosture(state, fixtureValue(minorCiv).id)).toBe('settled');

    // A save from before the field existed stands down exactly as it used to.
    fixtureValue(minorCiv).economy = { ...base };
    expect(evaluateMinorCivEconomyPosture(state, fixtureValue(minorCiv).id)).toBe('settled');
  });

  it('maps an active localRecoveryUntilTurn window into a recovering posture (#951)', () => {
    const state = createNewGame(undefined, 'minor-economy-posture-recovery', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.economy = {
      policy: 'recovery',
      posture: 'recovering',
      lastProcessedTurn: state.turn - 1,
      localRecoveryUntilTurn: state.turn + 3,
    };

    expect(evaluateMinorCivEconomyPosture(state, minorCiv.id)).toBe('recovering');
  });

  it('uses challenge, posture, and archetype for unit caps', () => {
    const state = createNewGame(undefined, 'minor-economy-caps', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.definitionId = 'sparta';
    state.opponentChallenge = 'veteran';

    expect(getMinorCivUnitCap(state, minorCiv.id, 'mobilizing')).toBe(6);
  });

  it('chooses a deterministic single queue item', () => {
    const state = createNewGame(undefined, 'minor-economy-queue-choice', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    owned(state.minorCivs, fixtureValue(minorCiv).id).economy = { policy: 'defense', posture: 'fortifying', lastProcessedTurn: 0 };

    expect(chooseMinorCivQueueItem(state, fixtureValue(minorCiv).id)).toEqual(chooseMinorCivQueueItem(state, fixtureValue(minorCiv).id));
  });

  it('uses live mobilizing posture over stale settled economy when choosing defenders', () => {
    const state = createNewGame(undefined, 'minor-economy-live-war-choice', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.economy = { policy: 'balanced', posture: 'settled', lastProcessedTurn: state.turn - 1 };
    ownedDiplomacy(minorCiv).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [minorCiv.id];

    const chosen = chooseMinorCivQueueItem(state, minorCiv.id);
    const candidates = getMinorCivBuildCandidates(state, minorCiv.id);

    expect(candidates.units.map(unit => unit.type)).toContain(chosen);
  });

  it('builds a shooter when none of its soldiers can shoot, and a second kind once one can (#2312)', () => {
    const state = createNewGame(undefined, 'minor-economy-shooter', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    ownedDiplomacy(minorCiv).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [minorCiv.id];
    const isShooter = (id: string | null) => UNIT_DEFINITIONS[id as keyof typeof UNIT_DEFINITIONS]?.attackProfile?.kind === 'ranged';
    const second = createUnit('warrior', minorCiv.id, { q: 0, r: 0 }, state.idCounters);
    state.units[second.id] = draftOf(second);
    owned(state.minorCivs, minorCiv.id).units.push(second.id);

    expect(isShooter(chooseMinorCivQueueItem(state, minorCiv.id))).toBe(true);

    owned(state.units, fixtureValue(minorCiv.units[0])).type = 'archer';
    expect(isShooter(chooseMinorCivQueueItem(state, minorCiv.id))).toBe(false);
  });

  it('treats low cooled wary pressure as settled when no local threat exists', () => {
    const state = createNewGame(undefined, 'minor-economy-cooled-wary', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    minorCiv.regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 5,
        status: 'wary',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    expect(evaluateMinorCivEconomyPosture(state, minorCiv.id)).toBe('settled');
  });

  it('recognizes immediate city threat when only the major civ lists the minor civ in atWarWith', () => {
    const state = createNewGame(undefined, 'minor-economy-sym-war-threat', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = fixtureValue(state.cities[minorCiv.cityId]);
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [minorCiv.id];
    const raider = createUnit('warrior', 'player', { q: city.position.q + 1, r: city.position.r }, state.idCounters);
    state.units[raider.id] = draftOf(raider);

    expect(evaluateMinorCivEconomyPosture(state, minorCiv.id)).toBe('mobilizing');
  });
});

describe('minor-civ hidden production', () => {
  it('processes real city production and completes a minor-civ building', () => {
    const state = createNewGame(undefined, 'minor-economy-building', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    const legalBuilding = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id).buildings[0]!.id;
    fixtureValue(city).productionQueue = [legalBuilding];
    fixtureValue(city).productionProgress = 999;
    fixtureValue(minorCiv).economy = { policy: 'defense', posture: 'fortifying', lastProcessedTurn: 0 };

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).buildings).toContain(legalBuilding);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).economy?.recentProductionSummary).toMatchObject({
      itemId: legalBuilding,
      itemClass: 'building',
      completedTurn: state.turn,
    });
  });

  it('completes a minor-civ unit into state.units and mc.units with no same-turn action', () => {
    const state = createNewGame(undefined, 'minor-economy-unit', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    city.productionQueue = ['warrior'];
    city.productionProgress = 999;
    fixtureValue(minorCiv).economy = { policy: 'defense', posture: 'mobilizing', lastProcessedTurn: 0 };
    const beforeUnitIds = new Set(Object.keys(state.units));

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);
    const newUnit = Object.values(result.state.units).find(unit => !beforeUnitIds.has(unit.id))!;

    expect(newUnit.owner).toBe(fixtureValue(minorCiv).id);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).units).toContain(newUnit.id);
    expect(newUnit.movementPointsLeft).toBe(0);
    expect(newUnit.hasMoved).toBe(true);
    expect(newUnit.hasActed).toBe(true);
  });

  it('stores pending unit spawn when city and adjacent tiles are occupied', () => {
    const state = createNewGame(undefined, 'minor-economy-pending-spawn', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    city.productionQueue = ['warrior'];
    city.productionProgress = 999;
    fixtureValue(minorCiv).economy = { policy: 'defense', posture: 'mobilizing', lastProcessedTurn: 0 };
    const adjacent = state.map.wrapsHorizontally
      ? getWrappedHexNeighbors(city.position, state.map.width)
      : hexNeighbors(city.position);
    const occupied = [city.position, ...adjacent];
    occupied.forEach((coord, index) => {
      const blocker = createUnit('warrior', 'player', coord, state.idCounters);
      blocker.id = `spawn-blocker-${index}`;
      state.units[blocker.id] = blocker;
    });

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).economy?.pendingUnitSpawn).toMatchObject({
      unitType: 'warrior',
      completedTurn: state.turn,
      attempts: 1,
    });
    expect(Object.values(result.state.units).filter(unit => unit.owner === fixtureValue(minorCiv).id && unit.type === 'warrior')).toHaveLength(1);
  });

  it('retries pending spawns before adding more production progress and clears after creation', () => {
    const state = createNewGame(undefined, 'minor-economy-pending-retry', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    city.productionQueue = ['walls'];
    city.productionProgress = 0;
    fixtureValue(minorCiv).economy = {
      policy: 'defense',
      posture: 'mobilizing',
      lastProcessedTurn: 0,
      pendingUnitSpawn: { unitType: 'warrior', completedTurn: state.turn - 1, attempts: 1 },
    };
    const beforeProgress = city.productionProgress;
    const beforeUnitIds = new Set(Object.keys(state.units));

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);
    const newUnit = Object.values(result.state.units).find(unit => !beforeUnitIds.has(unit.id))!;

    expect(newUnit.owner).toBe(fixtureValue(minorCiv).id);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).economy?.pendingUnitSpawn).toBeUndefined();
    expect(fixtureValue(result.state.cities[city.id]).productionProgress).toBe(beforeProgress);
  });

  it('does not process destroyed or captured city-states', () => {
    const state = createNewGame(undefined, 'minor-economy-captured-skip', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    const legalBuilding = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id).buildings[0]!.id;
    fixtureValue(city).owner = 'player';
    fixtureValue(city).productionQueue = [legalBuilding];
    fixtureValue(city).productionProgress = 999;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).buildings).not.toContain(legalBuilding);
  });

  it('does not replace an active legal hidden queue item just because the decision interval elapsed', () => {
    const state = createNewGame(undefined, 'minor-economy-preserve-queue', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    const legalBuilding = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id).buildings[0]!.id;
    fixtureValue(city).productionQueue = [legalBuilding];
    fixtureValue(city).productionProgress = 1;
    fixtureValue(minorCiv).economy = {
      policy: 'balanced',
      posture: 'settled',
      lastProcessedTurn: 0,
      lastQueueDecisionTurn: 0,
    };
    state.turn = 20;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionQueue[0]).toBe(legalBuilding);
    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionProgress).toBeGreaterThan(1);
  });
});

describe('#855 — spy unit exclusion from minor-civ defense catalog', () => {
  it('never treats either new spy tier as a safe minor-civ defensive unit', () => {
    expect(SAFE_MINOR_CIV_UNIT_TYPES.has('spy_intelligence_officer')).toBe(false);
    expect(SAFE_MINOR_CIV_UNIT_TYPES.has('spy_station_chief')).toBe(false);
  });
});

describe('#952 — naval/air exclusion from minor-civ production', () => {
  it('never treats a naval or air unit as a safe minor-civ unit', () => {
    // Sanity check the exclusion isn't vacuously true — the general catalog genuinely has
    // naval/air entries for SAFE_MINOR_CIV_UNIT_TYPES to be excluding.
    const hasNavalOrAirInGeneralCatalog = TRAINABLE_UNITS.some(unit => {
      const domain = UNIT_DEFINITIONS[unit.type]?.domain ?? 'land';
      return domain === 'naval' || domain === 'air';
    });
    expect(hasNavalOrAirInGeneralCatalog).toBe(true);

    for (const unitType of SAFE_MINOR_CIV_UNIT_TYPES) {
      const domain = UNIT_DEFINITIONS[unitType]?.domain ?? 'land';
      expect(domain).toBe('land');
    }
  });

  it('never includes a naval unit in a coastal minor civ\'s build candidates', () => {
    const { state, minorCivId } = fixtureCoastal('mc-952-coastal-no-naval');
    state.era = 2;
    setPlayerCivEra(state, 2); // reaches 'galleys' (era 2), which unlocks galley/transport

    const candidates = getMinorCivBuildCandidates(state, minorCivId);

    expect(candidates.units.length).toBeGreaterThan(0);
    for (const unit of candidates.units) {
      const domain = UNIT_DEFINITIONS[unit.type]?.domain ?? 'land';
      expect(domain).toBe('land');
    }
    expect(candidates.units.map(unit => unit.type)).not.toContain('galley');
  });
});

// city.ownedTiles is only the geometric founding claim radius — tile.owner is a separate map
// field that a freshly placed minor civ never claims (getWorkableTilesForCity requires
// tile.owner === city.owner), so a realistic high-yield growth fixture must set both.
function boostCityToGrassland(state: ReturnType<typeof createNewGame>, cityOwner: string, ownedTiles: readonly { q: number; r: number }[]): void {
  for (const coord of ownedTiles) {
    const key = hexKey(coord);
    owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), terrain: 'grassland', resource: null, owner: cityOwner };
  }
}

describe('#948 — minor-civ population ceiling', () => {
  it('returns the era-1/2 ceiling for a freshly placed city-state', () => {
    const state = createNewGame(undefined, 'minor-pop-ceiling-era1', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];

    expect(getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id)).toBe(6);
  });

  it('raises the ceiling as nearby pressure era advances', () => {
    const state = createNewGame(undefined, 'minor-pop-ceiling-era-scale', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = state.cities[fixtureValue(minorCiv).cityId];
    state.cities['pressure-source'] = {
      id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
    } as never;
    owned(state.civilizations, 'player').cities = ['pressure-source'];
    setPlayerCivEra(state, 3);

    expect(getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id)).toBe(10);
  });

  it('is deterministic for identical input state', () => {
    const state = createNewGame(undefined, 'minor-pop-ceiling-deterministic', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];

    expect(getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id))
      .toBe(getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id));
  });

  it('does not vary the ceiling by opponent challenge tier', () => {
    const state = createNewGame(undefined, 'minor-pop-ceiling-difficulty', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    state.opponentChallenge = 'explorer';
    const explorerCeiling = getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id);
    state.opponentChallenge = 'veteran';
    const veteranCeiling = getMinorCivPopulationCeiling(state, fixtureValue(minorCiv).id);

    expect(explorerCeiling).toBe(veteranCeiling);
  });

  it('grows normally below the ceiling', () => {
    const state = createNewGame(undefined, 'minor-pop-grow-below-cap', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    city.population = 4;
    city.food = city.foodNeeded - 1;
    boostCityToGrassland(state, fixtureValue(minorCiv).id, city.ownedTiles);

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[city.id]).population).toBe(5);
  });

  it('stops growth exactly at the ceiling and does not exceed it', () => {
    const state = createNewGame(undefined, 'minor-pop-stop-at-cap', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    fixtureValue(city).population = 6; // era-1/2 ceiling
    fixtureValue(city).food = fixtureValue(city).foodNeeded - 1;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).population).toBe(6);
  });

  it('does not bank food beyond the growth threshold while capped', () => {
    const state = createNewGame(undefined, 'minor-pop-no-food-banking', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    fixtureValue(city).population = 6;
    fixtureValue(city).food = 0;

    let nextState = workingStateOf(state);
    for (let turn = 0; turn < 20; turn++) {
      nextState = { ...nextState, turn: nextState.turn + 1 };
      const result = processMinorCivEconomyTurn(nextState, fixtureValue(minorCiv).id);
      nextState = workingStateOf(result.state);
    }

    const finalCity = nextState.cities[fixtureValue(city).id];
    expect(fixtureValue(finalCity).population).toBe(6);
    expect(fixtureValue(finalCity).food).toBeLessThan(fixtureValue(finalCity).foodNeeded);
  }, simTimeout(300));

  it('preserves an over-cap legacy population without shrinking it, and blocks further growth', () => {
    const state = createNewGame(undefined, 'minor-pop-over-cap-legacy', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    fixtureValue(city).population = 9; // above the era-1/2 ceiling of 6, simulating a pre-patch save
    fixtureValue(city).food = fixtureValue(city).foodNeeded - 1;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).population).toBe(9);
  });

  it('resumes growth once the era-scaled ceiling rises above the current population', () => {
    const state = createNewGame(undefined, 'minor-pop-resume-after-era', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    fixtureValue(city).population = 6;
    fixtureValue(city).food = fixtureValue(city).foodNeeded - 1;
    const capped = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);
    expect(fixtureValue(capped.state.cities[fixtureValue(city).id]).population).toBe(6);

    const nextState = workingStateOf(capped.state);
    owned(nextState.cities, fixtureValue(city).id).food = fixtureValue(nextState.cities[fixtureValue(city).id]).foodNeeded - 1;
    nextState.cities['pressure-source'] = {
      id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
    } as never;
    owned(nextState.civilizations, 'player').cities = ['pressure-source'];
    setPlayerCivEra(nextState, 3);

    const resumed = processMinorCivEconomyTurn(completeCivs(nextState), fixtureValue(minorCiv).id);

    expect(fixtureValue(resumed.state.cities[fixtureValue(city).id]).population).toBe(7);
  });

  it('produces a deterministic result from identical starting state', () => {
    const state = createNewGame(undefined, 'minor-pop-deterministic-turn', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    fixtureValue(city).population = 5;
    fixtureValue(city).food = 3;

    const resultA = processMinorCivEconomyTurn(structuredClone(state), fixtureValue(minorCiv).id);
    const resultB = processMinorCivEconomyTurn(structuredClone(state), fixtureValue(minorCiv).id);

    expect(fixtureValue(resultA.state.cities[fixtureValue(city).id]).population).toBe(fixtureValue(resultB.state.cities[fixtureValue(city).id]).population);
    expect(fixtureValue(resultA.state.cities[fixtureValue(city).id]).food).toBe(fixtureValue(resultB.state.cities[fixtureValue(city).id]).food);
  });
});

describe('#948 — production-backed modernization remains authoritative', () => {
  it('makes a newer era-appropriate defender selectable through production once pressure era advances, with no rewrite involved', () => {
    const state = createNewGame(undefined, 'minor-modernization-era1', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const eraOneCandidates = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id);
    expect(eraOneCandidates.units.map(unit => unit.type)).not.toContain('pikeman');

    const city = state.cities[fixtureValue(minorCiv).cityId];
    state.cities['pressure-source'] = {
      id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
    } as never;
    owned(state.civilizations, 'player').cities = ['pressure-source'];
    setPlayerCivEra(state, 3);

    const eraThreeCandidates = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id);
    expect(eraThreeCandidates.units.map(unit => unit.type)).toContain('pikeman');

    // Prove the newer defender is reachable through the real selection path (not just present in
    // the raw candidate list) by forcing mobilizing posture, where scoreUnit never returns a
    // negative score for any legal candidate under the unit cap: the queue choice must land on
    // some real unit type, and that unit type must exist in the era-appropriate candidate set —
    // i.e. modernization flows through production, exactly like every other minor-civ unit choice,
    // with nothing special-cased for "newer than what this city already has".
    ownedDiplomacy(fixtureValue(minorCiv)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(minorCiv).id];
    const chosen = chooseMinorCivQueueItem(state, fixtureValue(minorCiv).id);
    expect(eraThreeCandidates.units.map(unit => unit.type)).toContain(chosen);
    // #2254: era-scaled strength differentiation prevents alphabetical tie-breaking from picking Era 1 'archer' forever.
    expect(['pikeman', 'knight']).toContain(chosen);
    expect(UNIT_DEFINITIONS[chosen as keyof typeof UNIT_DEFINITIONS].strength).toBeGreaterThan(UNIT_DEFINITIONS.warrior.strength);
  });
});

describe('#948 — long-run city-state population bound', () => {
  it('keeps population within the era-scaled ceiling and units non-rewritten over 120 peaceful turns', () => {
    const state = createNewGame(undefined, 'minor-pop-long-run-948', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];
    const city = state.cities[fixtureValue(minorCiv).cityId];
    boostCityToGrassland(state, fixtureValue(minorCiv).id, fixtureValue(city).ownedTiles);
    const trackedUnitId = fixtureValue(minorCiv).units[0];
    const startingType = fixtureValue(state.units[fixtureValue(trackedUnitId)]).type;
    const startingPopulation = fixtureValue(city).population;

    let nextState = workingStateOf(state);
    const populationHistory: number[] = [];
    for (let turn = 0; turn < 120; turn++) {
      nextState = { ...nextState, turn: nextState.turn + 1 };
      if (turn === 60) {
        // Mid-run era advance: nearby major civ reaches era 3, raising the ceiling from 6 to 10.
        nextState = {
          ...nextState,
          cities: {
            ...nextState.cities,
            'pressure-source': {
              id: 'pressure-source', owner: 'player', position: { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r },
            } as never,
          },
          civilizations: {
            ...nextState.civilizations,
            player: {
              ...fixtureValue(nextState.civilizations.player),
              cities: ['pressure-source'],
              techState: {
                ...fixtureValue(nextState.civilizations.player).techState,
                completed: Array.from({ length: 2 }, (_, index) => index + 2)
                  .flatMap(candidate => getEraAdvancementTechs(candidate)
                    .slice(0, Math.ceil(getEraAdvancementTechs(candidate).length * 0.5))
                    .map(tech => tech.id)),
              },
            },
          },
        };
      }
      const result = processMinorCivEconomyTurn(completeCivs(nextState), fixtureValue(minorCiv).id);
      nextState = workingStateOf(result.state);
      const ceiling = getMinorCivPopulationCeiling(nextState, fixtureValue(minorCiv).id);
      const pop = fixtureValue(nextState.cities[fixtureValue(city).id]).population;
      populationHistory.push(pop);
      expect(pop).toBeLessThanOrEqual(ceiling);
    }

    const finalCity = nextState.cities[fixtureValue(city).id];
    expect(fixtureValue(finalCity).population).toBeGreaterThan(startingPopulation);
    expect(fixtureValue(finalCity).population).toBeLessThanOrEqual(10);
    expect(fixtureValue(state.units[fixtureValue(trackedUnitId)]).type).toBe(startingType);
    expect(populationHistory.every(pop => Number.isFinite(pop) && pop >= 0)).toBe(true);

    const replay = processMinorCivEconomyTurn(structuredClone(nextState), fixtureValue(minorCiv).id);
    const replayAgain = processMinorCivEconomyTurn(structuredClone(nextState), fixtureValue(minorCiv).id);
    expect(fixtureValue(replay.state.cities[fixtureValue(city).id]).population).toBe(fixtureValue(replayAgain.state.cities[fixtureValue(city).id]).population);
  }, simTimeout(300));
});

describe('#951 — emergency levy eligibility', () => {
  function makeSeverelyThreatenedMinorCiv(seed: string, era = 4) {
    const state = createNewGame(undefined, seed, 'small');
    state.era = era;
    const minorCiv = ownedFirst(state.minorCivs);
    setPlayerCivEra(state, era);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    fixtureValue(city).population = 4;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };
    return { state, minorCiv, city };
  }

  it('is eligible when severely threatened with room below the population floor, force floor, and unit cap', () => {
    const { state, minorCiv } = makeSeverelyThreatenedMinorCiv('mc-levy-eligible');

    const result = evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id);

    expect(result).toMatchObject({ eligible: true });
  });

  it('is not eligible with no war, no nearby hostile unit, and no severe grievance pressure', () => {
    const state = createNewGame(undefined, 'mc-levy-no-threat', 'small');
    const minorCiv = Object.values(state.minorCivs)[0];

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'no-threat' });
  });

  it('is not eligible in an era-1 region even under severe pressure (early-game safety)', () => {
    const state = createNewGame(undefined, 'mc-levy-era-one-embargo', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    owned(state.cities, fixtureValue(minorCiv).cityId).population = 4;
    // No era advancement at all — pressureEra resolves to 1. Pressure itself (unlike grievance
    // *status*) is not era-gated, so a high-pressure record is the way to reach severeThreat=true
    // while still exercising the era-1 embargo specifically, rather than falling through to the
    // unrelated 'no-threat' reason.
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 85,
        status: 'wary',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'region-immature' });
  });

  it('is not eligible while the levy cooldown is still active', () => {
    const { state, minorCiv } = makeSeverelyThreatenedMinorCiv('mc-levy-cooldown-gate');
    fixtureValue(minorCiv).economy = {
      policy: 'defense',
      posture: 'mobilizing',
      lastProcessedTurn: state.turn,
      levyCooldownUntilTurn: state.turn + MINOR_CIV_LEVY_COOLDOWN_TURNS,
    };

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'cooldown' });
  });

  it(`is not eligible at or below the population floor (${MINOR_CIV_LEVY_MIN_POPULATION})`, () => {
    const { state, minorCiv, city } = makeSeverelyThreatenedMinorCiv('mc-levy-population-gate');
    fixtureValue(city).population = MINOR_CIV_LEVY_MIN_POPULATION;

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'population-floor' });
  });

  it(`is not eligible once already fielding ${MINOR_CIV_LEVY_MIN_DEFENSIVE_FORCE} or more living units`, () => {
    const { state, minorCiv, city } = makeSeverelyThreatenedMinorCiv('mc-levy-force-gate');
    for (let i = fixtureValue(minorCiv).units.length; i < MINOR_CIV_LEVY_MIN_DEFENSIVE_FORCE; i++) {
      const extra = createUnit('warrior', fixtureValue(minorCiv).id, fixtureValue(city).position, state.idCounters);
      state.units[extra.id] = extra;
      fixtureValue(minorCiv).units.push(extra.id);
    }

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'sufficient-force' });
  });

  it('is not eligible when the live unit cap would be exceeded', () => {
    const { state, minorCiv, city } = makeSeverelyThreatenedMinorCiv('mc-levy-cap-gate');
    const cap = getMinorCivUnitCap(state, fixtureValue(minorCiv).id, 'mobilizing');
    for (let i = fixtureValue(minorCiv).units.length; i < cap; i++) {
      const extra = createUnit('worker', fixtureValue(minorCiv).id, fixtureValue(city).position, state.idCounters);
      state.units[extra.id] = extra;
      fixtureValue(minorCiv).units.push(extra.id);
    }

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'unit-cap' });
  });

  it('is not eligible when every legal spawn tile around the city is blocked', () => {
    const { state, minorCiv, city } = makeSeverelyThreatenedMinorCiv('mc-levy-spawn-gate');
    const blockerPositions = [fixtureValue(city).position, ...getWrappedHexNeighbors(fixtureValue(city).position, state.map.width)];
    for (const [index, coord] of blockerPositions.entries()) {
      const blocker = createUnit('warrior', 'barbarian', coord, state.idCounters);
      blocker.id = `levy-spawn-blocker-${index}`;
      state.units[blocker.id] = blocker;
    }

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'no-spawn' });
  });

  it('treats a barbarian camp as a spawn blocker, never spawning onto its tile (regression)', () => {
    // A long-horizon campaign run (lh-veteran-small) hit `assertNoIllegalBlockingOccupancy`
    // because `legalSpawnPositions` built its own `occupied` set from live units only and never
    // consulted `getBlockingMapEntityKeysForOwner` — so a barbarian camp sitting on the city's
    // only free adjacent tile was invisible to it, and the levy spawned a minor-civ unit directly
    // onto the camp. See .claude/rules/movement-actions.md's "World-actor step/spawn placement".
    const { state, minorCiv, city } = makeSeverelyThreatenedMinorCiv('mc-levy-camp-spawn-gate');
    const candidatePositions = [fixtureValue(city).position, ...getWrappedHexNeighbors(fixtureValue(city).position, state.map.width)];
    // Block every tile except the city center with the camp, and occupy the city center itself
    // with a unit — leaving zero legal spawn tiles, exactly like the unit-only test above but via
    // a barbarian camp instead of barbarian units.
    const [cityCenter, ...neighbors] = candidatePositions;
    const occupier = createUnit('warrior', 'barbarian', fixtureValue(cityCenter), state.idCounters);
    occupier.id = 'levy-camp-spawn-gate-occupier';
    state.units[occupier.id] = occupier;
    for (const [index, coord] of neighbors.entries()) {
      // Force plains so terrain legality never masks the camp-blocking behavior under test.
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile) tile.terrain = 'plains';
      state.barbarianCamps[`levy-camp-spawn-gate-${index}`] = {
        id: `levy-camp-spawn-gate-${index}`,
        position: coord,
        strength: 10,
        spawnCooldown: 3,
      };
    }

    expect(evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id)).toEqual({ eligible: false, reason: 'no-spawn' });
  });

  it('never selects a naval or air unit even when the build catalog includes one', () => {
    const { state, minorCiv } = makeSeverelyThreatenedMinorCiv('mc-levy-land-only', 6);

    const result = evaluateMinorCivEmergencyLevy(state, fixtureValue(minorCiv).id);

    expect(result.eligible).toBe(true);
    if (result.eligible) {
      expect(['warrior', 'archer', 'swordsman', 'pikeman', 'musketeer', 'rifleman']).toContain(result.unitType);
    }
  });
});

describe('#951 — long-run emergency-levy conflict scenario', () => {
  it('keeps levies rare and bounded over 120 turns of sustained war, and replays deterministically', () => {
    function runScenario() {
      const state = createNewGame(undefined, 'mc-951-long-run-conflict', 'small');
      const minorCiv = Object.values(state.minorCivs)[0];
      const city = state.cities[fixtureValue(minorCiv).cityId];
      setPlayerCivEra(state, 4);
      state.era = 4;
      ownedDiplomacy(fixtureValue(minorCiv)).atWarWith = ['player'];
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(minorCiv).id];
      // A standing hostile unit within hasImmediateCityThreat's radius keeps genuine pressure on
      // every turn without needing to hand-simulate AI movement in this scoped test.
      const raider = createUnit('warrior', 'player', { q: fixtureValue(city).position.q + 1, r: fixtureValue(city).position.r }, state.idCounters);
      raider.id = 'long-run-raider';
      state.units[raider.id] = raider;

      let nextState = workingStateOf(state);
      let levyCount = 0;
      let recoveringTurns = 0;
      const populationHistory: number[] = [];
      const unitCountHistory: number[] = [];

      for (let turn = 0; turn < 120; turn++) {
        nextState = { ...nextState, turn: nextState.turn + 1 };
        const before = fixtureValue(nextState.minorCivs[fixtureValue(minorCiv).id]).economy?.levyCooldownUntilTurn;
        const result = processMinorCivEconomyTurn(nextState, fixtureValue(minorCiv).id);
        nextState = workingStateOf(result.state);
        const after = fixtureValue(nextState.minorCivs[fixtureValue(minorCiv).id]).economy;
        if (after?.levyCooldownUntilTurn && after.levyCooldownUntilTurn !== before) {
          levyCount++;
        }
        if (after?.posture === 'recovering') {
          recoveringTurns++;
        }
        const liveUnits = fixtureValue(nextState.minorCivs[fixtureValue(minorCiv).id]).units.filter(unitId => Boolean(nextState.units[unitId]));
        populationHistory.push(fixtureValue(nextState.cities[fixtureValue(city).id]).population);
        unitCountHistory.push(liveUnits.length);
        const cap = getMinorCivUnitCap(nextState, fixtureValue(minorCiv).id, 'mobilizing');
        expect(liveUnits.length).toBeLessThanOrEqual(cap);
      }

      return { nextState, levyCount, recoveringTurns, populationHistory, unitCountHistory, city };
    }

    const first = runScenario();
    const second = runScenario();

    // Levies are gated by a 10-turn cooldown plus a real population cost; over 120 turns of
    // constant war this must stay rare, never "every attacked city-state levies routinely" (#951).
    expect(first.levyCount).toBeGreaterThan(0);
    expect(first.levyCount).toBeLessThanOrEqual(12);
    expect(first.recoveringTurns).toBeGreaterThan(0);
    expect(first.populationHistory.every(pop => pop >= MINOR_CIV_LEVY_MIN_POPULATION)).toBe(true);
    expect(Math.min(...first.populationHistory)).toBeGreaterThan(0);

    // No dead mobilizationProgress accumulation: the field no longer exists on the type at all,
    // so nothing in this 120-turn run could have written it — economy state is the full story.
    expect(first.nextState.minorCivs[fixtureValue(first.city).owner]?.economy).not.toHaveProperty('mobilizationProgress');

    expect(second.levyCount).toBe(first.levyCount);
    expect(second.populationHistory).toEqual(first.populationHistory);
    expect(second.unitCountHistory).toEqual(first.unitCountHistory);
  }, simTimeout(300));
});

describe('#954 — cap-respecting unit completion when posture/cap drops mid-production', () => {
  function addExtraUnits(state: ReturnType<typeof createNewGame>, minorCivId: string, count: number): void {
    const minorCiv = owned(state.minorCivs, minorCivId);
    for (let i = 0; i < count; i++) {
      const extra = createUnit('warrior', minorCivId, minorCivCityPosition(state, minorCivId), state.idCounters);
      extra.id = `mc-954-extra-unit-${i}`;
      state.units[extra.id] = extra;
      fixtureValue(minorCiv).units.push(extra.id);
    }
  }

  function minorCivCityPosition(state: ReturnType<typeof createNewGame>, minorCivId: string) {
    return fixtureValue(state.cities[fixtureValue(state.minorCivs[minorCivId]).cityId]).position;
  }

  it('dequeues an already-queued unit rather than completing it once the live cap drops below the current count', () => {
    const state = createNewGame(undefined, 'mc-954-dequeue-overcap', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    // Standard-difficulty settled cap is 2; 3 living units simulates units legitimately built
    // during an earlier 'mobilizing' phase (cap 4) that now outnumber the peaceful 'settled' cap
    // — exactly the interaction #954 is about. No war/threat/grievance/coalition is set, so this
    // turn's freshly-evaluated posture is 'settled'.
    addExtraUnits(state, fixtureValue(minorCiv).id, 2);
    const unitCountBefore = fixtureValue(minorCiv).units.filter(unitId => Boolean(state.units[unitId])).length;
    expect(unitCountBefore).toBe(3);
    fixtureValue(city).productionQueue = ['warrior'];
    fixtureValue(city).productionProgress = 999;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    const unitCountAfter = fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).units.filter(unitId => Boolean(result.state.units[unitId])).length;
    expect(unitCountAfter).toBe(unitCountBefore);
    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionQueue).toEqual([]);
    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionProgress).toBe(0);
    expect(result.completed).toBeUndefined();
  });

  it('still completes a queued unit that stays within the live cap', () => {
    const state = createNewGame(undefined, 'mc-954-under-cap-completes', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    // Only the default 1 garrison unit — well under the settled cap of 2.
    city.productionQueue = ['warrior'];
    city.productionProgress = 999;
    const beforeUnitIds = new Set(Object.keys(state.units));

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);
    const newUnit = Object.values(result.state.units).find(unit => !beforeUnitIds.has(unit.id));

    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).units).toContain(newUnit!.id);
    expect(result.completed).toMatchObject({ itemId: 'warrior', itemClass: 'unit' });
  });

  it('still completes a queued unit that stays within the elevated mobilizing cap', () => {
    const state = createNewGame(undefined, 'mc-954-mobilizing-cap-completes', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    // Standard-difficulty mobilizing cap is 4. 3 living units + 1 queued = 4, exactly at cap —
    // proves the fix checks the LIVE (current, elevated-by-war) cap, not an overly conservative
    // fixed value.
    ownedDiplomacy(fixtureValue(minorCiv)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [fixtureValue(minorCiv).id];
    addExtraUnits(state, fixtureValue(minorCiv).id, 2);
    const unitCountBefore = fixtureValue(minorCiv).units.filter(unitId => Boolean(state.units[unitId])).length;
    expect(unitCountBefore).toBe(3);
    fixtureValue(city).productionQueue = ['warrior'];
    fixtureValue(city).productionProgress = 999;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    const unitCountAfter = fixtureValue(result.state.minorCivs[fixtureValue(minorCiv).id]).units.filter(unitId => Boolean(result.state.units[unitId])).length;
    expect(unitCountAfter).toBe(unitCountBefore + 1);
    expect(result.completed).toMatchObject({ itemId: 'warrior', itemClass: 'unit' });
  });

  it('carries existing production progress into the next queue item rather than resetting it', () => {
    const state = createNewGame(undefined, 'mc-954-progress-carries', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    const city = owned(state.cities, fixtureValue(minorCiv).cityId);
    addExtraUnits(state, fixtureValue(minorCiv).id, 2);
    const legalBuilding = getMinorCivBuildCandidates(state, fixtureValue(minorCiv).id).buildings[0]!.id;
    fixtureValue(city).productionQueue = ['warrior', legalBuilding];
    fixtureValue(city).productionProgress = 5;

    const result = processMinorCivEconomyTurn(state, fixtureValue(minorCiv).id);

    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionQueue).toEqual([legalBuilding]);
    // Not reset to 0 — the dropped unit's accumulated progress carries into the new head, exactly
    // like processCity's own "drop an illegal queue head" convention. processCity still runs this
    // same turn afterward and adds this turn's own yield on top, so it's >= 5, not pinned to it.
    expect(fixtureValue(result.state.cities[fixtureValue(city).id]).productionProgress).toBeGreaterThanOrEqual(5);
  });

  it('sanitizes non-finite state.turn in createDefaultMinorCivEconomyState', async () => {
    const { createDefaultMinorCivEconomyState } = await import('@/domain/minor-civs/minor-civ-economy.queries');
    expect(createDefaultMinorCivEconomyState({ turn: Number.NaN }).lastProcessedTurn).toBe(0);
    expect(createDefaultMinorCivEconomyState({ turn: Number.POSITIVE_INFINITY }).lastProcessedTurn).toBe(0);
  });

  it('does not enter mobilizing posture for a stale atWarWith entry referencing an eliminated major civ', () => {
    const state = createNewGame(undefined, 'mc-stale-elim-war-posture', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    owned(state.civilizations, 'ai-1').isEliminated = true;
    ownedDiplomacy(minorCiv).atWarWith = ['ai-1'];

    const result = processMinorCivEconomyTurn(state, minorCiv.id);
    expect(fixtureValue(result.state.minorCivs[minorCiv.id]).economy?.posture).not.toBe('mobilizing');
  });

  it('rejects non-finite city population in evaluateMinorCivEmergencyLevy', async () => {
    const { createDefaultMinorCivEconomyState, evaluateMinorCivEmergencyLevy } = await import('@/domain/minor-civs/minor-civ-economy.queries');
    const state = createNewGame(undefined, 'mc-levy-nan-pop', 'small');
    const minorCiv = ownedFirst(state.minorCivs);
    setPlayerCivEra(state, 3);
    owned(state.cities, minorCiv.cityId).population = Number.NaN;
    minorCiv.regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: 90, status: 'coalition-talks', lastUpdatedTurn: state.turn, causes: [] },
    };
    expect(evaluateMinorCivEmergencyLevy(state, minorCiv.id)).toEqual({ eligible: false, reason: 'population-floor' });

    owned(state.cities, minorCiv.cityId).food = Number.NaN;
    const processed = processMinorCivEconomyTurn(state, minorCiv.id);
    expect(Number.isFinite(fixtureValue(processed.state.cities[minorCiv.cityId]).food)).toBe(true);

    const cityPos = fixtureValue(state.cities[minorCiv.cityId]).position;
    state.units['dead-barb'] = {
      ...fixtureValue(Object.values(state.units)[0]),
      id: 'dead-barb',
      owner: 'barbarian',
      position: { q: cityPos.q + 1, r: cityPos.r },
      health: 0,
    };
    minorCiv.regionalGrievanceByCiv = {};
    minorCiv.economy = {
      ...createDefaultMinorCivEconomyState(state),
      lastImmediateThreatTurn: Number.NaN,
    };
    expect(evaluateMinorCivEconomyPosture(state, minorCiv.id)).not.toBe('mobilizing');
  });
});

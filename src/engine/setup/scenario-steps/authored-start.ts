import { getCityFoundingBlockers } from '@/domain/cities';
import { withMajorCiv } from '@/domain/civs';
import { getBlockingMapEntityKeysForOwner, isLegalSpawnTile, isUnitOnEnterableTerrain, removeUnits } from '@/domain/units';
import { createVisibilityMap } from '@/domain/visibility';
import { isCityCenterTerrain } from '@/domain/world';
import { ScenarioError, type ScenarioState, type TerrainRegionStep } from '@/engine/setup/scenario-types';
import { hexKey } from '@/kernel/hex-utils';

export function clearStartingUnits(state: ScenarioState): ScenarioState {
  const civIds = Object.keys(state.civilizations);
  const unitIds = Object.values(state.civilizations).flatMap(civ => civ.units);
  let next = removeUnits(state, unitIds, { reason: 'disbanded' }).state;
  for (const civId of civIds) {
    next = withMajorCiv(next, civId, ({ homelandChoice, ...civ }) => ({
      ...civ,
      visibility: createVisibilityMap(),
      knownCivilizations: [],
    }));
  }
  return next;
}

export function applyTerrainRegion(state: ScenarioState, { min, max, terrain }: TerrainRegionStep): ScenarioState {
  if (min.q > max.q || min.r > max.r || !state.map.tiles[hexKey(min)] || !state.map.tiles[hexKey(max)]) {
    throw new ScenarioError(`Invalid terrain region ${hexKey(min)} to ${hexKey(max)}`);
  }

  const tiles = { ...state.map.tiles };
  for (let r = min.r; r <= max.r; r++) {
    for (let q = min.q; q <= max.q; q++) {
      const key = hexKey({ q, r });
      const tile = tiles[key];
      if (!tile) throw new ScenarioError(`Invalid coordinate ${key} in terrain region`);
      tiles[key] = { ...tile, terrain };
    }
  }
  return { ...state, map: { ...state.map, tiles } };
}

export function validateAuthoredStep(previous: ScenarioState, state: ScenarioState): void {
  for (const city of Object.values(state.cities)) {
    const key = hexKey(city.position);
    const tile = state.map.tiles[key];
    if (!state.civilizations[city.owner]) {
      if (tile && tile.terrain !== previous.map.tiles[key]?.terrain && !isCityCenterTerrain(tile.terrain)) {
        throw new ScenarioError(`Terrain edit makes ${city.name}'s city centre at ${key} invalid`);
      }
      continue;
    }
    if (!tile || !isCityCenterTerrain(tile.terrain)) {
      throw new ScenarioError(`Illegal authored city placement at ${key}: invalid city terrain`);
    }
    const { [city.id]: _, ...otherCities } = state.cities;
    const nearbyCity = getCityFoundingBlockers({ ...state, cities: otherCities }, city.position)
      .find(blocker => blocker.reason === 'too-close');
    if (nearbyCity) {
      throw new ScenarioError(`Illegal authored city placement at ${key}: too close to ${nearbyCity.cityName} (distance ${nearbyCity.distance})`);
    }
    if (getBlockingMapEntityKeysForOwner(state, city.owner).has(key)) {
      throw new ScenarioError(`Illegal authored city placement at ${key}: blocked by a map entity`);
    }
  }
  for (const unit of Object.values(state.units)) {
    const key = hexKey(unit.position);
    if (!state.civilizations[unit.owner]) {
      if (state.map.tiles[key]?.terrain !== previous.map.tiles[key]?.terrain && !isUnitOnEnterableTerrain(state, unit)) {
        throw new ScenarioError(`Terrain edit strands ${unit.type} at ${key}`);
      }
      continue;
    }
    const query = { ownerId: unit.owner, unitType: unit.type, stacking: 'same-owner' } as const;
    if (!isLegalSpawnTile(state, query, unit.position)) {
      throw new ScenarioError(`Illegal authored unit placement at ${key} for ${unit.owner}'s ${unit.type}`);
    }
  }
}

export type { Elevation, GameMap, HexTile, MapScript, TerrainType } from './world.types';
export type { StartPreference, StartStyle } from './start-style.types';
export { MIN_CITY_CENTER_DISTANCE, isCityCenterTerrain } from './city-sites.queries';
export { getPolarRowBand, type PolarRowBand } from './geo-latitude.queries';
export {
  getLoadedGeoMapData,
  isGeoMapDataLoaded,
  isGeographicMapScript,
  loadGeoMapData,
  setGeoMapDataFetcher,
  type GeographicMapScript,
} from './geo-map-data.queries';
export { loadGeoMap } from './geo-map-loader.commands';
export { getMaxCivilizationsForSetup } from './geo-start-capacity.queries';
export { getGeographicStartAnchor } from './geographic-start-anchors.queries';
export { tagLandmassRegions } from './landmasses.commands';
export { areTaggedLandmassesConnected, isOnAnotherLandmass } from './landmasses.queries';
export {
  getRoundCivResourcesBucket,
  getRoundRoadConnectivityBucket,
  getRoundTerrainComponentsBucket,
  getRoundTerrainShapes,
  mapResourceOutpostKeys,
  mapResourceTileKeys,
  mapTileCoordKeys,
  mapTileKeys,
  mapUnitsByHexKey,
  withMapTileKeyCache,
} from './map-tile-keys.queries';
export { isValidStartTile } from './map-validation.queries';
export { getWonderDefinition, WONDER_DEFINITIONS } from './natural-wonders.catalog';
export { getWonderVisionBonus, getWonderYieldBonus } from './natural-wonders.queries';
export { NEW_WORLD_START_POSITIONS } from './new-world-start-anchors.catalog';
export { resolveTileHasRail } from './rail.queries';
export { applyRiversToMap, generateRivers } from './rivers.commands';
export { getRiverDefensePenalty, getRiverYieldBonus, isRiverBetween } from './rivers.queries';
export { assignStartsByPreference } from './start-preferences.queries';
export {
  START_SCORE_WEIGHTS,
  createStartQualityIndex,
  type StartQualityIndex,
  type StartQualityMap,
} from './start-quality.queries';
export { MIN_MAJOR_CIV_START_DISTANCE, getMinimumStartDistance, getStartPositionDistance } from './start-spacing.queries';
export { LEGACY_START_STYLE_RULES, resolveStartStyleRules, type StartStyleRules } from './start-style.catalog';
export { TERRAIN_YIELDS } from './terrain-yields.catalog';

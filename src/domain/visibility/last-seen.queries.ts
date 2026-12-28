import type { City, GameState, HexTile } from '@/core/types';
import type { LastSeenHealthBand, LastSeenTilePresentation, LastSeenUnitPresentation } from './visibility.types';
import { resolveTileHasRail } from '@/domain/world';
import { isRecord } from '@/kernel/guards';
import { hexKey, wrapHexCoord } from '@/kernel/hex-utils';
import { getVisibleUnitsForPlayer } from './apparent-units.queries';
import { isUnitConcealedFrom } from './concealment.queries';
import { canInspectUnitForViewer } from './viewer-intel.queries';

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

export function isTrustedObservedLastSeenTile(
  value: unknown,
): value is LastSeenTilePresentation & {
  observedTurn: number;
  source: 'observed';
} {
  if (!isRecord(value) || !isRecord(value.coord)) return false;
  return value.source === 'observed'
    && Number.isFinite(value.observedTurn)
    && Number.isFinite(value.coord.q)
    && Number.isFinite(value.coord.r)
    && typeof value.terrain === 'string'
    && typeof value.elevation === 'string'
    && isNullableString(value.resource)
    && typeof value.improvement === 'string'
    && Number.isFinite(value.improvementTurnsLeft)
    && isNullableString(value.owner)
    && typeof value.hasRiver === 'boolean'
    && isNullableString(value.wonder);
}

export function healthBand(health: number): LastSeenHealthBand {
  if (health >= 70) return 'healthy';
  if (health >= 30) return 'damaged';
  return 'critical';
}

export function visibleUnitsByTile(
  state: GameState,
  viewerId: string,
): Map<string, LastSeenUnitPresentation[]> {
  const byTile = new Map<string, LastSeenUnitPresentation[]>();
  const viewerFacingUnits = getVisibleUnitsForPlayer(state.units, state, viewerId);
  for (const unit of Object.values(viewerFacingUnits)
    .filter(unit => !unit.transportId)
    .filter(unit => canInspectUnitForViewer(state, viewerId, unit.id))
    .filter(unit => !isUnitConcealedFrom(state, unit, viewerId))) {
    const position = state.map.wrapsHorizontally
      ? wrapHexCoord(unit.position, state.map.width)
      : unit.position;
    const key = hexKey(position);
    const presentations = byTile.get(key) ?? [];
    presentations.push({
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      healthBand: healthBand(unit.health),
    });
    byTile.set(key, presentations);
  }
  for (const presentations of byTile.values()) {
    presentations.sort((left, right) => left.id.localeCompare(right.id));
  }
  return byTile;
}

type CityAtTile = (tileKey: string) => City | undefined;

/** The city `Object.values(state.cities).find(...)` would return for a tile. */
function findCityAtTile(state: GameState): CityAtTile {
  return tileKey => Object.values(state.cities).find(candidate => hexKey(candidate.position) === tileKey);
}

/**
 * #1934: the same answer as `findCityAtTile`, built once for a whole refresh: the first city in `state.cities` order
 * standing on each tile.
 */
export function indexCitiesByTile(state: GameState): CityAtTile {
  const byTile = new Map<string, City>();
  for (const city of Object.values(state.cities)) {
    const key = hexKey(city.position);
    if (!byTile.has(key)) byTile.set(key, city);
  }
  return tileKey => byTile.get(tileKey);
}

export function createTilePresentation(
  state: GameState,
  tile: HexTile,
  units: LastSeenUnitPresentation[],
  cityAt: CityAtTile = findCityAtTile(state),
  tileKey: string = hexKey(tile.coord),
): LastSeenTilePresentation {
  const city = cityAt(tileKey);
  const hasRail = resolveTileHasRail(
    Boolean(tile.hasRoad),
    tile.owner,
    tile.owner ? state.civilizations[tile.owner]?.techState.completed : undefined,
  );
  return {
    coord: { ...tile.coord },
    terrain: tile.terrain,
    elevation: tile.elevation,
    resource: tile.resource,
    improvement: tile.improvement,
    improvementTurnsLeft: tile.improvementTurnsLeft,
    owner: tile.owner,
    hasRiver: tile.hasRiver,
    wonder: tile.wonder,
    hasRoad: tile.hasRoad,
    hasRail,
    city: city
      ? {
          id: city.id, name: city.name, owner: city.owner, population: city.population,
          defense: city.buildings.includes('walls') || city.buildings.includes('star_fort') ? 'fortified' : 'open',
          hpBand: healthBand(city.hp ?? 100),
        }
      : undefined,
    observedTurn: state.turn,
    source: 'observed',
    ...(units.length > 0 ? { units } : {}),
  };
}

export function createLastSeenTilePresentation(
  state: GameState,
  viewerId: string,
  tile: HexTile,
): LastSeenTilePresentation {
  return createTilePresentation(
    state,
    tile,
    visibleUnitsByTile(state, viewerId).get(hexKey(tile.coord)) ?? [],
  );
}

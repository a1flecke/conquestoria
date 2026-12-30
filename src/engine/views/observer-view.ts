import type { ImprovementType, ResourceType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import { requireMajorCiv } from '@/domain/civs';
import { resolveCivilizationEra } from '@/domain/research';
import type { getObservedUnitForViewer } from '@/domain/visibility';
import { type Elevation, type TerrainType, resolveTileHasRail } from '@/domain/world';
import { compareIds } from '@/kernel/compare';
import { fnv1a32, streamSource } from '@/kernel/deterministic-hash';
import type { HexCoord } from '@/kernel/hex';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { requireIndex } from '@/kernel/record-entry';
import type { PlayerMapMeta } from './player-view.types';

type GameState = Parameters<typeof getObservedUnitForViewer>[0];

export interface ObserverTileView {
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: ResourceType | null;
  readonly improvement: ImprovementType;
  readonly improvementTurnsLeft: number;
  readonly owner: string | null;
  readonly hasRiver: boolean;
  readonly wonder: string | null;
  readonly hasRoad: boolean;
  readonly hasRail: boolean;
}

export interface ObserverCivView {
  readonly id: string;
  readonly name: string;
  readonly civType: string;
  readonly isHuman: boolean;
  readonly isEliminated: boolean;
  readonly era: number;
  readonly gold: number;
  readonly score: number;
  readonly completedTechs: readonly string[];
  readonly cityIds: readonly string[];
  readonly unitIds: readonly string[];
}

export interface ObserverCityView {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly position: HexCoord;
  readonly population: number;
  readonly hp: number;
}

export interface ObserverUnitView {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly position: HexCoord;
  readonly health: number;
  readonly transportId: string | null;
}

/**
 * Explicitly separate full-world projection for headless debug and replay inspection (#2468).
 * Never assignable to `PlayerView` (`kind: 'observer'`, `headlessDebugOnly: true`) and never
 * re-exported from the player-facing `@/engine/views` barrel.
 */
export interface ObserverView {
  readonly kind: 'observer';
  readonly headlessDebugOnly: true;
  readonly playthroughId: string | null;
  readonly gameId: string | null;
  readonly turn: number;
  readonly commandSequence: number | null;
  readonly currentPlayer: string;
  readonly revisionKey: string;
  readonly map: PlayerMapMeta;
  readonly tileCount: number;
  readonly tiles: Readonly<Record<string, ObserverTileView>>;
  readonly civilizations: Readonly<Record<string, ObserverCivView>>;
  readonly cities: Readonly<Record<string, ObserverCityView>>;
  readonly units: Readonly<Record<string, ObserverUnitView>>;
}

/**
 * Projects a serializable, immutable full-world `ObserverView` for headless debug and replay tooling.
 * Every entity is copied into plain projected records with no raw backreferences to `GameState`.
 */
export function buildObserverView(state: GameState): ObserverView {
  const tileKeys = Object.keys(state.map.tiles).sort(compareIds);
  const tiles: Record<string, ObserverTileView> = {};
  for (const key of tileKeys) {
    const tile = requireIndex(state.map.tiles, key);
    const ownerTechs = tile.owner ? state.civilizations[tile.owner]?.techState.completed : undefined;
    tiles[key] = {
      coord: { q: tile.coord.q, r: tile.coord.r },
      terrain: tile.terrain,
      elevation: tile.elevation,
      resource: (tile.resource ?? null) as ResourceType | null,
      improvement: tile.improvement,
      improvementTurnsLeft: tile.improvementTurnsLeft,
      owner: tile.owner,
      hasRiver: tile.hasRiver,
      wonder: tile.wonder,
      hasRoad: Boolean(tile.hasRoad),
      hasRail: resolveTileHasRail(Boolean(tile.hasRoad), tile.owner, ownerTechs),
    };
  }

  const civilizations: Record<string, ObserverCivView> = {};
  for (const civId of Object.keys(state.civilizations).sort(compareIds)) {
    const civ = requireMajorCiv(state.civilizations, civId, 'buildObserverView');
    civilizations[civId] = {
      id: civ.id,
      name: civ.name,
      civType: civ.civType,
      isHuman: civ.isHuman,
      isEliminated: Boolean(civ.isEliminated),
      era: resolveCivilizationEra(civ.techState.completed),
      gold: civ.gold,
      score: civ.score,
      completedTechs: [...civ.techState.completed].sort(compareIds),
      cityIds: [...civ.cities].sort(compareIds),
      unitIds: [...civ.units].sort(compareIds),
    };
  }

  const cities: Record<string, ObserverCityView> = {};
  for (const cityId of Object.keys(state.cities).sort(compareIds)) {
    const city = requireIndex(state.cities, cityId);
    cities[cityId] = {
      id: city.id,
      name: city.name,
      owner: city.owner,
      position: { q: city.position.q, r: city.position.r },
      population: city.population,
      hp: typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100,
    };
  }

  const units: Record<string, ObserverUnitView> = {};
  for (const unitId of Object.keys(state.units).sort(compareIds)) {
    const unit = requireIndex(state.units, unitId);
    units[unitId] = {
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      position: { q: unit.position.q, r: unit.position.r },
      health: unit.health,
      transportId: unit.transportId ?? null,
    };
  }

  const scope = state.playthroughId ?? state.gameId ?? 'anonymous';
  const payload = {
    playthroughId: state.playthroughId ?? null,
    gameId: state.gameId ?? null,
    turn: state.turn,
    commandSequence: typeof state.commandSequence === 'number' ? state.commandSequence : null,
    currentPlayer: state.currentPlayer,
    map: {
      width: state.map.width,
      height: state.map.height,
      wrapsHorizontally: Boolean(state.map.wrapsHorizontally),
    },
    tileCount: tileKeys.length,
    tiles,
    civilizations,
    cities,
    units,
  };
  const digest = fnv1a32(streamSource(['observer', scope, JSON.stringify(payload)])).toString(16).padStart(8, '0');

  return freezePublishedState<ObserverView>({
    kind: 'observer',
    headlessDebugOnly: true,
    ...payload,
    revisionKey: `observer:${scope}:${digest}`,
  });
}

import type { ImprovementType, ResourceType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { LastSeenHealthBand } from '@/domain/visibility';
import type { Elevation, TerrainType } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';

/**
 * Immutable, JSON-serializable seat-scoped projection of a game state (#2468 / M3.1).
 *
 * Every field is explicitly projected into plain values with no raw entity backreferences,
 * no mutable collections (`Map`/`Set`), no closures over `GameState`, and no permissive
 * fallback when a viewer is absent or unknown.
 */
export interface PlayerMapMeta {
  readonly width: number;
  readonly height: number;
  readonly wrapsHorizontally: boolean;
}

export interface PlayerSeatSummary {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly civType: string;
  readonly isHuman: boolean;
  readonly isEliminated: boolean;
  readonly era: number;
  readonly completedTechs: readonly string[];
  readonly ownCityIds: readonly string[];
  readonly ownUnitIds: readonly string[];
}

export interface PlayerRememberedCitySnapshot {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly population: number;
  readonly defense?: 'open' | 'fortified';
  readonly hpBand?: LastSeenHealthBand;
}

export interface PlayerRememberedUnitSnapshot {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly healthBand: LastSeenHealthBand;
}

export interface PlayerFogObservation {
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
  readonly city: PlayerRememberedCitySnapshot | null;
  readonly units: readonly PlayerRememberedUnitSnapshot[];
}

export interface PlayerVisibleTileView {
  readonly visibility: 'visible';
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
  readonly roadTurnsLeft: number;
  readonly hasRail: boolean;
  readonly cityId: string | null;
  readonly unitIds: readonly string[];
  readonly observedTurn: number;
}

export interface PlayerFogTileView {
  readonly visibility: 'fog';
  readonly coord: HexCoord;
  readonly trusted: boolean;
  readonly observedTurn: number | null;
  readonly observation: PlayerFogObservation | null;
}

export interface PlayerUnexploredTileView {
  readonly visibility: 'unexplored';
  readonly coord: HexCoord;
}

export type PlayerExploredTileView = PlayerVisibleTileView | PlayerFogTileView;
export type PlayerTileView = PlayerExploredTileView | PlayerUnexploredTileView;

export interface PlayerKnownCivView {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly civType: string;
  readonly isEliminated: boolean;
  readonly isSelf: boolean;
  readonly hasContact: boolean;
  readonly hasCurrentVisibleEvidence: boolean;
  readonly atWar: boolean;
  readonly relationship: number | null;
}

export interface PlayerKnownMinorCivView {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly isDestroyed: boolean;
  readonly atWar: boolean;
  readonly cityId: string;
}

export interface PlayerCityView {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly position: HexCoord;
  readonly population: number;
  readonly defense?: 'open' | 'fortified';
  readonly hpBand?: LastSeenHealthBand;
  readonly confidence: 'visible' | 'remembered';
  readonly observedTurn: number;
  readonly isOwn: boolean;
}

export type PlayerAirBaseView =
  | { readonly kind: 'city'; readonly cityId: string }
  | { readonly kind: 'carrier'; readonly unitId: string };

export interface PlayerUnitView {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly position: HexCoord;
  readonly health: number | null;
  readonly healthBand: LastSeenHealthBand;
  readonly movementPointsLeft: number | null;
  readonly hasMoved: boolean | null;
  readonly hasActed: boolean | null;
  readonly transportId: string | null;
  readonly airBase: PlayerAirBaseView | null;
  readonly confidence: 'visible' | 'remembered';
  readonly lastSeenTurn: number;
  readonly isOwn: boolean;
}

export interface PlayerKnownResourceView {
  readonly resource: ResourceType;
  readonly position: HexCoord;
  readonly owner: string | null;
  readonly confidence: 'visible' | 'remembered';
  readonly observedTurn: number;
}

export interface PlayerTerritoryFrontierView {
  readonly coord: HexCoord;
  readonly holderCivId: string;
  readonly challengerCivId: string;
  readonly holderCityId: string;
  readonly challengerCityId: string;
  readonly holderLabel: string;
  readonly challengerLabel: string;
  readonly progress: number;
  readonly trend: 'held' | 'contested' | 'likely-to-flip';
  readonly reason: string;
}

export interface PlayerKnownLandmarkView {
  readonly id: string;
  readonly wonderId: string;
  readonly wonderName: string;
  readonly civId: string;
  readonly cityName: string;
  readonly coord: HexCoord;
  readonly learnedTurn: number;
}

export interface PlayerView {
  readonly kind: 'player';
  readonly viewerId: string;
  readonly viewerExists: boolean;
  readonly playthroughId: string | null;
  readonly turn: number;
  readonly isActiveSeat: boolean;
  /** Viewer- and playthrough-scoped deterministic revision key. */
  readonly revisionKey: string;
  readonly map: PlayerMapMeta;
  readonly viewer: PlayerSeatSummary | null;
  /** Only explored (`'visible'` and `'fog'`) tiles; unexplored tiles carry zero payload. */
  readonly tiles: Readonly<Record<string, PlayerExploredTileView>>;
  readonly visibleTileKeys: readonly string[];
  readonly fogTileKeys: readonly string[];
  readonly knownCivIds: readonly string[];
  readonly knownCivs: Readonly<Record<string, PlayerKnownCivView>>;
  readonly knownMinorCivIds: readonly string[];
  readonly knownMinorCivs: Readonly<Record<string, PlayerKnownMinorCivView>>;
  readonly cities: Readonly<Record<string, PlayerCityView>>;
  readonly units: Readonly<Record<string, PlayerUnitView>>;
  readonly knownResources: readonly PlayerKnownResourceView[];
  readonly visibleFrontiers: Readonly<Record<string, PlayerTerritoryFrontierView>>;
  readonly knownRivalLegendaryLandmarks: readonly PlayerKnownLandmarkView[];
}

/**
 * Empty seat-transition view for hot-seat handoff curtains (#2468).
 * Carries no map tiles, no outgoing seat state, and no hidden world actors.
 */
export interface CurtainView {
  readonly kind: 'curtain';
  readonly playthroughId: string | null;
  readonly turn: number;
  readonly incomingSeatId: string | null;
  readonly incomingSeatName: string | null;
  readonly revisionKey: string;
  readonly tiles: Readonly<Record<string, never>>;
  readonly knownCivs: Readonly<Record<string, never>>;
  readonly cities: Readonly<Record<string, never>>;
  readonly units: Readonly<Record<string, never>>;
  readonly knownResources: readonly never[];
}

/** Projection metadata returned alongside a cached `PlayerView` build. */
export interface PlayerViewProjectionResult {
  readonly view: PlayerView;
  readonly revisionKey: string;
  readonly revisionNumber: number;
  readonly dirtyTileKeys: readonly string[];
  readonly reusedView: boolean;
  readonly reusedTileCount: number;
  readonly rebuiltTileCount: number;
}

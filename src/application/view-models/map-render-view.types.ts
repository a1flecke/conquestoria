import type { BuildingCategory, CityMaturity, CrisisArchetype } from '@/core/types';
import type { ImprovementType, ResourceType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { PirateMaritimeStage } from '@/core/pirate-state';
import type { BorderTensionPresentation } from '@/domain/diplomacy';
import type { Elevation, TerrainType } from '@/domain/world';
import type { CurtainView, PlayerView } from '@/engine/views';
import type { HexCoord } from '@/kernel/hex';
import type { OwnerKind } from '@/kernel/owner-kind';
import type { ResolvedAirDefenseProvider } from '@/systems/air-defense-system';
import type { GrandContestTrophyMapEntry } from '@/systems/grand-contest-presentation';
import type { HerdRoutePresentation } from '@/systems/stampede-route-system';
import type { SupplyOverlayPresentation } from '@/systems/supply-overlay-presentation';
import type { FreightCoursePresentation, TilePresentationKind } from './tile-presentation';
import type { LegendaryWonderMapEntry } from './wonders/legendary-wonder-map-presentation';

export interface RenderMapMeta {
  readonly width: number;
  readonly height: number;
  readonly wrapsHorizontally: boolean;
}

export interface RenderFreightPassage {
  readonly approaches: readonly [HexCoord, HexCoord];
  readonly open: boolean;
}

/**
 * Viewer-scoped projected tile for Canvas rendering (#2472 / M3.5).
 * Only explored (`'visible'` or `'fog'`) tiles appear in `MapRenderView.tiles`.
 * Tech-blocked resources are already `null`, and unseen mutations never alter this record.
 */
export interface RenderTileView {
  readonly visibility: 'visible' | 'fog';
  readonly presentationKind: TilePresentationKind;
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: ResourceType | null;
  readonly improvement: ImprovementType;
  readonly improvementTurnsLeft: number;
  readonly fortTier: 'fort' | 'citadel';
  readonly owner: string | null;
  readonly showOwnerBorder: boolean;
  readonly hasRiver: boolean;
  readonly wonder: string | null;
  readonly hasRoad: boolean;
  readonly roadTurnsLeft?: number;
  readonly hasRail: boolean;
  readonly isDevastated: boolean;
  readonly isVillage: boolean;
  readonly lairGlyph?: string;
  readonly freightPassage?: RenderFreightPassage;
  readonly hasProjectedCity: boolean;
}

export interface RenderRiverSegment {
  readonly from: HexCoord;
  readonly to: HexCoord;
}

export interface RenderMinorCivTerritoryView {
  readonly minorCivId: string;
  readonly color: string;
  readonly coords: readonly HexCoord[];
}

export type RenderUnitRoleMarker = 'chevron' | 'diamond' | null;
export type RenderUnitOwnerRole = OwnerKind;

export interface RenderPirateSpriteConfig {
  readonly mode: 'patrol' | 'raid' | 'blockade';
  readonly tier: 1 | 2 | 3;
  readonly stage: PirateMaritimeStage;
}

/** Projected visible unit for map & sprite rendering; hidden/concealed units are absent. */
export interface RenderUnitView {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly position: HexCoord;
  readonly health: number;
  readonly isFortified: boolean;
  readonly isWorking: boolean;
  readonly faction: string;
  readonly color: string;
  readonly role: RenderUnitOwnerRole;
  readonly roleMarker: RenderUnitRoleMarker;
  readonly spriteOwnerId: string;
  readonly damage: 0 | 1 | 2 | 3;
  readonly isOwn: boolean;
  readonly isHostileToViewer: boolean;
  /** Pre-computed deterministic rank within an owner's tile stack (lower wins lead). */
  readonly stackOrder: number;
  /** Pre-computed hostile defender rank within a tile stack (higher wins lead). */
  readonly defenseOrder: number;
  readonly pirateSprite?: RenderPirateSpriteConfig;
  readonly lastStandHoldColor?: string;
}

/** Narrow projected descriptor for a unit currently animating along a movement path. */
export interface RenderMovingUnit {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly position: HexCoord;
  readonly health: number;
  readonly isFortified?: boolean;
}

/** Narrow projected combat participant snapshot for death-pose rendering (zero raw `Unit`). */
export interface RenderCombatParticipantSnapshot {
  readonly visible: boolean;
  readonly type: UnitType | null;
  readonly ownerId: string | null;
  readonly position: HexCoord | null;
}

/** Viewer-scoped projected combat presentation consumed by `RenderLoop.applyCombatVisual`. */
export interface RenderCombatPresentation {
  readonly viewerId: string;
  readonly attackerVisible: boolean;
  readonly defenderVisible: boolean;
  readonly attacker: RenderCombatParticipantSnapshot;
  readonly defender: RenderCombatParticipantSnapshot;
}

export interface CityMapPresentation {
  architectureEra: number;
  populationTier: CityMaturity;
  visualFamily: string;
  specializations: BuildingCategory[];
  isCapital: boolean;
  isBreakawayCapital: boolean;
  primaryWonder?: LegendaryWonderMapEntry;
  completedWonderOverflowCount: number;
  visibilityMode: 'live' | 'last-seen';
  underSiege: boolean;
  damageTier: 'none' | 'scarred' | 'burning';
}

export interface CityRenderProjection {
  name: string;
  position: HexCoord;
  population: number;
  owner: string;
  isLive: boolean;
  liveCityId?: string;
  renderMode?: 'city' | 'landmark-only';
}

/** Viewer-safe live city fields; foreign cities carry empty `productionQueue` and no `idleProduction`. */
export interface RenderCityLiveDetails {
  readonly id: string;
  readonly owner: string;
  readonly unrestLevel: 0 | 1 | 2;
  readonly isOccupied: boolean;
  readonly occupiedMood: 0 | 1 | 2;
  readonly productionQueue: readonly string[];
  readonly idleProduction?: 'gold' | 'science';
}

export interface RenderCityView {
  readonly projection: CityRenderProjection;
  readonly liveDetails?: RenderCityLiveDetails;
  readonly presentation: CityMapPresentation;
  readonly ownerColor: string;
  readonly isMinorCiv: boolean;
  readonly minorCivIcon?: string;
  readonly breakaway?: { readonly status: 'secession' | 'established' };
  readonly intel: {
    readonly hasEmbeddedSpy: boolean;
    readonly hasInfiltratedSpy: boolean;
  };
  readonly landmarkEntries: readonly LegendaryWonderMapEntry[];
  readonly contestTrophies?: readonly GrandContestTrophyMapEntry[];
  readonly worldPressureCrisis?: CrisisArchetype;
  readonly loyaltyPressure?: true;
  readonly religionBadge?: { readonly isOwnFaith: boolean };
}

export interface RenderTradeRouteView {
  readonly id: string;
  readonly from: HexCoord;
  readonly to: HexCoord;
}

export interface RenderBreachedCityMarkerView {
  readonly coord: HexCoord;
  readonly color: string;
}

export type PirateBehaviorTierNumber = 1 | 2 | 3;
export type PirateVisualMode = 'current' | 'last-seen';
export type PirateHeadquartersBehaviorMode = 'patrol' | 'raid' | 'blockade' | 'relocating';

export interface PirateHeadquartersMapEntity {
  id: string;
  factionId: string;
  subtype: 'coastal-enclave' | 'deep-sea-flotilla';
  coord: HexCoord;
  stage: PirateMaritimeStage;
  tier: PirateBehaviorTierNumber;
  mode: PirateVisualMode;
  behaviorMode: PirateHeadquartersBehaviorMode;
  damage: 0 | 1 | 2 | 3;
  selected: boolean;
  label: string;
  /** Set only for visible current-mode deep-sea flotillas so movement tracking needs no raw state. */
  flagshipUnitId?: string;
}

export interface PirateSuspectedRegionMapPresentation {
  factionId: string;
  center: HexCoord;
  radius: number;
  label: string;
  selected: boolean;
}

export interface PirateHeadquartersMapPresentation {
  entities: PirateHeadquartersMapEntity[];
  regions: PirateSuspectedRegionMapPresentation[];
}

export interface RenderSpriteDemandItem {
  readonly id: string;
  readonly civId: string;
}

/** Viewer-safe sprite warmup demand derived strictly from authorized visible/known entities. */
export interface RenderAssetDemand {
  readonly civColors: Readonly<Record<string, string>>;
  readonly items: readonly RenderSpriteDemandItem[];
}

/**
 * Complete seat-scoped, zero-raw-state projection consumed by `RenderLoop` and every renderer helper (#2472).
 */
export interface MapRenderView {
  readonly kind: 'map';
  readonly viewerId: string;
  readonly viewerExists: boolean;
  readonly gameId?: string;
  readonly campaignKey: string | null;
  readonly turn: number;
  readonly revisionKey: string;
  readonly revisionNumber: number;
  readonly dirtyTileKeys: readonly string[];
  readonly reusedPlayerView: boolean;
  readonly reusedTileCount: number;
  readonly rebuiltTileCount: number;
  readonly map: RenderMapMeta;
  /** Explored tiles only (`'visible'` and `'fog'`), in deterministic terrain draw order. */
  readonly tiles: Readonly<Record<string, RenderTileView>>;
  readonly tileDrawOrder: readonly string[];
  /** Charted rivers only (unexplored rivers are omitted). */
  readonly rivers: readonly RenderRiverSegment[];
  readonly minorCivTerritories: readonly RenderMinorCivTerritoryView[];
  /** Known major + minor + fixed neutral owner colors for canvas/sprite rendering. */
  readonly colorLookup: Readonly<Record<string, string>>;
  /** Known major + fixed neutral factions for sprite lookup. */
  readonly factionLookup: Readonly<Record<string, string>>;
  /** Visible, non-concealed, on-map units (excluding embarked/based units). */
  readonly units: Readonly<Record<string, RenderUnitView>>;
  /** Visible + remembered fogged cities + known rival wonder landmarks. */
  readonly cities: readonly RenderCityView[];
  /** Viewer's own trade routes whose endpoints are explored. */
  readonly tradeRoutes: readonly RenderTradeRouteView[];
  readonly freightCourse?: FreightCoursePresentation;
  readonly pirateHeadquarters: PirateHeadquartersMapPresentation;
  readonly breachedCityMarkers: readonly RenderBreachedCityMarkerView[];
  readonly herdRoutes: HerdRoutePresentation;
  readonly airDefenseProviders: readonly ResolvedAirDefenseProvider[];
  readonly borderTension: BorderTensionPresentation;
  readonly supplyOverlay: SupplyOverlayPresentation | null;
  readonly assetDemand: RenderAssetDemand;
  readonly playerView: PlayerView;
}

export type RenderSceneView = MapRenderView | CurtainView;

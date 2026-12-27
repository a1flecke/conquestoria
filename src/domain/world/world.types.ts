import type { FreightPassage } from '@/core/types/commerce';
import type { ImprovementType } from '@/core/types/resources';
import type { HexCoord } from '@/kernel/hex';

export type TerrainType =
  | 'grassland' | 'plains' | 'desert' | 'tundra' | 'snow'
  | 'forest' | 'hills' | 'mountain' | 'ocean' | 'coast'
  | 'jungle' | 'swamp' | 'volcanic';

export type Elevation = 'lowland' | 'highland' | 'mountain';

export interface HexTile {
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: string | null;          // strategic/luxury resource on this tile
  readonly improvement: ImprovementType;
  readonly owner: string | null;             // civilization ID that owns this tile
  readonly improvementTurnsLeft: number;     // turns remaining to complete improvement
  readonly improvementOwner?: string;        // civ that started the in-progress improvement
  readonly hasRiver: boolean;
  readonly wonder: string | null;           // wonder definition ID
  readonly regionKey?: string;              // landmass ID for threat pressure (e.g. 'continent-0', 'island-2')
  readonly freightPassage?: FreightPassage; // overlays the land terrain on authored maps
  // Roads are an overlay, not a replacement improvement — a tile can have a farm AND a road.
  readonly hasRoad?: boolean;               // optional: legacy saves default falsy, no migration needed
  readonly roadTurnsLeft?: number;          // turns remaining to complete an in-progress road
  readonly roadOwner?: string;              // civ that started the in-progress road
  readonly devastatedUntilTurn?: number;    // catastrophe crisis: tile yields zero until this turn
  /**
   * Turn a completed Fort improvement most recently changed owner (#544).
   * `undefined` means "never captured" — always stabilized. Reset on every
   * ownership change (contract §7), mirroring `City.conquestTurn`'s
   * existing pattern for cities.
   */
  readonly fortStabilizationSinceTurn?: number;
}

export interface GameMap {
  readonly width: number;
  readonly height: number;
  readonly tiles: Readonly<Record<string, HexTile>>;   // key is "q,r"
  readonly wrapsHorizontally: boolean;
  readonly rivers: ReadonlyArray<{ readonly from: HexCoord; readonly to: HexCoord }>;
}

export type MapScript =
  | 'procedural'
  | 'earth'
  | 'old-world'
  | 'new-world'
  | 'balanced'
  | 'single-continent';

export type StartPlacementMode = 'balanced' | 'historical';

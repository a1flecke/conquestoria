import type { ImprovementType } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { Elevation, TerrainType } from '@/domain/world';
import type { HexCoord } from '@/kernel/hex';

export type VisibilityState = 'unexplored' | 'fog' | 'visible';

export interface VisibilityMap {
  readonly tiles: Readonly<Record<string, VisibilityState>>; // key is "q,r"
  readonly lastSeen?: Readonly<Record<string, LastSeenTilePresentation>>;
}

export interface LastSeenCityPresentation {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly population: number;
  readonly defense?: 'open' | 'fortified';
  readonly hpBand?: LastSeenHealthBand;
}

export type LastSeenHealthBand = 'healthy' | 'damaged' | 'critical';

export interface LastSeenUnitPresentation {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType;
  readonly healthBand: LastSeenHealthBand;
}

export interface LastSeenTilePresentation {
  readonly coord: HexCoord;
  readonly terrain: TerrainType;
  readonly elevation: Elevation;
  readonly resource: string | null;
  readonly improvement: ImprovementType;
  readonly improvementTurnsLeft: number;
  readonly owner: string | null;
  readonly hasRiver: boolean;
  readonly wonder: string | null;
  readonly hasRoad?: boolean;
  readonly hasRail?: boolean;
  readonly city?: LastSeenCityPresentation;
  readonly observedTurn?: number;
  readonly source?: 'observed' | 'legacy-reconstructed';
  readonly units?: readonly LastSeenUnitPresentation[];
}

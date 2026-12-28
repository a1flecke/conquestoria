import type { AirDefenseProviderCapability, BuildingCategory, ProductionDropReason, StrategicLaunchCapability } from '@/core/types';
import type { FuelDemand, MaterialCostRow } from '@/core/types/commerce';
import type { ResourceType, ResourceYield } from '@/core/types/resources';
import type { UnitType } from '@/core/types/unit-type';
import type { PacingMetadata } from '@/domain/research';

export interface NationalProject {
  homeEra: number;
  // #591 MR4: one-time permanent-trigger project (e.g. Sacred Council). Buildable from
  // homeEra onward with NO upper build-window bound, and NEVER expires. See
  // .claude/rules/balance-wonders-and-projects.md "Milestone National Projects".
  milestone?: true;
}

export interface Building {
  id: string;
  name: string;
  category?: BuildingCategory;
  yields: ResourceYield;
  productionCost: number;
  description: string;
  techRequired?: string | null;
  /** #1512 MR15: optional industrial fuel demand and its graceful fallback output. */
  fuelDemand?: FuelDemand;
  /** Additional technologies required alongside the legacy single-tech gate. */
  requiredTechs?: string[];
  coastalRequired?: boolean;
  pacing?: PacingMetadata;
  /**
   * #1506 MR09: the item's explicit hard-material recipe — the editable authority. `resourceRequired`
   * is derived from it at catalog build time while the remaining legacy consumers migrate.
   */
  materialCosts?: MaterialCostRow[];
  resourceRequired?: ResourceType[];
  routeCapacity?: number;   // trade route slots added to the FROM city; 0 or absent = none
  requiresBuildings?: string[];   // chain of building IDs that must be built first
  /** This project may be placed only outside the civilization's true capital. */
  cannotBuildInCapital?: true;
  uniquePerEmpire?: true;         // only one instance per civ (used by national projects)
  nationalProject?: NationalProject;  // present when this building is a national project
  civYieldBonus?: Partial<ResourceYield>;  // empire-wide yield bonus while active
  obsoletedByTech?: string;  // once this tech completes, building is hidden from queue, silently dequeued, upkeep-free
  happiness?: number;  // per-city unrest-pressure reduction while built (#552); NOT for nationalProject buildings — those must be empire-wide, see balance-wonders-and-projects.md
  /** AI priority granted only when this city has a live detected hostile-spy threat. */
  defensiveEspionageAiValue?: number;
  airDefenseProvider?: AirDefenseProviderCapability;
  /** #545: this building is a strategic-launch platform once built (Missile Silo). */
  strategicLaunchPlatform?: StrategicLaunchCapability;
  /** #545: completing this item does not persist into city.buildings — it fires
   * completedBuilding for one turn (so turn-manager.ts's completion hook runs), then
   * is immediately re-buildable. Generic primitive for any future repeatable,
   * consumed-on-completion production item; only `warhead` uses it today. */
  consumedOnCompletion?: true;
  /** #545: getAvailableBuildings hides this item once the civ's strategicArsenal
   * is at or above getStrategicArsenalCapacity, or Manhattan Project is unbuilt.
   * Generic gate field; only `warhead` uses it today. */
  arsenalCapacityGated?: true;
}

export interface TrainableUnitEntry {
  type: UnitType;
  name: string;
  cost: number;
  techRequired?: string;
  /** Additional technologies required alongside the legacy single-tech gate. */
  requiredTechs?: string[];
  obsoletedByTech?: string;
  /** Retires this unit only after every listed technology is complete. */
  obsoletedWhenAllTechs?: string[];
  upgradesTo?: UnitType;
  civTypeRequired?: string;  // only available/shown for this civ
  replacesUnit?: UnitType;   // hides this standard unit for the civ above
  /** #1506 MR09: explicit hard-material recipe — see `Building.materialCosts`. */
  materialCosts?: MaterialCostRow[];
  resourceRequired?: ResourceType[];
  coastalRequired?: boolean;
  trainedFromBuilding?: string;  // city must contain this building to train the unit
}

export interface DroppedProductionItem {
  itemId: string;                 // building id (key into BUILDINGS) or UnitType
  itemKind: 'building' | 'unit';
  reason: ProductionDropReason;
}

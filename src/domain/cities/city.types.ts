import type { CityBreachState } from '@/core/types/city-breach';
import type { CityProductionMaterials } from '@/core/types/commerce';
import type { HexCoord } from '@/kernel/hex';

export type CityFocus = 'balanced' | 'food' | 'production' | 'gold' | 'science' | 'custom';

export type CityMaturity = 'outpost' | 'village' | 'town' | 'city' | 'metropolis';

export interface OccupiedCityState {
  readonly originalOwnerId: string;
  readonly turnsRemaining: number;
}

export interface City {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly position: HexCoord;
  readonly population: number;
  readonly food: number;              // accumulated food toward next population
  readonly foodNeeded: number;        // food required for next pop
  readonly buildings: readonly string[];       // building IDs
  readonly productionQueue: readonly string[]; // what's being built (building or unit ID)
  readonly productionProgress: number;
  /** One-time save-migration exemption for pre-resource-gate queued items. */
  readonly legacyResourceGrace?: readonly string[];
  /** One-time save-migration exemption for queued items retimed behind new technologies. */
  readonly legacyTechGrace?: readonly string[];
  /** #1506 MR09: occurrence identity and the active item's held material commitment. Absent = neutral. */
  readonly productionMaterials?: CityProductionMaterials;
  readonly ownedTiles: readonly HexCoord[];    // city territory/control, not active citizen assignment
  readonly workedTiles: readonly HexCoord[];
  readonly focus: CityFocus;
  readonly maturity: CityMaturity;
  readonly lastFocusReminderTurn?: number;
  readonly cyberMarketDisruption?: { readonly turnsRemaining: number };
  readonly unrestLevel: 0 | 1 | 2;     // 0=stable, 1=unrest, 2=revolt
  readonly unrestTurns: number;         // turns spent at current unrest level (>= 1 when unrestLevel > 0)
  readonly conquestTurn?: number;       // turn this city was captured; cleared after 15 turns
  /**
   * #1338: the light-only Imperial Levy a conqueror may place on a city held by
   * recent conquest. Absent means no levy. Cleared when the city stops satisfying
   * the recent-conquest state, and never inherited by a new captor.
   */
  readonly levy?: 'light';
  /** Turn this city's levy was last set or cleared; enforces the anti-thrash lock. */
  readonly levyChangedTurn?: number;
  readonly occupation?: OccupiedCityState;
  readonly spyUnrestBonus: number;      // bonus pressure injected by enemy espionage; decays 5/turn
  readonly productionDisabledTurns?: number; // late-game sabotage/cyber effect timer
  readonly appeasedOnTurn?: number;     // turn appeaseFaction last succeeded on this city; blocks a second appease the same turn
  readonly idleProduction?: 'gold' | 'science' | null; // conversion mode when queue is empty
  readonly hp?: number;               // city hit points for pirate siege (default 100)
  /**
   * #974: per-turn bombardment bookkeeping. Drives two things at once -- the per-city
   * per-turn damage cap (`hpLostThisTurn`, reset when `turn` is stale) and HP-regen
   * suppression (a city shelled within the last turn does not repair). Absent means
   * "never bombarded"; every reader treats it that way, so no save migration is required
   * for correctness -- one is added purely to keep the field explicit in older saves.
   */
  readonly bombardment?: { readonly turn: number; readonly hpLostThisTurn: number };
  /** #939: walls opened by a Siegemaster General's Breach. See `CityBreachState`. */
  readonly breach?: CityBreachState;
  readonly concessionImmunityUntilTurn?: number; // uprising concession: no new unrest until this turn
  readonly resilienceBonusUntilTurn?: number;    // catastrophe recovery: +1 food +1 production until this turn
  /** Global turn when this city's Coastal Battery last returned naval siege damage. */
  readonly coastalBatteryCounterfireTurn?: number;
  /** #1512 MR15: buildings that fell back this round because fuel was unavailable. */
  readonly fuelFallbackBuildingIds?: readonly string[];
}

export interface TerritoryFrontierState {
  readonly coord: HexCoord;
  readonly holderCivId: string;
  readonly challengerCivId: string;
  readonly holderCityId: string;
  readonly challengerCityId: string;
  readonly progress: number;
  readonly trend: 'held' | 'contested' | 'likely-to-flip';
  readonly reason: string;
}

export type ProductionDropReason =
  | 'obsoleted'                  // building or unit: obsoletedByTech / isBuildingObsolete fired
  | 'resource-lost'              // building or unit: required resource no longer available
  | 'no-longer-available'        // building or unit: neither obsoleted nor resource-lost explains it
                                  // (e.g. a save-compat queue item whose tech or local prerequisite is unmet)
  | 'build-window-expired'       // national-project building: outside homeEra/homeEra+1
  | 'already-built-elsewhere'    // uniquePerEmpire national-project building: this civ already
                                  // completed it in a different city (#1080 — e.g. a captured
                                  // city inherited a stale queue entry for it)
  | 'coastal-access-lost'        // building or unit: city lost coastal access
  | 'training-building-missing'  // unit: trainedFromBuilding no longer present
  | 'air-base-unavailable';      // unit: compatible base is missing or full

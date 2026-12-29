import type { UnitType } from '@/core/types/unit-type';
import { BUILDINGS, TRAINABLE_UNITS } from '@/domain/production';
import type { City } from './city.types';
import { type CompletionCarry, resolveCompletionCarry } from './production-completion.queries';

export interface CityProductionCompletionResult {
  city: City;
  completedBuilding: string | null;
  completedUnit: UnitType | null;
  /** What the completion kept and forfeited; all zeros when nothing completed. */
  carry: CompletionCarry;
}

export interface CompleteCityProductionItemOptions {
  /** Production cost of the completed item. Without it nothing carries (a purchase pays exactly what remains). */
  cost?: number;
  /** The city's production this turn: the cap on what a completion may keep (#1426). */
  productionThisTurn?: number;
  /** civ.techState.completed — read for 3D Printing's forfeited-production gold. */
  completedTechs?: readonly string[];
}

export function completeCityProductionItem(
  city: City,
  itemId: string,
  options: CompleteCityProductionItemOptions = {},
): CityProductionCompletionResult {
  const newQueue = [...city.productionQueue];
  const newBuildings = [...city.buildings];
  let completedBuilding: string | null = null;
  let completedUnit: UnitType | null = null;

  if (newQueue[0] !== itemId) {
    return { city, completedBuilding, completedUnit, carry: { kept: 0, forfeited: 0, forfeitedGold: 0 } };
  }
  newQueue.shift();

  const building = BUILDINGS[itemId];
  if (building) {
    // #545: a consumedOnCompletion building (e.g. warhead) fires completedBuilding
    // for turn-manager.ts's completion hook every time, but is never persisted --
    // that's what makes it immediately re-buildable instead of a one-time addition.
    if (building.consumedOnCompletion) {
      completedBuilding = building.id;
    } else if (!newBuildings.includes(building.id)) {
      newBuildings.push(building.id);
      completedBuilding = building.id;
    }
  } else {
    const unitDef = TRAINABLE_UNITS.find(u => u.type === itemId);
    if (unitDef) {
      completedUnit = unitDef.type;
    }
  }

  // #1426: the leftover is kept for whatever is built next, queued or not, capped at one turn's output.
  const safeProgress = Number.isFinite(city.productionProgress) ? Math.max(0, city.productionProgress) : 0;
  const safeCost = options.cost !== undefined && Number.isFinite(options.cost) ? Math.max(0, options.cost) : undefined;
  const carry = safeCost !== undefined
    ? resolveCompletionCarry(safeProgress - safeCost, options.productionThisTurn ?? 0, options.completedTechs)
    : { kept: 0, forfeited: 0, forfeitedGold: 0 };

  let nextCity: City = {
    ...city,
    productionQueue: newQueue,
    productionProgress: carry.kept,
    buildings: newBuildings,
  };

  return {
    carry,
    city: nextCity,
    completedBuilding,
    completedUnit,
  };
}

import type { Building, GameState, TrainableUnitEntry, ResourceType } from '@/core/types';
import { getAvailableBuildings, getTrainableUnitsForCity, cityFollowsOwnFaith } from '@/systems/city-availability';
import { getReservedNationalProjectKeys } from '@/systems/national-project-system';
import { getCivAvailableResources } from '@/systems/resource-acquisition-system';
import { resolveCivilizationEra } from '@/systems/tech-definitions';
import { getArsenalStatus } from '@/systems/strategic-arsenal-system';
import { getCapitalCityId } from '@/systems/capital-system';
import { evaluateMaterialFunding, getMaterialRecipe } from '@/systems/resource-material-costs';
import { getCivMaterialLedger } from '@/systems/resource-material-state';

/**
 * What a city may put in its production queue right now (#1220), derived from state in one place.
 *
 * This is the list the city panel's Build tab shows and the list `enqueueCityProduction` validates against, so
 * "offered" and "accepted" cannot drift: the panel, the idle-city recommendation, the AI's idle-city fill and the
 * enqueue executor all ask this. It is the same tech / resource / coastal / faith / reserved-national-project /
 * arsenal / capital inputs every caller used to assemble by hand.
 *
 * Deliberately NOT in here: gates that depend on state which can change while an item waits in the queue (the
 * air-base slot an aircraft needs at completion, a unit-cap, treasury). Those are enforced at completion, with
 * `processCity`'s dequeue as the backstop; refusing them at enqueue time would withhold items the player may
 * legitimately line up behind a base that is still being built.
 */
export interface QueueableProduction {
  buildings: Building[];
  units: TrainableUnitEntry[];
}

export function getQueueableProductionForCity(state: GameState, cityId: string): QueueableProduction | null {
  const city = state.cities[cityId];
  const civ = city ? state.civilizations[city.owner] : undefined;
  if (!city || !civ || !state.map) return null;
  if (civ.isEliminated) return null;

  const completedTechs = civ.techState.completed;
  const resources = getCivAvailableResources(state, city.owner);
  // #1506 MR09: quantity-aware retirement. An available successor only retires its predecessor when
  // its full hard recipe is actually fundable from *free* stock; one leftover iron cannot hide a
  // usable predecessor that costs ten.
  const ledger = getCivMaterialLedger(state, city.owner);
  const canFundSuccessor = (unitType: string): boolean => {
    const lookup = getMaterialRecipe(unitType);
    if (!lookup.known || lookup.recipe.rows.length === 0) return true;
    return evaluateMaterialFunding(ledger, lookup.recipe).funded;
  };
  // #1506 MR09: the definition-level availability above is material-aware (a hard requirement is
  // no longer an access gate). This *browse/AI* surface still lists only items whose requirements
  // are currently accessible; the explicit "waiting for materials" row arrives with the supplies UI
  // (task 8). A queue that already holds a material-short item keeps waiting instead of dropping it.
  const accessible = (resourceRequired?: readonly ResourceType[]): boolean =>
    !resourceRequired?.length || resourceRequired.every(resource => resources.has(resource));
  return {
    buildings: getAvailableBuildings(
      city,
      completedTechs,
      state.map,
      resources,
      resolveCivilizationEra(completedTechs),
      getReservedNationalProjectKeys(state, city.owner),
      city.owner,
      getArsenalStatus(state, city.owner),
      getCapitalCityId(state, city.owner),
    ).filter(building => accessible(building.resourceRequired)),
    units: getTrainableUnitsForCity(
      city,
      completedTechs,
      state.map,
      civ.civType,
      resources,
      cityFollowsOwnFaith(state, city),
      canFundSuccessor,
    ).filter(unit => accessible(unit.resourceRequired)),
  };
}

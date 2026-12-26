import type { Building, City, GameMap, GameState, ResourceType, TrainableUnitEntry, UnitType } from '@/core/types';
import { BUILDINGS } from './city-building-catalog';
import { TRAINABLE_UNITS } from './city-unit-catalog';
import { isCityCoastal } from './city-lifecycle';
import { evaluateProductionPrerequisites } from './production-prerequisites';
import { civilizationEraFromNumber } from './era-types';
import type { CivilizationEra } from './era-types';

/**
 * Availability and obsolescence queries (#1008): what a civilization or city
 * may currently train or build. Pure reads over the catalogs -- no pricing, no
 * turn processing, no presentation.
 */
export function getTrainableUnitsForCiv(
  completedTechs: readonly string[],
  civType?: string,
  availableResources?: ReadonlySet<ResourceType>,
  /** #1506 MR09: a successor retires an available predecessor only when it can actually be funded. */
  canFundSuccessor?: (type: UnitType) => boolean,
): TrainableUnitEntry[] {
  const replacedForCiv = new Set(
    TRAINABLE_UNITS
      .filter(u => u.civTypeRequired === civType && u.replacesUnit)
      .map(u => u.replacesUnit!),
  );
  return TRAINABLE_UNITS.filter(u => {
    if (evaluateProductionPrerequisites(u, completedTechs).missing.length > 0) return false;
    if (isUnitObsolete(u, completedTechs, availableResources, canFundSuccessor)) return false;
    if (u.civTypeRequired && u.civTypeRequired !== civType) return false;
    if (replacedForCiv.has(u.type)) return false;
    // #1506 MR09: a hard requirement is funded from stock, not gated by resource *access*. The
    // availability query keeps nonmaterial gates only; material planning is legal while it waits.
    return true;
  });
}

/**
 * #1113: a unit whose `obsoletedByTech` has fired is normally retired even if
 * its designated `upgradesTo` successor is itself blocked by a strategic
 * resource the civ doesn't have -- e.g. `archer` obsoletes at `tactics`, but
 * `crossbowman` additionally needs `copper`; `chariot` obsoletes at
 * `iron-forging`, but `knight` additionally needs `iron`. Both pairs are
 * gated by the SAME tech, so the moment that tech completes, the civ can lose
 * its only unit in that role with no way to build the replacement until it
 * separately acquires the resource -- for a human player exactly as much as
 * for the AI (`getTrainableUnitsForCiv`/`getTrainableUnitsForCity` are the
 * only production-legality source for both).
 *
 * The check walks the FULL `upgradesTo` chain, not just the immediate
 * successor: `crossbowman` is itself superseded by the resource-free
 * `rifleman` once `rifled-infantry` is researched, so a copper-starved civ
 * that reaches that tech has a genuine modern replacement even though
 * `crossbowman` itself was never reachable -- `archer` must retire there, not
 * stay trainable forever. Only when NO unit anywhere in the chain currently
 * passes its own tech+resource gates does the original stay trainable. This
 * was caught by `tests/simulation/ai-playability.test.ts`'s Era-9 modern-share
 * assertion during #1113: an immediate-successor-only check left a
 * copper-starved civ still fielding archers at Era 9, when `rifleman` had
 * long been a real, resource-free option.
 *
 * `availableResources` is optional to preserve every existing caller that
 * only cares about tech-based obsolescence (e.g. a diagnostic that has no
 * civ/city context to derive resources from) -- omitting it keeps the
 * pre-#1113 tech-only behavior exactly. This does not change obsolescence for
 * a successor blocked by anything else (coastal, civType) -- no demonstrated
 * instance of that shape exists in the current catalog, and a resource is the
 * one requirement a chain can add that an earlier link didn't already need.
 */
export function isUnitObsolete(
  unit: TrainableUnitEntry,
  completedTechs: readonly string[],
  availableResources?: ReadonlySet<ResourceType>,
  canFundSuccessor?: (type: UnitType) => boolean,
): boolean {
  const techObsolete = (unit.obsoletedByTech !== undefined && completedTechs.includes(unit.obsoletedByTech))
    || (unit.obsoletedWhenAllTechs !== undefined
      && unit.obsoletedWhenAllTechs.every(techId => completedTechs.includes(techId)));
  if (!techObsolete) return false;
  if (availableResources !== undefined && unit.upgradesTo) {
    let successorType: UnitType | undefined = unit.upgradesTo;
    const visited = new Set<UnitType>();
    let chainHasBuildableUnit = false;
    while (successorType !== undefined && !visited.has(successorType)) {
      visited.add(successorType);
      const successor = TRAINABLE_UNITS.find(candidate => candidate.type === successorType);
      if (!successor) break;
      const techOk = evaluateProductionPrerequisites(successor, completedTechs).missing.length === 0;
      const resourceOk = !successor.resourceRequired?.length
        || successor.resourceRequired.every(r => availableResources.has(r));
      const fundable = !canFundSuccessor || canFundSuccessor(successor.type);
      if (techOk && resourceOk && fundable) {
        chainHasBuildableUnit = true;
        break;
      }
      successorType = successor.upgradesTo;
    }
    if (!chainHasBuildableUnit) return false;
  }
  return true;
}

// #592 MR5: single source of truth for missionary's "city follows owner's own faith" gate,
// so every getTrainableUnitsForCity call site computes it the same way.
export function cityFollowsOwnFaith(state: GameState, city: City): boolean {
  const faith = state.cityFaith?.[city.id];
  if (!faith) return false;
  const religion = state.religions?.[faith.religionId];
  return !!religion && religion.ownerCivId === city.owner;
}

export function getTrainableUnitsForCity(
  city: City,
  completedTechs: readonly string[],
  map: GameMap,
  civType?: string,
  availableResources?: Set<ResourceType>,
  followsOwnFaith: boolean = false,
  canFundSuccessor?: (type: UnitType) => boolean,
): TrainableUnitEntry[] {
  const coastal = isCityCoastal(city, map);
  return getTrainableUnitsForCiv(completedTechs, civType, availableResources, canFundSuccessor)
    .filter(unit => !unit.coastalRequired || coastal)
    .filter(unit => !unit.trainedFromBuilding || (city.buildings).includes(unit.trainedFromBuilding))
    .filter(unit => unit.type !== 'missionary' || followsOwnFaith);
}

export function getDetectionUnitTypeForCiv(civType?: string): UnitType {
  return TRAINABLE_UNITS.find(u => u.civTypeRequired === civType && u.replacesUnit === 'scout_hound')?.type ?? 'scout_hound';
}

export function isBuildingObsolete(building: Building | undefined, completedTechs: readonly string[]): boolean {
  return !!building?.obsoletedByTech && completedTechs.includes(building.obsoletedByTech);
}

export function getAvailableBuildings(
  city: City,
  completedTechs: readonly string[],
  map: GameMap,
  _availableResources?: Set<ResourceType>,
  /** The acting civilization's own era. Never World Age (`state.era`). */
  era?: CivilizationEra,
  builtNationalProjectKeys?: Set<string>,
  civId?: string,
  /** #545: omit to skip this gate entirely (matches every other optional filter
   * here) -- callers that intentionally want the pre-gate "tech unlocked" set for a
   * locked-item-reason diff (see city-panel.ts) rely on omitting this. */
  arsenalStatus?: { hasManhattanProject: boolean; atCapacity: boolean },
  capitalCityId?: string | null,
): Building[] {
  const coastal = isCityCoastal(city, map);
  return Object.values(BUILDINGS).filter(b => {
    if (city.buildings.includes(b.id)) return false;
    if (b.cannotBuildInCapital && capitalCityId === city.id) return false;
    if (b.arsenalCapacityGated && arsenalStatus && (!arsenalStatus.hasManhattanProject || arsenalStatus.atCapacity)) return false;
    if (evaluateProductionPrerequisites(b, completedTechs).missing.length > 0) return false;
    if (isBuildingObsolete(b, completedTechs)) return false;
    if (b.coastalRequired && !coastal) return false;
    // #1506 MR09: hard material requirements are funded from stock, not gated by access.
    if (b.requiresBuildings?.length) {
      if (!b.requiresBuildings.every((req: string) => city.buildings.includes(req))) return false;
    }
    if (getNationalProjectBuildDenial(b, era ?? civilizationEraFromNumber(1), civId, builtNationalProjectKeys)) return false;
    return true;
  });
}

/** Why a building already in a city's queue may no longer be completed there by the city's owner. */
export type QueuedBuildingDenial = 'obsoleted' | 'no-longer-available';

/**
 * Whether a building already in a city's queue may still complete there: not obsolete for the owner, and every building
 * it requires standing in the city. The turn's queue (`processCity`) and rush-buy (`getRushBuyQuote`) both ask it.
 */
export function getQueuedBuildingDenial(
  building: Building,
  city: Pick<City, 'buildings'>,
  completedTechs: readonly string[],
): QueuedBuildingDenial | null {
  if (isBuildingObsolete(building, completedTechs)) return 'obsoleted';
  if (building.requiresBuildings?.some(required => !city.buildings.includes(required)) ?? false) return 'no-longer-available';
  return null;
}

/** Why the head of a city's queue cannot complete in this city, whoever owns it. */
export type QueueHeadSiteDenial = 'coastal-access-lost' | 'training-building-missing';

/**
 * The site half of "may the queue head complete here": a coastal-only building or unit in an inland city, or a unit
 * whose training building the city lacks. The turn's queue (`processCity`) and rush-buy (`getRushBuyQuote`) both ask it.
 */
export function getQueueHeadSiteDenial(itemId: string, city: City, map: GameMap): QueueHeadSiteDenial | null {
  const building = Object.hasOwn(BUILDINGS, itemId) ? BUILDINGS[itemId] : undefined;
  if (building?.coastalRequired && !isCityCoastal(city, map)) return 'coastal-access-lost';
  const unit = TRAINABLE_UNITS.find(entry => entry.type === itemId);
  if (!unit) return null;
  if (unit.coastalRequired && !isCityCoastal(city, map)) return 'coastal-access-lost';
  if (unit.trainedFromBuilding && !city.buildings.includes(unit.trainedFromBuilding)) return 'training-building-missing';
  return null;
}

/** Why a national project may not be built or completed now. */
export type NationalProjectBuildDenial = 'build-window-expired' | 'already-built-elsewhere';

/**
 * The one rule for whether a national project may be built or completed now: the build list (`getAvailableBuildings`),
 * the turn's queue (`processCity`) and rush-buy (`getRushBuyQuote`) all ask it. lh-veteran-medium (#1934): rush-buy did
 * not, so the player bought a Sacred Council its captor had queued in a city it retook, though it had one already.
 * Null for any building that is not a national project.
 */
export function getNationalProjectBuildDenial(
  building: Building,
  era: CivilizationEra,
  civId: string | undefined,
  builtNationalProjectKeys: ReadonlySet<string> | undefined,
): NationalProjectBuildDenial | null {
  if (!building.nationalProject) return null;
  if (!Number.isFinite(era)) return 'build-window-expired';
  // Milestone NPs (#591 MR4) have no upper build-window bound -- they're buildable
  // from homeEra onward forever, unlike a normal NP's homeEra..homeEra+1 window.
  const belowWindow = era < building.nationalProject.homeEra;
  const aboveWindow = !building.nationalProject.milestone && era > building.nationalProject.homeEra + 1;
  if (belowWindow || aboveWindow) return 'build-window-expired';
  if (building.uniquePerEmpire && civId && builtNationalProjectKeys?.has(`${civId}:${building.id}`)) return 'already-built-elsewhere';
  return null;
}

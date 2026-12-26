import type { CivBonusEffect, GameMap, GameState, ResourceYield } from '@/core/types';
import { resolveCivDefinition } from './civ-registry';
import { assignCityFocus, normalizeWorkedTilesForCity } from './city-work-system';
import { isCityProductionLocked, getUnrestYieldMultiplier } from './faction-unrest-model';
import { getLegendaryWonderCivYieldBonus } from './legendary-wonder-system';
import { getLegendaryWonderCityYieldBonus } from './legendary-wonder-system';
import { getNetworkCityYieldBonus } from './network-infrastructure-plans';
import {
  getCivWideCityYieldBonus, getNationalProjectCivYieldBonus, type CivWideCityYieldBonus,
} from './national-project-system';
import { getOwnedCities } from './city-ownership';
import { getOccupiedCityYieldMultiplier } from './city-occupation-system';
import { getCrisisYieldMultiplier } from './crisis-system';
import { addCityStructureYields, calculateCityLandYields, calculateCityYields } from './resource-system';
import { BUILDINGS } from './city-system';
import { resolveCivilizationEra } from './tech-definitions';
import {
  calculateCoordinatedCityScience,
  DIMINISHING_RESEARCH_POLICY,
  type CoordinatedResearchCityContribution,
  type ResearchCoordinationPolicy,
} from './research-coordination-system';
import {
  canBuildingAffectCityTechYields,
  getEmpireFlatTechYields,
  getEmpireTechPercents,
  getLowestCityScienceBonus,
  hasFoodFromScienceTech,
} from './tech-yield-system';

export type ResearchOutputDisplayRowKind = 'city-gross' | 'coordination' | 'empire-bonus' | 'temporary-penalty' | 'final';

export interface ResearchOutputDisplayRow {
  kind: ResearchOutputDisplayRowKind;
  science: number;
}

export interface ResearchOutputBreakdown {
  civId: string;
  cityContributions: CoordinatedResearchCityContribution[];
  grossCityScience: number;
  coordinatedCityScience: number;
  empireBonusScience: number;
  penaltyMultiplier: number;
  finalScience: number;
  rows: ResearchOutputDisplayRow[];
}

export interface CalculateCivResearchOutputOptions {
  authoritativeCityScience?: Record<string, number>;
  policy?: ResearchCoordinationPolicy;
}

/**
 * Civ-level inputs to a single city's science projection -- everything `projectOneCityScience`
 * needs besides the city itself, all derived once from `state`/`civId` and unaffected by which
 * building/city is being scored. #1069 caches these across an entire building-candidate loop
 * instead of re-deriving them per candidate; see `computeResearchScoringBaseline` below.
 */
interface CivResearchProjectionInputs {
  readonly civDefinitionBonusEffect: CivBonusEffect | undefined;
  /** National projects and Grand Contest prizes: the production every city gets, as the turn adds it (#2045). */
  readonly civWideBonus: CivWideCityYieldBonus;
  readonly empireTechPercents: ReturnType<typeof getEmpireTechPercents>;
  readonly empireFlatTechYields: ReturnType<typeof getEmpireFlatTechYields>;
  readonly empireFlatTargetCityId: string | undefined;
}

function civResearchProjectionInputs(state: GameState, civId: string): CivResearchProjectionInputs {
  const civ = state.civilizations[civId];
  const completedTechs = civ?.techState.completed ?? [];
  return {
    civDefinitionBonusEffect: resolveCivDefinition(state, civ?.civType ?? '')?.bonusEffect,
    civWideBonus: getCivWideCityYieldBonus(state, civId),
    empireTechPercents: getEmpireTechPercents(completedTechs),
    empireFlatTechYields: getEmpireFlatTechYields(completedTechs),
    empireFlatTargetCityId: getOwnedCities(state, civId).map(city => city.id).sort()[0],
  };
}

/** One city's land yields for the tiles it worked, to reuse while neither changes (#2303). */
interface CityLand {
  readonly map: GameMap;
  readonly workedTiles: readonly { readonly q: number; readonly r: number }[];
  readonly yields: ResourceYield;
}

function sameWorkedTiles(left: CityLand['workedTiles'], right: CityLand['workedTiles']): boolean {
  return left.length === right.length
    && left.every((tile, index) => {
      const other = right[index];
      return other !== undefined && tile.q === other.q && tile.r === other.r;
    });
}

/**
 * One city's contribution to `getProjectedCityScience`'s result. Pulled out so #1069's
 * incremental "after" path (`getMarginalCivResearchGain`) can project a SINGLE city without
 * rescanning the whole civ -- see
 * docs/superpowers/specs/2026-09-15-issue-1069-ai-round-perf-design.md §5b for the exact proof
 * this is safe. `lowestScienceCityId`/`networkGovernanceBonus` are only ever non-trivial from the
 * full-scan caller below; the incremental caller always passes `networkGovernanceBonus: 0` (the
 * fast path is never taken when it's nonzero -- see `computeResearchScoringBaseline` /
 * `getMarginalCivResearchGain`). Returns the possibly-updated state (from
 * `assignCityFocus`/`normalizeWorkedTilesForCity`) alongside the score so a caller iterating
 * multiple cities can thread it forward exactly as the original inline loop did; a single-city
 * caller may discard the returned state.
 */
function projectOneCityScience(
  state: GameState,
  civId: string,
  cityId: string,
  inputs: CivResearchProjectionInputs,
  lowestScienceCityId: string | undefined,
  networkGovernanceBonus: number,
  precomputedWorkedTiles?: readonly { readonly q: number; readonly r: number }[],
  knownLand?: CityLand,
): {
  state: GameState;
  science: number;
  workedTiles: readonly { readonly q: number; readonly r: number }[];
  land?: CityLand;
} {
  const civ = state.civilizations[civId];
  const cityBeforeFocus = state.cities[cityId];
  if (!civ || !cityBeforeFocus) return { state, science: 0, workedTiles: [] };
  let projectedState: GameState;
  let city = cityBeforeFocus;
  if (precomputedWorkedTiles) {
    projectedState = state;
    city = { ...cityBeforeFocus, workedTiles: [...precomputedWorkedTiles] };
  } else {
    const workResult = cityBeforeFocus.focus === 'custom'
      ? normalizeWorkedTilesForCity(state, cityId)
      : assignCityFocus(state, cityId, cityBeforeFocus.focus);
    projectedState = workResult.state;
    const updatedCity = projectedState.cities[cityId];
    if (!updatedCity) return { state: projectedState, science: 0, workedTiles: [] };
    city = updatedCity;
  }

  const activeRouteCount = (projectedState.marketplace?.tradeRoutes ?? [])
    .filter(route => route.fromCityId === cityId || route.toCityId === cityId).length;
  const hostsCompletedLegendaryWonder = Object.values(projectedState.completedLegendaryWonders ?? {})
    .some(wonder => wonder.cityId === cityId);
  // Only a forecast for this same city on this same turn passes `knownLand`; the tiles and map are checked here.
  const land: CityLand = knownLand && knownLand.map === projectedState.map
    && sameWorkedTiles(knownLand.workedTiles, city.workedTiles)
    ? knownLand
    : {
      map: projectedState.map,
      workedTiles: city.workedTiles,
      yields: calculateCityLandYields(
        city, projectedState.map, inputs.civDefinitionBonusEffect, civ.techState.completed, projectedState.turn,
      ),
    };
  const baseYields = addCityStructureYields(
    land.yields,
    city,
    projectedState.map,
    inputs.civDefinitionBonusEffect,
    civ.techState.completed,
    { activeRouteCount, hostsCompletedLegendaryWonder },
  );
  const networkCityBonus = getNetworkCityYieldBonus(projectedState, cityId, baseYields);
  const wonderCityBonuses = getLegendaryWonderCityYieldBonus(projectedState, civId, cityId);
  const baseYieldMultiplier = Math.min(getUnrestYieldMultiplier(city), getOccupiedCityYieldMultiplier(city));
  const crisisMultiplier = getCrisisYieldMultiplier(projectedState, cityId);
  const scienceMultiplier = baseYieldMultiplier * crisisMultiplier.science;
  const productionMultiplier = baseYieldMultiplier * crisisMultiplier.production;
  const production = Math.floor(
    (baseYields.production
      + networkCityBonus.production
      + (wonderCityBonuses.production ?? 0)
      + inputs.civWideBonus.production
      + (cityId === inputs.empireFlatTargetCityId ? inputs.empireFlatTechYields.production : 0)
      + (Number.isFinite(city.resilienceBonusUntilTurn) && Number.isFinite(projectedState.turn) && (city.resilienceBonusUntilTurn ?? 0) > projectedState.turn ? 1 : 0))
    * productionMultiplier
    * (1 + (inputs.empireTechPercents.production ?? 0) / 100),
  );
  const science = Math.floor(
    (baseYields.science
      + networkCityBonus.science
      + (wonderCityBonuses.science ?? 0)
      + (cityId === lowestScienceCityId ? networkGovernanceBonus : 0))
    * scienceMultiplier
    * (1 + (inputs.empireTechPercents.science ?? 0) / 100),
  );
  const idleScienceBonus = city.productionQueue.length === 0 && city.idleProduction === 'science'
    ? (isCityProductionLocked(city) ? 0 : production)
    : 0;
  return { state: projectedState, science: science + idleScienceBonus, workedTiles: city.workedTiles, land };
}

function getProjectedCityScienceWithWorkedTiles(
  state: GameState,
  civId: string,
): {
  cityScience: Record<string, number>;
  workedTilesByCity: Record<string, readonly { readonly q: number; readonly r: number }[]>;
  landByCity: Record<string, CityLand>;
} {
  const civ = state.civilizations[civId];
  if (!civ) return { cityScience: {}, workedTilesByCity: {}, landByCity: {} };
  const inputs = civResearchProjectionInputs(state, civId);
  const networkGovernanceBonus = getLowestCityScienceBonus(civ.techState.completed);
  let lowestScienceCityId: string | undefined;

  if (networkGovernanceBonus > 0) {
    let lowestScience = Infinity;
    for (const cityId of [...civ.cities].sort()) {
      const city = state.cities[cityId];
      if (!city) continue;
      const science = calculateCityYields(
        city,
        state.map,
        inputs.civDefinitionBonusEffect,
        civ.techState.completed,
        {},
        state.turn,
      ).science;
      if (science < lowestScience) {
        lowestScience = science;
        lowestScienceCityId = cityId;
      }
    }
  }

  let projectedState = state;
  const cityScience: Record<string, number> = {};
  const workedTilesByCity: Record<string, readonly { readonly q: number; readonly r: number }[]> = {};
  const landByCity: Record<string, CityLand> = {};
  for (const cityId of civ.cities) {
    const result = projectOneCityScience(projectedState, civId, cityId, inputs, lowestScienceCityId, networkGovernanceBonus);
    projectedState = result.state;
    cityScience[cityId] = result.science;
    workedTilesByCity[cityId] = result.workedTiles;
    if (result.land) landByCity[cityId] = result.land;
  }

  return { cityScience, workedTilesByCity, landByCity };
}

function getProjectedCityScience(state: GameState, civId: string): Record<string, number> {
  return getProjectedCityScienceWithWorkedTiles(state, civId).cityScience;
}

export interface ResearchScoringBaseline {
  readonly cityScience: Readonly<Record<string, number>>;
  readonly workedTilesByCity: Readonly<Record<string, readonly { readonly q: number; readonly r: number }[]>>;
  readonly landByCity: Readonly<Record<string, CityLand>>;
  readonly networkGovernanceBonusActive: boolean;
  readonly hasActiveCitySourcedNetworkPlan: boolean;
  readonly inputs: CivResearchProjectionInputs;
}

/**
 * Sol review (#1069): does this civ have any active network-infrastructure plan sourced from a
 * CITY (as opposed to a unit)? `getNetworkCityYieldBonus` (called inside `projectOneCityScience`
 * for every city) checks `hasLiveCitySource`, which reads the SOURCE city's `.buildings` array --
 * a city that is NOT the one being scored. A live example: `research-mesh` is sourced from a city
 * with `network_operations_center`/`data_center` and boosts a DIFFERENT (linked) city's science
 * 5-8% once that source building exists (`network-plan-definitions.ts`); the AI itself creates
 * these plans (`ai-network-planning.ts`). So appending a building to city A can change city B's
 * cached science if A is B's plan source -- the 1-city patch below cannot see that. Conservative
 * on purpose: this doesn't check whether the SPECIFIC modified city is a source for a plan
 * targeting a DIFFERENT city (that would need per-candidate plan lookups, reintroducing cost this
 * fix exists to remove) -- any active city-sourced plan for the civ disables the fast path for
 * every candidate this round. Network plans are uncommon enough that this stays a rare fallback,
 * not a systematic one.
 */
function hasActiveCitySourcedNetworkPlan(state: GameState, civId: string): boolean {
  return Object.values(state.autonomyByCiv?.[civId]?.plans ?? {})
    .some(plan => plan.status === 'active' && plan.source?.kind === 'city');
}

/**
 * #1069 -- computed once per city-scoring pass (see `ai-production.ts`'s `generateWithResidual`)
 * and reused across every building candidate evaluated in that pass, instead of each candidate
 * re-deriving the whole civ's projected science from scratch. See design doc §5.
 */
export function computeResearchScoringBaseline(state: GameState, civId: string): ResearchScoringBaseline {
  const civ = state.civilizations[civId];
  const { cityScience, workedTilesByCity, landByCity } = getProjectedCityScienceWithWorkedTiles(state, civId);
  return {
    cityScience,
    workedTilesByCity,
    landByCity,
    networkGovernanceBonusActive: civ ? getLowestCityScienceBonus(civ.techState.completed) > 0 : false,
    hasActiveCitySourcedNetworkPlan: hasActiveCitySourcedNetworkPlan(state, civId),
    inputs: civResearchProjectionInputs(state, civId),
  };
}

function getEmpireBonusScience(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ) return 0;

  const wonderScience = getLegendaryWonderCivYieldBonus(state, civId).science ?? 0;
  const nationalProjectScience = getNationalProjectCivYieldBonus(state, civId).science ?? 0;
  const techScience = getEmpireFlatTechYields(civ.techState.completed).science;
  const civBonus = resolveCivDefinition(state, civ.civType)?.bonusEffect;
  const allianceScience = civBonus?.type === 'allied_kingdoms'
    ? civ.diplomacy.treaties.filter(treaty => treaty.type === 'alliance').length * civBonus.allianceYieldBonus
    : 0;

  return wonderScience + nationalProjectScience + techScience + allianceScience;
}

export function calculateCivResearchOutput(
  state: GameState,
  civId: string,
  options: CalculateCivResearchOutputOptions = {},
): ResearchOutputBreakdown {
  const cityScience = options.authoritativeCityScience ?? getProjectedCityScience(state, civId);
  const coordinated = calculateCoordinatedCityScience(
    Object.entries(cityScience).map(([cityId, science]) => ({ cityId, science })),
    options.policy ?? DIMINISHING_RESEARCH_POLICY,
  );
  const flatEmpireBonusScience = getEmpireBonusScience(state, civId);
  // China "Mandate of Heaven" / the custom Scholarly trait (#1692 A4): a percentage of the civilization's whole
  // research, reported inside the empire-bonus row so the breakdown still adds up.
  const civBonus = resolveCivDefinition(state, state.civilizations[civId]?.civType ?? '')?.bonusEffect;
  const researchSpeedScience = civBonus?.type === 'extra_tech_speed'
    // The epsilon keeps 20 x (1.2 - 1) from flooring to 3: 1.2 - 1 is not exactly 0.2 in binary.
    ? Math.floor(Math.max(0, coordinated.final + flatEmpireBonusScience) * (civBonus.speedMultiplier - 1) + 1e-9)
    : 0;
  const empireBonusScience = flatEmpireBonusScience + researchSpeedScience;
  const penaltyMultiplier = state.civilizations[civId]?.researchPenaltyTurns && state.civilizations[civId].researchPenaltyTurns! > 0
    ? state.civilizations[civId].researchPenaltyMultiplier ?? 0
    : 0;
  const scienceBeforePenalty = coordinated.final + empireBonusScience;
  const finalScience = Math.max(0, Math.floor(scienceBeforePenalty * (1 - penaltyMultiplier)));
  const rows: ResearchOutputDisplayRow[] = [
    { kind: 'city-gross', science: coordinated.gross },
    { kind: 'coordination', science: coordinated.final - coordinated.gross },
  ];
  if (empireBonusScience !== 0) rows.push({ kind: 'empire-bonus', science: empireBonusScience });
  if (finalScience !== scienceBeforePenalty) {
    rows.push({ kind: 'temporary-penalty', science: finalScience - scienceBeforePenalty });
  }
  rows.push({ kind: 'final', science: finalScience });

  return {
    civId,
    cityContributions: coordinated.contributions,
    grossCityScience: coordinated.gross,
    coordinatedCityScience: coordinated.final,
    empireBonusScience,
    penaltyMultiplier,
    finalScience,
    rows,
  };
}

/**
 * Returns the player/AI-visible final-science increase from constructing a
 * city building. This deliberately projects through the canonical output
 * path: a raw building yield is not necessarily spendable research once city
 * coordination, empire bonuses, and temporary penalties are applied.
 */
export function getMarginalCivResearchGain(
  state: GameState,
  civId: string,
  cityId: string,
  buildingId: string,
  baseline?: ResearchScoringBaseline,
): number {
  const civ = state.civilizations[civId];
  const city = state.cities[cityId];
  if (!civ || !city || city.owner !== civId || city.buildings.includes(buildingId)) return 0;

  const building = BUILDINGS[buildingId];
  const projectKey = `${civId}:${buildingId}`;
  const isUniqueNationalProject = Boolean(building?.nationalProject && building.uniquePerEmpire);

  // Exact fast path: when no active network-governance bonus or city-sourced network plan can
  // cross-couple other cities' raw science, avoid rescanning the whole empire.
  if (baseline && !baseline.networkGovernanceBonusActive && !baseline.hasActiveCitySourcedNetworkPlan) {
    const projectedState: GameState = {
      ...state,
      cities: {
        ...state.cities,
        [cityId]: { ...city, buildings: [...city.buildings, buildingId] },
      },
      ...(isUniqueNationalProject
        ? {
            builtNationalProjects: {
              ...(state.builtNationalProjects ?? {}),
              [projectKey]: { civId, cityId, eraBuilt: resolveCivilizationEra(civ.techState.completed) },
            },
          }
        : {}),
    };

    const civWideProdChanged = isUniqueNationalProject
      && getCivWideCityYieldBonus(projectedState, civId).production !== baseline.inputs.civWideBonus.production;
    const anyIdleScienceCity = civWideProdChanged && civ.cities.some(id => {
      const candidate = state.cities[id];
      return Boolean(candidate && candidate.productionQueue.length === 0 && candidate.idleProduction === 'science' && !isCityProductionLocked(candidate));
    });

    if (!anyIdleScienceCity) {
      const nonNationalYields = building && !building.nationalProject ? building.yields : undefined;
      const focusUsesCityFood = city.focus !== 'custom' && city.focus !== 'balanced' && city.focus !== 'food';
      const idleScienceActive = city.productionQueue.length === 0 && city.idleProduction === 'science' && !isCityProductionLocked(city);
      const affectsScience = (nonNationalYields?.science ?? 0) !== 0
        || canBuildingAffectCityTechYields(civ.techState.completed, buildingId, city.buildings.length, { science: true });
      const affectsProduction = idleScienceActive && (
        (nonNationalYields?.production ?? 0) !== 0
        || canBuildingAffectCityTechYields(civ.techState.completed, buildingId, city.buildings.length, { production: true })
      );
      const affectsCityFood = focusUsesCityFood && (
        (nonNationalYields?.food ?? 0) !== 0
        || (affectsScience && hasFoodFromScienceTech(civ.techState.completed))
        || canBuildingAffectCityTechYields(civ.techState.completed, buildingId, city.buildings.length, { food: true })
      );

      if (!affectsScience && !affectsProduction && !affectsCityFood) {
        if (!isUniqueNationalProject) return 0;
        const before = calculateCivResearchOutput(state, civId, { authoritativeCityScience: baseline.cityScience }).finalScience;
        return Math.max(
          0,
          calculateCivResearchOutput(projectedState, civId, { authoritativeCityScience: baseline.cityScience }).finalScience - before,
        );
      }

      const before = calculateCivResearchOutput(state, civId, { authoritativeCityScience: baseline.cityScience }).finalScience;
      const { science: afterCityOwnScience } = projectOneCityScience(
        projectedState,
        civId,
        cityId,
        baseline.inputs,
        undefined,
        0,
        affectsCityFood ? undefined : baseline.workedTilesByCity[cityId],
        baseline.landByCity[cityId],
      );
      const afterCityScience = {
        ...baseline.cityScience,
        [cityId]: afterCityOwnScience,
      };
      return Math.max(
        0,
        calculateCivResearchOutput(projectedState, civId, { authoritativeCityScience: afterCityScience }).finalScience - before,
      );
    }
  }

  const before = baseline
    ? calculateCivResearchOutput(state, civId, { authoritativeCityScience: baseline.cityScience }).finalScience
    : calculateCivResearchOutput(state, civId).finalScience;

  const projectedState: GameState = {
    ...state,
    cities: {
      ...state.cities,
      [cityId]: { ...city, buildings: [...city.buildings, buildingId] },
    },
    ...(isUniqueNationalProject
      ? {
          builtNationalProjects: {
            ...(state.builtNationalProjects ?? {}),
            [projectKey]: { civId, cityId, eraBuilt: resolveCivilizationEra(civ.techState.completed) },
          },
        }
      : {}),
  };

  return Math.max(0, calculateCivResearchOutput(projectedState, civId).finalScience - before);
}

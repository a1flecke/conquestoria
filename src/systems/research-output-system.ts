import type { City, CivBonusEffect, GameMap, GameState, ResourceYield } from '@/core/types';
import { getOwnedCities, resolveCivDefinition, withCity } from '@/domain/civs';
import { assignCityFocus, normalizeWorkedTilesForCity } from './city-work-system';
import { isCityProductionLocked, getUnrestYieldMultiplier } from './faction-unrest-model';
import { getLegendaryWonderCivYieldBonus } from './legendary-wonder-system';
import { getLegendaryWonderCityYieldBonus } from './legendary-wonder-system';
import { getNetworkCityYieldBonus, getNetworkPlanDefinition } from '@/domain/networks';
import { requireIndex } from '@/kernel/record-entry';
import {
  getCivWideCityYieldBonus, getNationalProjectCivYieldBonus, type CivWideCityYieldBonus,
} from './national-project-system';
import { getOccupiedCityYieldMultiplier } from './city-occupation-system';
import { getCrisisYieldMultiplier } from './crisis-system';
import { addCityStructureYields, calculateCityLandYields, calculateCityYields } from './resource-system';
import { BUILDINGS } from '@/domain/production';
import {
  calculateCoordinatedCityScience,
  type CoordinatedResearchCityContribution,
  DIMINISHING_RESEARCH_POLICY,
  type ResearchCoordinationPolicy,
  resolveCivilizationEra,
} from '@/domain/research';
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
 * two callers that know which city network governance helps. Returns the possibly-updated state (from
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

/** What `lowestScienceCity` compares: a city's science on the tiles it works now, before any bonus from outside it. */
function rawCityScience(
  state: GameState,
  city: City,
  completedTechs: readonly string[],
  inputs: CivResearchProjectionInputs,
): number {
  return calculateCityYields(city, state.map, inputs.civDefinitionBonusEffect, completedTechs, {}, state.turn).science;
}

/** The city network governance helps: the least science, then the first id. */
function lowestScienceCity(rawScience: Readonly<Record<string, number>>): string | undefined {
  let lowest: string | undefined;
  for (const cityId of Object.keys(rawScience).sort()) {
    if (lowest === undefined || requireIndex(rawScience, cityId) < requireIndex(rawScience, lowest)) lowest = cityId;
  }
  return lowest;
}

function getProjectedCityScienceWithWorkedTiles(
  state: GameState,
  civId: string,
): {
  cityScience: Record<string, number>;
  workedTilesByCity: Record<string, readonly { readonly q: number; readonly r: number }[]>;
  landByCity: Record<string, CityLand>;
  rawScience: Record<string, number>;
} {
  const civ = state.civilizations[civId];
  if (!civ) return { cityScience: {}, workedTilesByCity: {}, landByCity: {}, rawScience: {} };
  const inputs = civResearchProjectionInputs(state, civId);
  const networkGovernanceBonus = getLowestCityScienceBonus(civ.techState.completed);
  const rawScience: Record<string, number> = {};
  if (networkGovernanceBonus > 0) {
    for (const cityId of civ.cities) {
      const city = state.cities[cityId];
      if (city) rawScience[cityId] = rawCityScience(state, city, civ.techState.completed, inputs);
    }
  }
  const lowestScienceCityId = lowestScienceCity(rawScience);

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

  return { cityScience, workedTilesByCity, landByCity, rawScience };
}

function getProjectedCityScience(state: GameState, civId: string): Record<string, number> {
  return getProjectedCityScienceWithWorkedTiles(state, civId).cityScience;
}

export interface ResearchScoringBaseline {
  readonly cityScience: Readonly<Record<string, number>>;
  readonly workedTilesByCity: Readonly<Record<string, readonly { readonly q: number; readonly r: number }[]>>;
  readonly landByCity: Readonly<Record<string, CityLand>>;
  /** Each city's raw science while network governance helps the lowest one; empty without it. */
  readonly rawScience: Readonly<Record<string, number>>;
  readonly networkGovernanceBonusActive: boolean;
  readonly inputs: CivResearchProjectionInputs;
}

/**
 * Sol review (#1069): would `buildingId` in `cityId` start one of this civ's network plans? `getNetworkCityYieldBonus`
 * (called for every city) reads the SOURCE city's buildings, so a plan's first source building changes the science of
 * the plan's other cities, which a one-city forecast cannot see. A plan that already runs, or that another building
 * would start, stays as the baseline has it (#2310).
 */
function startsNetworkPlan(state: GameState, civId: string, cityId: string, buildingId: string): boolean {
  return Object.values(state.autonomyByCiv?.[civId]?.plans ?? {}).some(plan =>
    plan.status === 'active' && plan.source?.kind === 'city' && plan.source.cityId === cityId
    && Boolean(getNetworkPlanDefinition(plan.definitionId).sourceBuildings?.includes(buildingId)));
}

/**
 * #1069 -- computed once per city-scoring pass (see `ai-production.ts`'s `generateWithResidual`)
 * and reused across every building candidate evaluated in that pass, instead of each candidate
 * re-deriving the whole civ's projected science from scratch. See design doc §5.
 */
export function computeResearchScoringBaseline(state: GameState, civId: string): ResearchScoringBaseline {
  const civ = state.civilizations[civId];
  const { cityScience, workedTilesByCity, landByCity, rawScience } = getProjectedCityScienceWithWorkedTiles(state, civId);
  return {
    cityScience,
    workedTilesByCity,
    landByCity,
    rawScience,
    networkGovernanceBonusActive: civ ? getLowestCityScienceBonus(civ.techState.completed) > 0 : false,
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

  // Exact fast path: unless the building starts a network plan, only this city's science changes, and that of the
  // cities between which the network-governance bonus moves; the rest of the empire is not rescanned.
  if (baseline && !startsNetworkPlan(state, civId, cityId, buildingId)) {
    const projectedState: GameState = {
      ...withCity(state, { ...city, buildings: [...city.buildings, buildingId] }),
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
      const governanceBonus = baseline.networkGovernanceBonusActive ? getLowestCityScienceBonus(civ.techState.completed) : 0;
      const lowestBefore = lowestScienceCity(baseline.rawScience);
      const lowestAfter = lowestBefore === undefined ? undefined : lowestScienceCity({
        ...baseline.rawScience,
        [cityId]: rawCityScience(state, requireIndex(projectedState.cities, cityId), civ.techState.completed, baseline.inputs),
      });
      const afterCityScience: Record<string, number> = { ...baseline.cityScience };
      const changed = new Set([cityId, ...(lowestAfter === lowestBefore ? [] : [lowestBefore, lowestAfter])]);
      for (const id of changed) {
        if (id === undefined) continue;
        afterCityScience[id] = projectOneCityScience(
          projectedState,
          civId,
          id,
          baseline.inputs,
          lowestAfter,
          governanceBonus,
          id === cityId && affectsCityFood ? undefined : baseline.workedTilesByCity[id],
          baseline.landByCity[id],
        ).science;
      }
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
    ...withCity(state, { ...city, buildings: [...city.buildings, buildingId] }),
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

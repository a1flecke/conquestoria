import type { ResearchScoringBaseline } from '@/systems/research-output-system';
import { draftOf } from '@/kernel/immutability';
import type { City } from '@/domain/cities';
import type { GameState, TrainableUnitEntry } from './ai-perception';
import { BUILDINGS, TRAINABLE_UNITS } from '@/domain/production';
import { getAllWorldRaceKinds, getWorldRaceDefinition } from '@/systems/world-race-definitions';
import { hasCompletedWorldRaceComponent } from '@/systems/world-race-system';
import {
  calculateCityBuildingMaintenance, calculateCivUnitMaintenance, calculateMaintenance, getEconomyStatusForCiv,
} from '@/systems/economy-system';
import { getCivHappinessFromResources } from '@/domain/resources';
import { computeUnrestPressure } from '@/systems/faction-pressure';
import { UNREST_RELIEF_SOURCES } from '@/systems/faction-relief';
import { createUnrestEvaluationContext, UNREST_TRIGGER_PRESSURE } from '@/systems/faction-unrest-model';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { createUnit } from '@/systems/unit-lifecycle';
import { getAirBaseRoster } from '@/systems/air-operations-system';
import { resolveCivilizationEra } from '@/domain/research';
import { getVisibility, isUnitConcealedFrom } from '@/domain/visibility';
import { mapDistance } from '@/kernel/hex-utils';
import { isAIHostileOwner } from './ai-hostility';
import { buildMajorCivPerceivedUnits } from './ai-perception';
import { getChallengeProfileForCiv, getOwnedCities, withCity, withMajorCiv, withUnit } from '@/domain/civs';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import type { VictoryDirective } from './ai-victory-director';

export function projectedUnitMaintenanceImpact(
  state: GameState,
  civId: string,
  cityId: string,
  type: (typeof TRAINABLE_UNITS)[number]['type'],
): number {
  const city = state.cities[cityId];
  const civ = state.civilizations[civId];
  if (!city || !civ) return 0;
  const before = calculateCivUnitMaintenance(state, civId).upkeep;
  const counters = draftOf(state.idCounters);
  const unit = createUnit(type, civId, city.position, counters);
  unit.id = `forecast:${cityId}:${type}`;
  const projected: GameState = withMajorCiv(withUnit(state, unit), civId, current => ({
    ...current,
    units: [...current.units, unit.id],
  }));
  return Math.max(0, calculateCivUnitMaintenance(projected, civId).upkeep - before);
}

export function projectedBuildingMaintenanceImpact(
  state: GameState,
  civId: string,
  cityId: string,
  buildingId: string,
): number {
  const city = state.cities[cityId];
  if (!city || !state.civilizations[civId]?.cities.includes(cityId)) return 0;
  // Only this city's building upkeep can change: unit upkeep reads no building, and other cities price their own.
  const before = calculateCityBuildingMaintenance(state, city).upkeep;
  const after = calculateCityBuildingMaintenance(state, { ...city, buildings: [...city.buildings, buildingId] }).upkeep;
  return Math.max(0, after - before);
}

// A milestone national project (#591 MR4) has no civYieldBonus by contract -- its
// effect is a one-time state mutation (e.g. founding a religion), not an ongoing
// yield. Scoring it via yields alone would value it at 0, deeply undercutting its
// production cost in the candidate score formula below and making the AI functionally
// never build it. Flat value roughly matching a mid-tier same-era normal NP (e.g.
// era 3's iron_legion at 2.5, philosophers_circle at 3.75) -- generic to the
// `milestone` flag, not sacred_council-specific, so any future milestone NP scores
// reasonably without a new branch here.
const MILESTONE_NP_ECONOMY_VALUE = 4;

export function economyValue(
  buildingId: string,
  researchValueScore?: number,
  challenge?: 'explorer' | 'standard' | 'veteran',
): number {
  const building = BUILDINGS[buildingId];
  if (building?.nationalProject?.milestone) return MILESTONE_NP_ECONOMY_VALUE;
  const yields = building?.nationalProject
    ? building.civYieldBonus ?? building.yields
    : building?.yields;
  const foodWeight = challenge === 'veteran' ? 1.9 : challenge === 'standard' ? 1.5 : 1;
  const scienceWeight = challenge === 'veteran' ? 1.85 : challenge === 'standard' ? 1.5 : 1.25;
  const yieldScore = yields
    ? (yields.food ?? 0) * foodWeight
      + (yields.production ?? 0) * 1.25
      + (yields.gold ?? 0) * 1.5
      + (researchValueScore ?? (yields.science ?? 0) * scienceWeight)
    : 0;
  // Happiness (#552): weighted flat, same scalar as +1 gold — there is no
  // per-city "need" signal already threaded through this scoring function to
  // condition on (e.g. current unrest pressure), so a flat weight is the
  // simplest change that makes the AI value the same buildings players do,
  // without inventing a new signal path. Revisit if a future MR adds one.
  const happinessScore = (building?.happiness ?? 0) * 1.5;
  return yieldScore + happinessScore;
}

const STRATEGIC_ARSENAL_VALUE_PER_WAR = 35;
const STRATEGIC_ARSENAL_VALUE_MAX_WARS = 3;

/**
 * #545: bounded, capability-driven value signal for any arsenalCapacityGated item
 * (only `warhead` today) -- without this, such an item nets a reliably negative
 * score under generic economyValue scoring (zero yields), and the AI would never
 * build one. Threat-conditioned (scales with current war count, capped) rather than
 * a flat bonus, matching this file's existing airDefenseThreatScore precedent and
 * the general principle (seen across other 4X AI design) that WMD-class production
 * eagerness should be driven by real strategic context, not a flat economic value.
 * Generic via Building.arsenalCapacityGated -- not an id branch; a future similar
 * item is covered automatically. Buildings only (units never carry
 * arsenalCapacityGated), so the two unit-candidate call sites always pass 0.
 */
export function strategicArsenalValueScore(state: GameState, civId: string, buildingId: string): number {
  const building = BUILDINGS[buildingId];
  if (!building?.arsenalCapacityGated) return 0;
  const civ = state.civilizations[civId];
  // Nuclear-arsenal value scales with MAJOR-civ wars only — a city-state coalition
  // war should not pull the AI toward silos (#1041).
  const warCount = Math.min(majorCivWarOpponentIds(civ?.diplomacy.atWarWith).length, STRATEGIC_ARSENAL_VALUE_MAX_WARS);
  return warCount * STRATEGIC_ARSENAL_VALUE_PER_WAR;
}

export interface ReserveCheckContext {
  readonly status: ReturnType<typeof getEconomyStatusForCiv>;
  readonly maintenance: ReturnType<typeof calculateMaintenance>;
}

function createReserveCheckContext(state: GameState, civId: string): ReserveCheckContext {
  return {
    status: getEconomyStatusForCiv(state, civId),
    maintenance: calculateMaintenance(state, civId),
  };
}

export function reserveAllows(
  state: GameState,
  civId: string,
  maintenanceImpact: number,
  emergency: boolean,
  economyScore: number,
  precomputed?: ReserveCheckContext,
): boolean {
  const civ = state.civilizations[civId];
  if (!civ) return false;
  const status = precomputed ? precomputed.status : getEconomyStatusForCiv(state, civId);
  const maintenance = precomputed ? precomputed.maintenance : calculateMaintenance(state, civId);
  const projectedMaintenance = maintenance.buildingUpkeep
    + maintenance.unitUpkeep
    + maintenanceImpact;
  const reserveRounds = status.strainLevel === 'none' ? 1 : 2;
  const hasReserve = civ.gold >= projectedMaintenance * reserveRounds;

  if (status.strainLevel === 'critical') {
    return emergency || (economyScore > 0 && maintenanceImpact === 0);
  }
  if (status.strainLevel === 'high') {
    return hasReserve && (emergency || economyScore > 0);
  }
  return hasReserve;
}

export function defensiveEspionageScore(
  state: GameState,
  civId: string,
  cityId: string,
  buildingId: string,
): number {
  const value = BUILDINGS[buildingId]?.defensiveEspionageAiValue ?? 0;
  if (value <= 0) return 0;
  const threats = Object.values(state.espionage?.[civId]?.detectedThreats ?? {});
  return threats.some(threat =>
    threat.cityId === cityId && threat.expiresOnTurn >= state.turn,
  ) ? value : 0;
}

// #919 MR2: 2 unrest pressure ≈ 1 happiness in faction-system's maths; the happiness
// AI scalar is 1.5, so 1.5 / 2 = 0.75 per point of simulated pressure drop.
const UNREST_RELIEF_AI_WEIGHT = 0.75;
// Scale the relief score up when the city is already meaningfully pressured — a
// Courthouse in a calm tall empire genuinely is near-worthless. Conditioning on real
// pressure here is defensible (unlike the deliberately-flat happiness term).
const UNREST_RELIEF_AI_URGENCY_MULT = 2;

// Pure: a copy of `state` with `buildingId` appended to that city's buildings.
function withBuilding(state: GameState, cityId: string, buildingId: string): GameState {
  const city = state.cities[cityId];
  if (!city) return state;
  const building = BUILDINGS[buildingId];
  const builtNationalProjects = building?.nationalProject && building.uniquePerEmpire
    ? {
        ...(state.builtNationalProjects ?? {}),
        [`${city.owner}:${buildingId}`]: {
          civId: city.owner,
          cityId,
          eraBuilt: resolveCivilizationEra(state.civilizations[city.owner]?.techState.completed ?? []),
        },
      }
    : state.builtNationalProjects;
  return {
    ...withCity(state, { ...city, buildings: [...city.buildings, buildingId] }),
    builtNationalProjects,
  };
}

export interface UnrestReliefBaseline {
  readonly ownerHappiness: number;
  readonly cityIds: readonly string[];
  readonly beforeByCity: ReadonlyMap<string, number>;
  readonly beforeTotal: number;
  readonly urgent: boolean;
  readonly evalContext: ReturnType<typeof createUnrestEvaluationContext>;
}

function createUnrestReliefBaseline(
  state: GameState,
  civId: string,
  precomputedEconomyStatus?: ReturnType<typeof getEconomyStatusForCiv>,
): UnrestReliefBaseline {
  const ownerHappiness = getCivHappinessFromResources(state, civId);
  const cityIds = state.civilizations[civId]?.cities
    .filter(candidateId => state.cities[candidateId]?.owner === civId) ?? [];
  const evalContext = createUnrestEvaluationContext();
  if (precomputedEconomyStatus) {
    evalContext.economyStatusByCivId?.set(civId, precomputedEconomyStatus);
  }
  const beforeByCity = new Map<string, number>();
  let beforeTotal = 0;
  let urgent = false;
  for (const candidateId of cityIds) {
    const pressure = computeUnrestPressure(candidateId, state, ownerHappiness, evalContext);
    beforeByCity.set(candidateId, pressure);
    beforeTotal += pressure;
    if (pressure >= 0.6 * UNREST_TRIGGER_PRESSURE) urgent = true;
  }
  return { ownerHappiness, cityIds, beforeByCity, beforeTotal, urgent, evalContext };
}

// #919 MR2: generic — scores any building registered in UNREST_RELIEF_SOURCES by the
// empire-wide unrest-pressure drop it would produce. A local building such as a
// Courthouse naturally only changes its host city; a future regional source can
// improve several cities without needing an AI id branch.
export function unrestReliefScore(
  state: GameState,
  civId: string,
  cityId: string,
  buildingId: string,
  precomputed?: UnrestReliefBaseline | (() => UnrestReliefBaseline),
): number {
  if (!UNREST_RELIEF_SOURCES.some(source => source.buildingId === buildingId)) return 0;
  const baseline = typeof precomputed === 'function'
    ? precomputed()
    : (precomputed ?? createUnrestReliefBaseline(state, civId));
  if (baseline.beforeTotal <= 0) return 0; // nothing to relieve — skip the simulated pass
  const simulatedState = withBuilding(state, cityId, buildingId);
  // Adding a building never alters roads or the cached economyStatusByCiv snapshot.
  const afterContext = baseline.evalContext;
  let after: number;
  if (!BUILDINGS[buildingId]?.nationalProject) {
    const beforeCity = baseline.beforeByCity.get(cityId) ?? 0;
    const afterCity = computeUnrestPressure(cityId, simulatedState, baseline.ownerHappiness, afterContext);
    after = baseline.beforeTotal - beforeCity + afterCity;
  } else {
    after = 0;
    for (const candidateId of baseline.cityIds) {
      after += computeUnrestPressure(candidateId, simulatedState, baseline.ownerHappiness, afterContext);
    }
  }
  const drop = Math.max(0, baseline.beforeTotal - after);
  if (drop === 0) return 0;
  return drop * UNREST_RELIEF_AI_WEIGHT * (baseline.urgent ? UNREST_RELIEF_AI_URGENCY_MULT : 1);
}

// #992: data-table-driven, like unrestReliefScore above — a new race adds a row to
// WORLD_RACE_DEFINITIONS, never a building-id branch here. Scores the component and
// launch buildings only while this civ can still plausibly win: a race someone else has
// already won gets zero (the building would be dequeued/refunded anyway once queued —
// see world-race-system.ts — so bidding it up here would only waste a turn of production
// choice). The launch building additionally scores 0 until its own component prerequisite
// is built, matching `requiresBuildings`' real legality gate rather than guessing early.
const WORLD_RACE_COMPONENT_AI_WEIGHT = 8;
const WORLD_RACE_LAUNCH_AI_WEIGHT = 14;

export function worldRaceScore(state: GameState, civId: string, buildingId: string): number {
  for (const kind of getAllWorldRaceKinds()) {
    const definition = getWorldRaceDefinition(kind);
    const race = state.worldRaces?.[kind];
    if (race?.winnerCivId && race.winnerCivId !== civId) continue;
    if (buildingId === definition.componentBuildingId) return WORLD_RACE_COMPONENT_AI_WEIGHT;
    if (buildingId === definition.launchBuildingId) {
      return hasCompletedWorldRaceComponent(state, civId, kind) ? WORLD_RACE_LAUNCH_AI_WEIGHT : 0;
    }
  }
  return 0;
}

export function getVisibleAirDefenseThreatenedCityIds(
  state: GameState,
  civId: string,
): ReadonlySet<string> {
  const civ = state.civilizations[civId];
  if (!civ) return new Set();
  const cities = getOwnedCities(state, civId);
  const threatenedCityIds = new Set<string>();

  for (const unit of Object.values(state.units)) {
    const definition = UNIT_DEFINITIONS[unit.type];
    const range = definition.airOperation?.operationalRange;
    const isVisibleHostileStrikeAircraft = unit.owner !== civId
      && Number.isFinite(unit.health)
      && unit.health > 0
      && isAIHostileOwner(state, civId, unit.owner)
      && definition.domain === 'air'
      && definition.airOperation?.missions.includes('strike')
      && range !== undefined
      && getVisibility(civ.visibility, unit.position) === 'visible'
      && !isUnitConcealedFrom(state, unit, civId);
    if (!isVisibleHostileStrikeAircraft) continue;
    for (const city of cities) {
      const distance = mapDistance(state.map, unit.position, city.position);
      if (distance <= range) threatenedCityIds.add(city.id);
    }
  }

  return threatenedCityIds;
}

export function airDefenseThreatScore(
  threatenedCityIds: ReadonlySet<string>,
  cityId: string,
  buildingId: string,
): number {
  const capability = BUILDINGS[buildingId]?.airDefenseProvider;
  return capability && threatenedCityIds.has(cityId)
    ? Math.min(120, capability.defenseModifier * 10)
    : 0;
}

/**
 * #542: does this civ have a still-remembered (not 'rumored') hostile submarine
 * sighting? Sourced from the perception layer's units (buildMajorCivPerceivedUnits), whose own decay math already
 * excludes fully-stale memories -- no new confidence threshold is invented here.
 */
function hasRememberedHostileSubmarineSighting(
  state: GameState,
  civId: string,
  perceivedUnits = buildMajorCivPerceivedUnits(state, civId),
): boolean {
  return perceivedUnits.some(unit =>
    (unit.type === 'submarine' || unit.type === 'missile_submarine')
    && unit.confidence !== 'rumored');
}

export function submarineThreatScore(
  hasThreat: boolean,
  civId: string,
  state: GameState,
  itemId: string,
): number {
  if (!hasThreat || itemId !== 'destroyer') return 0;
  return 40 * getChallengeProfileForCiv(state, civId).submarineEscortWeight;
}

/**
 * #582: nudges carrier-air-wing composition toward diversity and toward
 * Patrol specifically when a real (perceived, not omniscient) submarine
 * threat exists. Reuses hasRememberedHostileSubmarineSighting unchanged --
 * no new confidence threshold, no raw GameState submarine read.
 *
 * Only considers carriers with at least one open deck slot (a full carrier
 * isn't a real destination for a new aircraft yet); "how stacked would this
 * role be" uses the LEAST-stacked such carrier (the best-case destination
 * for a new unit of this type), not a sum across every carrier the civ
 * owns -- an unrelated carrier's composition shouldn't discourage building
 * a role this specific decision has nothing to do with. The submarine-
 * threat bonus applies once (not once per open carrier) -- it answers "is
 * there a real reason to want a patrol aircraft at all," not "how many
 * carriers could it go to." Scaled by the same submarineEscortWeight
 * challenge-profile term submarineThreatScore already uses, so Patrol
 * urgency scales with difficulty the same way Destroyer urgency does --
 * without this, an Explorer-tier AI would react to a sighting exactly as
 * strongly as a Veteran-tier one, unlike every other submarine-threat
 * response in this file.
 */
export function carrierCompositionScore(
  state: GameState,
  civId: string,
  unit: TrainableUnitEntry,
): number {
  const definition = UNIT_DEFINITIONS[unit.type];
  if (!definition.airOperation?.carrierEligible) return 0;
  const openCarriers = Object.values(state.units)
    .filter(candidate => candidate.owner === civId
      && Number.isFinite(candidate.health)
      && candidate.health > 0
      && UNIT_DEFINITIONS[candidate.type].carrierDeckCapacity !== undefined)
    .map(carrier => ({
      roster: getAirBaseRoster(state, { kind: 'carrier', unitId: carrier.id }),
      capacity: UNIT_DEFINITIONS[carrier.type].carrierDeckCapacity ?? 0,
    }))
    .filter(({ roster, capacity }) => roster.length < capacity);
  if (openCarriers.length === 0) return 0;

  const leastStackedSameRoleCount = Math.min(...openCarriers.map(({ roster }) =>
    roster.filter(aboard => aboard.type === unit.type).length));
  // discourage stacking one role on one deck; the `> 0` guard avoids
  // producing -0 (Math.min/negation of 0 -> -0) when nothing is stacked.
  let score = leastStackedSameRoleCount > 0 ? -leastStackedSameRoleCount * 15 : 0;

  if (definition.airOperation.missions.includes('patrol') && hasRememberedHostileSubmarineSighting(state, civId)) {
    score += 40 * getChallengeProfileForCiv(state, civId).submarineEscortWeight;
  }
  return score;
}

const FOUNDATIONAL_SCIENCE_CAPITAL_BONUS = 420;
const FOUNDATIONAL_SCIENCE_THREAT_RADIUS = 4;
const FOUNDATIONAL_SCIENCE_MIN_TECH_TURNS = 60;

function isPermanentScienceBuilding(buildingId: string): boolean {
  const building = BUILDINGS[buildingId];
  return Boolean(
    building
    && building.category === 'science'
    && !building.nationalProject
    && !building.consumedOnCompletion,
  );
}

/** Which foundations a city still lacks: a school, and something that earns gold (#2309). */
export function missingFoundations(city: City): { readonly science: boolean; readonly gold: boolean } {
  return {
    science: !city.buildings.some(isPermanentScienceBuilding),
    gold: !city.buildings.some(id => (BUILDINGS[id]?.yields.gold ?? 0) > 0),
  };
}

/** Nobody threatens the city, as far as its owner knows, so it can afford to build for later. */
function isCitySafeToGrow(
  state: GameState,
  civId: string,
  cityId: string,
  hasEmergencyDemand: boolean,
  airDefenseThreatenedCityIds: ReadonlySet<string>,
  perceivedUnits: ReturnType<typeof buildMajorCivPerceivedUnits>,
): boolean {
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) return false;
  if (hasEmergencyDemand || airDefenseThreatenedCityIds.has(cityId)) return false;
  if (state.opponentAI?.majorCivs[civId]?.defensePlansByCityId[cityId]) return false;
  return !perceivedUnits.some(unit =>
    unit.confidence !== 'rumored'
    && unit.type !== null
    && unit.position !== null
    && isAIHostileOwner(state, civId, unit.owner)
    && UNIT_DEFINITIONS[unit.type].strength > 0
    && mapDistance(state.map, unit.position, city.position) <= FOUNDATIONAL_SCIENCE_THREAT_RADIUS);
}

/**
 * #2271: an unthreatened capital with no permanent science building can otherwise spend 60+ turns
 * filling routine unit demands (score ~192-240 for missing=1, ~380-400 for missing=2) while
 * skipping a cheap, fundable Library (score ~15-30) — leaving the next technology 40-100+ turns
 * away. Grant a bounded bootstrap bonus to the capital's first permanent science building when
 * the civ's projected time to its next tech reaches `FOUNDATIONAL_SCIENCE_MIN_TECH_TURNS`, without
 * overriding emergency defense, active local threats, or early/mid-game personality divergence.
 */
function computeCityFoundationalScienceBonus(
  state: GameState,
  civId: string,
  cityId: string,
  cityIsSafe: boolean,
  cityScience: Readonly<Record<string, number>>,
  availableTechs: ReadonlyArray<{ readonly id: string; readonly cost: number }>,
): number {
  const civ = state.civilizations[civId];
  const [capitalId] = civ?.cities ?? [];
  if (!civ || civ.isEliminated || capitalId !== cityId || !cityIsSafe) return 0;
  const city = state.cities[cityId];
  if (!city) return 0;
  if (city.buildings.some(isPermanentScienceBuilding)) return 0;
  const finiteTechs = availableTechs.filter(tech => Number.isFinite(tech.cost));
  if (finiteTechs.length === 0) return 0;
  const currentTech = civ.techState.currentResearch
    ? finiteTechs.find(tech => tech.id === civ.techState.currentResearch)
    : undefined;
  const targetTechCost = currentTech?.cost ?? Math.min(...finiteTechs.map(tech => tech.cost));
  const totalCityScience = Object.values(cityScience).reduce((sum, science) => sum + (Number.isFinite(science) ? science : 0), 0);
  if (targetTechCost / Math.max(1, totalCityScience) < FOUNDATIONAL_SCIENCE_MIN_TECH_TURNS) return 0;
  return FOUNDATIONAL_SCIENCE_CAPITAL_BONUS;
}

export function createCityProductionSignals(
  state: GameState,
  civId: string,
  cityId: string,
  hasEmergencyDemand: boolean,
  airDefenseThreatenedCityIds: ReadonlySet<string>,
  cityScience: Readonly<Record<string, number>>,
  availableTechs: ReadonlyArray<{ readonly id: string; readonly cost: number }>,
): { hasSubmarineThreat: boolean; foundationalScienceBonus: number; cityIsSafe: boolean } {
  const perceivedUnits = buildMajorCivPerceivedUnits(state, civId);
  const cityIsSafe = isCitySafeToGrow(
    state, civId, cityId, hasEmergencyDemand, airDefenseThreatenedCityIds, perceivedUnits,
  );
  return {
    cityIsSafe,
    hasSubmarineThreat: hasRememberedHostileSubmarineSighting(state, civId, perceivedUnits),
    foundationalScienceBonus: computeCityFoundationalScienceBonus(
      state, civId, cityId, cityIsSafe, cityScience, availableTechs,
    ),
  };
}

export function foundationalScienceBuildingScore(
  cityBonus: number,
  buildingId: string,
  researchValueScore: number,
  fundableNow: boolean,
): number {
  if (cityBonus <= 0 || !fundableNow || researchValueScore <= 0) return 0;
  return isPermanentScienceBuilding(buildingId) ? cityBonus : 0;
}

/**
 * #1934: one civ's research baseline depends only on the state, so every city scored against the same state object
 * can share it. Scoped to one queue pass for one civ, whose states are never written in place (each enqueue returns
 * a new state), so identity is an exact key.
 */
export interface ProductionPassMemo {
  state?: GameState;
  baseline?: ResearchScoringBaseline;
  reserveContext?: ReserveCheckContext;
  unrestBaseline?: UnrestReliefBaseline;
  /** Which victory the civ steers for (#2309): the same for every city, and no order placed in the pass changes it. */
  directive?: VictoryDirective;
}

export function resetMemoIfStateChanged(state: GameState, memo: ProductionPassMemo): void {
  if (memo.state !== state) {
    memo.state = state;
    memo.baseline = undefined;
    memo.reserveContext = undefined;
    memo.unrestBaseline = undefined;
  }
}

/**
 * Queueing work or setting an idle mode changes no upkeep and no stored economy status, so within a queue pass the
 * reserve check made for `from` still answers for `to` (#2303). The other baselines are worked out again.
 */
export function carryReserveContext(from: GameState, to: GameState, memo: ProductionPassMemo): void {
  if (memo.state !== from) return;
  memo.state = to;
  memo.baseline = undefined;
  memo.unrestBaseline = undefined;
}

export function reserveContextFor(state: GameState, civId: string, memo?: ProductionPassMemo): ReserveCheckContext {
  if (!memo) return createReserveCheckContext(state, civId);
  resetMemoIfStateChanged(state, memo);
  return (memo.reserveContext ??= createReserveCheckContext(state, civId));
}

export function unrestBaselineFor(state: GameState, civId: string, memo?: ProductionPassMemo): UnrestReliefBaseline {
  if (!memo) return createUnrestReliefBaseline(state, civId);
  resetMemoIfStateChanged(state, memo);
  return (memo.unrestBaseline ??= createUnrestReliefBaseline(state, civId, reserveContextFor(state, civId, memo).status));
}

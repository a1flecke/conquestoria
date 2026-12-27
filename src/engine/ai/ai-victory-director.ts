import { getOwnedCities } from '@/systems/city-ownership';
import type { GameState, PersonalityTraits, Tech } from '@/core/types';
import type { LegacyPathId } from '@/core/types/legacy-victory';
import { clamp } from '@/kernel/compare';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { BUILDINGS } from '@/systems/city-building-catalog';
import { estimateCityBuildOutput } from '@/systems/city-work-system';
import { getCivDefinition } from '@/systems/civ-definitions';
import { buildDiplomaticStrengthEstimates, buildViewerMilitaryIntel } from '@/systems/diplomatic-strength';
import { getEconomyStatusForCiv } from '@/systems/economy-system';
import { readLegendaryWonderDefinitions } from '@/systems/legendary-wonder-definitions';
import { getShownEconomicTreasuryTargetForViewer, projectLegacyVictoryHubForViewer } from '@/systems/legacy-victory-presentation';
import { calculateCivResearchOutput } from '@/systems/research-output-system';
import { TECH_TREE, resolveCivilizationEra } from '@/systems/tech-definitions';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getWorldRaceDefinition } from '@/systems/world-race-definitions';
import { getPersonalityLegacyAffinities } from './ai-legacy-pursuit';

/**
 * Which victory a civilization is nearest to, and what that asks of its research, its queues and its gold (#2309).
 *
 * Each path gets the turns it would still take at today's pace, from what this civilization knows: its own output, the
 * Goals Hub any player reads, and the rivals and cities it has seen. The estimates are compared with one another, not
 * promised to anybody, so a steady error in all of them does no harm. Nothing is stored; the answer follows the board.
 */
export type VictoryPath = 'domination' | 'science' | LegacyPathId;

export interface VictoryDirective {
  /** Turns to each victory at today's pace; null where nothing known leads there. */
  readonly etas: Readonly<Record<VictoryPath, number | null>>;
  /** The path it steers for, or null while every path is out of sight. */
  readonly path: VictoryPath | null;
  /** What a share of science or gold gained is worth beside the ordinary: above 1 for what the path runs on. */
  readonly scienceWeight: number;
  readonly goldWeight: number;
}

/** No estimate is longer than a whole campaign. */
const ETA_CAP = 999;
/** An ordinary army needs about this many turns for one enemy city: the march, the siege, and the rest after it. */
const TURNS_PER_CITY_TAKEN = 12;
/** An enemy whose cities nobody has seen has at least this many. */
const UNSEEN_RIVAL_CITIES = 2;
const PATH_WEIGHT = 1.35;

const techById = new Map(TECH_TREE.map(tech => [tech.id, tech]));

function withPrerequisites(techId: string): ReadonlySet<string> {
  const needed = new Set<string>();
  const open = [techId];
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    if (needed.has(id)) continue;
    needed.add(id);
    open.push(...(techById.get(id)?.prerequisites ?? []));
  }
  return needed;
}

const colonyRace = getWorldRaceDefinition('interstellar-colony');
const scienceVictoryTechs = withPrerequisites(colonyRace.unlockTechId);
const wonderTechs = new Set(readLegendaryWonderDefinitions().flatMap(wonder => wonder.requiredTechs));

/** Whether a technology is a step on the path itself, beyond what it is worth to any civilization. */
export function techServesVictoryPath(tech: Tech, path: VictoryPath | null): boolean {
  if (path === 'science') return scienceVictoryTechs.has(tech.id);
  if (path === 'economic') return (tech.unlocksBuildings ?? []).some(id => (BUILDINGS[id]?.yields.gold ?? 0) > 0);
  if (path === 'cultural') return wonderTechs.has(tech.id);
  if (path === 'domination') return (tech.unlocksUnits ?? []).some(type => UNIT_DEFINITIONS[type].strength > 0);
  return false;
}

const eta = (turns: number): number => clamp(Math.ceil(turns), 0, ETA_CAP);

function scienceEta(state: GameState, civId: string): number | null {
  const civ = state.civilizations[civId];
  const winner = state.worldRaces?.[colonyRace.kind]?.winnerCivId;
  if (!civ || (winner && winner !== civId)) return null;
  const completed = new Set(civ.techState.completed);
  const research = [...scienceVictoryTechs]
    .filter(id => !completed.has(id))
    .reduce((sum, id) => sum + (techById.get(id)?.cost ?? 0), 0);
  const building = [colonyRace.componentBuildingId, colonyRace.launchBuildingId]
    .filter(id => !civ.cities.some(cityId => state.cities[cityId]?.buildings.includes(id)))
    .reduce((sum, id) => sum + (BUILDINGS[id]?.productionCost ?? 0), 0);
  // The project goes up in the largest city, near enough; one estimate, however many cities there are.
  const [largest] = [...getOwnedCities(state, civId)].sort((left, right) => right.population - left.population || (left.id < right.id ? -1 : 1));
  const bestCity = Math.max(1, largest ? estimateCityBuildOutput(state, largest.id) : 0);
  return eta(research / Math.max(1, calculateCivResearchOutput(state, civId).finalScience) + building / bestCity);
}

function dominationEta(state: GameState, civId: string): number | null {
  const intel = buildViewerMilitaryIntel(state, civId);
  if (intel.knownCivIds.length === 0) return null;
  const era = resolveCivilizationEra(state.civilizations[civId]?.techState.completed ?? []);
  const { self, others } = buildDiplomaticStrengthEstimates(intel, era);
  const turns = intel.knownCivIds.reduce((sum, rivalId) => {
    const cities = intel.knownCities.filter(city => city.owner === rivalId).length || UNSEEN_RIVAL_CITIES;
    // An army it has never seen is taken to be as strong as the most it could be.
    const estimate = others[rivalId];
    const theirs = estimate ? (estimate.hasUsableObservation ? estimate.midpoint : estimate.uncertaintyUpper) : 0;
    const advantage = clamp(self.midpoint / Math.max(1, theirs), 0.2, 2);
    return sum + cities * TURNS_PER_CITY_TAKEN / advantage;
  }, 0);
  return eta(turns);
}

/**
 * Each Legacy path goes on at the pace that brought the civilization as far as its own Goals Hub shows. Before the first
 * stage there is no pace to read: a new nation already meets the terms that ask only for peace and a clean name.
 */
function legacyEtas(state: GameState, civId: string): Record<LegacyPathId, number | null> {
  const etas: Record<LegacyPathId, number | null> = { economic: null, cultural: null, diplomatic: null };
  for (const card of projectLegacyVictoryHubForViewer(state, civId).legacyPaths) {
    const progress = clamp((card.liveStage + card.nextStageProgress) / 3, 0, 1);
    if (card.liveStage > 0) etas[card.pathId] = eta(state.turn * (1 - progress) / progress);
  }
  return etas;
}

/** How readily this people takes each path; the turns are divided by it. */
function affinities(personality: PersonalityTraits): Record<VictoryPath, number> {
  return {
    ...getPersonalityLegacyAffinities(personality),
    domination: personality.traits.includes('aggressive') ? 1.6 : 0.6 + personality.warLikelihood * 0.6,
    science: 1,
  };
}

export function directTowardVictory(
  state: GameState,
  civId: string,
  personality: PersonalityTraits | undefined = getCivDefinition(state.civilizations[civId]?.civType ?? '')?.personality,
): VictoryDirective {
  const none = { domination: null, science: null, economic: null, cultural: null, diplomatic: null };
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated || !personality) return { etas: none, path: null, scienceWeight: 1, goldWeight: 1 };
  const etas: Record<VictoryPath, number | null> = {
    domination: dominationEta(state, civId),
    science: scienceEta(state, civId),
    ...legacyEtas(state, civId),
  };
  const leaning = affinities(personality);
  let path: VictoryPath | null = null;
  let best = Infinity;
  for (const candidate of ['domination', 'science', 'economic', 'cultural', 'diplomatic'] as const) {
    const turns = etas[candidate];
    if (turns === null || turns >= ETA_CAP || turns / leaning[candidate] >= best) continue;
    path = candidate;
    best = turns / leaning[candidate];
  }
  // With no victory in sight it grows the way its people prefer.
  const prefersTrade = path === null && personality.traits.includes('trader');
  return {
    etas,
    path,
    scienceWeight: path === 'science' ? PATH_WEIGHT : 1,
    goldWeight: path === 'economic' || prefersTrade ? PATH_WEIGHT : 1,
  };
}

/** What a building that doubles the output of a civilization far behind its era is worth, beside a unit order of 190. */
const GROWTH_VALUE = 700;
/** A building that takes this long to raise is worth half of one that stands today. */
const GROWTH_HALF_LIFE = 40;
/** A civilization keeps pace with its era when it learns an ordinary technology of it in this many turns. */
const TURNS_PER_TECH_ON_PACE = 25;

const paceByEra = new Map<number, number>();

/** The science, and about as much gold, that a civilization of this era makes when it keeps pace. */
export function outputOnPace(era: number): number {
  let pace = paceByEra.get(era);
  if (pace === undefined) {
    const costs = TECH_TREE.filter(tech => tech.era === era).map(tech => tech.cost).sort((left, right) => left - right);
    pace = (costs[Math.floor(costs.length / 2)] ?? 0) / TURNS_PER_TECH_ON_PACE;
    paceByEra.set(era, pace);
  }
  return pace;
}

/**
 * How much sooner the victory comes for a building that adds to science or gold: the share of the civilization's whole
 * output it would supply, less for every turn it takes to raise, and only as far as the civilization is behind its era.
 * One on pace scores nothing here. One that makes next to nothing used to train scouts and settlers for a hundred turns
 * before it raised a school.
 */
export function victoryGrowthScore(
  directive: VictoryDirective,
  era: number,
  output: { readonly science: number; readonly gold: number },
  gain: { readonly science: number; readonly gold: number },
  productionTurns: number,
): number {
  const pace = outputOnPace(era);
  const worth = (now: number, more: number, weight: number): number => more <= 0 || now >= pace
    ? 0
    : more / (Math.max(1, now) + more) * (1 - Math.max(0, now) / pace) * weight;
  return GROWTH_VALUE
    * Math.max(worth(output.science, gain.science, directive.scienceWeight), worth(output.gold, gain.gold, directive.goldWeight))
    * GROWTH_HALF_LIFE / (GROWTH_HALF_LIFE + productionTurns);
}

/** It saves for the economic victory only when the treasury can be full within this many turns. */
const SAVING_HORIZON = 40;

/**
 * Gold held back for the economic victory: the treasury target its own Goals Hub shows, once that is the path it is on
 * and the target is near. Nothing is held back in a war with another civilization.
 */
export function getVictoryTreasuryReserve(state: GameState, civId: string): number {
  const civ = state.civilizations[civId];
  if (!civ || majorCivWarOpponentIds(civ.diplomacy.atWarWith).length > 0) return 0;
  const target = getShownEconomicTreasuryTargetForViewer(state, civId);
  if (target === null) return 0;
  const income = getEconomyStatusForCiv(state, civId).netGoldPerTurn;
  if (target - civ.gold > income * SAVING_HORIZON) return 0;
  return directTowardVictory(state, civId).path === 'economic' ? target : 0;
}

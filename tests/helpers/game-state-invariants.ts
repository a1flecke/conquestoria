import type { GameState } from '@/core/types';
import { BUILDINGS } from '@/systems/city-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { TECH_TREE } from '@/systems/tech-definitions';
import { isLegendaryQueueItem } from '@/systems/legendary-wonder-production';
import { hexKey } from '@/systems/hex-utils';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { migrateSaveToCurrent } from '@/storage/save-migrations';
import { SAVE_STATE_INVARIANTS } from './save-state-invariants';
import { assertSimulationEquivalent } from './deterministic-state';

/**
 * #1957 — Unified GameState invariant oracle.
 *
 * Consolidates every cross-system structural invariant from `SAVE_STATE_INVARIANTS`
 * (bilateral war, active war history, city/unit rosters, cargo reciprocity, air-base
 * integrity, beast lairs, vassalage, treaties, national-project uniqueness,
 * marketplace references, material reserves, opponentAI portfolios, eliminated civs,
 * illegal blocking occupancy, enterable terrain, minor-civ graduation) together with
 * historical-bug invariants mined from recent fixes (#1125, #1698, #1704, #1723-#1725,
 * #1755, #1830, #1899-#1903, #1940-#1942):
 *
 *  - JSON-serializable plain objects with no NaN / Infinity values;
 *  - Unit and city key/id parity, valid map positions, and numeric bounds (HP, movement,
 *    population, food, productionProgress, unrestLevel/unrestTurns);
 *  - Production queue catalog legality and no already-built non-repeatable building queued;
 *  - Research queue prerequisite & completion legality (#1755);
 *  - Espionage spy integrity (no self-infiltrated or duplicate active spies per city, #1723);
 *  - Pending diplomatic request liveness and game-over consistency (#1125, 44734ab9b);
 *  - Optional full save/load round-trip simulation equivalence.
 */

export class GameStateInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GameStateInvariantError';
  }
}

const TECH_BY_ID = new Map(TECH_TREE.map(t => [t.id, t] as const));

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Deeply validates that `GameState` contains only JSON-serializable plain objects,
 * arrays, and finite primitives (no NaN, Infinity, Map, Set, Date, or class instances).
 */
export function assertJsonSerializableAndFinite(state: GameState): void {
  const problems: string[] = [];

  function walk(value: unknown, path: string): void {
    if (problems.length >= 20) return;
    if (value === null || value === undefined) return;
    const t = typeof value;
    if (t === 'number') {
      if (!Number.isFinite(value)) {
        problems.push(`non-finite number ${String(value)} at "${path}"`);
      }
      return;
    }
    if (t === 'string' || t === 'boolean') return;
    if (t !== 'object') {
      problems.push(`unsupported value type "${t}" at "${path}"`);
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        walk(value[i], `${path}[${i}]`);
      }
      return;
    }
    if (!isPlainRecord(value)) {
      const ctor = (value as object).constructor?.name ?? 'non-plain object';
      problems.push(`non-plain object (${ctor}) at "${path}"`);
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      walk(v, path ? `${path}.${k}` : k);
    }
  }

  walk(state, '');
  if (problems.length > 0) {
    throw new GameStateInvariantError(`json-serializable-and-finite invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * Unit and city id/key parity, valid map coordinates, and numeric bounds
 * (HP, movement, population, food, productionProgress, unrest).
 */
export function assertEntityIdsAndNumericBounds(state: GameState): void {
  const problems: string[] = [];

  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.id !== unitId) {
      problems.push(`unit key "${unitId}" mismatches unit.id "${unit.id}"`);
    }
    if (!UNIT_DEFINITIONS[unit.type]) {
      problems.push(`unit "${unitId}" has unknown type "${unit.type}"`);
    }
    if (unit.health <= 0 || unit.health > 100) {
      problems.push(`unit "${unitId}" has invalid health ${unit.health}`);
    }
    if (unit.movementPointsLeft < 0) {
      problems.push(`unit "${unitId}" has negative movementPointsLeft ${unit.movementPointsLeft}`);
    }
    const key = hexKey(unit.position);
    if (!state.map.tiles[key]) {
      problems.push(`unit "${unitId}" stands off-map at (${unit.position.q},${unit.position.r})`);
    }
  }

  for (const [cityId, city] of Object.entries(state.cities)) {
    if (city.id !== cityId) {
      problems.push(`city key "${cityId}" mismatches city.id "${city.id}"`);
    }
    if (city.population < 1) {
      problems.push(`city "${cityId}" has invalid population ${city.population}`);
    }
    if (city.food < 0) {
      problems.push(`city "${cityId}" has negative food ${city.food}`);
    }
    if (city.productionProgress < 0) {
      problems.push(`city "${cityId}" has negative productionProgress ${city.productionProgress}`);
    }
    if (city.unrestLevel !== 0 && city.unrestLevel !== 1 && city.unrestLevel !== 2) {
      problems.push(`city "${cityId}" has invalid unrestLevel ${String(city.unrestLevel)}`);
    }
    if (city.unrestTurns < 0) {
      problems.push(`city "${cityId}" has negative unrestTurns ${city.unrestTurns}`);
    }
    const key = hexKey(city.position);
    if (!state.map.tiles[key]) {
      problems.push(`city "${cityId}" sits off-map at (${city.position.q},${city.position.r})`);
    }
  }

  if (problems.length > 0) {
    throw new GameStateInvariantError(`entity-id-and-numeric-bounds invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * City production queue legality: every queued id must resolve in UNIT_DEFINITIONS,
 * BUILDINGS, or legendary wonder queue items, and no non-repeatable building that
 * is already built in that city may remain in its productionQueue.
 */
export function assertProductionQueueLegality(state: GameState): void {
  const problems: string[] = [];

  for (const [cityId, city] of Object.entries(state.cities)) {
    const builtSet = new Set(city.buildings);
    for (const itemId of city.productionQueue) {
      const isUnit = Boolean(UNIT_DEFINITIONS[itemId as keyof typeof UNIT_DEFINITIONS]);
      const building = BUILDINGS[itemId];
      const isWonder = isLegendaryQueueItem(itemId);
      if (!isUnit && !building && !isWonder) {
        problems.push(`city "${cityId}" queued unknown production item "${itemId}"`);
        continue;
      }
      if (building && builtSet.has(itemId)) {
        problems.push(`city "${cityId}" queued building "${itemId}" which is already built in that city`);
      }
    }
  }

  if (problems.length > 0) {
    throw new GameStateInvariantError(`production-queue-legality invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * Research queue prerequisite & completion legality (#1755):
 * For every living major civ, `currentResearch` and every queued tech must exist
 * in TECH_TREE, not already be completed, not be duplicated, and have all
 * prerequisites satisfied by `completed` + `currentResearch` + earlier queue items.
 */
export function assertResearchQueueLegality(state: GameState): void {
  const problems: string[] = [];

  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (civ.isEliminated) continue;
    const ts = civ.techState;
    if (ts.researchProgress < 0) {
      problems.push(`civ "${civId}" has negative researchProgress ${ts.researchProgress}`);
    }

    const completed = new Set(ts.completed);
    if (ts.currentResearch !== null) {
      const current = TECH_BY_ID.get(ts.currentResearch);
      if (!current) {
        problems.push(`civ "${civId}" currentResearch "${ts.currentResearch}" is not in TECH_TREE`);
      } else {
        if (completed.has(current.id)) {
          problems.push(`civ "${civId}" currentResearch "${current.id}" is already completed`);
        }
        for (const prereq of current.prerequisites) {
          if (!completed.has(prereq)) {
            problems.push(`civ "${civId}" currentResearch "${current.id}" is missing prerequisite "${prereq}"`);
          }
        }
      }
    }

    const satisfied = new Set(completed);
    if (ts.currentResearch) satisfied.add(ts.currentResearch);
    const seenQueued = new Set<string>();

    for (const techId of ts.researchQueue) {
      if (seenQueued.has(techId)) {
        problems.push(`civ "${civId}" researchQueue contains duplicate "${techId}"`);
        continue;
      }
      seenQueued.add(techId);

      const tech = TECH_BY_ID.get(techId);
      if (!tech) {
        problems.push(`civ "${civId}" researchQueue contains unknown tech "${techId}"`);
        continue;
      }
      if (completed.has(techId)) {
        problems.push(`civ "${civId}" researchQueue contains already-completed tech "${techId}"`);
        continue;
      }
      if (techId === ts.currentResearch) {
        problems.push(`civ "${civId}" researchQueue duplicates active currentResearch "${techId}"`);
        continue;
      }
      for (const prereq of tech.prerequisites) {
        if (!satisfied.has(prereq)) {
          problems.push(`civ "${civId}" queued tech "${techId}" without prerequisite "${prereq}" satisfied`);
        }
      }
      satisfied.add(techId);
    }
  }

  if (problems.length > 0) {
    throw new GameStateInvariantError(`research-queue-legality invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * Espionage spy integrity (#1723): every infiltrated spy must target an existing
 * city not owned by its own civ, and no living civ may have two active infiltrated
 * spies in the same city.
 */
export function assertEspionageSpyIntegrity(state: GameState): void {
  const espionage = state.espionage;
  if (!espionage) return;
  const problems: string[] = [];

  for (const [civId, civEsp] of Object.entries(espionage)) {
    const activeCities = new Map<string, string>();
    for (const [spyId, spy] of Object.entries(civEsp.spies ?? {})) {
      if (spy.owner !== civId) {
        problems.push(`espionage["${civId}"].spies["${spyId}"] has mismatched owner "${spy.owner}"`);
      }
      const isActiveInfiltrated = spy.status === 'stationed' || spy.status === 'on_mission';
      if (isActiveInfiltrated && spy.targetCityId) {
        const city = state.cities[spy.targetCityId];
        if (!city) {
          problems.push(`spy "${spyId}" (${civId}) targets missing city "${spy.targetCityId}"`);
        } else if (city.owner === civId) {
          problems.push(`spy "${spyId}" (${civId}) is infiltrated in its own city "${spy.targetCityId}"`);
        }
        const existing = activeCities.get(spy.targetCityId);
        if (existing) {
          problems.push(`civ "${civId}" has duplicate active spies ("${existing}", "${spyId}") in city "${spy.targetCityId}"`);
        } else {
          activeCities.set(spy.targetCityId, spyId);
        }
      }
    }
  }

  if (problems.length > 0) {
    throw new GameStateInvariantError(`espionage-spy-integrity invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

/**
 * Pending diplomacy request liveness (44734ab9b, #1125): every pending request must
 * reference two distinct, existing, living major civs.
 */
export function assertDiplomacyRequestsAndVictoryIntegrity(state: GameState): void {
  const problems: string[] = [];

  for (const req of state.pendingDiplomacyRequests ?? []) {
    if (req.fromCivId === req.toCivId) {
      problems.push(`pending diplomatic request "${req.id}" has identical fromCivId and toCivId ("${req.fromCivId}")`);
      continue;
    }
    const fromCiv = state.civilizations[req.fromCivId];
    const toCiv = state.civilizations[req.toCivId];
    if (!fromCiv || !getCivilizationLiveness(state, req.fromCivId).living) {
      problems.push(`pending diplomatic request "${req.id}" references non-living fromCivId "${req.fromCivId}"`);
    }
    if (!toCiv || !getCivilizationLiveness(state, req.toCivId).living) {
      problems.push(`pending diplomatic request "${req.id}" references non-living toCivId "${req.toCivId}"`);
    }
  }

  if (state.gameOver && state.winner !== null && state.winner !== undefined) {
    if (!state.civilizations[state.winner]) {
      problems.push(`gameOver winner "${state.winner}" does not exist in state.civilizations`);
    }
  }

  if (problems.length > 0) {
    throw new GameStateInvariantError(`diplomacy-requests-and-victory invariant violated:\n  - ${problems.join('\n  - ')}`);
  }
}

export const GAME_STATE_INVARIANTS: ReadonlyArray<{ name: string; check: (state: GameState) => void }> = [
  { name: 'json-serializable-and-finite', check: assertJsonSerializableAndFinite },
  { name: 'entity-id-and-numeric-bounds', check: assertEntityIdsAndNumericBounds },
  { name: 'production-queue-legality', check: assertProductionQueueLegality },
  { name: 'research-queue-legality', check: assertResearchQueueLegality },
  { name: 'espionage-spy-integrity', check: assertEspionageSpyIntegrity },
  { name: 'diplomacy-requests-and-victory', check: assertDiplomacyRequestsAndVictoryIntegrity },
  ...SAVE_STATE_INVARIANTS,
];

export interface AssertGameStateInvariantsOptions {
  /** Human-readable label included in failure messages (e.g. seed + step). */
  context?: string;
  /**
   * When true, serializes `state` through JSON + `migrateSaveToCurrent` and
   * asserts `assertSimulationEquivalent(state, reloaded)`.
   */
  verifySaveLoadRoundTrip?: boolean;
}

/**
 * Run every registered GameState invariant, collecting all failures so a single
 * counterexample reports every violated invariant at once.
 */
export function assertGameStateInvariants(
  state: GameState,
  options?: string | AssertGameStateInvariantsOptions,
): void {
  const opts: AssertGameStateInvariantsOptions = typeof options === 'string'
    ? { context: options }
    : (options ?? {});
  const failures: string[] = [];

  for (const invariant of GAME_STATE_INVARIANTS) {
    try {
      invariant.check(state);
    } catch (error) {
      failures.push((error as Error).message);
    }
  }

  if (opts.verifySaveLoadRoundTrip) {
    try {
      const serialized = JSON.parse(JSON.stringify(state)) as GameState;
      const reloaded = migrateSaveToCurrent(serialized);
      assertSimulationEquivalent(state, reloaded, 'save-load-round-trip');
    } catch (error) {
      failures.push((error as Error).message);
    }
  }

  if (failures.length > 0) {
    const where = opts.context ? ` (${opts.context})` : '';
    throw new GameStateInvariantError(`game-state invariants violated${where}:\n\n${failures.join('\n\n')}`);
  }
}

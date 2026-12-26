import type { GameState } from '@/core/types';
import { BUILDINGS } from '@/systems/city-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { TECH_TREE } from '@/systems/tech-definitions';
import { isLegendaryQueueItem } from '@/systems/legendary-wonder-production';
import { hexKey } from '@/kernel/hex-utils';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';
import { invariantViolated } from './invariant-support';
import { isPlainRecord } from '@/kernel/guards';

/**
 * #1957 — content and shape invariants: JSON-serializable finite values, entity id/key parity and numeric bounds,
 * production and research queue legality (#1755), espionage spy integrity (#1723), and pending diplomatic request
 * liveness with game-over consistency (#1125). Moved from `tests/helpers/` so the game can run them (#1995).
 */

const TECH_BY_ID = new Map(TECH_TREE.map(t => [t.id, t] as const));

/** Objects found JSON-safe whose whole subtree is frozen: they can never change, so no later check visits them. */
const verifiedFrozen = new WeakSet<object>();

type JsonVerdict = 'unsafe' | 'safe' | 'safe-for-good';

/**
 * The same verdict as the walk in `assertJsonSerializableAndFinite`, which names what is wrong. Tests run this after
 * every accepted action, and an action's result shares nearly all of its frozen input (#2305).
 */
function inspectJson(value: unknown): JsonVerdict {
  if (value === null || value === undefined) return 'safe-for-good';
  if (typeof value === 'number') return Number.isFinite(value) ? 'safe-for-good' : 'unsafe';
  if (typeof value === 'string' || typeof value === 'boolean') return 'safe-for-good';
  if (typeof value !== 'object') return 'unsafe';
  if (verifiedFrozen.has(value)) return 'safe-for-good';
  let lasting = Object.isFrozen(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const verdict = inspectJson(value[i]);
      if (verdict === 'unsafe') return verdict;
      if (verdict === 'safe') lasting = false;
    }
  } else {
    if (!isPlainRecord(value)) return 'unsafe';
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const verdict = inspectJson(value[key]);
      if (verdict === 'unsafe') return verdict;
      if (verdict === 'safe') lasting = false;
    }
  }
  if (!lasting) return 'safe';
  verifiedFrozen.add(value);
  return 'safe-for-good';
}

/**
 * Deeply validates that `GameState` contains only JSON-serializable plain objects,
 * arrays, and finite primitives (no NaN, Infinity, Map, Set, Date, or class instances).
 */
export function assertJsonSerializableAndFinite(state: GameState): void {
  if (inspectJson(state) !== 'unsafe') return;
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
    throw invariantViolated('json-serializable-and-finite', problems);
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
    throw invariantViolated('entity-id-and-numeric-bounds', problems);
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
    throw invariantViolated('production-queue-legality', problems);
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
    throw invariantViolated('research-queue-legality', problems);
  }
}

/**
 * Espionage spy integrity (#1723): every active spy must target an existing
 * city not owned by its own civ, and no living civ may have two active spies
 * inside the same city. "Inside" is `infiltrationCityId`, the field the player's
 * Infiltrate command and the AI's `hasSpyInsideCity` refuse a second spy by. A
 * remote mission (#1780) names a target city without entering it, so two spies may
 * run one against the same city (#1934: lh-veteran-medium, two signals intercepts).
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
      const isActive = spy.status === 'stationed' || spy.status === 'on_mission';
      if (isActive && spy.targetCityId) {
        const city = state.cities[spy.targetCityId];
        if (!city) {
          problems.push(`spy "${spyId}" (${civId}) targets missing city "${spy.targetCityId}"`);
        } else if (city.owner === civId) {
          problems.push(`spy "${spyId}" (${civId}) is infiltrated in its own city "${spy.targetCityId}"`);
        }
      }
      if (isActive && spy.infiltrationCityId) {
        const existing = activeCities.get(spy.infiltrationCityId);
        if (existing) {
          problems.push(`civ "${civId}" has duplicate active spies ("${existing}", "${spyId}") in city "${spy.infiltrationCityId}"`);
        } else {
          activeCities.set(spy.infiltrationCityId, spyId);
        }
      }
    }
  }

  if (problems.length > 0) {
    throw invariantViolated('espionage-spy-integrity', problems);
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
    throw invariantViolated('diplomacy-requests-and-victory', problems);
  }
}

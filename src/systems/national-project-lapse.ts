import type { GameState } from '@/core/types';
import { withCity } from '@/domain/civs';
import { BUILDINGS } from '@/domain/production';
import { resolveCivilizationEra } from '@/domain/research';
import { fitAircraftToBases } from './air-base-loss';

/**
 * The ways a completed national project ends: it ages out, its host city leaves its owner, or a loaded save holds one
 * that no longer stands. Above `national-projects.queries` (which reads projects), because what a project supported may
 * have to move or go with it (#2310).
 */

/** What a lost project no longer supports goes with it: an airfield's extra slot (`fitAircraftToBases`). */
function withoutProjectSupport(state: GameState, civIds: Iterable<string>): GameState {
  let next = state;
  for (const civId of new Set(civIds)) next = fitAircraftToBases(next, civId);
  return next;
}

/**
 * Repairs legacy or externally edited saves so a completed unique national
 * project exists only when its keyed owner still owns its recorded host city.
 * The same invariant is enforced at capture time; load normalization closes the
 * gap for saves created before that cleanup existed.
 */
export function normalizeNationalProjects(state: GameState): GameState {
  const records = state.builtNationalProjects ?? {};
  const builtNationalProjects = { ...records };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  const lapsedOwners: string[] = [];
  let cities = state.cities;
  let changed = false;
  for (const [key, record] of Object.entries(records)) {
    const [keyCivId, ...idParts] = key.split(':');
    const buildingId = idParts.join(':');
    const building = BUILDINGS[buildingId];
    const city = state.cities[record.cityId];
    const valid = keyCivId === record.civId
      && !state.civilizations[record.civId]?.isEliminated
      && building?.nationalProject
      && building.uniquePerEmpire
      && city?.owner === record.civId
      && city.buildings.includes(buildingId);
    if (valid) continue;
    delete builtNationalProjects[key];
    lapsedOwners.push(record.civId);
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
    changed = true;
    if (city?.buildings.includes(buildingId)) {
      cities = { ...cities, [city.id]: { ...city, buildings: city.buildings.filter(id => id !== buildingId) } };
    }
  }
  if (nationalProjectChoices) {
    for (const key of Object.keys(nationalProjectChoices)) {
      if (!builtNationalProjects[key]) {
        delete nationalProjectChoices[key];
        changed = true;
      }
    }
  }
  if (!changed) return state;
  return withoutProjectSupport(
    { ...state, builtNationalProjects, ...(nationalProjectChoices ? { nationalProjectChoices } : {}), cities },
    lapsedOwners,
  );
}

export interface ExpiredNationalProject {
  civId: string;
  cityId: string;
  buildingId: string;
}

export function expireNationalProjects(
  state: GameState,
  fallbackEra = state.era,
): { state: GameState; expired: ExpiredNationalProject[] } {
  const toExpire: ExpiredNationalProject[] = [];
  for (const [key, record] of Object.entries(state.builtNationalProjects ?? {})) {
    const buildingId = key.split(':').slice(1).join(':');
    if (BUILDINGS[buildingId]?.nationalProject?.milestone) continue; // permanent — see #591 MR4
    const civ = state.civilizations[record.civId];
    const currentEra = civ ? resolveCivilizationEra(civ.techState.completed) : fallbackEra;
    if (!Number.isFinite(currentEra) || !Number.isFinite(record.eraBuilt) || currentEra - record.eraBuilt >= 3) {
      toExpire.push({ civId: record.civId, cityId: record.cityId, buildingId });
    }
  }
  if (toExpire.length === 0) return { state, expired: [] };

  const newBuiltNP = { ...(state.builtNationalProjects ?? {}) };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  let newCities = { ...state.cities };

  for (const item of toExpire) {
    const key = `${item.civId}:${item.buildingId}`;
    delete newBuiltNP[key];
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
    const city = newCities[item.cityId];
    if (city) {
      newCities = {
        ...newCities,
        [item.cityId]: {
          ...city,
          buildings: city.buildings.filter((b: string) => b !== item.buildingId),
        },
      };
    }
  }

  return {
    state: withoutProjectSupport({
      ...state,
      builtNationalProjects: newBuiltNP,
      ...(nationalProjectChoices ? { nationalProjectChoices } : {}),
      cities: newCities,
    }, toExpire.map(({ civId }) => civId)),
    expired: toExpire,
  };
}

/**
 * A city leaving its owner (capture, cession, a spy's flip, a religious defection, a secession, a raze) takes the
 * national projects it hosts with it: the former owner's record and the building both go, so the former owner stops
 * drawing the empire-wide bonus and may rebuild it, and nobody inherits it. `normalizeNationalProjects` applies the
 * same rule on load, so a session that never reloads must apply it at the transition.
 */
export function removeNationalProjectsHostedBy(state: GameState, cityId: string): GameState {
  const lost = Object.entries(state.builtNationalProjects ?? {})
    .filter(([, record]) => record.cityId === cityId);
  if (lost.length === 0) return state;
  const lostBuildingIds = new Set(lost.map(([key]) => key.split(':').slice(1).join(':')));
  const builtNationalProjects = { ...(state.builtNationalProjects ?? {}) };
  const nationalProjectChoices = state.nationalProjectChoices ? { ...state.nationalProjectChoices } : undefined;
  for (const [key] of lost) {
    delete builtNationalProjects[key];
    if (nationalProjectChoices && key in nationalProjectChoices) delete nationalProjectChoices[key];
  }
  const city = state.cities[cityId];
  const next: GameState = { ...state, builtNationalProjects, ...(nationalProjectChoices ? { nationalProjectChoices } : {}) };
  return withoutProjectSupport(
    city ? withCity(next, { ...city, buildings: city.buildings.filter(id => !lostBuildingIds.has(id)) }) : next,
    lost.map(([, record]) => record.civId),
  );
}

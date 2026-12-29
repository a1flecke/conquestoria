import type { GameState } from '@/core/types';
import type { LegendaryWonderProject } from './wonder.types';
import {
  getLegendaryWonderDefinition,
  type LegendaryWonderDefinition,
  readLegendaryWonderDefinitions,
} from '@/domain/production';
import { requireIndex } from '@/kernel/record-entry';
import {
  buildLegendaryWonderProjectKey,
  indexFirstProjectEntries,
  isLegendaryWonderStillAvailable,
  type LegendaryWonderProjectTable,
  projectTripleKey,
  sanitizeLegendaryWonderProjects,
} from './project-table.queries';
import { syncLegendaryWonderQuestSteps } from './quest-progress.queries';
import { getDefaultQuestStepDescription } from './quest-step-text.queries';
import { getRawResearchCount } from './research-count.queries';
import { sanitizeLegendaryWonderIntel } from './wonder-intel.queries';

function getNormalizedLegendaryWonderProject(
  state: GameState,
  project: LegendaryWonderProject,
): LegendaryWonderProject {
  const syncedProject = syncLegendaryWonderQuestSteps(state, project);
  if (syncedProject.phase === 'questing' && syncedProject.questSteps.every(step => step.completed)) {
    return {
      ...syncedProject,
      phase: 'ready_to_build',
    };
  }
  return syncedProject;
}

function createLegendaryWonderProject(
  state: GameState,
  civId: string,
  cityId: string,
  definition: NonNullable<ReturnType<typeof getLegendaryWonderDefinition>>,
): LegendaryWonderProject {
  const civ = state.civilizations[civId];
  const questBaselines: Record<string, number> = {};
  for (const step of definition.questSteps) {
    if (step.type === 'research_count' && civ) {
      questBaselines[step.id] = getRawResearchCount(civ, step.track);
    }
  }

  return getNormalizedLegendaryWonderProject(state, {
    wonderId: definition.id,
    ownerId: civId,
    cityId,
    phase: 'questing',
    investedProduction: 0,
    transferableProduction: 0,
    questBaselines,
    questSteps: definition.questSteps.map(step => ({
      id: step.id,
      description: step.description ?? getDefaultQuestStepDescription(step),
      completed: false,
    })),
  });
}

export function initializeLegendaryWonderProjectsForCity(
  state: GameState,
  civId: string,
  cityId: string,
): GameState {
  const city = state.cities[cityId];
  if (!city || city.owner !== civId) {
    return state;
  }

  const legendaryWonderProjects = sanitizeLegendaryWonderProjects(state);
  const seedState: GameState = { ...state, legendaryWonderProjects };
  const changed = seedCityLegendaryWonderProjects(
    seedState,
    legendaryWonderProjects,
    indexFirstProjectEntries(legendaryWonderProjects),
    readLegendaryWonderDefinitions(),
    civId,
    cityId,
  );
  return changed ? seedState : state;
}

/**
 * Seeds or refreshes one city's projects in `projects` (owned by the caller and already sanitized), keeping `index`
 * equal to `indexFirstProjectEntries(projects)` after every write. `seedState.legendaryWonderProjects` must be
 * `projects` itself, so every evaluation sees the writes made before it, as the per-city copies used to.
 * Returns whether anything was written.
 */
function seedCityLegendaryWonderProjects(
  seedState: GameState,
  projects: LegendaryWonderProjectTable,
  index: Map<string, string>,
  definitions: readonly LegendaryWonderDefinition[],
  civId: string,
  cityId: string,
): boolean {
  const city = seedState.cities[cityId];
  if (!city || city.owner !== civId) return false;
  let changed = false;

  for (const definition of definitions) {
    if (!isLegendaryWonderStillAvailable(seedState, definition.id)) {
      continue;
    }

    const triple = projectTripleKey(civId, cityId, definition.id);
    const existingKey = index.get(triple);
    if (existingKey !== undefined) {
      const existing = requireIndex(projects, existingKey);
      // Same owner, city and wonder, so the index entry stays valid.
      projects[existingKey] = syncLegendaryWonderQuestSteps(seedState, {
        ...existing,
        questSteps: existing.questSteps.map(step => ({
          ...step,
          description: definition.questSteps.find(candidate => candidate.id === step.id)?.description
            ?? getDefaultQuestStepDescription(
              definition.questSteps.find(candidate => candidate.id === step.id) ?? requireIndex(definition.questSteps, 0),
            ),
        })),
      });
      changed = true;
      continue;
    }

    const key = buildLegendaryWonderProjectKey(civId, cityId, definition.id);
    const displaced = projects[key];
    projects[key] = createLegendaryWonderProject(seedState, civId, cityId, definition);
    index.set(triple, key);
    if (displaced) {
      // The key held another triple's project (never written by the game itself): if it was that triple's first
      // entry, its first entry is now whichever later key still matches it.
      const displacedTriple = projectTripleKey(displaced.ownerId, displaced.cityId, displaced.wonderId);
      if (index.get(displacedTriple) === key) {
        index.delete(displacedTriple);
        for (const [candidateKey, candidate] of Object.entries(projects)) {
          if (projectTripleKey(candidate.ownerId, candidate.cityId, candidate.wonderId) === displacedTriple) {
            index.set(displacedTriple, candidateKey);
            break;
          }
        }
      }
    }
    changed = true;
  }
  return changed;
}

export function initializeLegendaryWonderProjectsForAllCities(state: GameState): GameState {
  // #1934: one sanitized table, one index and one definition list for every city. Seeding a city never makes a
  // project fail `shouldKeepLegendaryWonderProject` (only wonders nobody has completed are seeded), so sanitizing it
  // again before each city, as the per-city entry point does, would not change it.
  const legendaryWonderProjects = sanitizeLegendaryWonderProjects(state);
  const nextState: GameState = {
    ...state,
    legendaryWonderProjects,
    legendaryWonderIntel: sanitizeLegendaryWonderIntel(state),
  };
  const index = indexFirstProjectEntries(legendaryWonderProjects);
  const definitions = readLegendaryWonderDefinitions();
  for (const city of Object.values(state.cities)) {
    seedCityLegendaryWonderProjects(nextState, legendaryWonderProjects, index, definitions, city.owner, city.id);
  }
  return nextState;
}

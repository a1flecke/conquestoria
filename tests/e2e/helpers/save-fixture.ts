import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { City, GameState } from '@/core/types';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { initializeLegendaryWonderProjectsForCity } from '@/domain/wonders/project-seeding.commands';
import { startLegendaryWonderBuild } from '@/domain/wonders/construction.commands';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { owned } from '../../helpers/owned-state';

const FIXTURE_PATH = join(__dirname, '..', '..', 'fixtures', 'issue-365-crowded-map-save.json');
const BASE_FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as GameState;

export type ProductionScenario = 'building' | 'unit' | 'legendary';

function createBaseFixture(): GameState {
  return structuredClone(BASE_FIXTURE);
}

export function findVisibleOwnedCity(state: GameState): City {
  const visibility = state.civilizations[state.currentPlayer]?.visibility;
  const city = Object.values(state.cities).find(candidate => (
    candidate.owner === state.currentPlayer
    && visibility !== undefined
    && getVisibility(visibility, candidate.position) === 'visible'
  ));
  if (!city) throw new Error('Fixture requires a visible city owned by currentPlayer.');
  return city;
}

function setValidatedQueueHead(state: WorkingState, city: City, itemId: 'granary' | 'warrior'): void {
  if (itemId === 'granary' && !BUILDINGS.granary) {
    throw new Error('Fixture requires the granary definition.');
  }
  if (itemId === 'warrior' && !TRAINABLE_UNITS.some(unit => unit.type === 'warrior')) {
    throw new Error('Fixture requires the warrior definition.');
  }
  state.cities[city.id] = { ...city, productionQueue: [itemId], productionProgress: 0 };
}

function configureStandingStones(initial: GameState, cityId: string): GameState {
  let state = workingStateOf(initial);
  const civ = owned(state.civilizations, state.currentPlayer);
  owned(civ, 'techState').completed = [...new Set([
    ...civ.techState.completed,
    'animism',
    'mud-brick',
    'gathering',
  ])];
  // #1516 MR19: grant real stone access at the city center instead of the retired purchased list.
  const city = state.cities[cityId];
  if (!city) throw new Error('Standing Stones fixture requires its host city.');
  const key = `${city.position.q},${city.position.r}`;
  owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), resource: 'stone' };
  const village = Object.values(state.tribalVillages ?? {})[0];
  if (!village) throw new Error('Standing Stones fixture requires an existing village.');
  state.legendaryWonderHistory ??= { destroyedStrongholds: [], discoveredSites: [] };
  owned(state, 'legendaryWonderHistory').discoveredSites.push({
    civId: state.currentPlayer,
    siteId: village.id,
    siteType: 'tribal-village',
    position: village.position,
    turn: state.turn,
  });
  state = workingStateOf(initializeLegendaryWonderProjectsForCity(state, state.currentPlayer, cityId));
  const ready = Object.values(state.legendaryWonderProjects ?? {}).find(project => (
    project.cityId === cityId && project.wonderId === 'standing-stones'
  ));
  if (ready?.phase !== 'ready_to_build') {
    throw new Error('Standing Stones fixture did not reach ready_to_build.');
  }
  state = workingStateOf(startLegendaryWonderBuild(state, state.currentPlayer, cityId, 'standing-stones').state);
  const project = Object.values(state.legendaryWonderProjects ?? {}).find(candidate => (
    candidate.cityId === cityId && candidate.wonderId === 'standing-stones'
  ));
  if (project?.phase !== 'building' || state.cities[cityId]?.productionQueue[0] !== 'legendary:standing-stones') {
    throw new Error('Standing Stones fixture did not enter its canonical build state.');
  }
  return state;
}

export function createScenarioState(scenario: ProductionScenario): WorkingState {
  let state = workingStateOf(normalizeLoadedState(createBaseFixture()));
  state.opponentChallenge = 'standard';
  const city = findVisibleOwnedCity(state);
  if (scenario === 'building') setValidatedQueueHead(state, city, 'granary');
  if (scenario === 'unit') setValidatedQueueHead(state, city, 'warrior');
  if (scenario === 'legendary') state = workingStateOf(configureStandingStones(state, city.id));
  return state;
}

export async function installAutosave(page: Page, state: GameState): Promise<void> {
  await page.addInitScript(serialized => {
    localStorage.setItem('conquestoria-autosave', serialized);
  }, JSON.stringify(state));
}

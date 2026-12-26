import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import type { ScenarioState } from '../scenario-types';
import { FREIGHT_REPLAY } from './freight-replay';

/** Which saved campaign a freight replay may continue, and how an older one is brought up to date. */

export function matchesLegacyFreightReplay(candidate: ScenarioState, baseline: ScenarioState): boolean {
  return candidate.gameId === baseline.gameId
    && candidate.cities[FREIGHT_REPLAY.west]?.id === FREIGHT_REPLAY.west
    && candidate.map.tiles['3,6']?.terrain === baseline.map.tiles['3,6']?.terrain;
}

export function restoreFreightReplay(saved: ScenarioState, baseline: ScenarioState, playthroughId: string): ScenarioState {
  const replay = { ...saved, playthroughId, freightProject: saved.freightProject ?? baseline.freightProject };
  // Early fixtures kept generated city-state cities after removing their owners.
  const entries = Object.entries(replay.cities);
  const cities = entries.filter(([, city]) => !city.owner.startsWith('mc-') || replay.minorCivs[city.owner]);
  if (cities.length === entries.length) return replay;
  return normalizeLoadedState({ ...replay, cities: Object.fromEntries(cities) });
}

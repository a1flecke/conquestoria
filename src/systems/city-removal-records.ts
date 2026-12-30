import type { GameState } from '@/core/types';
import type { CommandOutcome } from '@/kernel/event-bus';
import { resolveAirBaseLoss } from '@/domain/units';
import { clearCityGovernorRecords } from './city-handover';
import { releaseCityMaterialCommitment } from '@/domain/production';
import { handleCityLeftCiv } from './crisis-lifecycle';
import { handleCityLeftForEventChains } from './event-chain-lifecycle';
import { cancelInvalidNetworkPlans } from '@/domain/networks';
import { recallSpiesFromRemovedCity } from './spy-city-transitions';
import { removeNationalProjectsHostedBy } from './national-project-lapse';
import { markTradeRoutesWithLostDestination } from './trade-route-lifecycle';

/**
 * Razing and siege destruction share this transition. Release commitments, projects, faith and wonder records,
 * recall spies, and resolve based aircraft while the city still exists. Remove the city and its roster entry
 * together, then update trade routes, network plans, active crises and event chains against the remaining cities.
 * Attribution and territory belong to the action that caused the destruction.
 */
export function removeDestroyedCity(state: GameState, cityId: string): CommandOutcome<GameState> {
  const city = state.cities[cityId];
  if (!city) return { state, events: [] };

  const released = resolveAirBaseLoss(releaseCityRecords(state, cityId), { kind: 'city', cityId }, { kind: 'facility-removed' }).state;
  const { [cityId]: _removed, ...cities } = released.cities;
  const owner = released.civilizations[city.owner];
  const afterRemoval = cancelInvalidNetworkPlans({
    ...released,
    cities,
    civilizations: owner ? {
      ...released.civilizations,
      [city.owner]: { ...owner, cities: owner.cities.filter(id => id !== cityId) },
    } : released.civilizations,
  }).state;
  const afterRoutes = markTradeRoutesWithLostDestination(afterRemoval, cityId);
  const afterCrises = handleCityLeftCiv(afterRoutes, cityId);
  const afterEventChains = handleCityLeftForEventChains(afterCrises.state, cityId);
  return {
    state: afterEventChains.state,
    events: [...afterCrises.events, ...afterEventChains.events],
  };
}

function releaseCityRecords(state: GameState, cityId: string): GameState {
  const released = removeNationalProjectsHostedBy(releaseCityMaterialCommitment(state, cityId), cityId);
  let next = clearCityGovernorRecords(recallSpiesFromRemovedCity(released, cityId), cityId);
  if (next.cityFaith?.[cityId]) {
    const { [cityId]: _faith, ...cityFaith } = next.cityFaith;
    next = { ...next, cityFaith };
  }
  const projects = Object.entries(next.legendaryWonderProjects ?? {});
  if (projects.some(([, project]) => project.cityId === cityId)) {
    next = {
      ...next,
      legendaryWonderProjects: Object.fromEntries(projects.filter(([, project]) => project.cityId !== cityId)),
    };
  }
  const completed = next.completedLegendaryWonders;
  if (completed && Object.values(completed).some(entry => entry.cityId === cityId)) {
    next = {
      ...next,
      completedLegendaryWonders: Object.fromEntries(Object.entries(completed).filter(([, entry]) => entry.cityId !== cityId)),
    };
  }
  return next;
}

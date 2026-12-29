import type { GameState } from '@/core/types';
import { withCity, withMajorCiv } from '@/domain/civs';
import { withdrawOwnSpiesFromCity } from './spy-city-transitions';
import { transferLegendaryWondersForCity } from './legendary-wonder-ownership';
import { beginCityMaterialOccurrence } from '@/domain/production';
import { getReservedNationalProjectKeys } from './national-project-system';

/**
 * Capture, occupation, breakaway reconquest and secession share this handover. Wonders follow the city
 * (#1755), the new owner's spies come home (#1934), and a national project held elsewhere leaves the
 * inherited queue (#2308). The governor assignment and its lock end with the old ownership.
 * The wonder transfer's only importer is pinned by `city-handover.test.ts`.
 */
export function handOverCity(state: GameState, cityId: string, newOwnerId: string): GameState {
  const withWonders = transferLegendaryWondersForCity(state, cityId, newOwnerId);
  const withoutGovernors = clearCityGovernorRecords(withWonders, cityId);
  return withdrawOwnSpiesFromCity(leaveProjectsHeldElsewhere(withoutGovernors, cityId, newOwnerId), cityId, newOwnerId);
}

/** End the city's assignment and cooldown when ownership ends, including dormant entries from older saves. */
export function clearCityGovernorRecords(state: GameState, cityId: string): GameState {
  let next = state;
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    const assignments = civ.governorAssignments;
    const changedTurns = civ.governorAssignmentChangedTurn;
    const hasAssignment = assignments && Object.hasOwn(assignments, cityId);
    const hasChangedTurn = changedTurns && Object.hasOwn(changedTurns, cityId);
    if (!hasAssignment && !hasChangedTurn) continue;
    const { [cityId]: _assignment, ...remainingAssignments } = assignments ?? {};
    const { [cityId]: _changedTurn, ...remainingChangedTurns } = changedTurns ?? {};
    next = withMajorCiv(next, civId, current => ({
      ...current,
      ...(hasAssignment ? { governorAssignments: remainingAssignments } : {}),
      ...(hasChangedTurn ? { governorAssignmentChangedTurn: remainingChangedTurns } : {}),
    }));
  }
  return next;
}

/**
 * A city keeps its queue when it falls. A national project the new owner has built, or is building, in another city
 * leaves that queue here: nothing later stops two cities of one empire from working on the same project. As with any
 * queue edit, the stored production belongs to the item in front and goes with it.
 */
function leaveProjectsHeldElsewhere(state: GameState, cityId: string, newOwnerId: string): GameState {
  const city = state.cities[cityId];
  if (!city || city.productionQueue.length === 0) return state;
  const elsewhere = getReservedNationalProjectKeys(withCity(state, { ...city, productionQueue: [] }), newOwnerId);
  const productionQueue = city.productionQueue.filter(item => !elsewhere.has(`${newOwnerId}:${item}`));
  if (productionQueue.length === city.productionQueue.length) return state;
  const headLeft = productionQueue[0] !== city.productionQueue[0];
  const next = withCity(state, { ...city, productionQueue, productionProgress: headLeft ? 0 : city.productionProgress });
  return headLeft ? beginCityMaterialOccurrence(next, cityId) : next;
}

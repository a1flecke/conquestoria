import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from './fixture-value';
import type { GameState, HexCoord, UnitType } from '@/core/types';
import { hexKey, mapNeighbors } from '@/systems/hex-utils';
import { AI_A, HUMAN_A } from './viewer-knowledge-fixtures';
import { owned, ownedDiplomacy } from './owned-state';

// #1355: shared fixture -- a hostile major civ's fleet around one of the viewer's coastal cities.
export function ring(state: GameState, center: HexCoord): { adjacent: HexCoord[]; outer: HexCoord[] } {
  const adjacent = mapNeighbors(state.map, center);
  const outer = adjacent.flatMap(n => mapNeighbors(state.map, n))
    .filter(c => !(c.q === center.q && c.r === center.r) && !adjacent.some(a => a.q === c.q && a.r === c.r));
  return { adjacent, outer };
}

export function addShip(state: WorkingState, owner: string, type: UnitType, position: HexCoord, id: string): void {
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).terrain = 'ocean';
  state.units[id] = {
    id, type, owner, position, movementPointsLeft: 4, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false,
  } as GameState['units'][string];
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
}

export function declareWar(state: GameState, a: string, b: string): void {
  ownedDiplomacy(owned(state.civilizations, a)).atWarWith = [b];
  ownedDiplomacy(owned(state.civilizations, b)).atWarWith = [a];
}

/** A major-civ blockade of `cityId` by AI_A: two frigates, one adjacent. */
export function blockadeByMajorCiv(state: WorkingState, cityId: string, prefix = 'ship'): void {
  const city = state.cities[cityId];
  const { adjacent, outer } = ring(state, fixtureValue(city).position);
  addShip(state, AI_A, 'frigate', fixtureValue(adjacent[0]), `${prefix}-1`);
  addShip(state, AI_A, 'frigate', fixtureValue(outer[0]), `${prefix}-2`);
  declareWar(state, HUMAN_A, AI_A);
}

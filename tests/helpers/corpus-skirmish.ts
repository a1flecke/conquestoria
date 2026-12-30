/**
 * #2305: seeded openings for the two families a short campaign may never offer. A 40-round world has rarely put two
 * enemies side by side or researched past its first unit, so both are set up here instead of left to chance.
 */
import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { GameState, HexCoord, UnitType } from '@/core/types';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { makeMajorPeace } from '@/domain/diplomacy/diplomacy.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildSpawnPlacementIndex, isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import { owned } from './owned-state';
import { setTileVisibility } from './viewer-knowledge-fixtures';

function livingMajors(state: GameState): string[] {
  return Object.values(state.civilizations)
    .filter(civ => isMajorCivOwner(civ.id) && !civ.isEliminated)
    .map(civ => civ.id)
    .sort();
}

/** Puts a fresh unit of `ownerId` on the first legal tile of `coords`, if any. */
function placeFirst(state: WorkingState, ownerId: string, unitType: UnitType, coords: readonly HexCoord[]): boolean {
  const index = buildSpawnPlacementIndex(state, ownerId);
  const coord = coords.find(candidate => isLegalSpawnTile(state, { unitType, ownerId, stacking: 'empty-only' }, candidate, index));
  if (!coord) return false;
  const unit = createUnit(unitType, ownerId, coord, state.idCounters);
  state.units[unit.id] = unit;
  owned(state.civilizations, ownerId).units.push(unit.id);
  return true;
}

function citiesOf(state: GameState, ownerId: string) {
  return Object.values(state.cities)
    .filter(city => city.owner === ownerId)
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** A fresh warrior of each major beside an enemy unit it can see, and another at an enemy city's gate. The caller declares the wars. */
export function skirmishVariant(atWar: GameState): GameState {
  const state = workingStateOf(structuredClone(atWar));
  for (const ownerId of livingMajors(state)) {
    const rivals = livingMajors(state).filter(id => id !== ownerId);
    const enemies = Object.values(state.units)
      .filter(unit => rivals.includes(unit.owner) && !unit.transportId && !unit.airBase)
      .sort((left, right) => left.id.localeCompare(right.id));
    for (const enemy of enemies) {
      if (!placeFirst(state, ownerId, 'warrior', mapNeighbors(state.map, enemy.position))) continue;
      setTileVisibility(state, ownerId, enemy.position, 'visible');
      break;
    }
    for (const city of rivals.flatMap(id => citiesOf(state, id))) {
      if (!placeFirst(state, ownerId, 'warrior', mapNeighbors(state.map, city.position))) continue;
      setTileVisibility(state, ownerId, city.position, 'visible');
      break;
    }
  }
  return state;
}

/**
 * One major with an army beside its capital that dwarfs a rival it is at peace with and can see. The research era is
 * the caller's (`tributeEraVariant`), so tribute is offered on the strength set up here, not on campaign chance.
 */
export function overlordVariant(tributeEra: GameState): GameState {
  const [ownerId, targetId] = livingMajors(tributeEra);
  if (!ownerId || !targetId) return tributeEra;
  const state = workingStateOf(makeMajorPeace(structuredClone(tributeEra), ownerId, targetId).state);
  const home = citiesOf(state, ownerId)[0];
  const seen = Object.values(state.units)
    .filter(unit => unit.owner === targetId && !unit.transportId && !unit.airBase)
    .sort((left, right) => left.id.localeCompare(right.id))[0];
  if (!home || !seen) return state;
  const civ = owned(state.civilizations, ownerId);
  civ.knownCivilizations = [...new Set([...(civ.knownCivilizations ?? []), targetId])];
  owned(civ, 'diplomacy').relationships = { ...civ.diplomacy.relationships, [targetId]: 0 };
  setTileVisibility(state, ownerId, seen.position, 'visible');
  const ground = mapHexesInRange(state.map, home.position, 6);
  for (let count = 0; count < 16; count += 1) placeFirst(state, ownerId, 'swordsman', ground);
  return state;
}

/** A warrior of each major standing in its own city, with the next unit's technology and the gold to pay for it. */
export function upgradeVariant(snapshot: GameState): GameState {
  const state = workingStateOf(structuredClone(snapshot));
  const warrior = TRAINABLE_UNITS.find(entry => entry.type === 'warrior')!;
  const target = TRAINABLE_UNITS.find(entry => entry.type === warrior.upgradesTo as UnitType)!;
  for (const ownerId of livingMajors(state)) {
    const civ = owned(state.civilizations, ownerId);
    const city = Object.values(state.cities)
      .filter(candidate => candidate.owner === ownerId)
      .sort((left, right) => left.id.localeCompare(right.id))[0];
    if (!city) continue;
    civ.gold = Math.max(civ.gold, 10_000);
    const tech = target.techRequired;
    if (tech && !civ.techState.completed.includes(tech)) {
      civ.techState.completed = [...civ.techState.completed, tech];
      // A tech granted outright leaves research and the queue, as the real completion path does.
      civ.techState.researchQueue = civ.techState.researchQueue.filter(id => id !== tech);
      if (civ.techState.currentResearch === tech) {
        civ.techState.currentResearch = null;
        civ.techState.researchProgress = 0;
      }
    }
    const unit = createUnit('warrior', ownerId, city.position, state.idCounters);
    state.units[unit.id] = unit;
    civ.units.push(unit.id);
  }
  return state;
}

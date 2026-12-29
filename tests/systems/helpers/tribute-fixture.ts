import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, UnitType } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

// #1334: shared fixture for the tribute tests (a strong demander facing a weaker target it can see).
export const DEMANDER = 'player';
export const TARGET = 'ai-1';
export const TARGET_SPOT = { q: 8, r: 4 };
export const HIDDEN_SPOT = { q: 14, r: 10 };

export const techsThroughEra = (era: number) => TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);

export function addUnit(state: WorkingState, owner: string, type: UnitType, position: { q: number; r: number }, id: string) {
  const unit = createUnit(type, owner, position, state.idCounters);
  unit.id = id;
  state.units[id] = unit;
  owned(state.civilizations, owner).units.push(id);
  return unit;
}

/** A demander far stronger than a target it can see, both met, at peace, era 3. */
export function makeTributeState(): WorkingState {
  const state = createNewGame(undefined, 'diplomacy-tribute', 'small');
  state.turn = 20;
  const demander = owned(state.civilizations, DEMANDER);
  const target = owned(state.civilizations, TARGET);
  owned(fixtureValue(demander), 'techState').completed = techsThroughEra(3);
  fixtureValue(demander).knownCivilizations = [TARGET];
  fixtureValue(target).knownCivilizations = [DEMANDER];
  ownedDiplomacy(fixtureValue(demander)).relationships[TARGET] = 0;
  ownedDiplomacy(fixtureValue(target)).relationships[DEMANDER] = 0;
  fixtureValue(demander).gold = 100;
  fixtureValue(target).gold = 100;
  for (let i = 0; i < 6; i++) addUnit(state, DEMANDER, 'swordsman', { q: 1 + i, r: 1 }, `tribute-own-${i}`);
  const seen = addUnit(state, TARGET, 'warrior', TARGET_SPOT, 'tribute-target-seen');
  owned(demander, 'visibility').tiles[hexKey(seen.position)] = 'visible';
  return state;
}


/** The target can see the demander's units (so its own perception of the demander is usable). */
export function letTargetSeeDemander(state: GameState): void {
  for (const id of fixtureValue(state.civilizations[DEMANDER]).units) {
    owned(owned(state.civilizations, TARGET), 'visibility').tiles[hexKey(fixtureValue(state.units[id]).position)] = 'visible';
  }
}

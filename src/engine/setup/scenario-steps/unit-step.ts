import { draftOf } from '@/kernel/immutability';
import type { GameState, Unit } from '@/core/types';
import { createUnit } from '@/systems/unit-lifecycle';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { hexKey } from '@/kernel/hex-utils';
import { ScenarioError, type UnitStep } from '@/engine/setup/scenario-types';
import { withUnit } from '@/systems/unit-record';
import { withMajorCiv } from '@/systems/civilization-liveness';

export function applyUnitStep(state: GameState, step: UnitStep): GameState {
  const civ = state.civilizations[step.civId];
  if (!civ) throw new ScenarioError(`Unknown civId "${step.civId}" in unit step`);

  const key = hexKey(step.position);
  if (!state.map.tiles[key]) throw new ScenarioError(`Invalid coordinate ${key} in unit step`);

  if (!step.unsafe) {
    const occupant = Object.values(state.units).find(unit => hexKey(unit.position) === key);
    if (occupant) {
      throw new ScenarioError(`Tile ${key} already occupied by unit "${occupant.id}" (pass unsafe: true to override)`);
    }
  }

  const civDef = resolveCivDefinition(state, civ.civType);
  const idCounters = draftOf(state.idCounters);
  const unit: Unit = { ...createUnit(step.type, step.civId, step.position, idCounters, civDef?.bonusEffect), ...step.overrides };

  return {
    ...withMajorCiv(withUnit(state, unit), step.civId, current => ({ ...current, units: [...current.units, unit.id] })),
    idCounters,
  };
}

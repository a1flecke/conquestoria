import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import {
  visibleUnitEntriesAtKey,
  visibleHostileUnitEntriesAtKey,
  selectDefenderEntryAtKey,
} from '@/application/map-intents/hex-defender-selection';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';

function setup(): WorkingState {
  return createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'hex-defender-selection-test', seed: 'hex-defender-selection-test' });
}

function setTerrain(state: GameState, position: HexCoord, terrain: 'ocean' | 'plains'): void {
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).terrain = terrain;
}

function placeUnit(state: WorkingState, civId: string, type: UnitType, position: HexCoord): Unit {
  const unit = createUnit(type, civId, position, state.idCounters);
  state.units[unit.id] = unit;
  owned(state.civilizations, civId).units.push(unit.id);
  return unit;
}

describe('visibleUnitEntriesAtKey / visibleHostileUnitEntriesAtKey', () => {
  it('excludes a concealed enemy submarine', () => {
    const state = setup();
    state.currentPlayer = 'player';
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });

    const entries = visibleUnitEntriesAtKey(state, hexKey(sub.position));

    expect(entries.some(([id]) => id === sub.id)).toBe(false);
  });

  it('includes a detected enemy submarine', () => {
    const state = setup();
    state.currentPlayer = 'player';
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    placeUnit(state, 'player', 'galley', { q: 1, r: 0 });
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(sub.position)] = 'visible';

    const entries = visibleHostileUnitEntriesAtKey(state, hexKey(sub.position));

    expect(entries.some(([id]) => id === sub.id)).toBe(true);
  });

  it('always includes the current player\'s own submarine', () => {
    const state = setup();
    state.currentPlayer = 'player';
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'player', 'submarine', { q: 0, r: 0 });

    const entries = visibleUnitEntriesAtKey(state, hexKey(sub.position));

    expect(entries.some(([id]) => id === sub.id)).toBe(true);
  });

  it('excludes dead and non-finite-health units at the key', () => {
    const state = setup();
    state.currentPlayer = 'player';
    setTerrain(state, { q: 0, r: 0 }, 'plains');
    const dead = placeUnit(state, 'player', 'warrior', { q: 0, r: 0 });
    state.units[dead.id] = { ...dead, health: 0 };

    const entries = visibleUnitEntriesAtKey(state, hexKey(dead.position));
    expect(entries.some(([id]) => id === dead.id)).toBe(false);
  });
});

describe('selectDefenderEntryAtKey', () => {
  it('names a loaded enemy transport, not the troops aboard, as the defender of its tile', () => {
    const state = setup();
    state.currentPlayer = 'player';
    const at = { q: 0, r: 0 };
    setTerrain(state, at, 'ocean');
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(at)] = 'visible';
    const hull = placeUnit(state, 'ai-1', 'transport', at);
    const rider = placeUnit(state, 'ai-1', 'musketeer', at);
    state.units[hull.id] = { ...hull, cargoUnitIds: [rider.id] };
    state.units[rider.id] = { ...rider, transportId: hull.id };

    expect(selectDefenderEntryAtKey(state, hexKey(at))?.[0]).toBe(hull.id);
  });
});

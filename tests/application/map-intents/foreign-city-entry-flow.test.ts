import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { beginConfirmedForeignCityEntry } from '@/application/map-intents/foreign-city-entry-flow';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeForeignCityEntryState(): GameState {
  const state = createNewGame(undefined, 'foreign-city-entry-flow', 'small');
  state.currentPlayer = 'player';
  const attacker = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'warrior')!;
  state.units['unit-1'] = {
    ...attacker,
    id: 'unit-1',
    owner: 'player',
    position: { q: 0, r: 0 },
    movementPointsLeft: 2,
    hasMoved: false,
  };
  owned(state.civilizations, 'player').units = ['unit-1'];
  const survivalSettler = createUnit('settler', 'player', { q: 0, r: 1 }, state.idCounters);
  survivalSettler.id = 'player-survival-settler';
  survivalSettler.hasActed = true;
  survivalSettler.movementPointsLeft = 0;
  state.units[survivalSettler.id] = survivalSettler;
  owned(state.civilizations, 'player').units.push(survivalSettler.id);
  state.cities.athens = {
    ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()),
    id: 'athens',
    name: 'Athens',
    owner: 'ai-1',
    position: { q: 1, r: 0 },
    population: 1,
    ownedTiles: [{ q: 1, r: 0 }],
  };
  owned(state.civilizations, 'ai-1').cities = ['athens'];
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];
  return state;
}

describe('foreign-city-entry-flow', () => {
  it('declares bilateral war and begins city assault only after confirmation', () => {
    const state = makeForeignCityEntryState();
    const bus = new EventBus();
    const warDeclared = vi.fn();
    const moved = vi.fn();
    bus.on('diplomacy:war-declared', warDeclared);
    bus.on('unit:move', moved);

    const result = beginConfirmedForeignCityEntry(state, 'unit-1', 'athens', bus);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fixtureValue(result.state.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
    expect(fixtureValue(result.state.civilizations['ai-1']).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(result.state.units['unit-1']).position).toEqual({ q: 1, r: 0 });
    expect(result.pending.cityId).toBe('athens');
    expect(warDeclared).toHaveBeenCalledWith({ attackerId: 'player', defenderId: 'ai-1', opponentKind: 'major' });
    expect(moved).toHaveBeenCalledOnce();
  });

  it('does not duplicate war declarations when already at war', () => {
    const state = makeForeignCityEntryState();
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    const bus = new EventBus();
    const warDeclared = vi.fn();
    bus.on('diplomacy:war-declared', warDeclared);

    const result = beginConfirmedForeignCityEntry(state, 'unit-1', 'athens', bus);

    expect(fixtureValue(result.state.civilizations.player).diplomacy.atWarWith).toEqual(['ai-1']);
    expect(fixtureValue(result.state.civilizations['ai-1']).diplomacy.atWarWith).toEqual(['player']);
    expect(warDeclared).not.toHaveBeenCalled();
  });

  it('recognizes symmetric atWarWith when only the defender lists the attacker', () => {
    const state = makeForeignCityEntryState();
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    const bus = new EventBus();
    const warDeclared = vi.fn();
    bus.on('diplomacy:war-declared', warDeclared);

    beginConfirmedForeignCityEntry(state, 'unit-1', 'athens', bus);
    expect(warDeclared).not.toHaveBeenCalled();
  });
});


it('rejects a vassal independent declaration through the confirmed map-entry flow (#910)', () => {
  const state = makeForeignCityEntryState();
  ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.overlord = 'ai-1';
  const bus = new EventBus(); const war = vi.fn(); bus.on('diplomacy:war-declared', war);
  const result = beginConfirmedForeignCityEntry(state, 'unit-1', 'athens', bus);
  expect(result.ok).toBe(false);
  expect(result.state).toBe(state);
  expect(war).not.toHaveBeenCalled();
});

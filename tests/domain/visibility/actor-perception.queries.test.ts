import { owned } from '../../helpers/owned-state';
import { describe, expect, it } from 'vitest';
import type { GameMap, HexCoord, Unit } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { decayRememberedConfidence, perceiveLocally } from '@/domain/visibility/actor-perception.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';

describe('actor perception', () => {
  const sensing = (state: { map: GameMap; units: Record<string, Unit> }, origins: HexCoord[], radius: number) =>
    perceiveLocally('beast', state.map, Object.values(state.units), {
      actorId: 'lair-1', origins, radius, isOwn: owner => owner === 'beasts',
    }).foreignUnits.map(unit => unit.id);

  function worldWith(...placed: Array<{ id: string; owner: string; q: number; transportId?: string }>) {
    const state = createNewGame(undefined, 'actor-perception', 'small');
    owned(state, 'map').wrapsHorizontally = true;
    state.units = {};
    for (const { id, owner, q, transportId } of placed) {
      state.units[id] = { ...createUnit('warrior', owner, { q, r: 0 }, state.idCounters), id, transportId };
    }
    return state;
  }

  it('senses across the map seam, from any of its origins, in world order', () => {
    const state = worldWith({ id: 'far-side', owner: 'player', q: -1 }, { id: 'near', owner: 'player', q: 0 }, { id: 'out', owner: 'player', q: 5 });
    owned(state.units, 'far-side').position = { q: state.map.width - 1, r: 0 };

    expect(sensing(state, [{ q: 0, r: 0 }], 1)).toEqual(['far-side', 'near']);
    expect(sensing(state, [{ q: 0, r: 0 }, { q: 6, r: 0 }], 1)).toEqual(['far-side', 'near', 'out']);
    expect(sensing(state, [], 1)).toEqual([]);
  });

  it('leaves out its own side and cargo aboard a transport', () => {
    const state = worldWith({ id: 'own', owner: 'beasts', q: 0 }, { id: 'aboard', owner: 'player', q: 0, transportId: 'ship' });

    expect(sensing(state, [{ q: 0, r: 0 }], 2)).toEqual([]);
  });

  it('decays remembered confidence over six rounds with bounded inputs', () => {
    expect(decayRememberedConfidence(-2)).toBe(1);
    expect(decayRememberedConfidence(0)).toBe(1);
    expect(decayRememberedConfidence(3)).toBe(0.5);
    expect(decayRememberedConfidence(6)).toBe(0);
    expect(decayRememberedConfidence(20)).toBe(0);
    expect(decayRememberedConfidence(Number.NaN)).toBe(0);
  });
});

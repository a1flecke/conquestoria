import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { isHostileOwnerTo } from '@/domain/civs/owner-hostility.queries';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('isHostileOwnerTo', () => {
  it('uses world-actor and diplomacy hostility without treating neutral civs as hostile', () => {
    const state = createNewGame(undefined, 'owner-hostility', 'small');

    expect(isHostileOwnerTo(state, 'player', 'barbarian')).toBe(true);
    expect(isHostileOwnerTo(state, 'player', 'beasts')).toBe(true);
    expect(isHostileOwnerTo(state, 'player', 'ai-1')).toBe(false);

    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    expect(isHostileOwnerTo(state, 'player', 'ai-1')).toBe(true);
  });

  it('honors minor-civilization hostility regardless of which side is evaluating it', () => {
    const state = createNewGame(undefined, 'owner-hostility-minor', 'small');
    const minorCivId = Object.keys(state.minorCivs)[0]!;
    ownedDiplomacy(fixtureValue(state.minorCivs[minorCivId])).atWarWith = ['player'];

    expect(isHostileOwnerTo(state, 'player', minorCivId)).toBe(true);
    expect(isHostileOwnerTo(state, minorCivId, 'player')).toBe(true);
  });

  it('returns false when either major civilization is eliminated even if atWarWith is stale', () => {
    const state = createNewGame(undefined, 'owner-hostility-elim', 'small');
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    expect(isHostileOwnerTo(state, 'player', 'ai-1')).toBe(true);

    owned(state.civilizations, 'ai-1').isEliminated = true;
    expect(isHostileOwnerTo(state, 'player', 'ai-1')).toBe(false);

    owned(state.civilizations, 'ai-1').isEliminated = false;
    owned(state.civilizations, 'player').isEliminated = true;
    expect(isHostileOwnerTo(state, 'player', 'ai-1')).toBe(false);
    expect(isHostileOwnerTo(state, 'player', 'barbarian')).toBe(false);
    expect(isHostileOwnerTo(state, 'barbarian', 'player')).toBe(false);
    expect(isHostileOwnerTo(state, 'player', 'beasts')).toBe(false);
  });
});

import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { declareWar, makePeace } from '@/domain/diplomacy/diplomacy-war.commands';
import { isMinorCivHostileToOwner } from '@/domain/civs/minor-civ-hostility.queries';
import { replaceMinorCiv } from '@/domain/civs/minor-civ-record.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('minor civ war/peace bilateral updates', () => {
  it('uses bilateral war and active ally wars for minor-civ combat legality', () => {
    const state = createNewGame(undefined, 'mc-hostility-test', 'small');
    const mcId = Object.keys(state.minorCivs)[0]!;
    const aiId = Object.keys(state.civilizations).find(id => id !== 'player')!;

    expect(isMinorCivHostileToOwner(state, mcId, 'player')).toBe(false);
    replaceMinorCiv(state, mcId, { diplomacy: declareWar(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    expect(isMinorCivHostileToOwner(state, mcId, 'player')).toBe(true);

    replaceMinorCiv(state, mcId, { diplomacy: makePeace(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    owned(state.minorCivs, mcId).chainStatusByCiv.player = {
      chainId: 'ally-chain',
      status: 'allied',
      statusTurn: state.turn,
      earnedTurn: state.turn,
    };
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push(aiId);
    expect(isMinorCivHostileToOwner(state, mcId, aiId)).toBe(true);

    // Bilateral: even if only aiId records war with the minor civ's ally, the minor civ is hostile to aiId.
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith.push('player');
    expect(isMinorCivHostileToOwner(state, mcId, aiId)).toBe(true);

    owned(state.civilizations, 'player').isEliminated = true;
    expect(isMinorCivHostileToOwner(state, mcId, aiId)).toBe(false);
  });

  it('declaring war on MC updates both MC and player diplomacy', () => {
    const state = createNewGame(undefined, 'mc-war-test', 'small');
    const mcEntries = Object.entries(state.minorCivs);
    expect(mcEntries.length).toBeGreaterThan(0);

    const [mcId] = fixtureValue(mcEntries[0]);
    const playerCiv = owned(state.civilizations, 'player');

    // Declare war: update both sides
    replaceMinorCiv(state, mcId, { diplomacy: declareWar(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    fixtureValue(playerCiv).diplomacy = draftOf(declareWar(fixtureValue(playerCiv).diplomacy, mcId, state.turn));

    expect(fixtureValue(state.minorCivs[mcId]).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(playerCiv).diplomacy.atWarWith).toContain(mcId);
  });

  it('making peace with MC updates both MC and player diplomacy', () => {
    const state = createNewGame(undefined, 'mc-peace-test', 'small');
    const mcEntries = Object.entries(state.minorCivs);
    const [mcId] = fixtureValue(mcEntries[0]);
    const playerCiv = owned(state.civilizations, 'player');

    // Start at war
    replaceMinorCiv(state, mcId, { diplomacy: declareWar(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    fixtureValue(playerCiv).diplomacy = draftOf(declareWar(fixtureValue(playerCiv).diplomacy, mcId, state.turn));

    // Make peace: update both sides
    replaceMinorCiv(state, mcId, { diplomacy: makePeace(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    fixtureValue(playerCiv).diplomacy = draftOf(makePeace(fixtureValue(playerCiv).diplomacy, mcId, state.turn));

    expect(fixtureValue(state.minorCivs[mcId]).diplomacy.atWarWith).not.toContain('player');
    expect(fixtureValue(playerCiv).diplomacy.atWarWith).not.toContain(mcId);
  });

  it('returns false for war and hostility when the minor civ is destroyed or the major civ is eliminated', async () => {
    const state = createNewGame(undefined, 'mc-destroyed-test', 'small');
    const mcId = Object.keys(state.minorCivs)[0]!;
    replaceMinorCiv(state, mcId, { diplomacy: declareWar(fixtureValue(state.minorCivs[mcId]).diplomacy, 'player', state.turn) });
    expect(isMinorCivHostileToOwner(state, mcId, 'player')).toBe(true);

    replaceMinorCiv(state, mcId, { isDestroyed: true });
    expect(isMinorCivHostileToOwner(state, mcId, 'player')).toBe(false);

    replaceMinorCiv(state, mcId, { isDestroyed: false });
    owned(state.civilizations, 'player').isEliminated = true;
    expect(isMinorCivHostileToOwner(state, mcId, 'player')).toBe(false);

    const { endMinorCivQuestForWar } = await import('@/domain/civs/minor-civ-record.commands');
    const minor = fixtureValue(state.minorCivs[mcId]);
    const ended = endMinorCivQuestForWar(
      { ...minor, chainStatusByCiv: { player: { chainId: 'c1', status: 'allied', statusTurn: 1, earnedTurn: 1 } } },
      'player',
      Number.NaN,
    );
    expect(ended.minor.chainStatusByCiv.player?.statusTurn).toBe(0);
    expect(ended.minor.questCooldownUntilByCiv.player).toBe(3);

    const otherMcId = Object.keys(state.minorCivs)[1];
    if (otherMcId) {
      owned(state.civilizations, 'player').isEliminated = false;
      owned(state.minorCivs, mcId).chainStatusByCiv.player = {
        chainId: 'ally-chain',
        status: 'allied',
        statusTurn: 1,
        earnedTurn: 1,
      };
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [otherMcId];
      replaceMinorCiv(state, otherMcId, { isDestroyed: true });
      expect(isMinorCivHostileToOwner(state, mcId, otherMcId)).toBe(false);
    }
  });
});

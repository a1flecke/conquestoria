import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { initializeLegacyOpponentChallenge, normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

describe('legacy opponent challenge migration', () => {
  it('initializes the selected challenge and exactly two grace rounds', () => {
    const legacy = createNewGame(undefined, 'legacy-challenge-grace', 'small');
    delete legacy.opponentChallenge;

    const migrated = initializeLegacyOpponentChallenge(normalizeLoadedState(legacy), 'explorer');

    expect(migrated.opponentChallenge).toBe('explorer');
    expect(migrated.pendingOpponentChallenge).toBeUndefined();
    expect(migrated.opponentAI?.migrationGraceRoundsRemaining).toBe(2);
  });

  it('preserves research, queues, units, cities, wars, resources, and save identity', () => {
    const created = createNewGame(undefined, 'legacy-challenge-content', 'small');
    delete created.opponentChallenge;
    owned(owned(created.civilizations, 'player'), 'techState').completed = ['fire'];
    owned(owned(created.civilizations, 'player'), 'techState').currentResearch = 'writing';
    owned(owned(created.civilizations, 'player'), 'techState').researchProgress = 9;
    owned(owned(created.civilizations, 'player'), 'techState').researchQueue = ['wheel'];
    ownedDiplomacy(owned(created.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(created.civilizations, 'ai-1')).atWarWith = ['player'];
    // Like every production caller, the challenge is chosen for a save the load path has already normalized.
    const legacy = normalizeLoadedState(created);
    const before = {
      gameId: legacy.gameId,
      gameTitle: legacy.gameTitle,
      tech: structuredClone(fixtureValue(legacy.civilizations.player).techState),
      units: structuredClone(legacy.units),
      cities: structuredClone(legacy.cities),
      wars: [...fixtureValue(legacy.civilizations.player).diplomacy.atWarWith],
      resources: Object.fromEntries(
        Object.entries(legacy.map.tiles).map(([key, tile]) => [key, tile.resource]),
      ),
    };

    const migrated = initializeLegacyOpponentChallenge(legacy, 'veteran');

    expect(migrated.gameId).toBe(before.gameId);
    expect(migrated.gameTitle).toBe(before.gameTitle);
    expect(fixtureValue(migrated.civilizations.player).techState).toEqual(before.tech);
    expect(migrated.units).toEqual(before.units);
    expect(migrated.cities).toEqual(before.cities);
    expect(fixtureValue(migrated.civilizations.player).diplomacy.atWarWith).toEqual(before.wars);
    expect(before.wars).toEqual(['ai-1']);
    expect(before.tech).toMatchObject({ currentResearch: 'writing', researchProgress: 9, researchQueue: ['wheel'] });
    expect(Object.fromEntries(
      Object.entries(migrated.map.tiles).map(([key, tile]) => [key, tile.resource]),
    )).toEqual(before.resources);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { MusicDirector } from '../../../src/adapters/audio/music-director';
import { worldAgeFromNumber } from '@/domain/civs/era.queries';
import { makeLoader, makeMixer } from './helpers/music-director-fixture';

describe('MusicDirector crisis snapshot', () => {
  let mixer: ReturnType<typeof makeMixer>;
  let loader: ReturnType<typeof makeLoader>;
  let director: MusicDirector;

  beforeEach(() => {
    mixer = makeMixer();
    loader = makeLoader();
    director = new MusicDirector(mixer, loader);
  });

  it('resolves to unrest snapshot when a crisis is active for the current player, at peace otherwise', () => {
    director.handleEraAdvanced({ era: worldAgeFromNumber(1), civType: 'rome' });
    expect(director.resolveSnapshot()).toBe('peace');

    director.setCrisisActiveForCurrentPlayer(true);
    expect(director.resolveSnapshot()).toBe('unrest');

    director.setCrisisActiveForCurrentPlayer(false);
    expect(director.resolveSnapshot()).toBe('peace');
  });

  it('at-war priority is unchanged: still resolves at-war even with an active crisis', () => {
    director.handleWarDeclared({ aggressor: 'player', defender: 'enemy', opponentKind: 'major' });
    director.setCrisisActiveForCurrentPlayer(true);
    expect(director.resolveSnapshot()).toBe('at-war');
  });

});

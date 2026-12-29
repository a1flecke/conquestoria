import { owned } from '../../helpers/owned-state';
import { isThreatenedByVisibleHostiles } from '@/domain/units/movement-safety.queries';
import { makeAutoExploreFixture } from '../../systems/helpers/auto-explore-fixture';

describe('movement-safety', () => {
  it('treats at-war major civ units as hostile threats', () => {
    const { state } = makeAutoExploreFixture({ majorWarNorth: true });

    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(true);
  });

  it('does not treat neutral major civ units as hostile threats', () => {
    const { state } = makeAutoExploreFixture({ neutralScoutNorth: true });

    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);
  });

  it('does not treat minor civ units as hostile threats unless they are at war', () => {
    const peaceful = makeAutoExploreFixture({ minorCivNorth: true, minorCivAtWar: false });
    const wartime = makeAutoExploreFixture({ minorCivNorth: true, minorCivAtWar: true });

    expect(isThreatenedByVisibleHostiles(peaceful.state, 'player', { q: 2, r: 1 })).toBe(false);
    expect(isThreatenedByVisibleHostiles(wartime.state, 'player', { q: 2, r: 1 })).toBe(true);
  });

  it('treats visible pirate units as hostile threats without diplomacy state', () => {
    const { state } = makeAutoExploreFixture();
    state.units['pirate-scout'] = {
      id: 'pirate-scout',
      type: 'warrior',
      owner: 'pirate-7',
      position: { q: 3, r: 1 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,1'] = 'visible';

    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(true);
  });

  it('treats visible crisis-force units as hostile threats without diplomacy state', () => {
    const { state } = makeAutoExploreFixture();
    state.units['crisis-scout'] = {
      id: 'crisis-scout',
      type: 'warrior',
      owner: 'crisis-force',
      position: { q: 3, r: 1 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,1'] = 'visible';

    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(true);
  });

  it('ignores dead, embarked, air-based, and eliminated-civ units as hostile threats', () => {
    const { state } = makeAutoExploreFixture({ majorWarNorth: true });
    const enemy = Object.values(state.units).find(u => u.owner !== 'player')!;
    owned(state.units, enemy.id).health = 0;
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);

    owned(state.units, enemy.id).health = 100;
    owned(state.units, enemy.id).transportId = 'carrier-1';
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);

    owned(state.units, enemy.id).transportId = undefined;
    owned(state.units, enemy.id).airBase = { kind: 'city', cityId: 'c1' };
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);

    owned(state.units, enemy.id).airBase = undefined;
    owned(state.civilizations, enemy.owner).isEliminated = true;
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);

    owned(state.civilizations, enemy.owner).isEliminated = false;
    owned(state.civilizations, 'player').isEliminated = true;
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(false);

    owned(state.civilizations, 'player').isEliminated = false;
    owned(owned(state.civilizations, 'player'), 'diplomacy').atWarWith = [];
    owned(owned(state.civilizations, enemy.owner), 'diplomacy').atWarWith = ['player'];
    expect(isThreatenedByVisibleHostiles(state, 'player', { q: 2, r: 1 })).toBe(true);
  });
});

import { workingStateOf } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { updateVisibility } from '@/domain/visibility/sight.commands';
import { hasDiscoveredCity, hasDiscoveredMinorCiv, hasMetCivilization } from '@/domain/visibility/contact.queries';
import { withCivilizationContact, withCivilizationContactsFromVisibility } from '@/domain/visibility/contact.commands';
import { makeBreakawayFixture } from '../../systems/helpers/breakaway-fixture';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

describe('discovery-system', () => {
  it('treats a civ as met after one of its city tiles has been explored', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 10, includeThirdCiv: true });
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['4,0'] = 'fog';

    expect(hasMetCivilization(state, 'player', breakawayId)).toBe(true);
  });

  it('does not treat an unseen rival as met when relationship data exists but no contact exists', () => {
    const { state } = makeBreakawayFixture({ breakawayStartedTurn: 10, includeThirdCiv: true });

    expect(hasMetCivilization(state, 'player', 'outsider')).toBe(false);
  });

  it('treats a minor civ as discovered only after its city tile is visible or fogged', () => {
    const { state } = makeBreakawayFixture({ breakawayStartedTurn: 10 });
    state.minorCivs = {
      'mc-sparta': {
        id: 'mc-sparta',
        definitionId: 'sparta',
        cityId: 'mc-city',
        units: [],
        diplomacy: fixtureValue(state.civilizations.player).diplomacy,
        activeQuests: {},
        chainStatusByCiv: {},
        questCooldownUntilByCiv: {},
        lastNotifiedStatusByCiv: {},
        isDestroyed: false,
        garrisonCooldown: 0,
        lastEraUpgrade: 0,
      },
    };
    state.cities['mc-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'mc-city',
      owner: 'mc-sparta',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };

    expect(hasDiscoveredMinorCiv(state, 'player', 'mc-sparta')).toBe(false);

    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';
    expect(hasDiscoveredMinorCiv(state, 'player', 'mc-sparta')).toBe(true);
  });

  it('keeps a civilization known after first visible unit contact even after visibility is lost', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    state.units['unit-outsider'] = {
      id: 'unit-outsider',
      type: 'warrior',
      owner: 'outsider',
      position: { q: 2, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state.civilizations, 'outsider').units = ['unit-outsider'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,0'] = 'visible';

    const next = workingStateOf(withCivilizationContact(state, 'player', 'outsider').state);
    delete owned(owned(next.civilizations, 'player'), 'visibility').tiles['2,0'];

    expect(hasMetCivilization(next, 'player', 'outsider')).toBe(true);
  });

  it('persists contact immediately after a visibility refresh reveals a foreign unit', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    owned(state, 'map').tiles['1,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 1, r: 0 },
      owner: null,
    };
    owned(state, 'map').tiles['2,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 2, r: 0 },
      owner: 'outsider',
    };
    state.units['unit-outsider'] = {
      id: 'unit-outsider',
      type: 'warrior',
      owner: 'outsider',
      position: { q: 2, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state.civilizations, 'outsider').units = ['unit-outsider'];
    owned(state.civilizations, 'player').units = [];

    const spottingScout = {
      id: 'unit-player-scout',
      type: 'scout' as const,
      owner: 'player',
      position: { q: 1, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };

    owned(state.civilizations, 'player').visibility = draftOf(updateVisibility(fixtureValue(state.civilizations.player).visibility, [spottingScout], state.map).visibility);

    expect(fixtureValue(state.civilizations.player).knownCivilizations ?? []).not.toContain('outsider');

    const next = withCivilizationContactsFromVisibility(state, 'player').state;

    expect(hasMetCivilization(next, 'player', 'outsider')).toBe(true);
    expect(fixtureValue(next.civilizations.player).knownCivilizations).toContain('outsider');
  });

  it('returns a first-contact transition only when contact is newly recorded', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    state.cities['outsider-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'outsider-city',
      owner: 'outsider',
      name: 'Outsider Camp',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(state.civilizations, 'outsider').cities = ['outsider-city'];
    owned(state, 'map').tiles['6,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 6, r: 0 },
      owner: 'outsider',
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'visible';
    owned(state.civilizations, 'player').knownCivilizations = [];
    owned(state.civilizations, 'outsider').knownCivilizations = [];

    const first = withCivilizationContactsFromVisibility(state, 'player');
    const second = withCivilizationContactsFromVisibility(first.state, 'player');

    expect(first.contacts).toContainEqual({ civA: 'player', civB: 'outsider' });
    expect(second.contacts).toEqual([]);
  });

  it('leaves a pair that already lists each other untouched, and still repairs a one-sided list (#1934)', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    const playerKnown = fixtureValue(state.civilizations.player).knownCivilizations;
    const outsiderKnown = fixtureValue(state.civilizations.outsider).knownCivilizations;

    const untouched = withCivilizationContactsFromVisibility(state, 'player');
    expect(untouched.contacts).toEqual([]);
    expect(fixtureValue(untouched.state.civilizations.player).knownCivilizations).toBe(playerKnown);
    expect(fixtureValue(untouched.state.civilizations.outsider).knownCivilizations).toBe(outsiderKnown);
    expect(playerKnown).toEqual(['outsider']);
    expect(outsiderKnown).toEqual(['player']);

    owned(state.civilizations, 'outsider').knownCivilizations = undefined;
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['outsider'];
    const synced = withCivilizationContactsFromVisibility(state, 'player');
    expect(synced.contacts).toEqual([]);
    expect(fixtureValue(synced.state.civilizations.outsider).knownCivilizations).toEqual(['player']);
  });

  it('does not return first-contact when the other civ already knows the viewer', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    state.units['unit-outsider'] = {
      id: 'unit-outsider',
      type: 'warrior',
      owner: 'outsider',
      position: { q: 2, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state.civilizations, 'outsider').units = ['unit-outsider'];
    owned(state.civilizations, 'outsider').knownCivilizations = ['player'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,0'] = 'visible';

    const synced = withCivilizationContactsFromVisibility(state, 'player');
    expect(synced.contacts).toEqual([]);
    expect(fixtureValue(synced.state.civilizations.player).knownCivilizations).toContain('outsider');
  });

  it('does not lose first contact when visibility changes again before end turn', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    owned(state, 'map').tiles['0,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      owner: null,
    };
    owned(state, 'map').tiles['1,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 1, r: 0 },
      owner: null,
    };
    owned(state, 'map').tiles['2,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 2, r: 0 },
      owner: 'outsider',
    };
    state.units['unit-outsider'] = {
      id: 'unit-outsider',
      type: 'warrior',
      owner: 'outsider',
      position: { q: 2, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state.civilizations, 'outsider').units = ['unit-outsider'];
    owned(state.civilizations, 'player').units = [];

    const spottingScout = {
      id: 'unit-player-scout',
      type: 'scout' as const,
      owner: 'player',
      position: { q: 1, r: 0 },
      movementPointsLeft: 2,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    const retreatingScout = {
      ...spottingScout,
      position: { q: 0, r: 0 },
    };

    owned(state.civilizations, 'player').visibility = draftOf(updateVisibility(fixtureValue(state.civilizations.player).visibility, [spottingScout], state.map).visibility);
    const next = workingStateOf(withCivilizationContactsFromVisibility(state, 'player').state);
    owned(next.civilizations, 'player').visibility = draftOf(updateVisibility(fixtureValue(next.civilizations.player).visibility, [retreatingScout], next.map).visibility);

    expect(hasMetCivilization(next, 'player', 'outsider')).toBe(true);
  });

  it('does not treat a rival as met when their city tile is only in fog, not currently visible', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });

    // Set up outsider city at q:6,r:0 owned by 'outsider'
    state.cities['outsider-city'] = {
      ...fixtureValue(state.cities['city-border']),
      id: 'outsider-city',
      owner: 'outsider',
      name: 'Outsider Camp',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }, { q: 6, r: 1 }],
    };
    owned(state.civilizations, 'outsider').cities = ['outsider-city'];
    owned(state, 'map').tiles['6,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 6, r: 0 },
      owner: 'outsider',
    };
    owned(state, 'map').tiles['6,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 6, r: 1 },
      owner: 'outsider',
    };
    owned(state.civilizations, 'player').knownCivilizations = [];
    owned(state.civilizations, 'outsider').knownCivilizations = [];

    // Player explored the tile in the past — it is fogged, not currently visible
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['6,0'] = 'fog';

    const synced = withCivilizationContactsFromVisibility(state, 'player');

    expect(synced.contacts).toEqual([]);
    expect(hasMetCivilization(synced.state, 'player', 'outsider')).toBe(false);
  });

  it('does not treat city discovery as implied by civilization contact', () => {
    const { state, cityId } = makeBreakawayFixture({ includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = ['outsider'];

    state.cities['outsider-city'] = {
      ...fixtureValue(state.cities[cityId]),
      id: 'outsider-city',
      owner: 'outsider',
      name: 'Rome',
      position: { q: 6, r: 0 },
      ownedTiles: [{ q: 6, r: 0 }],
    };
    owned(state.civilizations, 'outsider').cities = ['outsider-city'];
    owned(state, 'map').tiles['6,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 6, r: 0 },
      owner: 'outsider',
    };

    expect(hasMetCivilization(state, 'player', 'outsider')).toBe(true);
    expect(hasDiscoveredCity(state, 'player', 'outsider-city')).toBe(false);
  });

  it('recognizes asymmetric war or treaty records on target diplomacy as current contact evidence', () => {
    const { state } = makeBreakawayFixture({ includeThirdCiv: true });
    owned(state.civilizations, 'player').knownCivilizations = [];
    owned(state.civilizations, 'outsider').knownCivilizations = [];
    expect(hasMetCivilization(state, 'player', 'outsider')).toBe(false);

    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = ['player'];
    expect(hasMetCivilization(state, 'player', 'outsider')).toBe(true);

    ownedDiplomacy(owned(state.civilizations, 'outsider')).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, 'outsider')).treaties = [
      { type: 'open_borders', civA: 'outsider', civB: 'player', turnsRemaining: 5 },
    ];
    expect(hasMetCivilization(state, 'player', 'outsider')).toBe(true);
  });
});

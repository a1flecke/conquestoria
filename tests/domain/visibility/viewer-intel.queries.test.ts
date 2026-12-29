import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { withCivilizationContactsFromVisibility } from '@/domain/visibility/contact.commands';
import type { GameState } from '@/core/types';
import {
  canInspectCityForViewer,
  canInspectTileOwnerForViewer,
  canInspectUnitForViewer,
  getOwnersWithVisibleTerritory,
  hasCurrentVisibleEvidence,
  shouldListMajorCivForViewer,
} from '@/domain/visibility/viewer-intel.queries';

function makeState(): WorkingState {
  return {
    currentPlayer: 'player',
    turn: 1,
    map: {
      width: 8,
      height: 8,
      wrapsHorizontally: false,
      rivers: [],
      tiles: {
        '2,2': {
          coord: { q: 2, r: 2 },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'rival',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
        '3,3': {
          coord: { q: 3, r: 3 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
    },
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        color: '#fff',
        isHuman: true,
        civType: 'generic',
        cities: [],
        units: [],
        techState: { completed: [], currentResearch: null, progress: {} },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, atWarWith: [], treaties: [] },
      },
      rival: {
        id: 'rival',
        name: 'Rival',
        color: '#f00',
        isHuman: false,
        civType: 'generic',
        cities: ['rival-city'],
        units: ['rival-unit'],
        techState: { completed: [], currentResearch: null, progress: {} },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, atWarWith: [], treaties: [] },
      },
    },
    cities: {
      'rival-city': {
        id: 'rival-city',
        name: 'Rival City',
        owner: 'rival',
        position: { q: 2, r: 2 },
        population: 1,
        production: 0,
        food: 0,
        buildings: [],
        currentProduction: null,
        productionQueue: [],
        workedTiles: [],
        ownedTiles: [{ q: 2, r: 2 }],
        foundedTurn: 1,
      },
    },
    units: {
      'rival-unit': {
        id: 'rival-unit',
        type: 'warrior',
        owner: 'rival',
        position: { q: 3, r: 3 },
        movementPointsLeft: 2,
        health: 100,
        experience: 0,
        hasMoved: false,
        hasActed: false,
      },
    },
  } as unknown as WorkingState;
}

describe('viewer intel', () => {
  it('an undetected submarine cannot identify an unmet rival or establish bilateral contact', () => {
    const state = makeState();
    const unit = owned(state.units, 'rival-unit');
    unit.type = 'submarine';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,3'] = 'visible';
    const contact = (s: GameState) => {
      const listed = shouldListMajorCivForViewer(s, 'player', 'rival');
      const { state: synced, contacts: events } = withCivilizationContactsFromVisibility(s, 'player');
      return { listed, events, remembered: fixtureValue(synced.civilizations.player).knownCivilizations ?? [] };
    };
    const absent = workingStateOf(state);
    delete absent.units[unit.id];
    owned(absent.civilizations, 'rival').units = [];
    expect(contact(structuredClone(state))).toEqual(contact(absent));
    unit.revealedThisTurn = true;
    expect(contact(state)).toEqual({
      listed: true, events: [{ civA: 'player', civB: 'rival' }], remembered: ['rival'],
    });
  });
  it('does not list or inspect rivals known only through stale fogged ownership', () => {
    const state = makeState();
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,2'] = 'fog';

    expect(shouldListMajorCivForViewer(state, 'player', 'rival')).toBe(false);
    expect(canInspectCityForViewer(state, 'player', 'rival-city')).toBe(false);
    expect(canInspectUnitForViewer(state, 'player', 'rival-unit')).toBe(false);
  });

  it('lists rivals preserved in contact memory after first contact', () => {
    const state = makeState();
    owned(state.civilizations, 'player').knownCivilizations = ['rival'];

    expect(shouldListMajorCivForViewer(state, 'player', 'rival')).toBe(true);
    expect(canInspectCityForViewer(state, 'player', 'rival-city')).toBe(false);
    expect(canInspectUnitForViewer(state, 'player', 'rival-unit')).toBe(false);
    expect(canInspectTileOwnerForViewer(state, 'player', { q: 2, r: 2 })).toBe(false);
  });

  it('allows current visible foreign evidence to list and inspect', () => {
    const state = makeState();
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,2'] = 'visible';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,3'] = 'visible';

    expect(shouldListMajorCivForViewer(state, 'player', 'rival')).toBe(true);
    expect(canInspectCityForViewer(state, 'player', 'rival-city')).toBe(true);
    expect(canInspectUnitForViewer(state, 'player', 'rival-unit')).toBe(true);
    expect(canInspectTileOwnerForViewer(state, 'player', { q: 2, r: 2 })).toBe(true);
  });

  /**
   * #1934: contact sync answers the territory clause for every unmet civilization from one walk of the map. The
   * one-walk answer must equal the per-target walk for every target: territory seen, territory in fog, and a
   * civilization with no territory at all.
   */
  it('answers visible territory for every target from one walk of the map, exactly as per target', () => {
    const state = makeState();
    const addCiv = (id: string) => {
      state.civilizations[id] = { ...structuredClone(fixtureValue(state.civilizations.rival)), id, name: id, cities: [], units: [] };
    };
    addCiv('borderland');
    addCiv('hidden');
    addCiv('landless');
    const addTile = (q: number, r: number, owner: string) => {
      owned(state, 'map').tiles[`${q},${r}`] = { ...draftOf(structuredClone(fixtureValue(state.map.tiles['3,3']))), coord: { q, r }, owner };
    };
    addTile(5, 5, 'borderland');
    addTile(6, 6, 'hidden');
    const vis = owned(owned(state.civilizations, 'player'), 'visibility').tiles;
    vis['5,5'] = 'visible';
    vis['6,6'] = 'fog';
    vis['2,2'] = 'visible';

    const owners = getOwnersWithVisibleTerritory(state, 'player');
    expect([...owners].sort()).toEqual(['borderland', 'rival']);
    for (const target of ['rival', 'borderland', 'hidden', 'landless']) {
      expect(hasCurrentVisibleEvidence(state, 'player', target, () => owners), target)
        .toBe(hasCurrentVisibleEvidence(state, 'player', target));
    }

    const { state: synced, contacts } = withCivilizationContactsFromVisibility(state, 'player');
    expect(contacts.map(contact => contact.civB).sort()).toEqual(['borderland', 'rival']);
    expect(fixtureValue(synced.civilizations.hidden).knownCivilizations ?? []).not.toContain('player');
  });

  it('recognizes symmetric atWarWith as contact memory when only the rival lists the war', () => {
    const state = makeState();
    owned(owned(state.civilizations, 'rival'), 'diplomacy').atWarWith = ['player'];

    expect(shouldListMajorCivForViewer(state, 'player', 'rival')).toBe(true);
  });
});

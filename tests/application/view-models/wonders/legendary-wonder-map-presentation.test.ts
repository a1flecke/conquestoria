import { owned } from '../../../helpers/owned-state';
import { fixtureValue } from '../../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { getLegendaryWonderMapEntries } from '@/application/view-models/wonders/legendary-wonder-map-presentation';
import { hexKey } from '@/kernel/hex-utils';
import { makeLegendaryWonderFixture } from '../../../systems/helpers/legendary-wonder-fixture';

describe('legendary-wonder-map-presentation', () => {
  it('returns owner-safe completed landmark entries for visible owned host cities', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.currentPlayer = 'player';
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'player', cityId: 'city-river', turnCompleted: 20 },
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';

    const entries = getLegendaryWonderMapEntries(state, 'player');

    expect(entries).toEqual([
      expect.objectContaining({
        wonderId: 'oracle-of-delphi',
        cityId: 'city-river',
        coord: fixtureValue(state.cities['city-river']).position,
        turnCompleted: 20,
      }),
    ]);
  });

  it('does not expose rival completed landmarks without earned visibility', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'ai-1', cityId: 'rival-city', turnCompleted: 20 },
    };

    expect(getLegendaryWonderMapEntries(state, 'player')).toEqual([]);
  });

  it('adds owned active construction ghosts only at final-works progress on visible owned cities', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.currentPlayer = 'player';
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 72;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';
    state.legendaryWonderProjects = {
      'oracle-of-delphi:player:city-river': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'building',
        investedProduction: 72,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    const entries = getLegendaryWonderMapEntries(state, 'player');

    expect(entries).toContainEqual(expect.objectContaining({
      wonderId: 'oracle-of-delphi',
      relationship: 'owned',
      state: 'under-construction',
      progressRatio: 0.6,
    }));
  });

  it('does not add map ghosts below final-works progress', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 71;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';
    state.legendaryWonderProjects = {
      'oracle-of-delphi:player:city-river': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'building',
        investedProduction: 71,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    expect(getLegendaryWonderMapEntries(state, 'player')
      .some(entry => entry.state === 'under-construction')).toBe(false);
  });

  it('does not turn a lost Terracotta Army race into a map landmark from stale queue progress', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    owned(state.cities, 'city-river').productionQueue = ['legendary:terracotta-army'];
    owned(state.cities, 'city-river').productionProgress = 100;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';
    state.legendaryWonderProjects = {
      'terracotta-army:player:city-river': {
        wonderId: 'terracotta-army',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'lost_race',
        investedProduction: 100,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    expect(getLegendaryWonderMapEntries(state, 'player')
      .some(entry => entry.wonderId === 'terracotta-army')).toBe(false);
  });

  it('uses live active city production for construction ghost progress when project investment lags', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    owned(state.cities, 'city-river').productionQueue = ['legendary:oracle-of-delphi'];
    owned(state.cities, 'city-river').productionProgress = 72;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';
    state.legendaryWonderProjects = {
      'oracle-of-delphi:player:city-river': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'player',
        cityId: 'city-river',
        phase: 'building',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [],
      },
    };

    expect(getLegendaryWonderMapEntries(state, 'player')).toContainEqual(expect.objectContaining({
      wonderId: 'oracle-of-delphi',
      state: 'under-construction',
      progressRatio: 0.6,
    }));
  });

  it('does not render rival landmarks from completed rival intel alone', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'rival', cityId: 'city-rival', turnCompleted: 20 },
    };
    state.legendaryWonderIntel = {
      player: [{
        kind: 'completed',
        eventId: 'completed:oracle-of-delphi:rival:20',
        wonderId: 'oracle-of-delphi',
        civId: 'rival',
        civName: 'Rival',
        completionTurn: 20,
        learnedTurn: 20,
      }],
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-rival']).position)] = 'visible';

    expect(getLegendaryWonderMapEntries(state, 'player')).toEqual([]);
  });

  it('returns known-rival map entries from paired completed and host-location intel at visible or fog coordinates', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    const coord = fixtureValue(state.cities['city-rival']).position;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'visible';
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:rival:city-rival:62',
          wonderId: 'oracle-of-delphi',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'city-rival',
          cityName: 'Rival Harbor',
          coord,
          learnedTurn: 62,
          source: 'spy-location',
        },
        {
          kind: 'completed',
          eventId: 'completed:oracle-of-delphi:rival:70',
          wonderId: 'oracle-of-delphi',
          civId: 'rival',
          civName: 'Rival',
          completionTurn: 70,
          learnedTurn: 70,
        },
      ],
    };

    expect(getLegendaryWonderMapEntries(state, 'player')).toContainEqual(expect.objectContaining({
      wonderId: 'oracle-of-delphi',
      relationship: 'known-rival',
      state: 'completed',
      coord,
      label: 'Oracle of Delphi',
      progressRatio: undefined,
    }));

    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'fog';
    expect(getLegendaryWonderMapEntries(state, 'player')).toContainEqual(expect.objectContaining({
      wonderId: 'oracle-of-delphi',
      relationship: 'known-rival',
      coord,
    }));
  });

  it('does not return known-rival map entries for unexplored, host-location-only, or completed-only intel', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    const coord = fixtureValue(state.cities['city-rival']).position;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'visible';
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'started',
          eventId: 'started:oracle-of-delphi:rival:city-rival:41',
          projectKey: 'oracle-of-delphi:rival:city-rival',
          wonderId: 'oracle-of-delphi',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'city-rival',
          cityName: 'Rival Harbor',
          revealedTurn: 41,
        },
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:rival:city-rival:62',
          wonderId: 'oracle-of-delphi',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'city-rival',
          cityName: 'Rival Harbor',
          coord,
          learnedTurn: 62,
          source: 'spy-location',
        },
        {
          kind: 'completed',
          eventId: 'completed:grand-canal:rival:70',
          wonderId: 'grand-canal',
          civId: 'rival',
          civName: 'Rival',
          completionTurn: 70,
          learnedTurn: 70,
        },
      ],
    };

    expect(getLegendaryWonderMapEntries(state, 'player').some(entry => entry.relationship === 'known-rival')).toBe(false);

    owned(state.legendaryWonderIntel, 'player').push({
      kind: 'completed',
      eventId: 'completed:oracle-of-delphi:rival:70',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      completionTurn: 70,
      learnedTurn: 70,
    });
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'unexplored';
    expect(getLegendaryWonderMapEntries(state, 'player').some(entry => entry.relationship === 'known-rival')).toBe(false);
  });

  it('returns empty entries for an eliminated viewer and sanitizes non-finite turnCompleted', () => {
    const state = makeLegendaryWonderFixture({ completedTechs: [], resources: [] });
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'player', cityId: 'city-river', turnCompleted: Number.NaN },
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(fixtureValue(state.cities['city-river']).position)] = 'visible';

    const livingEntries = getLegendaryWonderMapEntries(state, 'player');
    expect(livingEntries[0]?.turnCompleted).toBe(0);

    owned(state.civilizations, 'player').isEliminated = true;
    expect(getLegendaryWonderMapEntries(state, 'player')).toEqual([]);
  });
});

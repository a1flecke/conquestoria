import type { WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { getWorldPressurePresentationForViewer } from '@/systems/world-pressure-presentation';
import { hexKey } from '@/kernel/hex-utils';
import type { GameState } from '@/core/types';
import { expectViewerSafety, type ViewerSurface } from '../helpers/viewer-safety';
import { completeCivs } from '../helpers/complete-civs';

function baseCrisisState(): WorkingState {
  return completeCivs({
    turn: 10,
    era: 3,
    settings: { aiPressureVisibility: true },
    civilizations: {
      viewer: { id: 'viewer', isHuman: true, cities: [], visibility: { tiles: {}, lastSeen: {} }, knownCivilizations: ['ai-1'] },
      'ai-1': { id: 'ai-1', isHuman: false, cities: ['ai-city'] },
    },
    cities: {
      'ai-city': { id: 'ai-city', owner: 'ai-1', position: { q: 2, r: 3 } },
    },
    activeCrises: {
      'crisis-1': {
        id: 'crisis-1',
        flavorId: 'plague',
        archetype: 'outbreak',
        targetCivId: 'ai-1',
        cityIds: ['ai-city'],
        tileKeys: [],
        startedTurn: 6,
        stage: 'active',
        turnsInStage: 4,
      },
    },
  } as unknown as WorkingState);
}

describe('getWorldPressurePresentationForViewer', () => {
  it('includes a Stampede status only for the target viewer, even when rival-pressure visibility is disabled', () => {
    const state = baseCrisisState();
    state.settings = { aiPressureVisibility: false } as GameState['settings'];
    state.stampedes = {
      viewer: {
        targetCivId: 'viewer', phase: 'warning', eligibleTurns: 0, activeTurns: 0,
        cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [],
      },
    };

    expect(getWorldPressurePresentationForViewer(state, 'viewer').ownStampedeStatus).toContain('Herds are approaching');
    expect(getWorldPressurePresentationForViewer(state, 'viewer-b').ownStampedeStatus).toBeUndefined();
  });

  it('includes Rogue Elephant Host warning only for its target viewer', () => {
    const state = baseCrisisState();
    state.settings = { aiPressureVisibility: false } as GameState['settings'];
    state.rogueElephantHosts = { viewer: { targetCivId: 'viewer', phase: 'warning' } };

    expect(getWorldPressurePresentationForViewer(state, 'viewer').ownRogueElephantHostStatus).toContain('Rogue Elephant Host is approaching');
    expect(getWorldPressurePresentationForViewer(state, 'viewer-b').ownRogueElephantHostStatus).toBeUndefined();
  });

  it('gates on the flag: aiPressureVisibility false yields nothing', () => {
    const state = baseCrisisState();
    state.settings = { aiPressureVisibility: false } as GameState['settings'];
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(result.cityBadges).toEqual([]);
    expect(result.statusLinesByCivId).toEqual({});
  });

  it('unmet civ: no status line, no badge, even if tile is visible', () => {
    const state = baseCrisisState();
    owned(state.civilizations, 'viewer').knownCivilizations = []; // has NOT met ai-1
    owned(state.civilizations, 'viewer').visibility = { tiles: { [hexKey({ q: 2, r: 3 })]: 'visible' }, lastSeen: {} };
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(result.cityBadges).toEqual([]);
    expect(result.statusLinesByCivId['ai-1']).toBeUndefined();
  });

  it('met civ, crisis city tile NOT visible: status line yes, badge no', () => {
    const state = baseCrisisState();
    // viewer.visibility has no entry for the city coord -> defaults to unexplored
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(fixtureValue(result.statusLinesByCivId['ai-1']).text).toContain('4');
    expect(result.cityBadges).toEqual([]);
  });

  it('met civ + visible tile: badge with correct archetype', () => {
    const state = baseCrisisState();
    owned(state.civilizations, 'viewer').visibility = { tiles: { [hexKey({ q: 2, r: 3 })]: 'visible' }, lastSeen: {} };
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(result.cityBadges).toEqual([
      { cityId: 'ai-city', coord: { q: 2, r: 3 }, archetype: 'outbreak' },
    ]);
  });

  it('hot-seat: independent viewers get independent results', () => {
    const state = baseCrisisState();
    owned(state.civilizations, 'viewer').visibility = { tiles: { [hexKey({ q: 2, r: 3 })]: 'visible' }, lastSeen: {} };
    state.civilizations['viewer-b'] = {
      id: 'viewer-b', isHuman: true, cities: [],
      visibility: { tiles: {}, lastSeen: {} },
      knownCivilizations: [],
    } as unknown as GameState['civilizations'][string];

    const resultA = getWorldPressurePresentationForViewer(state, 'viewer');
    const resultB = getWorldPressurePresentationForViewer(state, 'viewer-b');
    expect(resultA.cityBadges.length).toBe(1);
    expect(resultB.cityBadges).toEqual([]);
    expect(resultB.statusLinesByCivId).toEqual({});
  });

  it('excludes the viewer\'s own crises (existing human UI covers them)', () => {
    const state = baseCrisisState();
    owned(state.activeCrises, 'crisis-1').targetCivId = 'viewer';
    owned(state.civilizations, 'viewer').knownCivilizations = ['viewer', 'ai-1'];
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(result.statusLinesByCivId['viewer']).toBeUndefined();
    expect(result.cityBadges).toEqual([]);
  });

  // #526 MR7 Task 7.1: exploit_weakness intel detail.
  it('omits detail when the viewer lacks diplomatic-networks (no techState at all)', () => {
    const state = baseCrisisState();
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(fixtureValue(result.statusLinesByCivId['ai-1']).detail).toBeUndefined();
  });

  it('omits detail when the viewer has techState but not diplomatic-networks (negative)', () => {
    const state = baseCrisisState();
    owned(state.civilizations, 'viewer').techState = draftOf({ completed: ['bronze-working'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} } as unknown as GameState['civilizations'][string]['techState']);
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(fixtureValue(result.statusLinesByCivId['ai-1']).detail).toBeUndefined();
  });

  it('includes severity + infected city names when the viewer has diplomatic-networks', () => {
    const state = baseCrisisState();
    owned(state.civilizations, 'viewer').techState = draftOf({ completed: ['diplomatic-networks'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} } as unknown as GameState['civilizations'][string]['techState']);
    owned(state.cities, 'ai-city').name = 'Alexandria';
    const result = getWorldPressurePresentationForViewer(state, 'viewer');
    expect(fixtureValue(result.statusLinesByCivId['ai-1']).detail).toContain('Alexandria');
  });

  it('returns empty for eliminated viewers, skips eliminated crisis targets, and clamps non-finite turnsInStage', () => {
    const nanTurnsState = baseCrisisState();
    owned(nanTurnsState.activeCrises, 'crisis-1').turnsInStage = Number.NaN;
    const nanTurnsResult = getWorldPressurePresentationForViewer(nanTurnsState, 'viewer');
    expect(fixtureValue(nanTurnsResult.statusLinesByCivId['ai-1']).text).toContain('0 turns');

    const elimTargetState = baseCrisisState();
    owned(elimTargetState.civilizations, 'ai-1').isEliminated = true;
    const elimTargetResult = getWorldPressurePresentationForViewer(elimTargetState, 'viewer');
    expect(elimTargetResult.statusLinesByCivId).toEqual({});
    expect(elimTargetResult.cityBadges).toEqual([]);

    const elimViewerState = baseCrisisState();
    owned(elimViewerState.civilizations, 'viewer').isEliminated = true;
    const elimViewerResult = getWorldPressurePresentationForViewer(elimViewerState, 'viewer');
    expect(elimViewerResult.statusLinesByCivId).toEqual({});
    expect(elimViewerResult.cityBadges).toEqual([]);
  });
});

// #1002 — unmet-civ identity through the shared harness: a crisis striking an empire the viewer
// has never met must not change the viewer's presentation at all (no status line, no badge, no
// "unknown empire" placeholder); the same crisis becomes visible once contact is earned.
describe('#1002 world pressure through the shared viewer-safety harness', () => {
  const worldPressure: ViewerSurface<WorkingState, ReturnType<typeof getWorldPressurePresentationForViewer>> = {
    name: 'world pressure presentation',
    project: (state, viewerId) => getWorldPressurePresentationForViewer(state, viewerId),
  };

  function withUnmetCrisis(): WorkingState {
    const state = baseCrisisState();
    state.civilizations['ai-2'] = { id: 'ai-2', isHuman: false, cities: ['hidden-city'] } as never;
    state.cities['hidden-city'] = { id: 'hidden-city', name: 'Hidden', owner: 'ai-2', position: { q: 9, r: 9 } } as never;
    state.activeCrises!['crisis-2'] = {
      ...state.activeCrises!['crisis-1']!, id: 'crisis-2', targetCivId: 'ai-2', cityIds: ['hidden-city'],
    };
    return completeCivs(state);
  }

  it('a crisis on an unmet civ is invisible until contact is earned', () => {
    expectViewerSafety(worldPressure, {
      world: withUnmetCrisis(),
      viewerId: 'viewer',
      hidden: [
        { label: 'the unmet civ\'s crisis worsens', apply: s => { owned(s.activeCrises, 'crisis-2').turnsInStage = 9; } },
        { label: 'the unmet civ\'s crisis changes archetype', apply: s => { owned(s.activeCrises, 'crisis-2').archetype = 'famine'; } },
        { label: 'the unmet civ\'s crisis ends', apply: s => { delete s.activeCrises!['crisis-2']; } },
      ],
      earned: [{ label: 'the viewer meets the stricken civ', apply: s => { owned(s.civilizations, 'viewer').knownCivilizations!.push('ai-2'); } }],
    });
  });
});

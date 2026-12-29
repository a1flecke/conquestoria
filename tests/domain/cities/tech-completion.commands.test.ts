import { describe, expect, it } from 'vitest';
import { applyResearchGain, settleTechsCompletedSince } from '@/domain/cities/tech-completion.commands';
import type { GameState } from '@/core/types';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';
import { fixtureValue } from '../../helpers/fixture-value';

/** A player with one Scout Agent in the field, researching the technology that makes the unit obsolete. */
function researchingInformants(): GameState {
  const state = makeLegendaryWonderFixture();
  const player = fixtureValue(state.civilizations.player);
  state.civilizations.player = {
    ...player,
    units: ['unit-spy'],
    techState: { ...player.techState, currentResearch: 'espionage-informants', researchProgress: 0, researchQueue: [] },
  };
  state.units = {
    'unit-spy': {
      id: 'unit-spy', type: 'spy_scout', owner: 'player', position: { q: 2, r: 2 }, health: 100,
      movementPointsLeft: 1, hasMoved: false, hasActed: false, experience: 0, isResting: false,
    },
  };
  state.espionage = {
    player: {
      spies: {
        'spy-1': {
          id: 'spy-1', owner: 'player', name: 'Agent Echo', unitType: 'spy_scout', targetCivId: 'rival',
          targetCityId: 'city-rival', position: { q: 5, r: 5 }, status: 'stationed', experience: 0,
          currentMission: null, cooldownTurns: 0, promotionAvailable: false,
        },
      },
      maxSpies: 1,
      counterIntelligence: {},
    },
  };
  return state;
}

const CONSEQUENCES = [
  { type: 'unit:obsolete', data: { civId: 'player', unitId: 'unit-spy', unitType: 'spy_scout' } },
  { type: 'espionage:spy-expired', data: { civId: 'player', spyId: 'spy-1', spyName: 'Agent Echo', unitType: 'spy_scout' } },
];

describe('a completed technology returns its events (#2358)', () => {
  it('announces the technology first, then the units and spies it makes obsolete', () => {
    const { state, events } = applyResearchGain(researchingInformants(), 'player', 100_000);

    expect(state.civilizations.player?.techState.completed).toContain('espionage-informants');
    expect(state.espionage?.player?.spies).toEqual({});
    expect(events[0]).toMatchObject({ type: 'tech:completed', data: { civId: 'player', techId: 'espionage-informants' } });
    expect(events.slice(1)).toEqual(CONSEQUENCES);
  });

  it('returns no events for a gain that finishes nothing', () => {
    const { state, events } = applyResearchGain(researchingInformants(), 'player', 1);

    expect(state.civilizations.player?.techState.researchProgress).toBe(1);
    expect(events).toEqual([]);
  });

  it('settles each technology completed since an earlier state, in completion order', () => {
    const before = researchingInformants();
    const player = fixtureValue(before.civilizations.player);
    const known = player.techState.completed;
    const after: GameState = {
      ...before,
      civilizations: {
        ...before.civilizations,
        player: { ...player, techState: { ...player.techState, completed: [...known, 'archery', 'espionage-informants'] } },
      },
    };

    const { events } = settleTechsCompletedSince(known, after, 'player');

    expect(events.map(event => event.type)).toEqual(['tech:completed', 'tech:completed', 'unit:obsolete', 'espionage:spy-expired']);
    expect(events.slice(2)).toEqual(CONSEQUENCES);
  });
});

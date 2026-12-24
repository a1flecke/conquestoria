import { workingStateOf } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import type { GameState } from '@/core/types';
import { setMinorCivWarState } from '@/systems/minor-civ-actions';
import {
  applyRegionalGrievanceForMinorCivConquest,
  MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS,
  processMinorCivCoalitionsTurn,
} from '@/systems/minor-civ-coalition-system';

it.each([false, true])('conquest across opposite edges respects wrapsHorizontally=%s', wrapsHorizontally => {
  const state = createNewGame(undefined, 'coalition-peace', 'small');
  const [fallen, observer] = Object.values(state.minorCivs).filter(minor => !minor.isDestroyed);
  expect(state.map.width - 1).toBeGreaterThan(MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS);
  owned(state, 'map').wrapsHorizontally = wrapsHorizontally;
  owned(state.cities, fixtureValue(fallen).cityId).position = { q: 0, r: 2 };
  owned(state.cities, fixtureValue(observer).cityId).position = { q: state.map.width - 1, r: 2 };
  expect(fixtureValue(observer).regionalGrievanceByCiv?.player).toBeUndefined();
  const result = applyRegionalGrievanceForMinorCivConquest(state, fixtureValue(fallen).id, 'player');
  const grievance = fixtureValue(result.minorCivs[fixtureValue(observer).id]).regionalGrievanceByCiv?.player;
  if (wrapsHorizontally) expect(grievance?.causes[0]).toMatchObject({ type: 'minor-civ-conquest', distance: 1 });
  else expect(grievance).toBeUndefined();
});

// A coalition went from 'forming' to 'active' when it declared war, and nothing ever moved it on. A
// coalition whose war was over stayed 'active' forever: its members stayed mobilized, could never
// graduate, and no new coalition could form against the same civilization.
function activeCoalition(seed: string): { state: GameState; members: string[] } {
  let state = createNewGame(undefined, seed, 'small');
  const members = Object.keys(state.minorCivs).filter(id => !fixtureValue(state.minorCivs[id]).isDestroyed).slice(0, 2);
  if (members.length < 2) throw new Error('need two city-states');
  state = {
    ...state,
    minorCivCoalitions: {
      'coalition-1': {
        id: 'coalition-1', targetCivId: 'player', memberIds: members,
        status: 'forming', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
      },
    },
  };
  state = workingStateOf(processMinorCivCoalitionsTurn(state));
  expect(fixtureValue(state.minorCivCoalitions?.['coalition-1']).status).toBe('active');
  return { state, members };
}

describe('a coalition whose war is over cools', () => {
  it('stays active while any member is still at war with its target', () => {
    let { state, members } = activeCoalition('coalition-still-at-war');
    state = setMinorCivWarState(state, 'player', fixtureValue(members[0]), false).state;

    state = processMinorCivCoalitionsTurn(state);

    expect(fixtureValue(state.minorCivCoalitions?.['coalition-1']).status).toBe('active');
  });

  it('cools once its target is at peace with every member', () => {
    let { state, members } = activeCoalition('coalition-peace');
    for (const member of members) state = setMinorCivWarState(state, 'player', member, false).state;

    state = processMinorCivCoalitionsTurn(state);

    expect(state.minorCivCoalitions?.['coalition-1']).toMatchObject({ status: 'cooling', updatedTurn: state.turn });
  });

  it('cools when the members still at war have been destroyed', () => {
    let { state, members } = activeCoalition('coalition-destroyed');
    state = setMinorCivWarState(state, 'player', fixtureValue(members[0]), false).state;
    state = { ...state, minorCivs: { ...state.minorCivs, [fixtureValue(members[1])]: { ...fixtureValue(state.minorCivs[fixtureValue(members[1])]), isDestroyed: true } } };

    state = processMinorCivCoalitionsTurn(state);

    expect(fixtureValue(state.minorCivCoalitions?.['coalition-1']).status).toBe('cooling');
  });

  it('no longer blocks a new coalition against the same civilization', () => {
    let { state, members } = activeCoalition('coalition-reform');
    for (const member of members) state = setMinorCivWarState(state, 'player', member, false).state;
    state = processMinorCivCoalitionsTurn(state);

    const blocking = Object.values(state.minorCivCoalitions ?? {})
      .filter(coalition => coalition.targetCivId === 'player' && (coalition.status === 'forming' || coalition.status === 'active'));
    expect(blocking).toEqual([]);
  });
});

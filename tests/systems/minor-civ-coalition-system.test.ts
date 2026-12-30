import { workingStateOf } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { setMinorCivWarState } from '@/domain/minor-civs/minor-civ-actions.commands';
import {
  applyRegionalGrievanceForMinorCivConquest,
  getMinorCivMobilizationBudget,
  MINOR_CIV_REGIONAL_GRIEVANCE_RADIUS,
  processMinorCivCoalitionsTurn,
  processMinorCivRegionalGrievanceTurn,
} from '@/domain/minor-civs/minor-civ-coalition.queries';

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

describe('coalition war activation and grievance lifecycle (Round 3)', () => {
  it('cools immediately instead of declaring war when the coalition target is already eliminated', () => {
    let state = createNewGame(undefined, 'coalition-dead-target', 'small');
    const members = Object.keys(state.minorCivs).filter(id => !fixtureValue(state.minorCivs[id]).isDestroyed).slice(0, 2);
    const deadTarget = 'ai-1';
    for (const unitId of [...fixtureValue(state.civilizations[deadTarget]).units]) delete state.units[unitId];
    for (const cityId of [...fixtureValue(state.civilizations[deadTarget]).cities]) delete state.cities[cityId];
    owned(state.civilizations, deadTarget).units = [];
    owned(state.civilizations, deadTarget).cities = [];
    owned(state.civilizations, deadTarget).isEliminated = true;
    state = {
      ...state,
      minorCivCoalitions: {
        'coalition-dead': {
          id: 'coalition-dead', targetCivId: deadTarget, memberIds: members,
          status: 'forming', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
        },
      },
    };

    const next = processMinorCivCoalitionsTurn(state);
    expect(fixtureValue(next.minorCivCoalitions?.['coalition-dead']).status).toBe('cooling');
    for (const memberId of members) {
      expect(fixtureValue(next.minorCivs[memberId]).diplomacy.atWarWith).not.toContain(deadTarget);
    }
  });

  it('does not double-penalize an already-at-war member and ends active quests when activating coalition war', () => {
    let state = createNewGame(undefined, 'coalition-war-side-effects', 'small');
    const members = Object.keys(state.minorCivs).filter(id => !fixtureValue(state.minorCivs[id]).isDestroyed).slice(0, 2);
    const [alreadyAtWarMember, questMember] = members as [string, string];
    state = workingStateOf(setMinorCivWarState(state, 'player', alreadyAtWarMember, true).state);
    const relBefore = fixtureValue(state.minorCivs[alreadyAtWarMember]).diplomacy.relationships.player ?? 0;
    const eventsBefore = fixtureValue(state.minorCivs[alreadyAtWarMember]).diplomacy.events.length;
    owned(state.minorCivs, questMember).activeQuests = {
      player: {
        id: 'quest-1',
        type: 'clear_barbarians',
        issuedTurn: state.turn,
        expiresTurn: state.turn + 15,
        rewardInfluence: 30,
      } as unknown as NonNullable<GameState['minorCivs'][string]['activeQuests']>[string],
    };
    owned(state.minorCivs, questMember).chainStatusByCiv = {
      player: { chainId: 'chain-1', status: 'allied', statusTurn: state.turn, earnedTurn: state.turn },
    };
    state = {
      ...state,
      minorCivCoalitions: {
        'coalition-active': {
          id: 'coalition-active', targetCivId: 'player', memberIds: members,
          status: 'forming', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
        },
      },
    };

    const next = processMinorCivCoalitionsTurn(state);
    expect(fixtureValue(next.minorCivCoalitions?.['coalition-active']).status).toBe('active');
    expect(fixtureValue(next.minorCivs[alreadyAtWarMember]).diplomacy.relationships.player).toBe(relBefore);
    expect(fixtureValue(next.minorCivs[alreadyAtWarMember]).diplomacy.events.length).toBe(eventsBefore);
    expect(fixtureValue(next.minorCivs[questMember]).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(next.minorCivs[questMember]).activeQuests?.player).toBeUndefined();
    expect(fixtureValue(next.minorCivs[questMember]).chainStatusByCiv?.player?.status).toBe('broken');
  });

  it('prunes regional grievances belonging to eliminated civilizations', () => {
    const state = createNewGame(undefined, 'coalition-prune-grievance', 'small');
    const [observer] = Object.values(state.minorCivs).filter(minor => !minor.isDestroyed);
    const deadTarget = 'ai-1';
    for (const unitId of [...fixtureValue(state.civilizations[deadTarget]).units]) delete state.units[unitId];
    for (const cityId of [...fixtureValue(state.civilizations[deadTarget]).cities]) delete state.cities[cityId];
    owned(state.civilizations, deadTarget).units = [];
    owned(state.civilizations, deadTarget).cities = [];
    owned(state.civilizations, deadTarget).isEliminated = true;
    owned(state.minorCivs, fixtureValue(observer).id).regionalGrievanceByCiv = {
      [deadTarget]: {
        targetCivId: deadTarget,
        pressure: 80,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const next = processMinorCivRegionalGrievanceTurn(state, fixtureValue(observer).id);
    expect(fixtureValue(next.minorCivs[fixtureValue(observer).id]).regionalGrievanceByCiv?.[deadTarget]).toBeUndefined();
  });

  it('returns an empty mobilization budget for destroyed minor civs and ignores eliminated direct-war targets', () => {
    const state = createNewGame(undefined, 'coalition-budget-destroyed', 'small');
    const [minor] = Object.values(state.minorCivs).filter(candidate => !candidate.isDestroyed);
    const minorId = fixtureValue(minor).id;
    owned(state.minorCivs, minorId).regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: 85, status: 'coalition-talks', lastUpdatedTurn: state.turn, causes: [] },
    };
    owned(state.minorCivs, minorId).isDestroyed = true;
    expect(getMinorCivMobilizationBudget(state, minorId)).toEqual({
      targetCivId: null,
      pressure: 0,
      status: null,
      wantsDefender: false,
      allowsEmergencyLevy: false,
    });

    owned(state.minorCivs, minorId).isDestroyed = false;
    owned(state.minorCivs, minorId).regionalGrievanceByCiv = {};
    owned(owned(state.minorCivs, minorId), 'diplomacy').atWarWith = ['ai-1'];
    owned(state.civilizations, 'ai-1').isEliminated = true;
    expect(getMinorCivMobilizationBudget(state, minorId).targetCivId).toBeNull();

    owned(state.minorCivs, minorId).regionalGrievanceByCiv = {
      'ai-1': { targetCivId: 'ai-1', pressure: 95, status: 'coalition-talks', lastUpdatedTurn: state.turn, causes: [] },
    };
    expect(getMinorCivMobilizationBudget(state, minorId).targetCivId).toBeNull();
    expect(applyRegionalGrievanceForMinorCivConquest(state, minorId, 'ai-1')).toBe(state);
  });

  it('cools an active coalition and refuses to form new coalitions against an eliminated target', () => {
    let state = workingStateOf(createNewGame(undefined, 'coalition-elim-target', 'small'));
    const members = Object.keys(state.minorCivs).filter(id => !fixtureValue(state.minorCivs[id]).isDestroyed).slice(0, 2);
    for (const memberId of members) {
      owned(owned(state.minorCivs, memberId), 'diplomacy').atWarWith = ['ai-1'];
      owned(state.minorCivs, memberId).regionalGrievanceByCiv = {
        'ai-1': { targetCivId: 'ai-1', pressure: 90, status: 'coalition-talks', lastUpdatedTurn: state.turn, causes: [] },
      };
    }
    for (const unitId of [...fixtureValue(state.civilizations['ai-1']).units]) delete state.units[unitId];
    for (const cityId of [...fixtureValue(state.civilizations['ai-1']).cities]) delete state.cities[cityId];
    owned(state.civilizations, 'ai-1').units = [];
    owned(state.civilizations, 'ai-1').cities = [];
    owned(state.civilizations, 'ai-1').isEliminated = true;
    state = {
      ...state,
      minorCivCoalitions: {
        'coalition-stale': {
          id: 'coalition-stale', targetCivId: 'ai-1', memberIds: members,
          status: 'active', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
        },
      },
    };

    const next = processMinorCivCoalitionsTurn(state);
    expect(fixtureValue(next.minorCivCoalitions?.['coalition-stale']).status).toBe('cooling');
    expect(Object.keys(next.minorCivCoalitions ?? {})).toEqual(['coalition-stale']);
  });

  it('ignores non-finite grievance pressure in mobilization budgets and sanitizes it during turn decay', () => {
    const state = createNewGame(undefined, 'coalition-nan-grievance', 'small');
    const [minor] = Object.values(state.minorCivs).filter(candidate => !candidate.isDestroyed);
    const minorId = fixtureValue(minor).id;
    owned(state.minorCivs, minorId).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: Number.NaN,
        status: 'coalition-talks',
        lastUpdatedTurn: state.turn,
        decayBlockedUntilTurn: Number.NaN,
        causes: [],
      },
      'ai-1': {
        targetCivId: 'ai-1',
        pressure: 50,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const budget = getMinorCivMobilizationBudget(state, minorId);
    expect(budget.targetCivId).toBe('ai-1');
    expect(budget.pressure).toBe(50);

    const next = processMinorCivRegionalGrievanceTurn(state, minorId);
    expect(fixtureValue(next.minorCivs[minorId]).regionalGrievanceByCiv?.player?.pressure).toBe(0);
    expect(fixtureValue(next.minorCivs[minorId]).regionalGrievanceByCiv?.player?.status).toBe('wary');

    const minors = Object.values(state.minorCivs).filter(candidate => !candidate.isDestroyed);
    if (minors.length >= 2) {
      const [victim, neighbor] = minors;
      const victimCity = state.cities[fixtureValue(victim).cityId]!;
      owned(state.cities, fixtureValue(neighbor).cityId).position = { q: victimCity.position.q + 1, r: victimCity.position.r };
      owned(state.minorCivs, fixtureValue(neighbor).id).regionalGrievanceByCiv = {
        player: {
          targetCivId: 'player',
          pressure: Number.NaN,
          status: 'wary',
          lastUpdatedTurn: state.turn,
          causes: [{ type: 'minor-civ-conquest', turn: Number.POSITIVE_INFINITY, minorCivId: 'old', distance: 1, pressure: 10 }],
        },
      };
      const afterConquest = applyRegionalGrievanceForMinorCivConquest(state, fixtureValue(victim).id, 'player');
      const nextPressure = fixtureValue(afterConquest.minorCivs[fixtureValue(neighbor).id]).regionalGrievanceByCiv?.player?.pressure;
      expect(Number.isFinite(nextPressure)).toBe(true);
      expect(nextPressure).toBeGreaterThan(0);

      const nanTurnState = { ...state, turn: Number.NaN };
      expect(applyRegionalGrievanceForMinorCivConquest(nanTurnState, fixtureValue(victim).id, 'player')).toBe(nanTurnState);
    }

    const memberIds = Object.values(state.minorCivs).filter(m => !m.isDestroyed).slice(0, 2).map(m => m.id);
    if (memberIds.length >= 1) {
      const stalledState: GameState = {
        ...state,
        minorCivCoalitions: {
          'coal-inf': {
            id: 'coal-inf',
            targetCivId: 'player',
            memberIds,
            status: 'forming',
            createdTurn: state.turn,
            updatedTurn: state.turn,
            cooldownUntilTurn: Number.POSITIVE_INFINITY,
          },
        },
      };
      const processed = processMinorCivCoalitionsTurn(stalledState);
      expect(processed.minorCivCoalitions?.['coal-inf']?.status).not.toBe('forming');

      const firstMember = state.minorCivs[memberIds[0]!];
      if (firstMember && state.cities[firstMember.cityId]) {
        const nanPopState: GameState = {
          ...state,
          cities: {
            ...state.cities,
            [firstMember.cityId]: { ...fixtureValue(state.cities[firstMember.cityId]), population: Number.NaN },
          },
          minorCivRegionalCooldowns: {
            'cd-inf': {
              targetCivId: 'player',
              memberIds,
              cooldownUntil: Number.POSITIVE_INFINITY,
            },
          },
        };
        const afterNan = processMinorCivCoalitionsTurn(nanPopState);
        expect(afterNan.turn).toBe(state.turn);
      }
    }
  });

  it('keeps an active coalition ongoing when only the target major civ lists a member in atWarWith', () => {
    let state = workingStateOf(createNewGame(undefined, 'coalition-sym-war', 'small'));
    const members = Object.keys(state.minorCivs).filter(id => !fixtureValue(state.minorCivs[id]).isDestroyed).slice(0, 2);
    owned(owned(state.civilizations, 'ai-1'), 'diplomacy').atWarWith = [members[0]!];
    state = {
      ...state,
      minorCivCoalitions: {
        'coalition-sym': {
          id: 'coalition-sym', targetCivId: 'ai-1', memberIds: members,
          status: 'active', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
        },
      },
    };
    const next = processMinorCivCoalitionsTurn(state);
    expect(fixtureValue(next.minorCivCoalitions?.['coalition-sym']).status).toBe('active');
  });
});



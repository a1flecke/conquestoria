import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { acceptVassalage } from '@/systems/diplomacy-vassal-rules';
import { EventBus } from '@/kernel/event-bus';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { grantTestResourceAccess } from '../helpers/resource-access-fixtures';
import {
  performMinorCivFestival,
  performMinorCivGift,
  performMinorCivReparations,
  setMinorCivWarState,
} from '@/systems/minor-civ-actions';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function actionState(seed: string) {
  const state = createNewGame(undefined, seed, 'small');
  const minorCivId = Object.keys(state.minorCivs)[0];
  const minorCiv = owned(state.minorCivs, fixtureValue(minorCivId));
  owned(state.civilizations, 'player').gold = 200;
  return { state, minorCivId, minorCiv };
}

describe('minor-civ actions', () => {
  it('deducts the exact active gift amount and completes that assignment', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-gift');
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-gift', type: 'gift_gold', description: 'Gift 50 gold',
      target: { type: 'gift_gold', amount: 50 }, reward: { relationshipBonus: 10 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
    };

    const result = performMinorCivGift(state, 'player', fixtureValue(minorCivId));

    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(150);
    expect(result.transitions.some(transition => transition.type === 'completed')).toBe(true);
  });

  it('preserves the normal 25-gold gift outside an active gift objective', () => {
    const { state, minorCivId } = actionState('minor-action-normal-gift');
    const result = performMinorCivGift(state, 'player', fixtureValue(minorCivId));
    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(175);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(10);
  });

  it('rejects a festival atomically when luxury access is missing', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-festival-no-luxury');
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-festival', type: 'sponsor_festival', description: 'Sponsor a festival',
      target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true }, reward: { relationshipBonus: 20 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'festivals-and-exchange', stepIndex: 1,
    };

    const result = performMinorCivFestival(state, 'player', fixtureValue(minorCivId));
    expect(result.ok).toBe(false);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(200);
  });

  it('does not consume luxury access on festival completion', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-festival-luxury');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
    grantTestResourceAccess(state, 'player', ['wine']);
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-festival', type: 'sponsor_festival', description: 'Sponsor a festival',
      target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true }, reward: { relationshipBonus: 20 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'festivals-and-exchange', stepIndex: 1,
    };
    const before = getCivAvailableResources(state, 'player');

    const result = performMinorCivFestival(state, 'player', fixtureValue(minorCivId));

    expect(result.ok).toBe(true);
    expect(getCivAvailableResources(result.state, 'player')).toEqual(before);
  });

  it('rejects a festival atomically when luxury exists but gold is insufficient', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-festival-no-gold');
    owned(state.civilizations, 'player').gold = 25;
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('pottery');
    grantTestResourceAccess(state, 'player', ['wine']);
    fixtureValue(minorCiv).activeQuests.player = {
      id: 'quest-festival', type: 'sponsor_festival', description: 'Sponsor a festival',
      target: { type: 'sponsor_festival', amount: 50, requiresLuxury: true }, reward: { relationshipBonus: 20 },
      progress: 0, status: 'active', turnIssued: state.turn, expiresOnTurn: state.turn + 20,
      chainId: 'festivals-and-exchange', stepIndex: 1,
    };

    const result = performMinorCivFestival(state, 'player', fixtureValue(minorCivId));

    expect(result.ok).toBe(false);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(25);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).activeQuests.player?.progress).toBe(0);
  });

  it('breaks an earned alliance and updates both diplomacy sides once', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-war');
    fixtureValue(minorCiv).chainStatusByCiv.player = {
      chainId: 'trade-partnership', status: 'allied', statusTurn: 3, earnedTurn: 3,
    };
    const first = setMinorCivWarState(state, 'player', fixtureValue(minorCivId), true);
    const repeated = setMinorCivWarState(first.state, 'player', fixtureValue(minorCivId), true);

    expect(fixtureValue(fixtureValue(first.state.minorCivs[fixtureValue(minorCivId)]).chainStatusByCiv.player).status).toBe('broken');
    expect(fixtureValue(first.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(first.state.civilizations.player).diplomacy.atWarWith).toContain(minorCivId);
    expect(first.transitions.filter(transition => transition.type === 'alliance-broken')).toHaveLength(1);
    expect(repeated.transitions).toHaveLength(0);
  });

  it('preserves broken status while making bilateral peace', () => {
    const { state, minorCivId } = actionState('minor-action-peace');
    const war = setMinorCivWarState(state, 'player', fixtureValue(minorCivId), true);
    const peace = setMinorCivWarState(war.state, 'player', fixtureValue(minorCivId), false);
    expect(fixtureValue(peace.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.atWarWith).not.toContain('player');
    expect(fixtureValue(peace.state.civilizations.player).diplomacy.atWarWith).not.toContain(minorCivId);
  });

  it('repairs one-sided war state without penalizing the side already at war twice', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-asymmetric-war');
    ownedDiplomacy(fixtureValue(minorCiv)).atWarWith.push('player');
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = -50;

    const result = setMinorCivWarState(state, 'player', fixtureValue(minorCivId), true);

    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.atWarWith).toContain('player');
    expect(fixtureValue(result.state.civilizations.player).diplomacy.atWarWith).toContain(minorCivId);
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(-50);
    expect(fixtureValue(result.state.civilizations.player).diplomacy.relationships[fixtureValue(minorCivId)]).toBe(-50);
  });

  it('blocks gifts when either diplomacy side records an active war', () => {
    const { state, minorCivId } = actionState('minor-action-asymmetric-war-gift');
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith.push(fixtureValue(minorCivId));

    const result = performMinorCivGift(state, 'player', fixtureValue(minorCivId));

    expect(result.ok).toBe(false);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(200);
  });

  it('pays reparations to reduce regional grievance and heal relationship', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-reparations');
    // World Age may be far ahead, but reparations and grievance escalation are
    // paid by and applied to this civilization's own research tier.
    state.era = 12;
    ownedDiplomacy(fixtureValue(minorCiv)).relationships.player = -20;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: {
        targetCivId: 'player',
        pressure: 50,
        status: 'mobilizing',
        lastUpdatedTurn: state.turn,
        causes: [],
      },
    };

    const result = performMinorCivReparations(state, 'player', fixtureValue(minorCivId));

    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(150);
    expect(fixtureValue(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).regionalGrievanceByCiv?.player).pressure).toBe(30);
    expect(fixtureValue(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).regionalGrievanceByCiv?.player).status).toBe('wary');
    expect(fixtureValue(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).regionalGrievanceByCiv?.player).causes.at(-1)).toMatchObject({
      type: 'reparations',
      actorCivId: 'player',
      pressure: -20,
    });
    expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).diplomacy.relationships.player).toBe(-12);
  });

  it('rejects reparations while at war or without an active grievance', () => {
    const atWar = actionState('minor-action-reparations-war');
    fixtureValue(atWar.minorCiv).regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: 50, status: 'mobilizing', lastUpdatedTurn: atWar.state.turn, causes: [] },
    };
    ownedDiplomacy(fixtureValue(atWar.minorCiv)).atWarWith.push('player');

    const warResult = performMinorCivReparations(atWar.state, 'player', fixtureValue(atWar.minorCivId));
    const noGrievance = actionState('minor-action-reparations-none');
    const noGrievanceResult = performMinorCivReparations(noGrievance.state, 'player', fixtureValue(noGrievance.minorCivId));

    expect(warResult.ok).toBe(false);
    expect(fixtureValue(warResult.state.civilizations.player).gold).toBe(200);
    expect(noGrievanceResult.ok).toBe(false);
    expect(fixtureValue(noGrievanceResult.state.civilizations.player).gold).toBe(200);
  });

  it('rejects minor-civ gift and reparations when actor gold or grievance pressure is non-finite', () => {
    const { state, minorCivId, minorCiv } = actionState('minor-action-nan-gold');
    owned(state.civilizations, 'player').gold = Number.NaN;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: 50, status: 'mobilizing', lastUpdatedTurn: state.turn, causes: [] },
    };
    expect(performMinorCivGift(state, 'player', fixtureValue(minorCivId)).ok).toBe(false);
    expect(performMinorCivReparations(state, 'player', fixtureValue(minorCivId)).ok).toBe(false);

    owned(state.civilizations, 'player').gold = 200;
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: Number.NaN, status: 'mobilizing', lastUpdatedTurn: state.turn, causes: [] },
    };
    expect(performMinorCivReparations(state, 'player', fixtureValue(minorCivId)).ok).toBe(false);
  });
});


it('clears a vassal city-state alliance and quest when it joins its overlord war (#910)', () => {
  const { state, minorCivId, minorCiv } = actionState('vassal-minor-war');
  const vassalId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  const roles = acceptVassalage(fixtureValue(state.civilizations[vassalId]).diplomacy, fixtureValue(state.civilizations.player).diplomacy, vassalId, 'player', state.turn);
  owned(state.civilizations, vassalId).diplomacy = draftOf(roles.vassalState);
  owned(state.civilizations, 'player').diplomacy = draftOf(roles.overlordState);
  fixtureValue(minorCiv).chainStatusByCiv[vassalId] = { chainId: 'old-alliance', status: 'allied', earnedTurn: 1, statusTurn: 1 };
  const result = setMinorCivWarState(state, 'player', fixtureValue(minorCivId), true, new EventBus());
  expect(fixtureValue(result.state.civilizations[vassalId]).diplomacy.atWarWith).toContain(minorCivId);
  expect(fixtureValue(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).chainStatusByCiv[vassalId]).status).toBe('broken');
  expect(fixtureValue(result.state.minorCivs[fixtureValue(minorCivId)]).questCooldownUntilByCiv[vassalId]).toBe(state.turn + 3);
  expect(fixtureValue(fixtureValue(minorCiv).chainStatusByCiv[vassalId]).status).toBe('allied');
  expect(result.transitions).toContainEqual({
    type: 'alliance-broken',
    majorCivId: vassalId,
    minorCivId: fixtureValue(minorCivId),
    chainId: 'old-alliance',
  });
});

it('rejects minor-civ gifts and war declarations from eliminated major civilizations', () => {
  const { state, minorCivId } = actionState('eliminated-major-minor-action');
  const eliminatedId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  const civ = owned(state.civilizations, eliminatedId);
  for (const unitId of civ.units) delete state.units[unitId];
  for (const cityId of civ.cities) delete state.cities[cityId];
  civ.units = [];
  civ.cities = [];
  civ.gold = 200;

  const gift = performMinorCivGift(state, eliminatedId, fixtureValue(minorCivId));
  const war = setMinorCivWarState(state, eliminatedId, fixtureValue(minorCivId), true, new EventBus());

  expect(gift.ok).toBe(false);
  expect(gift.state).toBe(state);
  expect(war.ok).toBe(false);
  expect(war.state).toBe(state);
});

// These actions run inside every AI round (gifts, city-state war and peace). Each used to copy the whole game
// state with structuredClone, which made the round's cloning grow with the number of entities. They now copy
// only what they write, and must still never touch their input.
describe('minor-civ actions leave their input untouched', () => {
  it('a gift', () => {
    const { state, minorCivId } = actionState('untouched-gift');
    const before = structuredClone(state);
    const result = performMinorCivGift(state, 'player', fixtureValue(minorCivId));
    expect(result.ok).toBe(true);
    expect(state).toEqual(before);
    expect(result.state.units).toBe(state.units);
  });

  it('reparations', () => {
    const { state, minorCivId, minorCiv } = actionState('untouched-reparations');
    fixtureValue(minorCiv).regionalGrievanceByCiv = {
      player: { targetCivId: 'player', pressure: 50, status: 'mobilizing', lastUpdatedTurn: 1, causes: [] },
    } as NonNullable<typeof minorCiv>['regionalGrievanceByCiv'];
    const before = structuredClone(state);
    const result = performMinorCivReparations(state, 'player', fixtureValue(minorCivId));
    expect(result.ok).toBe(true);
    expect(state).toEqual(before);
  });

  it('war, then peace', () => {
    const { state, minorCivId } = actionState('untouched-war');
    const before = structuredClone(state);
    const atWar = setMinorCivWarState(state, 'player', fixtureValue(minorCivId), true, new EventBus());
    expect(atWar.ok).toBe(true);
    expect(state).toEqual(before);
    const atWarBefore = structuredClone(atWar.state);
    const peace = setMinorCivWarState(atWar.state, 'player', fixtureValue(minorCivId), false, new EventBus());
    expect(peace.ok).toBe(true);
    expect(atWar.state).toEqual(atWarBefore);
  });

  it('clears asymmetric minor-side war with an overlord vassal when the overlord makes peace', () => {
    const { state, minorCivId } = actionState('asymmetric-vassal-peace');
    const vassalId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const id = fixtureValue(minorCivId);
    state.civilizations.player = {
      ...fixtureValue(state.civilizations.player),
      diplomacy: {
        ...fixtureValue(state.civilizations.player).diplomacy,
        atWarWith: [id],
        vassalage: { ...fixtureValue(state.civilizations.player).diplomacy.vassalage, vassals: [vassalId] },
      },
    };
    state.civilizations[vassalId] = {
      ...fixtureValue(state.civilizations[vassalId]),
      diplomacy: {
        ...fixtureValue(state.civilizations[vassalId]).diplomacy,
        atWarWith: [],
        vassalage: { ...fixtureValue(state.civilizations[vassalId]).diplomacy.vassalage, overlord: 'player' },
      },
    };
    state.minorCivs[id] = {
      ...fixtureValue(state.minorCivs[id]),
      diplomacy: {
        ...fixtureValue(state.minorCivs[id]).diplomacy,
        atWarWith: ['player', vassalId],
      },
    };

    const peace = setMinorCivWarState(state, 'player', id, false, new EventBus());
    expect(peace.ok).toBe(true);
    expect(fixtureValue(peace.state.minorCivs[id]).diplomacy.atWarWith).not.toContain(vassalId);
  });

  it('rejects non-finite gift/festival amounts and non-finite turn on reparations', () => {
    const base = createNewGame(undefined, 'minor-actions-r29', 'small');
    const id = Object.keys(base.minorCivs)[0]!;
    const giftState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        player: { ...fixtureValue(base.civilizations.player), gold: 500 },
      },
      minorCivs: {
        ...base.minorCivs,
        [id]: {
          ...fixtureValue(base.minorCivs[id]),
          activeQuests: {
            player: {
              id: 'q-nan-gift',
              minorCivId: id,
              majorCivId: 'player',
              type: 'gift_gold',
              target: { type: 'gift_gold', amount: Number.NaN },
              reward: { relationship: 10 },
              issuedTurn: 1,
              expiresTurn: 20,
            } as never,
          },
        },
      },
    };
    expect(performMinorCivGift(giftState, 'player', id).ok).toBe(false);

    const festState = {
      ...giftState,
      minorCivs: {
        ...giftState.minorCivs,
        [id]: {
          ...fixtureValue(giftState.minorCivs[id]),
          activeQuests: {
            player: {
              id: 'q-nan-fest',
              minorCivId: id,
              majorCivId: 'player',
              type: 'sponsor_festival',
              target: { type: 'sponsor_festival', amount: Number.NaN },
              reward: { relationship: 10 },
              issuedTurn: 1,
              expiresTurn: 20,
            } as never,
          },
        },
      },
    };
    expect(performMinorCivFestival(festState, 'player', id).ok).toBe(false);

    const nanTurnState = { ...giftState, turn: Number.NaN };
    expect(performMinorCivReparations(nanTurnState, 'player', id).ok).toBe(false);
    expect(performMinorCivGift(nanTurnState, 'player', id).ok).toBe(false);
    expect(performMinorCivFestival({ ...festState, turn: Number.NaN }, 'player', id).ok).toBe(false);
  });
});

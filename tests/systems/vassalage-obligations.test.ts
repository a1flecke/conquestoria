import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { resolveMajorCityCapture, emitMajorCityCaptureEvents } from '@/systems/city-capture-system';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { describe, it, expect, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { applyDiplomaticAction, acceptDiplomaticRequest, rejectDiplomaticRequest } from '@/systems/diplomacy-system';
import { enqueueTreatyProposal, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/systems/diplomacy-requests';
import { processVassalageTurn } from '@/systems/diplomacy-vassalage';
import { makePeace } from '@/systems/diplomacy-war';
import { processTurn } from '@/engine/turn/turn-manager';
import { assertBilateralWar } from '@/engine/state-invariants/entity-invariants';
import { makeVassalageFixture } from './helpers/vassalage-fixture';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

function active() {
  const pending = applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage', new EventBus()).state;
  return workingStateOf(acceptDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id, new EventBus()).state);
}

describe('#910 protection and independence', () => {
  it('starts per-vassal protection on a real war declaration and clears it on defense', () => {
    const state = active();
    const attacked = applyDiplomaticAction(state, 'third', 'vassal', 'declare_war', new EventBus()).state;
    expect(fixtureValue(attacked.civilizations.vassal).diplomacy.vassalage.protectionTimers).toEqual([{ attackerCivId: 'third', turnsRemaining: 3 }]);
    expect(fixtureValue(state.civilizations.vassal).diplomacy.atWarWith).toEqual([]);
    const defended = applyDiplomaticAction(attacked, 'overlord', 'third', 'declare_war', new EventBus()).state;
    expect(fixtureValue(defended.civilizations.vassal).diplomacy.vassalage.protectionTimers).toEqual([]);
  });
  it('enforces vassal restrictions on the canonical human and AI action path', () => {
    const state = active();
    for (const action of ['declare_war', 'alliance', 'trade_agreement'] as const) {
      expect(applyDiplomaticAction(state, 'vassal', 'third', action, new EventBus()).state).toBe(state);
    }
  });
  it('joins an overlord war without vassal treachery', () => {
    const state = applyDiplomaticAction(active(), 'overlord', 'third', 'declare_war', new EventBus()).state;
    expect(fixtureValue(state.civilizations.vassal).diplomacy.atWarWith).toContain('third');
    expect(fixtureValue(state.civilizations.third).diplomacy.atWarWith).toContain('vassal');
    expect(fixtureValue(state.civilizations.vassal).diplomacy.treacheryScore).toBe(0);
  });
  it('does not let turn processing petition or decide independence for a human', () => {
    const state = active();
    owned(state.civilizations, 'overlord').units = [];
    const after = processTurn(state, new EventBus());
    expect(fixtureValue(after.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    expect(after.pendingDiplomacyRequests).toEqual([]);
  });
  it.each([true, false])('human recipient owns independence resolution: accepted=%s', accepted => {
    const state = active();
    owned(state.civilizations, 'overlord').units = [];
    const pending = applyDiplomaticAction(state, 'vassal', 'overlord', 'petition_independence', new EventBus()).state;
    expect(pending.pendingDiplomacyRequests).toContainEqual(expect.objectContaining({ type: 'independence', fromCivId: 'vassal', toCivId: 'overlord' }));
    expect(fixtureValue(pending.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    const id = fixtureValue(pending.pendingDiplomacyRequests![0]).id;
    const bus = new EventBus();
    const ended = vi.fn();
    bus.on('diplomacy:vassalage-ended', ended);
    expect(acceptDiplomaticRequest(pending, 'third', id, bus).state).toBe(pending);
    const result = accepted ? acceptDiplomaticRequest(pending, 'overlord', id, bus).state : rejectDiplomaticRequest(pending, 'overlord', id, bus);
    expect(fixtureValue(result.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
    expect(fixtureValue(result.civilizations.overlord).diplomacy.vassalage.vassals).toEqual([]);
    expect(fixtureValue(result.civilizations.vassal).diplomacy.atWarWith.includes('overlord')).toBe(!accepted);
    expect(fixtureValue(result.civilizations.vassal).diplomacy.treacheryScore).toBe(accepted ? 0 : 20);
    expect(result.pendingDiplomacyRequests).toEqual([]);
    expect(ended).toHaveBeenCalledTimes(1);
  });
  it('refuses a live duplicate and renews only the expired petition', () => {
    const state = active();
    owned(state.civilizations, 'overlord').units = [];
    const withTreaty = enqueueTreatyProposal(state, 'third', 'overlord', 'trade_agreement', -1).state;
    const unrelated = fixtureValue(withTreaty.pendingDiplomacyRequests?.[0]);
    const initial = applyDiplomaticAction(
      { ...withTreaty, turn: state.turn + 1 }, 'vassal', 'overlord', 'petition_independence', new EventBus(),
    ).state;
    const original = fixtureValue(initial.pendingDiplomacyRequests?.find(request => request.type === 'independence'));
    const live = { ...initial, turn: state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS };
    const bus = new EventBus();
    const requested = vi.fn();
    bus.on('diplomacy:independence-requested', requested);

    const duplicate = applyDiplomaticAction(live, 'vassal', 'overlord', 'petition_independence', bus);
    expect.soft(duplicate).toMatchObject({ ok: false, reason: 'independence-petition-pending' });
    expect.soft(duplicate.state).toBe(live);
    expect(requested).not.toHaveBeenCalled();

    const expired = { ...live, turn: live.turn + 1 };
    const renewed = applyDiplomaticAction(expired, 'vassal', 'overlord', 'petition_independence', bus);
    expect(renewed.ok).toBe(true);
    expect(renewed.state.pendingDiplomacyRequests).toEqual([unrelated, {
      ...original, id: `independence:vassal:overlord:${expired.turn}`, turnIssued: expired.turn,
    }]);
    expect(requested).toHaveBeenCalledExactlyOnceWith({ vassalId: 'vassal', overlordId: 'overlord' });
    assertBilateralWar(renewed.state);
  });
  it('overlord release clears both sides, protection and treaties with abandonment cost', () => {
    const state = active();
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionTimers = [{ attackerCivId: 'third', turnsRemaining: 2 }];
    const result = applyDiplomaticAction(state, 'overlord', 'vassal', 'release_vassal', new EventBus()).state;
    expect(fixtureValue(result.civilizations.vassal).diplomacy.vassalage).toMatchObject({ overlord: null, protectionTimers: [] });
    expect(fixtureValue(result.civilizations.overlord).diplomacy.vassalage.vassals).toEqual([]);
    expect(fixtureValue(result.civilizations.overlord).diplomacy.treacheryScore).toBe(40);
    expect(fixtureValue(result.civilizations.vassal).diplomacy.treaties.filter(t => t.type === 'vassalage')).toEqual([]);
  });
});


describe('#910 protection transitions', () => {
  it('ticks once, expires once, and becomes independent when protection reaches 20', () => {
    let state = applyDiplomaticAction(active(), 'third', 'vassal', 'declare_war', new EventBus()).state;
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionScore = 40;
    const bus = new EventBus(); const failed = vi.fn(); bus.on('diplomacy:protection-failed', failed);
    state = processVassalageTurn(state, bus);
    expect(fixtureValue(fixtureValue(state.civilizations.vassal).diplomacy.vassalage.protectionTimers[0]).turnsRemaining).toBe(2);
    state = processVassalageTurn(state, bus); state = processVassalageTurn(state, bus);
    expect(failed).toHaveBeenCalledTimes(1);
    expect(fixtureValue(state.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
    processVassalageTurn(state, bus); expect(failed).toHaveBeenCalledTimes(1);
  });
  it('an AI overlord answers the same protection obligation', () => {
    const state = applyDiplomaticAction(active(), 'third', 'vassal', 'declare_war', new EventBus()).state;
    owned(state.civilizations, 'overlord').isHuman = false;
    const next = processVassalageTurn(state, new EventBus());
    expect(fixtureValue(next.civilizations.overlord).diplomacy.atWarWith).toContain('third');
    expect(fixtureValue(next.civilizations.vassal).diplomacy.vassalage.protectionTimers).toEqual([]);
  });
  it('military attacks restart a missed protection obligation without refreshing an existing timer', () => {
    let state = applyDiplomaticAction(active(), 'third', 'vassal', 'declare_war', new EventBus()).state;
    const attacker = state.units[fixtureValue(fixtureValue(state.civilizations.third).units[0])];
    const defender = state.units[fixtureValue(fixtureValue(state.civilizations.vassal).units[0])];
    const result = { attackerId: fixtureValue(attacker).id, defenderId: fixtureValue(defender).id, attackerDamage: 0, defenderDamage: 1, attackerSurvived: true, defenderSurvived: true, attackerStrength: 10, defenderStrength: 10, attackerPosition: fixtureValue(attacker).position, defenderPosition: fixtureValue(defender).position };
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionTimers = [];
    state = applyCombatOutcomeToState(state, result, 42).state;
    expect(fixtureValue(state.civilizations.vassal).diplomacy.vassalage.protectionTimers).toEqual([{ attackerCivId: 'third', turnsRemaining: 3 }]);
    state = processVassalageTurn(state, new EventBus());
    state = applyCombatOutcomeToState(state, result, 42).state;
    expect(fixtureValue(fixtureValue(state.civilizations.vassal).diplomacy.vassalage.protectionTimers[0]).turnsRemaining).toBe(2);
  });
  it('peace immediately clears the relevant protection timer', () => {
    const state = applyDiplomaticAction(active(), 'third', 'vassal', 'declare_war', new EventBus()).state;
    const peaceful = makePeace(fixtureValue(state.civilizations.vassal).diplomacy, 'third', state.turn);
    expect(peaceful.vassalage.protectionTimers).toEqual([]);
  });
  it('overlord elimination resets the freed vassal protection data', () => {
    const state = active(); owned(state.civilizations, 'overlord').cities = [];
    for (const [cityId, city] of Object.entries(state.cities)) {
      if (city.owner === 'overlord') delete state.cities[cityId];
    }
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionScore = 40;
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionTimers = [{attackerCivId: 'third', turnsRemaining: 1}];
    const result = eliminateCivilization(state, 'overlord', 'third');
    expect(fixtureValue(result.state.civilizations.vassal).diplomacy.vassalage).toMatchObject({overlord: null, protectionScore: 100, protectionTimers: []});
  });
  it('expired independence never starts a war or ends the agreement', () => {
    const state = active(); owned(state.civilizations, 'overlord').units = [];
    const pending = workingStateOf(applyDiplomaticAction(state, 'vassal', 'overlord', 'petition_independence', new EventBus()).state);
    pending.turn += 10;
    const after = rejectDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id, new EventBus());
    expect(fixtureValue(after.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    expect(fixtureValue(after.civilizations.vassal).diplomacy.atWarWith).toEqual([]);
  });
});


it('cannot keep an active vassalage link while declaring war on your own vassal or inviting it to a new league', () => {
  const state = active(); const bus = new EventBus();
  expect(applyDiplomaticAction(state, 'overlord', 'vassal', 'declare_war', bus).state).toBe(state);
  expect(applyDiplomaticAction(state, 'third', 'vassal', 'propose_league', bus).state).toBe(state);
});


it.each([true, false])('announces freedom at the shared capture/elimination source for human conqueror=%s', human => {
  const state = active(); owned(state.civilizations, 'third').isHuman = human;
  const cityId = fixtureValue(state.civilizations.overlord).cities[0];
  const result = resolveMajorCityCapture(state, fixtureValue(cityId), 'third', 'occupy', state.turn);
  const bus = new EventBus(); const ended = vi.fn(); bus.on('diplomacy:vassalage-ended', ended);
  emitMajorCityCaptureEvents(state, result, fixtureValue(cityId), 'third', 'overlord', bus);
  expect(ended).toHaveBeenCalledExactlyOnceWith({vassalId: 'vassal', overlordId: 'overlord', reason: 'overlord_eliminated'});
  expect(fixtureValue(result.state.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
});


it.each([true, false])('AI vassal owns its petition while recipient human=%s owns the answer', recipientHuman => {
  const state = active(); owned(state.civilizations, 'vassal').isHuman = false; owned(state.civilizations, 'overlord').isHuman = recipientHuman;
  owned(state.civilizations, 'overlord').units = [];
  const after = processVassalageTurn(state, new EventBus());
  if (recipientHuman) {
    expect(fixtureValue(after.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    expect(after.pendingDiplomacyRequests).toContainEqual(expect.objectContaining({type: 'independence', toCivId: 'overlord'}));
  } else {
    expect(fixtureValue(after.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
    expect(after.pendingDiplomacyRequests).toEqual([]);
  }
});


it('ends incompatible treaties on both sides of a forced vassal war without charging treachery', () => {
  const state = active();
  const treaty = {type: 'alliance' as const, civA: 'vassal', civB: 'third', turnsRemaining: -1};
  ownedDiplomacy(owned(state.civilizations, 'vassal')).treaties.push(treaty);
  ownedDiplomacy(owned(state.civilizations, 'third')).treaties.push(treaty);
  const next = applyDiplomaticAction(state, 'overlord', 'third', 'declare_war', new EventBus()).state;
  expect(fixtureValue(next.civilizations.vassal).diplomacy.treaties.some(t => t.type === 'alliance')).toBe(false);
  expect(fixtureValue(next.civilizations.third).diplomacy.treaties.some(t => t.type === 'alliance')).toBe(false);
  expect(fixtureValue(next.civilizations.vassal).diplomacy.treacheryScore).toBe(0);
});

it('cleans up stale vassalage links for eliminated vassals in processVassalageTurn and never self-wars in defendVassal', async () => {
  const { defendVassal } = await import('@/systems/diplomacy-vassalage');
  const state = active();
  ownedDiplomacy(owned(state.civilizations, 'vassal')).atWarWith.push('overlord');
  ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.protectionTimers.push({ attackerCivId: 'overlord', turnsRemaining: 2 });
  const defended = defendVassal(state, 'overlord', 'vassal', new EventBus());
  expect(fixtureValue(defended.civilizations.overlord).diplomacy.atWarWith).not.toContain('overlord');

  const deadVassalState = active();
  owned(deadVassalState.civilizations, 'vassal').isEliminated = true;
  const cleaned = processVassalageTurn(deadVassalState, new EventBus());
  expect(fixtureValue(cleaned.civilizations.vassal).diplomacy.vassalage.overlord).toBeNull();
  expect(fixtureValue(cleaned.civilizations.overlord).diplomacy.vassalage.vassals).not.toContain('vassal');
});

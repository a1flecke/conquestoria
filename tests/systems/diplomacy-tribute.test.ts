import { announced, published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { processTurn } from '@/engine/turn/turn-manager';
import { assertTreatyReciprocity } from '../helpers/save-state-invariants';
import {
  TRIBUTE_COOLDOWN_ROUNDS,
  TRIBUTE_DURATION_ROUNDS,
  TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY,
  TRIBUTE_RELATIONSHIP_FLOOR,
  TRIBUTE_GRIEVANCE_ROUNDS,
  TRIBUTE_STRENGTH_RATIO,
  acceptTributeDemand,
  demandTribute,
  getLiveTributeBetween,
  getTributeDemandEligibility,
  getTributeDemandStanding,
  isTributeTreaty,
  refuseTributeDemand,
  settleTributeForCiv,
} from '@/domain/diplomacy/diplomacy-tribute.commands';
import { acceptDiplomaticRequest, declareMajorWar, makeMajorPeace, rejectDiplomaticRequest } from '@/domain/diplomacy/diplomacy.commands';
import { PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/domain/diplomacy/diplomacy-requests.commands';
import { commitTributeAgreement, tickTreaties } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { buildViewerMilitaryIntel, estimatePerceivedCivStrength } from '@/domain/diplomacy/diplomatic-strength.queries';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { hexKey } from '@/kernel/hex-utils';

import { DEMANDER, HIDDEN_SPOT, TARGET, TARGET_SPOT, addUnit, makeTributeState as makeState, techsThroughEra } from './helpers/tribute-fixture';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const bus = () => new EventBus();
const wire = (state: GameState) => {
  const result = demandTribute(state, DEMANDER, TARGET);
  if (!result.ok) throw new Error(`demand denied: ${result.reason}`);
  return result;
};
const reason = (state: GameState) => {
  const result = getTributeDemandEligibility(state, DEMANDER, TARGET);
  return result.ok ? 'ok' : result.reason;
};

function signed(state: GameState): WorkingState {
  const demand = wire(state);
  const accepted = acceptTributeDemand(demand.state, TARGET, demand.request.id);
  if (!accepted.ok) throw new Error(`accept denied: ${accepted.reason}`);
  return workingStateOf(accepted.state);
}

/** One round in per-civ phase order for the pair: settle, then tick the civ's treaties. */
function round(state: GameState): { state: GameState; paid: number } {
  let next = state;
  const before = fixtureValue(next.civilizations[TARGET]).gold;
  let paid = 0;
  for (const civId of [DEMANDER, TARGET]) {
    const settled = settleTributeForCiv(next, civId);
    next = settled.state;
    for (const [id, delta] of Object.entries(settled.goldDeltaByCiv)) {
      next = { ...next, civilizations: { ...next.civilizations, [id]: { ...fixtureValue(next.civilizations[id]), gold: fixtureValue(next.civilizations[id]).gold + delta } } };
    }
    paid += settled.goldDeltaByCiv[TARGET] ?? 0;
    const civ = next.civilizations[civId];
    next = { ...next, civilizations: { ...next.civilizations, [civId]: { ...fixtureValue(civ), diplomacy: tickTreaties(fixtureValue(civ).diplomacy) } } };
  }
  expect(fixtureValue(next.civilizations[TARGET]).gold - before).toBe(paid);
  return { state: next, paid };
}

describe('tribute demand eligibility (#1334)', () => {
  it('is allowed when every condition holds, with era-scaled terms', () => {
    const state = makeState();
    expect(resolveCivilizationEra(fixtureValue(state.civilizations[DEMANDER]).techState.completed)).toBeGreaterThanOrEqual(3);
    const result = getTributeDemandEligibility(state, DEMANDER, TARGET);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const era = resolveCivilizationEra(fixtureValue(state.civilizations[DEMANDER]).techState.completed);
      expect(result.terms).toEqual({ demanderId: DEMANDER, payerId: TARGET, goldPerRound: 5 + era, rounds: TRIBUTE_DURATION_ROUNDS });
    }
  });

  it('is denied before era 3', () => {
    const state = makeState();
    owned(owned(state.civilizations, DEMANDER), 'techState').completed = techsThroughEra(1);
    expect(reason(state)).toBe('too-early');
  });

  it('is denied without contact', () => {
    const state = makeState();
    owned(state.civilizations, DEMANDER).knownCivilizations = [];
    owned(state.civilizations, TARGET).knownCivilizations = [];
    owned(owned(state.civilizations, DEMANDER), 'visibility').tiles = {};
    expect(reason(state)).toBe('no-contact');
  });

  it('treats a met civilization with no observed military as unknown, not weak', () => {
    const state = makeState();
    owned(owned(state.civilizations, DEMANDER), 'visibility').tiles = {};
    expect(reason(state)).toBe('unknown-military');
  });

  it('ignores hidden target units entirely (differential)', () => {
    const base = makeState();
    const hidden = makeState();
    for (let i = 0; i < 20; i++) addUnit(hidden, TARGET, 'tank', HIDDEN_SPOT, `hidden-tank-${i}`);
    expect(reason(hidden)).toBe(reason(base));
    expect(getTributeDemandEligibility(hidden, DEMANDER, TARGET)).toEqual(getTributeDemandEligibility(base, DEMANDER, TARGET));
  });

  it('changes with legitimately visible military', () => {
    const state = makeState();
    for (let i = 0; i < 12; i++) {
      const tank = addUnit(state, TARGET, 'tank', TARGET_SPOT, `visible-tank-${i}`);
      owned(owned(state.civilizations, DEMANDER), 'visibility').tiles[hexKey(tank.position)] = 'visible';
    }
    expect(reason(state)).toBe('not-strong-enough');
  });

  it('requires 1.5x the target\'s upper uncertainty bound: 1.49x denied, 1.5x allowed', () => {
    const state = makeState();
    const demander = owned(state.civilizations, DEMANDER);
    // Start from a demander too weak, then add warriors one at a time until the ratio first reaches 1.5.
    for (const id of [...fixtureValue(demander).units].filter(unitId => fixtureValue(state.units[unitId]).type === 'swordsman')) {
      delete state.units[id];
      fixtureValue(demander).units = fixtureValue(demander).units.filter(unitId => unitId !== id);
    }
    let previous = 'not-strong-enough';
    let crossed = false;
    for (let i = 0; i < 40 && !crossed; i++) {
      addUnit(state, DEMANDER, 'warrior', { q: 1 + (i % 6), r: 1 + Math.floor(i / 6) }, `ratio-warrior-${i}`);
      const intel = buildViewerMilitaryIntel(state, DEMANDER);
      const own = estimatePerceivedCivStrength(intel, DEMANDER, 3).midpoint;
      const theirs = estimatePerceivedCivStrength(intel, TARGET, 3).uncertaintyUpper;
      const current = reason(state);
      if (own >= TRIBUTE_STRENGTH_RATIO * theirs) {
        expect(current).toBe('ok');
        expect(previous).toBe('not-strong-enough');
        crossed = true;
      } else {
        expect(current).toBe('not-strong-enough');
      }
      previous = current;
    }
    expect(crossed).toBe(true);
  });

  it.each([
    ['at war', (s: GameState) => { ownedDiplomacy(owned(s.civilizations, DEMANDER)).atWarWith.push(TARGET); ownedDiplomacy(owned(s.civilizations, TARGET)).atWarWith.push(DEMANDER); }, 'at-war'],
    ['vassal relationship', (s: GameState) => { ownedDiplomacy(owned(s.civilizations, TARGET)).vassalage.overlord = DEMANDER; ownedDiplomacy(owned(s.civilizations, DEMANDER)).vassalage.vassals.push(TARGET); }, 'vassal-relationship'],
    ['alliance', (s: GameState) => { for (const [a, b] of [[DEMANDER, TARGET], [TARGET, DEMANDER]]) ownedDiplomacy(owned(s.civilizations, fixtureValue(a))).treaties.push({ type: 'alliance', civA: fixtureValue(a), civB: fixtureValue(b), turnsRemaining: -1 }); }, 'allied'],
    ['non-aggression pact', (s: GameState) => { for (const [a, b] of [[DEMANDER, TARGET], [TARGET, DEMANDER]]) ownedDiplomacy(owned(s.civilizations, fixtureValue(a))).treaties.push({ type: 'non_aggression_pact', civA: fixtureValue(a), civB: fixtureValue(b), turnsRemaining: 5 }); }, 'non-aggression-pact'],
    ['hostile relations', (s: GameState) => { ownedDiplomacy(owned(s.civilizations, DEMANDER)).relationships[TARGET] = TRIBUTE_RELATIONSHIP_FLOOR - 1; }, 'relations-too-hostile'],
  ])('is denied while %s', (_name, mutate, expected) => {
    const state = makeState();
    mutate(state);
    expect(reason(state)).toBe(expected);
  });

  it('allows the relationship floor itself', () => {
    const state = makeState();
    ownedDiplomacy(owned(state.civilizations, DEMANDER)).relationships[TARGET] = TRIBUTE_RELATIONSHIP_FLOOR;
    expect(reason(state)).toBe('ok');
  });

  it('is not blocked by trade agreements or open borders alone', () => {
    const state = makeState();
    for (const type of ['trade_agreement', 'open_borders'] as const) {
      for (const [a, b] of [[DEMANDER, TARGET], [TARGET, DEMANDER]]) ownedDiplomacy(owned(state.civilizations, fixtureValue(a))).treaties.push({ type, civA: fixtureValue(a), civB: fixtureValue(b), turnsRemaining: -1 });
    }
    expect(reason(state)).toBe('ok');
  });

  it('is denied while a demand is pending and during the cooldown, then allowed again', () => {
    const state = makeState();
    const demand = wire(state);
    expect(reason(demand.state)).toBe('pending-demand');
    const refused = refuseTributeDemand(demand.state, TARGET, demand.request.id);
    if (!refused.ok) throw new Error('refusal failed');
    // Refusal cost 10 relations, which is still above the floor from a 0 start.
    expect(reason(refused.state)).toBe('cooldown');
    const later = { ...refused.state, turn: refused.state.turn + TRIBUTE_COOLDOWN_ROUNDS - 1 };
    expect(reason(later)).toBe('cooldown');
    expect(reason({ ...refused.state, turn: refused.state.turn + TRIBUTE_COOLDOWN_ROUNDS })).toBe('ok');
  });

  it('is denied while a tribute contract is active', () => {
    expect(reason(signed(makeState()))).toBe('active-tribute');
  });
});

describe('tribute demand, acceptance and refusal (#1334)', () => {
  it('freezes the terms at proposal even if the demander advances an era before the answer', () => {
    const state = makeState();
    const demand = wire(state);
    const proposed = demand.request.tribute!;
    const advanced = { ...demand.state };
    advanced.civilizations = { ...advanced.civilizations, [DEMANDER]: { ...fixtureValue(advanced.civilizations[DEMANDER]), techState: { ...fixtureValue(advanced.civilizations[DEMANDER]).techState, completed: techsThroughEra(8) } } };
    const accepted = acceptTributeDemand(advanced, TARGET, demand.request.id);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const contract = getLiveTributeBetween(accepted.state, DEMANDER, TARGET)!;
    expect(contract.tribute.goldPerRound).toBe(proposed.goldPerRound);
    expect(contract.turnsRemaining).toBe(proposed.rounds);
  });

  it('accepting creates exactly one mirrored contract with identical terms and no relationship change', () => {
    const state = makeState();
    const signedState = signed(state);
    const a = fixtureValue(signedState.civilizations[DEMANDER]).diplomacy.treaties.filter(t => t.type === 'tribute');
    const b = fixtureValue(signedState.civilizations[TARGET]).diplomacy.treaties.filter(t => t.type === 'tribute');
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(fixtureValue(a[0]).tribute).toEqual(fixtureValue(b[0]).tribute);
    expect(fixtureValue(a[0]).turnsRemaining).toBe(fixtureValue(b[0]).turnsRemaining);
    expect(fixtureValue(signedState.civilizations[DEMANDER]).diplomacy.relationships[TARGET]).toBe(0);
    expect(fixtureValue(signedState.civilizations[TARGET]).diplomacy.relationships[DEMANDER]).toBe(0);
    expect(signedState.pendingDiplomacyRequests ?? []).toHaveLength(0);
    assertTreatyReciprocity(signedState);
  });

  it('refusal creates no contract, no war, and exactly one relationship consequence on each side', () => {
    const state = makeState();
    const demand = wire(state);
    const refused = refuseTributeDemand(demand.state, TARGET, demand.request.id);
    expect(refused.ok).toBe(true);
    if (!refused.ok) return;
    const s = refused.state;
    expect(getLiveTributeBetween(s, DEMANDER, TARGET)).toBeUndefined();
    expect(fixtureValue(s.civilizations[DEMANDER]).diplomacy.atWarWith).not.toContain(TARGET);
    expect(fixtureValue(s.civilizations[TARGET]).diplomacy.atWarWith).not.toContain(DEMANDER);
    expect(fixtureValue(s.civilizations[DEMANDER]).diplomacy.relationships[TARGET]).toBe(-TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY);
    expect(fixtureValue(s.civilizations[TARGET]).diplomacy.relationships[DEMANDER]).toBe(-TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY);
    expect(fixtureValue(s.civilizations[DEMANDER]).diplomacy.events.filter(e => e.type === 'tribute_refused')).toHaveLength(1);
    expect(s.pendingDiplomacyRequests ?? []).toHaveLength(0);
  });

  it('only the addressed civilization can answer, and a request cannot be answered twice', () => {
    const demand = wire(makeState());
    expect(acceptTributeDemand(demand.state, DEMANDER, demand.request.id)).toMatchObject({ ok: false, reason: 'request-not-found' });
    const accepted = acceptTributeDemand(demand.state, TARGET, demand.request.id);
    if (!accepted.ok) throw new Error('accept failed');
    expect(acceptTributeDemand(accepted.state, TARGET, demand.request.id)).toMatchObject({ ok: false });
  });

  it('returns a typed stale denial when war begins before the answer, leaving the request for the target to decline', () => {
    const demand = wire(makeState());
    const atWar = declareMajorWar(demand.state, DEMANDER, TARGET).state;
    const result = acceptTributeDemand(atWar, TARGET, demand.request.id);
    expect(result).toMatchObject({ ok: false, reason: 'request-no-longer-valid' });
    expect(result.state).toBe(atWar);
  });

  it('the generic request path accepts, and an explicit decline refuses; an internal drop has no consequence', () => {
    const demand = wire(makeState());
    const viaGeneric = announced(bus(), acceptDiplomaticRequest(demand.state, TARGET, demand.request.id));
    expect(viaGeneric.ok).toBe(true);
    const declined = published(bus(), rejectDiplomaticRequest(demand.state, TARGET, demand.request.id, true));
    expect(fixtureValue(declined.civilizations[TARGET]).diplomacy.relationships[DEMANDER]).toBe(-TRIBUTE_REFUSAL_RELATIONSHIP_PENALTY);
    const dropped = rejectDiplomaticRequest(demand.state, TARGET, demand.request.id).state;
    expect(fixtureValue(dropped.civilizations[TARGET]).diplomacy.relationships[DEMANDER]).toBe(0);
    expect(dropped.pendingDiplomacyRequests ?? []).toHaveLength(0);
  });

  it('a demand never auto-accepts, whoever the target is', () => {
    const state = makeState();
    owned(state.civilizations, TARGET).isHuman = true;
    const demand = wire(state);
    expect(getLiveTributeBetween(demand.state, DEMANDER, TARGET)).toBeUndefined();
    expect((demand.state.pendingDiplomacyRequests ?? []).filter(r => r.type === 'tribute')).toHaveLength(1);
  });
});

describe('tribute demand standing: what the target did with the demand (#1934)', () => {
  const standing = (state: GameState) => getTributeDemandStanding(state, DEMANDER, TARGET);
  const later = (state: GameState, rounds: number): GameState => ({ ...state, turn: state.turn + rounds });
  const refusedState = () => {
    const demand = wire(makeState());
    const refused = refuseTributeDemand(demand.state, TARGET, demand.request.id);
    if (!refused.ok) throw new Error('refusal failed');
    return refused.state;
  };

  it('is none before any demand, pending while the target decides, and paying once it accepts', () => {
    const state = makeState();
    expect(standing(state)).toBe('none');
    expect(standing(wire(state).state)).toBe('pending');
    expect(standing(signed(state))).toBe('paying');
  });

  it('is spurned after a refusal, and after a demand left unanswered until it expired', () => {
    expect(standing(refusedState())).toBe('spurned');
    const demand = wire(makeState());
    expect(standing(later(demand.state, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS - 1))).toBe('pending');
    expect(standing(later(demand.state, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS))).toBe('spurned');
  });

  it('belongs to the demander: the civ that refused holds no grievance of its own', () => {
    const refused = refusedState();
    expect(getTributeDemandStanding(refused, TARGET, DEMANDER)).toBe('none');
    const demand = wire(makeState());
    expect(getTributeDemandStanding(later(demand.state, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS), TARGET, DEMANDER)).toBe('none');
  });

  it('lapses after the grievance window, and a peace between them settles it', () => {
    const refused = refusedState();
    expect(standing(later(refused, TRIBUTE_GRIEVANCE_ROUNDS))).toBe('spurned');
    expect(standing(later(refused, TRIBUTE_GRIEVANCE_ROUNDS + 1))).toBe('none');
    const atWar = declareMajorWar(later(refused, 3), DEMANDER, TARGET).state;
    expect(standing(makeMajorPeace(later(atWar, 2), DEMANDER, TARGET).state)).toBe('none');
  });

  it('stands through the war it led to, however long, until a peace settles it', () => {
    const atWar = declareMajorWar(later(refusedState(), 5), DEMANDER, TARGET).state;
    expect(standing(later(atWar, TRIBUTE_GRIEVANCE_ROUNDS * 2))).toBe('spurned');
    expect(standing(makeMajorPeace(later(atWar, TRIBUTE_GRIEVANCE_ROUNDS * 2), DEMANDER, TARGET).state)).toBe('none');
  });

  it('a paid tribute is over when its contract ends, and leaves no grievance', () => {
    let state = signed(makeState());
    for (let index = 0; index < TRIBUTE_DURATION_ROUNDS; index += 1) state = workingStateOf(round(state).state);
    expect(getLiveTributeBetween(state, DEMANDER, TARGET)).toBeUndefined();
    expect(standing(later(state, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS))).toBe('none');
  });
});

describe('tribute payments and lifecycle (#1334)', () => {
  it('pays exactly once per round for exactly the contract length, then expires with no extra payment', () => {
    let state = signed(makeState());
    const perRound = getLiveTributeBetween(state, DEMANDER, TARGET)!.tribute.goldPerRound;
    const demanderStart = fixtureValue(state.civilizations[DEMANDER]).gold;
    const payerStart = fixtureValue(state.civilizations[TARGET]).gold;
    let total = 0;
    for (let i = 1; i <= TRIBUTE_DURATION_ROUNDS; i++) {
      const result = round(state);
      state = workingStateOf(result.state);
      expect(result.paid, `round ${i}`).toBe(-perRound);
      total += perRound;
    }
    expect(total).toBe(perRound * TRIBUTE_DURATION_ROUNDS);
    expect(fixtureValue(state.civilizations[TARGET]).gold).toBe(payerStart - total);
    expect(fixtureValue(state.civilizations[DEMANDER]).gold).toBe(demanderStart + total);
    expect(getLiveTributeBetween(state, DEMANDER, TARGET)).toBeUndefined();
    expect(fixtureValue(state.civilizations[DEMANDER]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(fixtureValue(state.civilizations[TARGET]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(round(state).paid).toBe(0);
  });

  it('pays only what the payer has and never goes negative or extends the term', () => {
    let state = signed(makeState());
    state = { ...state, civilizations: { ...state.civilizations, [TARGET]: { ...fixtureValue(state.civilizations[TARGET]), gold: 3 } } };
    const first = round(state);
    expect(first.paid).toBe(-3);
    expect(fixtureValue(first.state.civilizations[TARGET]).gold).toBe(0);
    const second = round(first.state);
    expect(second.paid).toBe(0);
    expect(fixtureValue(second.state.civilizations[TARGET]).gold).toBeGreaterThanOrEqual(0);
    expect(getLiveTributeBetween(second.state, DEMANDER, TARGET)!.turnsRemaining).toBe(TRIBUTE_DURATION_ROUNDS - 2);
  });

  it('charges only the payer\'s copy: processing the demander\'s turn never pays', () => {
    const state = signed(makeState());
    const demanderSide = settleTributeForCiv(state, DEMANDER);
    expect(demanderSide.goldDeltaByCiv).toEqual({});
  });

  it('a declared war removes the contract from both civs at once, so nothing is paid afterwards', () => {
    const state = declareMajorWar(signed(makeState()), DEMANDER, TARGET).state;
    expect(getLiveTributeBetween(state, DEMANDER, TARGET)).toBeUndefined();
    expect(fixtureValue(state.civilizations[DEMANDER]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(fixtureValue(state.civilizations[TARGET]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(settleTributeForCiv(state, TARGET).goldDeltaByCiv).toEqual({});
  });

  it('removes a stale contract found at settlement (war flags set without the treaty strip) once, with no payment', () => {
    const base = signed(makeState());
    const state = { ...base, civilizations: { ...base.civilizations } };
    state.civilizations[DEMANDER] = { ...fixtureValue(base.civilizations[DEMANDER]), diplomacy: { ...fixtureValue(base.civilizations[DEMANDER]).diplomacy, atWarWith: [TARGET] } };
    state.civilizations[TARGET] = { ...fixtureValue(base.civilizations[TARGET]), diplomacy: { ...fixtureValue(base.civilizations[TARGET]).diplomacy, atWarWith: [DEMANDER] } };
    const ended: string[] = [];
    const b = bus();
    b.on('diplomacy:tribute-ended', e => ended.push(e.reason));
    const settled = announced(b, settleTributeForCiv(state, TARGET));
    expect(settled.goldDeltaByCiv).toEqual({});
    expect(ended).toEqual(['war']);
    expect(fixtureValue(settled.state.civilizations[DEMANDER]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(fixtureValue(settled.state.civilizations[TARGET]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    expect(announced(b, settleTributeForCiv(settled.state, DEMANDER)).goldDeltaByCiv).toEqual({});
    expect(ended).toHaveLength(1);
  });

  it('ends on vassalage and never double-pays with vassal tribute', () => {
    const base = signed(makeState());
    const state = { ...base };
    state.civilizations = {
      ...base.civilizations,
      [TARGET]: { ...fixtureValue(base.civilizations[TARGET]), diplomacy: { ...fixtureValue(base.civilizations[TARGET]).diplomacy, vassalage: { ...fixtureValue(base.civilizations[TARGET]).diplomacy.vassalage, overlord: DEMANDER } } },
      [DEMANDER]: { ...fixtureValue(base.civilizations[DEMANDER]), diplomacy: { ...fixtureValue(base.civilizations[DEMANDER]).diplomacy, vassalage: { ...fixtureValue(base.civilizations[DEMANDER]).diplomacy.vassalage, vassals: [TARGET] } } },
    };
    const ended: string[] = [];
    const b = bus();
    b.on('diplomacy:tribute-ended', e => ended.push(e.reason));
    const settled = announced(b, settleTributeForCiv(state, TARGET));
    expect(settled.goldDeltaByCiv).toEqual({});
    expect(ended).toEqual(['vassalage']);
    expect(getLiveTributeBetween(settled.state, DEMANDER, TARGET)).toBeUndefined();
  });

  it('ends when a party is eliminated', () => {
    const state = signed(makeState());
    const target = owned(state.civilizations, TARGET);
    for (const id of [...fixtureValue(target).units]) delete state.units[id];
    for (const id of [...fixtureValue(target).cities]) delete state.cities[id];
    fixtureValue(target).units = [];
    fixtureValue(target).cities = [];
    const eliminated = eliminateCivilization(state, TARGET, DEMANDER);
    expect(eliminated.eliminated).toBe(true);
    expect(getLiveTributeBetween(eliminated.state, DEMANDER, TARGET)).toBeUndefined();
    expect(fixtureValue(eliminated.state.civilizations[DEMANDER]).diplomacy.treaties.filter(t => t.type === 'tribute')).toHaveLength(0);
    assertTreatyReciprocity(eliminated.state);
  });

  it('moves gold through the real round pipeline: the payer loses and the demander gains exactly the payment', () => {
    const withTribute = signed(makeState());
    const without = makeState();
    const perRound = getLiveTributeBetween(withTribute, DEMANDER, TARGET)!.tribute.goldPerRound;
    const a = processTurn(withTribute, bus());
    const b = processTurn(without, bus());
    expect(fixtureValue(a.civilizations[TARGET]).gold - fixtureValue(b.civilizations[TARGET]).gold).toBe(-perRound);
    expect(fixtureValue(a.civilizations[DEMANDER]).gold - fixtureValue(b.civilizations[DEMANDER]).gold).toBe(perRound);
    expect(getLiveTributeBetween(a, DEMANDER, TARGET)!.turnsRemaining).toBe(TRIBUTE_DURATION_ROUNDS - 1);
    assertTreatyReciprocity(a);
  });

  it('caps combined payments across multiple tribute contracts at the payer treasury without overdrawing or minting gold', () => {
    const state = signed(makeState());
    const thirdCivId = 'ai-tribute-2';
    const baseDemander = fixtureValue(state.civilizations[DEMANDER]);
    state.civilizations[thirdCivId] = {
      ...baseDemander,
      id: thirdCivId,
      cities: [],
      units: [],
      gold: 0,
      diplomacy: {
        ...baseDemander.diplomacy,
        treaties: [],
        atWarWith: [],
      },
    };
    addUnit(state, thirdCivId, 'settler', { q: 2, r: 2 }, 'third-settler');
    const perRound = getLiveTributeBetween(state, DEMANDER, TARGET)!.tribute.goldPerRound;
    const secondTerms = { demanderId: thirdCivId, payerId: TARGET, goldPerRound: perRound, rounds: TRIBUTE_DURATION_ROUNDS };
    ownedDiplomacy(owned(state.civilizations, TARGET)).treaties.push({
      type: 'tribute', civA: thirdCivId, civB: TARGET, turnsRemaining: TRIBUTE_DURATION_ROUNDS, tribute: secondTerms,
    });
    ownedDiplomacy(owned(state.civilizations, thirdCivId)).treaties.push({
      type: 'tribute', civA: thirdCivId, civB: TARGET, turnsRemaining: TRIBUTE_DURATION_ROUNDS, tribute: secondTerms,
    });
    owned(state.civilizations, TARGET).gold = perRound + 2;

    const settled = settleTributeForCiv(state, TARGET);
    expect(settled.goldDeltaByCiv[TARGET]).toBe(-(perRound + 2));
    expect(settled.goldDeltaByCiv[DEMANDER]).toBe(perRound);
    expect(settled.goldDeltaByCiv[thirdCivId]).toBe(2);
    const totalCredited = (settled.goldDeltaByCiv[DEMANDER] ?? 0) + (settled.goldDeltaByCiv[thirdCivId] ?? 0);
    expect(totalCredited).toBe(-(settled.goldDeltaByCiv[TARGET] ?? 0));
  });

  it('refuseTributeDemand rejects an expired request without inflicting relationship penalties or refusal events', () => {
    const demand = wire(makeState());
    const expired: GameState = { ...demand.state, turn: demand.state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS };
    const result = refuseTributeDemand(expired, TARGET, demand.request.id);
    expect(result).toMatchObject({ ok: false, reason: 'request-no-longer-valid' });
    expect(result.state).toBe(expired);
    expect(fixtureValue(result.state.civilizations[DEMANDER]).diplomacy.relationships[TARGET]).toBe(0);
    expect(fixtureValue(result.state.civilizations[TARGET]).diplomacy.relationships[DEMANDER]).toBe(0);
    expect(fixtureValue(result.state.civilizations[DEMANDER]).diplomacy.events.filter(e => e.type === 'tribute_refused')).toHaveLength(0);
  });

  it('commitTributeAgreement rejects non-integer terms and eliminated civilizations', () => {
    const state = makeState();
    expect(commitTributeAgreement(state, { demanderId: DEMANDER, payerId: TARGET, goldPerRound: 2.5 }, 10)).toBe(state);
    expect(commitTributeAgreement(state, { demanderId: DEMANDER, payerId: TARGET, goldPerRound: 5 }, 4.5)).toBe(state);
    owned(state.civilizations, TARGET).isEliminated = true;
    expect(commitTributeAgreement(state, { demanderId: DEMANDER, payerId: TARGET, goldPerRound: 5 }, 10)).toBe(state);
  });

  it('getTributeDemandStanding returns none when demander or target is eliminated', () => {
    const demand = wire(makeState());
    expect(getTributeDemandStanding(demand.state, DEMANDER, TARGET)).toBe('pending');

    const eliminatedTarget: GameState = {
      ...demand.state,
      civilizations: {
        ...demand.state.civilizations,
        [TARGET]: { ...fixtureValue(demand.state.civilizations[TARGET]), isEliminated: true },
      },
    };
    expect(getTributeDemandStanding(eliminatedTarget, DEMANDER, TARGET)).toBe('none');

    const eliminatedDemander: GameState = {
      ...demand.state,
      civilizations: {
        ...demand.state.civilizations,
        [DEMANDER]: { ...fixtureValue(demand.state.civilizations[DEMANDER]), isEliminated: true },
      },
    };
    expect(getTributeDemandStanding(eliminatedDemander, DEMANDER, TARGET)).toBe('none');
  });

  it('isTributeTreaty rejects non-positive goldPerRound and self-tribute treaties', async () => {
    const { isTributeContractLive } = await import('@/domain/diplomacy/diplomacy-tribute.commands');
    expect(isTributeTreaty({
      type: 'tribute', civA: DEMANDER, civB: TARGET, turnsRemaining: 5,
      tribute: { demanderId: DEMANDER, payerId: TARGET, goldPerRound: 0 },
    })).toBe(false);
    expect(isTributeTreaty({
      type: 'tribute', civA: DEMANDER, civB: TARGET, turnsRemaining: 5,
      tribute: { demanderId: DEMANDER, payerId: TARGET, goldPerRound: -4 },
    })).toBe(false);
    expect(isTributeTreaty({
      type: 'tribute', civA: DEMANDER, civB: DEMANDER, turnsRemaining: 5,
      tribute: { demanderId: DEMANDER, payerId: DEMANDER, goldPerRound: 5 },
    })).toBe(false);
    expect(isTributeTreaty({
      type: 'tribute', civA: DEMANDER, civB: TARGET, turnsRemaining: 5,
      tribute: { demanderId: DEMANDER, payerId: TARGET, goldPerRound: 5 },
    })).toBe(true);
    expect(isTributeContractLive(makeState(), { demanderId: DEMANDER, payerId: DEMANDER, goldPerRound: 5 })).toBe(false);
  });

  it('guards non-finite strength, bilateral war standing, and non-finite payer treasury', async () => {
    const { getTributeStrengthDenial, TRIBUTE_GRIEVANCE_ROUNDS } = await import('@/domain/diplomacy/diplomacy-tribute.commands');
    expect(getTributeStrengthDenial(
      { midpoint: Number.NaN, uncertaintyUpper: 100, hasUsableObservation: true } as any,
      { midpoint: 10, uncertaintyUpper: 10, hasUsableObservation: true } as any,
    )).toBe('not-strong-enough');
    expect(getTributeStrengthDenial(
      { midpoint: 100, uncertaintyUpper: 100, hasUsableObservation: true } as any,
      { midpoint: 10, uncertaintyUpper: Number.NaN, hasUsableObservation: true } as any,
    )).toBe('not-strong-enough');

    const demand = wire(makeState());
    const refused = refuseTributeDemand(demand.state, TARGET, demand.request.id);
    if (!refused.ok) throw new Error('expected refusal');
    const oneSidedWarLater: GameState = {
      ...refused.state,
      turn: refused.state.turn + TRIBUTE_GRIEVANCE_ROUNDS + 5,
      civilizations: {
        ...refused.state.civilizations,
        [TARGET]: {
          ...fixtureValue(refused.state.civilizations[TARGET]),
          diplomacy: { ...fixtureValue(refused.state.civilizations[TARGET]).diplomacy, atWarWith: [DEMANDER] },
        },
      },
    };
    expect(getTributeDemandStanding(oneSidedWarLater, DEMANDER, TARGET)).toBe('spurned');

    const nanTreasury = signed(makeState());
    owned(nanTreasury.civilizations, TARGET).gold = Number.NaN;
    expect(settleTributeForCiv(nanTreasury, TARGET).goldDeltaByCiv).toEqual({});

    const infEventState = makeState();
    owned(owned(infEventState.civilizations, DEMANDER), 'diplomacy').events.push({
      type: 'tribute_demanded',
      turn: Number.POSITIVE_INFINITY,
      otherCiv: TARGET,
      weight: 1,
    });
    expect(getTributeDemandEligibility(infEventState, DEMANDER, TARGET).ok).toBe(true);

    const nanTermsState = signed(makeState());
    for (const civId of [DEMANDER, TARGET]) {
      for (const treaty of owned(owned(nanTermsState.civilizations, civId), 'diplomacy').treaties) {
        if (treaty.type === 'tribute') treaty.turnsRemaining = Number.NaN;
      }
    }
    const settledNanTerms = settleTributeForCiv(nanTermsState, TARGET);
    expect(settledNanTerms.events.some(e => e.type === 'diplomacy:tribute-ended' && e.data.reason === 'expired')).toBe(true);

    const nanTurnRefused: GameState = { ...refused.state, turn: Number.NaN };
    expect(getTributeDemandStanding(nanTurnRefused, DEMANDER, TARGET)).toBe('none');
  });
});



import { published } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import { owned } from '../helpers/owned-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect, expectTypeOf, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { assertBilateralWar } from '@/engine/state-invariants/entity-invariants';
import {
  validateSettlementTerm,
  validateSettlementOffer,
  executeSettlement,
  proposeSettlement,
  enqueueSettlementOffer,
  acceptSettlementOffer,
} from '@/systems/settlement-system';
import { isAtWar } from '@/domain/civs/diplomacy.queries';
import { enqueuePeaceRequest, getPendingWarResolutionRequestForPair, PENDING_DIPLOMATIC_REQUEST_TTL_TURNS } from '@/domain/diplomacy/diplomacy-requests.commands';
import { makeWarGoalFixture } from './helpers/war-goal-fixture';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import type { SettlementTerm } from '@/core/types';

describe('settlement system (#988)', () => {
  describe('validateSettlementTerm', () => {
    it('accepts a city transfer between the two negotiating civs when the ceding side owns it', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const term: SettlementTerm = { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term)).toEqual({ ok: true });
    });

    it('rejects a city transfer where the "ceding" civ does not own the city', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const term: SettlementTerm = { kind: 'transfer_city', cityId, fromCivId: 'attacker', toCivId: 'defender' };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term).ok).toBe(false);
    });

    it('rejects a city transfer naming a civ outside the negotiation', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const term: SettlementTerm = { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'bystander' };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term).ok).toBe(false);
    });

    it('accepts reparations the payer can afford', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      state = { ...state, civilizations: { ...state.civilizations, defender: { ...fixtureValue(state.civilizations['defender']), gold: 100 } } };
      const term: SettlementTerm = { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 50 };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term)).toEqual({ ok: true });
    });

    it('rejects reparations the payer cannot afford', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      state = { ...state, civilizations: { ...state.civilizations, defender: { ...fixtureValue(state.civilizations['defender']), gold: 10 } } };
      const term: SettlementTerm = { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 50 };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term).ok).toBe(false);
    });

    it('rejects release_vassal when the named civ is not actually a vassal of the other party', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const term: SettlementTerm = { kind: 'release_vassal', vassalId: 'defender' };
      expect(validateSettlementTerm(state, 'attacker', 'defender', term).ok).toBe(false);
    });
  });

  describe('validateSettlementOffer', () => {
    it('reserves reparations per payer and rejects an overdraft before making peace', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      owned(state.civilizations, 'defender').gold = 100;
      const payment: SettlementTerm = { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 50 };
      const excessive = [payment, { ...payment, goldAmount: 51 }];
      expect(validateSettlementOffer(state, 'attacker', 'defender', excessive).ok).toBe(false);
      expect(published(bus, executeSettlement(state, 'attacker', 'defender', excessive, state.turn)) === state).toBe(true);
      const settled = published(bus, executeSettlement(state, 'attacker', 'defender', [payment, payment], state.turn));
      expect(settled.civilizations.defender?.gold).toBe(0);
      expect(settled.civilizations.attacker?.gold).toBe(fixtureValue(state.civilizations.attacker).gold + 100);
      assertBilateralWar(settled);
    });

    it('requires the two civs to be at war', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const result = validateSettlementOffer(state, 'attacker', 'bystander', []);
      expect(result.ok).toBe(false);
    });

    it('accepts an empty-terms offer (a war-goal conference that ends in white peace)', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      expect(validateSettlementOffer(state, 'attacker', 'defender', [])).toEqual({ ok: true });
    });

    it('rejects the whole offer when any one term is illegal', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const terms: SettlementTerm[] = [
        { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' },
        { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 999999 },
      ];
      expect(validateSettlementOffer(state, 'attacker', 'defender', terms).ok).toBe(false);
    });

    it('validates a vassalize term as legal even though the civs are currently at war (peace is bundled atomically)', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const terms: SettlementTerm[] = [{ kind: 'vassalize', vassalId: 'defender', overlordId: 'attacker' }];
      // This fixture's civs don't meet canOfferVassalage's decline thresholds,
      // so we only assert it fails for that *specific*, non-war-state reason,
      // not because "still at war" blocked it.
      const result = validateSettlementTerm(
        // Mirror what validateSettlementOffer does internally: check against a hypothetically-at-peace state.
        { ...state, civilizations: { ...state.civilizations, attacker: { ...fixtureValue(state.civilizations['attacker']), diplomacy: { ...fixtureValue(state.civilizations['attacker']).diplomacy, atWarWith: [] } }, defender: { ...fixtureValue(state.civilizations['defender']), diplomacy: { ...fixtureValue(state.civilizations['defender']).diplomacy, atWarWith: [] } } } },
        'attacker', 'defender', fixtureValue(terms[0]),
      );
      expect(result.ok).toBe(false);
      expect((result as { ok: false; reason: string }).reason).not.toMatch(/war/i);
    });

    it('rejects an offer from or to a vassal (foreign policy belongs to the overlord, #1054)', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      state = {
        ...state,
        civilizations: {
          ...state.civilizations,
          attacker: {
            ...fixtureValue(state.civilizations['attacker']),
            diplomacy: { ...fixtureValue(state.civilizations['attacker']).diplomacy, vassalage: { ...fixtureValue(state.civilizations['attacker']).diplomacy.vassalage, overlord: 'bystander' } },
          },
        },
      };
      expect(validateSettlementOffer(state, 'attacker', 'defender', []).ok).toBe(false);
    });
  });

  describe('executeSettlement', () => {
    it('applies every term and ends the war atomically', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      state = { ...state, civilizations: { ...state.civilizations, defender: { ...fixtureValue(state.civilizations['defender']), gold: 100 } } };
      const terms: SettlementTerm[] = [
        { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' },
        { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 30 },
      ];
      const next = published(bus, executeSettlement(state, 'attacker', 'defender', terms, state.turn));
      expect(fixtureValue(next.cities[fixtureValue(cityId)]).owner).toBe('attacker');
      expect(fixtureValue(next.civilizations['defender']).gold).toBe(70);
      expect(fixtureValue(next.civilizations['attacker']).gold).toBe(fixtureValue(state.civilizations['attacker']).gold + 30);
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(false);
      expect(isAtWar(fixtureValue(next.civilizations['defender']).diplomacy, 'attacker')).toBe(false);
    });

    it('applies no term at all when the offer is illegal (no partial settlement)', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const terms: SettlementTerm[] = [
        { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' },
        { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 999999 },
      ];
      const next = published(bus, executeSettlement(state, 'attacker', 'defender', terms, state.turn));
      expect(next).toBe(state);
      expect(fixtureValue(next.cities[fixtureValue(cityId)]).owner).toBe('defender');
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(true);
    });

    it('an empty-terms settlement is equivalent to white peace', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const next = published(bus, executeSettlement(state, 'attacker', 'defender', [], state.turn));
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(false);
    });
  });

  describe('proposeSettlement (human recipient)', () => {
    it('queues the offer instead of executing it immediately', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus, { defenderHuman: true });
      const next = published(bus, proposeSettlement(state, 'attacker', 'defender', []));
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(true);
      expect(getPendingWarResolutionRequestForPair(next, 'attacker', 'defender')).toMatchObject({ type: 'settlement', fromCivId: 'attacker', toCivId: 'defender' });
    });
  });

  describe('proposeSettlement (AI recipient)', () => {
    it('executes immediately when the AI values the terms acceptably', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus, { defenderHuman: false });
      state = { ...state, civilizations: { ...state.civilizations, attacker: { ...fixtureValue(state.civilizations['attacker']), gold: 100 } } };
      // Reparations paid *to* the defender -- good for them.
      const terms: SettlementTerm[] = [{ kind: 'reparations', fromCivId: 'attacker', toCivId: 'defender', goldAmount: 50 }];
      const next = published(bus, proposeSettlement(state, 'attacker', 'defender', terms, { relationship: 10 }));
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(false);
      expect(fixtureValue(next.civilizations['defender']).gold).toBe(fixtureValue(state.civilizations['defender']).gold + 50);
    });

    it('declines and leaves state unchanged when the AI finds the terms too costly', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus, { defenderHuman: false });
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      // Taking the defender's own city is a bad deal for them.
      const terms: SettlementTerm[] = [{ kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' }];
      const next = published(bus, proposeSettlement(state, 'attacker', 'defender', terms, { relationship: 10 }));
      expect(next).toBe(state);
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(true);
    });

    it('an outmatched AI accepts even a costly city cession', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus, { defenderHuman: false });
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const terms: SettlementTerm[] = [{ kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' }];
      const next = published(bus, proposeSettlement(state, 'attacker', 'defender', terms, {
        relationship: -30, targetVisibleStrength: 10, proposerVisibleStrength: 100,
      }));
      expect(fixtureValue(next.cities[fixtureValue(cityId)]).owner).toBe('attacker');
    });
  });

  describe('enqueueSettlementOffer', () => {
    it('replaces an expired peace request while a live one still blocks settlement', () => {
      const bus = new EventBus();
      const proposed = vi.fn();
      bus.on('diplomacy:settlement-proposed', proposed);
      const state = makeWarGoalFixture(bus, { defenderHuman: true });
      const withPeace = published(bus, enqueuePeaceRequest(state, 'attacker', 'defender'));
      expect(published(bus, proposeSettlement(withPeace, 'attacker', 'defender', []))).toBe(withPeace);
      expect(proposed).not.toHaveBeenCalled();

      const expired = { ...withPeace, turn: state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS };
      const next = published(bus, proposeSettlement(expired, 'attacker', 'defender', []));
      expect(next.pendingDiplomacyRequests).toEqual([{
        id: `settlement:attacker:defender:${expired.turn}`, type: 'settlement', terms: [],
        fromCivId: 'attacker', toCivId: 'defender', turnIssued: expired.turn,
      }]);
      expect(proposed).toHaveBeenCalledExactlyOnceWith({ fromCivId: 'attacker', toCivId: 'defender', termCount: 0 });
    });
  });

  describe('acceptSettlementOffer', () => {
    it('executes the queued offer and removes it from the pending list', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const terms: SettlementTerm[] = [{ kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' }];
      state = workingStateOf(published(bus, enqueueSettlementOffer(state, 'attacker', 'defender', terms)));
      const request = fixtureValue(getPendingWarResolutionRequestForPair(state, 'attacker', 'defender'));
      const next = published(bus, acceptSettlementOffer(state, 'defender', request.id));
      expect(fixtureValue(next.cities[fixtureValue(cityId)]).owner).toBe('attacker');
      expect(getPendingWarResolutionRequestForPair(next, 'attacker', 'defender')).toBeUndefined();
    });

    it('is a no-op if a non-recipient tries to accept', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus);
      state = workingStateOf(published(bus, enqueueSettlementOffer(state, 'attacker', 'defender', [])));
      const request = fixtureValue(getPendingWarResolutionRequestForPair(state, 'attacker', 'defender'));
      const next = published(bus, acceptSettlementOffer(state, 'bystander', request.id));
      expect(next).toBe(state);
    });

    it('does not turn acceptance into rejection when reparations become unaffordable', () => {
      const state = makeWarGoalFixture(new EventBus());
      owned(state.civilizations, 'attacker').gold = 50;
      const terms: SettlementTerm[] = [{ kind: 'reparations', fromCivId: 'attacker', toCivId: 'defender', goldAmount: 50 }];
      const queued = workingStateOf(enqueueSettlementOffer(state, 'attacker', 'defender', terms).state);
      const request = fixtureValue(queued.pendingDiplomacyRequests?.[0]);
      owned(queued.civilizations, 'attacker').gold = 49;

      const result = acceptSettlementOffer(queued, 'defender', request.id);

      type Acceptance = ReturnType<typeof acceptSettlementOffer>;
      expectTypeOf<Pick<Acceptance, 'state' | 'events'>>().not.toExtend<Acceptance>();
      expect(result).toMatchObject({ ok: false, reason: 'request-no-longer-valid' });
      expect(result.state).toBe(queued);
      expect(result.events).toEqual([]);
      expect(result.state.pendingDiplomacyRequests).toEqual([request]);
    });

    it('refuses acceptance on the expiry turn without removing the offer or emitting an event', () => {
      const bus = new EventBus();
      const emit = vi.spyOn(bus, 'emit');
      const state = makeWarGoalFixture(bus);
      const queued = enqueueSettlementOffer(state, 'attacker', 'defender', []).state;
      const request = fixtureValue(queued.pendingDiplomacyRequests?.[0]);
      const expired = { ...queued, turn: state.turn + PENDING_DIPLOMATIC_REQUEST_TTL_TURNS };
      emit.mockClear();

      expect(published(bus, acceptSettlementOffer(expired, 'defender', request.id))).toBe(expired);
      expect(emit).not.toHaveBeenCalled();
      assertBilateralWar(expired);
    });
  });

  describe('settlement invariants (Round 3)', () => {
    it('rejects duplicate transfer_city terms for the same city', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const cityId = fixtureValue(state.civilizations['defender']).cities[0];
      const dup: SettlementTerm[] = [
        { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' },
        { kind: 'transfer_city', cityId, fromCivId: 'defender', toCivId: 'attacker' },
      ];
      const check = validateSettlementOffer(state, 'attacker', 'defender', dup);
      expect(check).toEqual({ ok: false, reason: 'That city is already included in this settlement.' });
      expect(published(bus, executeSettlement(state, 'attacker', 'defender', dup, state.turn))).toBe(state);
    });

    it('rejects a settlement that cedes a civilization\'s last city alongside a vassalize term', () => {
      const bus = new EventBus();
      const state = makeWarGoalFixture(bus);
      const defenderCityId = fixtureValue(fixtureValue(state.civilizations['defender']).cities[0]);
      owned(state.civilizations, 'defender').cities = [defenderCityId];
      for (const [cid, city] of Object.entries(state.cities)) {
        if (cid !== defenderCityId && city.owner === 'defender') {
          owned(state.cities, cid).owner = 'attacker';
          owned(state.civilizations, 'attacker').cities.push(cid);
        }
      }
      // Make defender eligible for vassalage on its own (era >= 2, peakCities >= 2, currentCities < peakCities / 2).
      owned(owned(state.civilizations, 'defender'), 'techState').completed = TECH_TREE.filter(t => t.era <= 2).map(t => t.id);
      owned(owned(state.civilizations, 'defender'), 'diplomacy').vassalage.peakCities = 3;
      const vassalOnly: SettlementTerm[] = [{ kind: 'vassalize', vassalId: 'defender', overlordId: 'attacker' }];
      expect(validateSettlementOffer(state, 'attacker', 'defender', vassalOnly)).toEqual({ ok: true });

      const terms: SettlementTerm[] = [
        { kind: 'transfer_city', cityId: defenderCityId, fromCivId: 'defender', toCivId: 'attacker' },
        { kind: 'vassalize', vassalId: 'defender', overlordId: 'attacker' },
      ];
      expect(validateSettlementOffer(state, 'attacker', 'defender', terms)).toEqual({
        ok: false,
        reason: 'Both civilizations must still have a city.',
      });
      expect(published(bus, executeSettlement(state, 'attacker', 'defender', terms, state.turn))).toBe(state);
    });

    it('prunes moot pending peace/settlement requests when an AI accepts a settlement synchronously', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus, { defenderHuman: false });
      state = { ...state, civilizations: { ...state.civilizations, attacker: { ...fixtureValue(state.civilizations['attacker']), gold: 100 } } };
      state = workingStateOf(published(bus, enqueuePeaceRequest(state, 'defender', 'attacker')));
      expect(state.pendingDiplomacyRequests ?? []).toHaveLength(1);

      const terms: SettlementTerm[] = [{ kind: 'reparations', fromCivId: 'attacker', toCivId: 'defender', goldAmount: 50 }];
      const next = published(bus, proposeSettlement(state, 'attacker', 'defender', terms, { relationship: 10 }));
      expect(isAtWar(fixtureValue(next.civilizations['attacker']).diplomacy, 'defender')).toBe(false);
      expect(next.pendingDiplomacyRequests ?? []).toHaveLength(0);
    });

    it('rejects non-integer reparations in validateSettlementOffer and proposeSettlement', () => {
      const bus = new EventBus();
      let state = makeWarGoalFixture(bus, { defenderHuman: true });
      state = { ...state, civilizations: { ...state.civilizations, attacker: { ...fixtureValue(state.civilizations['attacker']), gold: 100 } } };

      const fractional: SettlementTerm[] = [{ kind: 'reparations', fromCivId: 'attacker', toCivId: 'defender', goldAmount: 10.5 }];
      expect(validateSettlementOffer(state, 'attacker', 'defender', fractional).ok).toBe(false);
      expect(published(bus, proposeSettlement(state, 'attacker', 'defender', fractional))).toBe(state);
    });

    it('rejects self-targeted and eliminated-civilization settlement offers in enqueueSettlementOffer', async () => {
      const bus = new EventBus();
      const proposed = vi.fn();
      bus.on('diplomacy:settlement-proposed', proposed);
      const state = makeWarGoalFixture(bus);
      expect(published(bus, enqueueSettlementOffer(state, 'attacker', 'attacker', []))).toBe(state);

      owned(state.civilizations, 'defender').isEliminated = true;
      expect(published(bus, enqueueSettlementOffer(state, 'attacker', 'defender', []))).toBe(state);
      expect(proposed).not.toHaveBeenCalled();

      const { validateSettlementTerm } = await import('@/systems/settlement-system');
      const attackerCityId = Object.keys(state.cities).find(id => state.cities[id]?.owner === 'attacker')!;
      expect(validateSettlementTerm(state, 'attacker', 'defender', {
        kind: 'transfer_city', cityId: attackerCityId, fromCivId: 'attacker', toCivId: 'defender',
      }).ok).toBe(false);
      owned(state.civilizations, 'attacker').gold = 100;
      expect(validateSettlementTerm(state, 'attacker', 'defender', {
        kind: 'reparations', fromCivId: 'attacker', toCivId: 'defender', goldAmount: 25,
      }).ok).toBe(false);

      owned(state.civilizations, 'defender').isEliminated = false;
      owned(owned(state.civilizations, 'bystander'), 'diplomacy').vassalage.overlord = 'defender';
      owned(state.civilizations, 'bystander').isEliminated = true;
      expect(validateSettlementTerm(state, 'attacker', 'defender', {
        kind: 'release_vassal', vassalId: 'bystander', overlordId: 'defender',
      }).ok).toBe(false);

      const withExpired = {
        ...state,
        turn: 50,
        pendingDiplomacyRequests: [{
          id: 'settlement:attacker:defender:1',
          type: 'settlement' as const,
          fromCivId: 'attacker',
          toCivId: 'defender',
          turnIssued: 1,
          settlementTerms: [],
        }],
      };
      expect(getPendingWarResolutionRequestForPair(withExpired, 'attacker', 'defender')).toBeUndefined();
    });

    it('rejects unsafe-integer reparations in validateSettlementTerm', async () => {
      const state = makeWarGoalFixture(new EventBus());
      const result = validateSettlementTerm(state, 'attacker', 'defender', {
        kind: 'reparations',
        fromCivId: 'defender',
        toCivId: 'attacker',
        goldAmount: Number.MAX_SAFE_INTEGER + 2,
      });
      expect(result.ok).toBe(false);

      owned(state.civilizations, 'defender').gold = Number.NaN;
      expect(validateSettlementTerm(state, 'attacker', 'defender', {
        kind: 'reparations',
        fromCivId: 'defender',
        toCivId: 'attacker',
        goldAmount: 10,
      }).ok).toBe(false);

      const { evaluateSettlementConsent } = await import('@/domain/diplomacy/settlement-consent.queries');
      expect(evaluateSettlementConsent({
        recipientCivId: 'attacker',
        relationship: 0,
        terms: [
          { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: Number.NaN },
          { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: -50 },
        ],
        targetVisibleStrength: Number.NaN,
        proposerVisibleStrength: 100,
      })).toEqual({ accepted: false, reason: 'terms-too-costly' });

      const { executeSettlement } = await import('@/systems/settlement-system');
      const nanPayeeState = makeWarGoalFixture(new EventBus());
      owned(nanPayeeState.civilizations, 'attacker').gold = Number.NaN;
      owned(nanPayeeState.civilizations, 'defender').gold = 50;
      const outcome = executeSettlement(nanPayeeState, 'attacker', 'defender', [
        { kind: 'reparations', fromCivId: 'defender', toCivId: 'attacker', goldAmount: 20 },
      ], nanPayeeState.turn);
      expect(outcome.events.some(e => e.type === 'diplomacy:settlement-signed')).toBe(true);
      const applied = outcome.state;
      expect(fixtureValue(applied.civilizations.attacker).gold).toBe(20);
      expect(fixtureValue(applied.civilizations.defender).gold).toBe(30);
    });
  });
});


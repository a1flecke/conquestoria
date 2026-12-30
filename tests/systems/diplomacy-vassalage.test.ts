import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { canOfferVassalage, acceptVassalage, endVassalage, processVassalageTribute, processProtectionTimers, checkIndependenceThreshold, petitionIndependence, onVassalAttacked, isVassalBlocked } from '@/domain/diplomacy/diplomacy-vassal.rules';
import { defendVassal } from '@/domain/diplomacy/diplomacy-vassalage.commands';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus, published } from '@/kernel/event-bus';
import { owned, ownedDiplomacy } from '../helpers/owned-state';
import { civilizationEraFromNumber } from '@/domain/civs/era.queries';
import type { DiplomacyState } from '@/core/types';

function makeDipState(overrides?: Partial<DiplomacyState>): DiplomacyState {
  return {
    relationships: { 'other': 0 },
    treaties: [],
    events: [],
    atWarWith: [],
    treacheryScore: 0,
    vassalage: {
      overlord: null, vassals: [], protectionScore: 100,
      protectionTimers: [], peakCities: 3, peakMilitary: 5,
    },
    ...overrides,
  };
}

describe('vassalage', () => {
  describe('canOfferVassalage', () => {
    it('returns true when below 50% peak cities in era >= 2', () => {
      expect(canOfferVassalage(1, 3, 2, 5, civilizationEraFromNumber(2))).toBe(true);
    });

    it('returns false in era 1', () => {
      expect(canOfferVassalage(1, 3, 2, 5, civilizationEraFromNumber(1))).toBe(false);
    });

    it('returns false when peak cities < 2', () => {
      expect(canOfferVassalage(0, 1, 2, 5, civilizationEraFromNumber(2))).toBe(false);
    });

    it('returns false when above 50% peak', () => {
      expect(canOfferVassalage(2, 3, 4, 5, civilizationEraFromNumber(2))).toBe(false);
    });
  });

  describe('acceptVassalage', () => {
    it('sets overlord on vassal and adds to overlord vassals list', () => {
      const vassal = makeDipState();
      const overlord = makeDipState();
      const { vassalState, overlordState } = acceptVassalage(vassal, overlord, 'vassal-id', 'overlord-id', 10);
      expect(vassalState.vassalage.overlord).toBe('overlord-id');
      expect(overlordState.vassalage.vassals).toContain('vassal-id');
      expect(vassalState.treaties.some(t => t.type === 'vassalage')).toBe(true);
      expect(overlordState.treaties.some(t => t.type === 'vassalage')).toBe(true);
      expect(vassalState.treaties[0]).toMatchObject({ civA: 'vassal-id', civB: 'overlord-id' });
      expect(overlordState.treaties[0]).toMatchObject({ civA: 'overlord-id', civB: 'vassal-id' });
    });
  });

  describe('endVassalage', () => {
    it('clears overlord and removes from vassals list', () => {
      const vassal = makeDipState({ vassalage: { overlord: 'overlord-id', vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const overlord = makeDipState({ vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const { vassalState, overlordState } = endVassalage(vassal, overlord, 'vassal-id', 'overlord-id');
      expect(vassalState.vassalage.overlord).toBeNull();
      expect(overlordState.vassalage.vassals).not.toContain('vassal-id');
    });
  });

  describe('processVassalageTribute', () => {
    it('transfers 25% of vassal gold income to overlord', () => {
      const result = processVassalageTribute(40); // 40 gold income
      expect(result.tributeAmount).toBe(10);
    });
  });

  describe('processProtectionTimers', () => {
    it('decrements timer and applies penalty when expired', () => {
      const state = makeDipState({
        vassalage: {
          overlord: 'overlord-id', vassals: [], protectionScore: 100,
          protectionTimers: [{ attackerCivId: 'attacker', turnsRemaining: 1 }],
          peakCities: 3, peakMilitary: 5,
        },
      });
      const result = processProtectionTimers(state);
      expect(result.vassalage.protectionScore).toBe(80);
      expect(result.vassalage.protectionTimers).toHaveLength(0);
    });

    it('does not penalize if timer still active', () => {
      const state = makeDipState({
        vassalage: {
          overlord: 'overlord-id', vassals: [], protectionScore: 100,
          protectionTimers: [{ attackerCivId: 'attacker', turnsRemaining: 2 }],
          peakCities: 3, peakMilitary: 5,
        },
      });
      const result = processProtectionTimers(state);
      expect(result.vassalage.protectionScore).toBe(100);
      expect(fixtureValue(result.vassalage.protectionTimers[0]).turnsRemaining).toBe(1);
    });
  });

  describe('checkIndependenceThreshold', () => {
    it('returns true when vassal military exceeds modified threshold', () => {
      // Protection 100 → threshold 60%. Vassal has 70, overlord has 100 → 70% > 60%
      expect(checkIndependenceThreshold(70, 100, 100)).toBe(true);
    });

    it('returns false when below threshold', () => {
      expect(checkIndependenceThreshold(40, 100, 100)).toBe(false);
    });

    it('lowers threshold with poor protection', () => {
      // Protection 60 → threshold 40%. Vassal has 45, overlord has 100 → 45% > 40%
      expect(checkIndependenceThreshold(45, 100, 60)).toBe(true);
    });

    it('auto-breakaway at protection <= 20', () => {
      expect(checkIndependenceThreshold(1, 100, 20)).toBe(true);
    });
  });

  describe('petitionIndependence', () => {
    it('returns peaceful separation when overlord accepts', () => {
      const vassal = makeDipState({ vassalage: { overlord: 'overlord-id', vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const overlord = makeDipState({ vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const result = petitionIndependence(vassal, overlord, 'vassal-id', 'overlord-id', true);
      expect(result.vassalState.vassalage.overlord).toBeNull();
      expect(result.overlordState.vassalage.vassals).not.toContain('vassal-id');
      expect(result.relationshipChange).toBe(10);
    });

    it('returns war declaration with treachery when overlord refuses', () => {
      const vassal = makeDipState({ vassalage: { overlord: 'overlord-id', vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const overlord = makeDipState({ vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const result = petitionIndependence(vassal, overlord, 'vassal-id', 'overlord-id', false);
      expect(result.vassalState.vassalage.overlord).toBeNull();
      expect(result.vassalState.atWarWith).toContain('overlord-id');
      expect(result.vassalState.treacheryScore).toBe(20); // vassalage_independence
      expect(result.relationshipChange).toBe(-50);
    });
  });

  describe('onVassalAttacked', () => {
    it('starts protection timer without auto-declaring war', () => {
      const overlord = makeDipState({ vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 } });
      const result = onVassalAttacked(overlord, 'attacker-id');
      expect(result.vassalage.protectionTimers).toHaveLength(1);
      expect(fixtureValue(result.vassalage.protectionTimers[0]).attackerCivId).toBe('attacker-id');
      expect(fixtureValue(result.vassalage.protectionTimers[0]).turnsRemaining).toBe(3);
      // Does NOT auto-declare war — overlord decides on their turn
      expect(result.atWarWith).not.toContain('attacker-id');
    });

    it('does not duplicate timer for same attacker', () => {
      const overlord = makeDipState({ vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [{ attackerCivId: 'attacker-id', turnsRemaining: 2 }], peakCities: 3, peakMilitary: 5 } });
      const result = onVassalAttacked(overlord, 'attacker-id');
      expect(result.vassalage.protectionTimers).toHaveLength(1);
    });
  });

  describe('isVassalBlocked', () => {
    it('blocks war declaration for vassals', () => {
      expect(isVassalBlocked('declare_war', true)).toBe(true);
    });

    it('blocks treaty signing for vassals', () => {
      expect(isVassalBlocked('non_aggression_pact', true)).toBe(true);
      expect(isVassalBlocked('alliance', true)).toBe(true);
    });

    it('blocks embargo proposal for vassals', () => {
      expect(isVassalBlocked('propose_embargo', true)).toBe(true);
    });

    it('blocks league proposal for vassals', () => {
      expect(isVassalBlocked('propose_league', true)).toBe(true);
    });

    it('allows actions for non-vassals', () => {
      expect(isVassalBlocked('declare_war', false)).toBe(false);
    });
  });

  describe('vassalage guards (Round 8)', () => {
    it('onVassalAttacked ignores attacks by the vassal own overlord', () => {
      const vassal = makeDipState({
        vassalage: { overlord: 'overlord-id', vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 },
      });
      const result = onVassalAttacked(vassal, 'overlord-id');
      expect(result).toBe(vassal);
      expect(result.vassalage.protectionTimers).toHaveLength(0);
    });

    it('acceptVassalage does not duplicate vassalId in overlord vassals list', () => {
      const vassal = makeDipState();
      const overlord = makeDipState({
        vassalage: { overlord: null, vassals: ['vassal-id'], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 5 },
      });
      const result = acceptVassalage(vassal, overlord, 'vassal-id', 'overlord-id', 10);
      expect(result.overlordState.vassalage.vassals).toEqual(['vassal-id']);
    });

    it('defendVassal skips eliminated attackers without declaring war on them', () => {
      const state = createNewGame(undefined, 'defend-vassal-dead-enemy', 'small');
      const [overlordId, vassalId] = Object.keys(state.civilizations) as [string, string];
      const deadEnemyId = 'ai-dead';
      state.civilizations[deadEnemyId] = {
        ...fixtureValue(state.civilizations[vassalId]),
        id: deadEnemyId,
        cities: [],
        units: [],
        isEliminated: true,
        diplomacy: makeDipState(),
      };
      ownedDiplomacy(owned(state.civilizations, overlordId)).vassalage.vassals = [vassalId];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.overlord = overlordId;
      ownedDiplomacy(owned(state.civilizations, vassalId)).atWarWith = [deadEnemyId];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.protectionTimers = [
        { attackerCivId: deadEnemyId, turnsRemaining: 2 },
      ];

      const bus = new EventBus();
      const next = published(bus, defendVassal(state, overlordId, vassalId));
      expect(fixtureValue(next.civilizations[overlordId]).diplomacy.atWarWith).not.toContain(deadEnemyId);
    });

    it('guards vassal tribute, protection timers, and independence threshold against non-finite or non-positive values', () => {
      expect(processVassalageTribute(Number.NaN).tributeAmount).toBe(0);
      expect(processVassalageTribute(Number.POSITIVE_INFINITY).tributeAmount).toBe(0);

      const corrupted = makeDipState({
        vassalage: {
          overlord: 'overlord-id',
          vassals: [],
          protectionScore: Number.NaN,
          protectionTimers: [{ attackerCivId: 'enemy-1', turnsRemaining: Number.NaN }],
          peakCities: 3,
          peakMilitary: 5,
        },
      });
      const ticked = processProtectionTimers(corrupted);
      expect(ticked.vassalage.protectionScore).toBe(100);
      expect(ticked.vassalage.protectionTimers).toEqual([]);

      expect(checkIndependenceThreshold(10, -5, 100)).toBe(true);
      expect(checkIndependenceThreshold(Number.NaN, 10, 100)).toBe(false);
      expect(canOfferVassalage(1, Number.NaN, 1, 5, Number.NaN as any)).toBe(false);
    });

    it('processVassalageTurn drops protection timers for eliminated attackers without failing protection', async () => {
      const { processVassalageTurn } = await import('@/domain/diplomacy/diplomacy-vassalage.commands');
      const state = createNewGame(undefined, 'vassal-turn-dead-attacker', 'small');
      const [overlordId, vassalId] = Object.keys(state.civilizations) as [string, string];
      const deadEnemyId = 'ai-dead-timer';
      state.civilizations[deadEnemyId] = {
        ...fixtureValue(state.civilizations[vassalId]),
        id: deadEnemyId,
        cities: [],
        units: [],
        isEliminated: true,
        diplomacy: makeDipState(),
      };
      owned(state.civilizations, overlordId).isHuman = true;
      ownedDiplomacy(owned(state.civilizations, overlordId)).vassalage.vassals = [vassalId];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.overlord = overlordId;
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.protectionScore = 40;
      ownedDiplomacy(owned(state.civilizations, vassalId)).atWarWith = [deadEnemyId];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.protectionTimers = [
        { attackerCivId: deadEnemyId, turnsRemaining: 1 },
      ];

      const bus = new EventBus();
      const failures: unknown[] = [];
      bus.on('diplomacy:protection-failed', payload => failures.push(payload));
      const next = published(bus, processVassalageTurn(state));
      expect(failures).toEqual([]);
      expect(fixtureValue(next.civilizations[vassalId]).diplomacy.vassalage.protectionScore).toBe(40);
      expect(fixtureValue(next.civilizations[vassalId]).diplomacy.vassalage.protectionTimers).toEqual([]);

      const { proposeIndependence } = await import('@/domain/diplomacy/diplomacy-vassalage.commands');
      const nanTurnState = { ...state, turn: Number.NaN };
      const afterNanProp = published(bus, proposeIndependence(nanTurnState, vassalId, overlordId));
      expect(afterNanProp.pendingDiplomacyRequests ?? []).toEqual([]);

      owned(state.civilizations, deadEnemyId).isEliminated = false;
      state.units['living-enemy'] = {
        id: 'living-enemy',
        type: 'settler',
        owner: deadEnemyId,
        position: { q: 0, r: 0 },
        health: 100,
        movementPointsLeft: 2,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      };
      owned(state.civilizations, deadEnemyId).units = ['living-enemy'];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.protectionTimers = [
        { attackerCivId: deadEnemyId, turnsRemaining: Number.NaN },
      ];
      const nanOutcome = processVassalageTurn(state);
      expect(nanOutcome.events.filter(e => e.type === 'diplomacy:protection-failed')).toHaveLength(1);
      const nanTimerFailures: unknown[] = [];
      const nanBus = new EventBus();
      nanBus.on('diplomacy:protection-failed', payload => nanTimerFailures.push(payload));
      published(nanBus, nanOutcome);
      expect(nanTimerFailures).toHaveLength(1);
    });

    it('defendVassal honors bilateral war when only the attacker lists the vassal in atWarWith', async () => {
      const { defendVassal } = await import('@/domain/diplomacy/diplomacy-vassalage.commands');
      const state = createNewGame(undefined, 'vassal-defend-bilateral', 'small');
      const [overlordId, vassalId] = Object.keys(state.civilizations) as [string, string];
      const enemyId = 'ai-asym';
      state.civilizations[enemyId] = {
        ...fixtureValue(state.civilizations[vassalId]),
        id: enemyId,
        cities: [],
        units: ['enemy-settler'],
        isEliminated: false,
        diplomacy: { ...makeDipState(), atWarWith: [vassalId] },
      };
      state.units['enemy-settler'] = {
        id: 'enemy-settler', type: 'settler', owner: enemyId, position: { q: 1, r: 1 },
        health: 100, movementPointsLeft: 2, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      };
      ownedDiplomacy(owned(state.civilizations, overlordId)).vassalage.vassals = [vassalId];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.overlord = overlordId;
      ownedDiplomacy(owned(state.civilizations, vassalId)).atWarWith = [];
      ownedDiplomacy(owned(state.civilizations, vassalId)).vassalage.protectionTimers = [
        { attackerCivId: enemyId, turnsRemaining: 2 },
      ];

      const next = defendVassal(state, overlordId, vassalId).state;
      expect(fixtureValue(next.civilizations[overlordId]).diplomacy.atWarWith).toContain(enemyId);
    });
  });
});

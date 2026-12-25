import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { canProposeEmbargo, proposeEmbargo, joinEmbargo, leaveEmbargo, enforceEmbargoes, cleanupEmbargoes, shouldApplyLeaveEmbargoTreachery } from '@/systems/diplomacy-embargoes';
import { civilizationEraFromNumber } from '@/systems/era-types';
import type { Embargo } from '@/core/types';

describe('embargoes', () => {
  describe('canProposeEmbargo', () => {
    it('returns true with currency tech in era >= 2', () => {
      expect(canProposeEmbargo(['currency'], civilizationEraFromNumber(2), [], 'target')).toBe(true);
    });

    it('returns false in era 1 without currency tech', () => {
      expect(canProposeEmbargo([], civilizationEraFromNumber(1), [], 'target')).toBe(false);
    });

    it('returns false if target is ally', () => {
      const alliances = [{ type: 'alliance' as const, civA: 'self', civB: 'target', turnsRemaining: -1 }];
      expect(canProposeEmbargo(['currency'], civilizationEraFromNumber(2), alliances, 'target')).toBe(false);
    });

    it('returns false if vassal', () => {
      expect(canProposeEmbargo(['currency'], civilizationEraFromNumber(2), [], 'target', true)).toBe(false);
    });
  });

  describe('proposeEmbargo', () => {
    it('creates a new embargo with proposer as participant', () => {
      const embargoes: Embargo[] = [];
      const result = proposeEmbargo(embargoes, 'proposer', 'target', 10);
      expect(result).toHaveLength(1);
      expect(fixtureValue(result[0]).targetCivId).toBe('target');
      expect(fixtureValue(result[0]).participants).toContain('proposer');
    });

    it('merges into existing embargo for same target', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const result = proposeEmbargo(embargoes, 'civ-b', 'target', 10);
      expect(result).toHaveLength(1);
      expect(fixtureValue(result[0]).participants).toContain('civ-a');
      expect(fixtureValue(result[0]).participants).toContain('civ-b');
    });

    it('rejects self-embargo when proposer equals target', () => {
      const embargoes: Embargo[] = [];
      const result = proposeEmbargo(embargoes, 'civ-a', 'civ-a', 10);
      expect(result).toEqual([]);
    });

    it('allocates a unique embargo ID when an earlier embargo from the same turn was removed', () => {
      const embargoes: Embargo[] = [
        { id: 'embargo-10-1', targetCivId: 'civ-b', participants: ['civ-a'], proposedTurn: 10 },
      ];
      const result = proposeEmbargo(embargoes, 'civ-a', 'civ-c', 10);
      expect(result).toHaveLength(2);
      expect(fixtureValue(result[1]).id).toBe('embargo-10-2');
    });
  });

  describe('joinEmbargo', () => {
    it('adds participant to embargo', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const result = joinEmbargo(embargoes, 'emb-1', 'civ-b');
      expect(fixtureValue(result[0]).participants).toContain('civ-b');
    });

    it('prevents the embargo target from joining an embargo against itself', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const result = joinEmbargo(embargoes, 'emb-1', 'target');
      expect(fixtureValue(result[0]).participants).toEqual(['civ-a']);
    });
  });

  describe('leaveEmbargo', () => {
    it('removes participant from embargo', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a', 'civ-b'], proposedTurn: 5 },
      ];
      const result = leaveEmbargo(embargoes, 'emb-1', 'civ-a');
      expect(fixtureValue(result[0]).participants).not.toContain('civ-a');
    });
  });

  describe('enforceEmbargoes', () => {
    it('removes trade routes between participant and target', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const routes = [
        { fromCityId: 'city-1', foreignCivId: 'target' },
        { fromCityId: 'city-2', foreignCivId: 'neutral' },
      ];
      const cityOwners = { 'city-1': 'civ-a', 'city-2': 'civ-a' };
      const result = enforceEmbargoes(embargoes, routes as any, cityOwners);
      expect(result).toHaveLength(1);
      expect(fixtureValue(result[0]).foreignCivId).toBe('neutral');
    });

    it('also blocks embargoed civ trading with participants', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const routes = [{ fromCityId: 'city-t', foreignCivId: 'civ-a' }];
      const cityOwners = { 'city-t': 'target' };
      const result = enforceEmbargoes(embargoes, routes as any, cityOwners);
      expect(result).toHaveLength(0);
    });
  });

  describe('cleanupEmbargoes', () => {
    it('removes embargoes with no participants', () => {
      const embargoes: Embargo[] = [
        { id: 'emb-1', targetCivId: 'target', participants: [], proposedTurn: 5 },
        { id: 'emb-2', targetCivId: 'other', participants: ['civ-a'], proposedTurn: 5 },
      ];
      const result = cleanupEmbargoes(embargoes);
      expect(result).toHaveLength(1);
      expect(fixtureValue(result[0]).id).toBe('emb-2');
    });
  });

  describe('shouldApplyLeaveEmbargoTreachery', () => {
    it('returns false when leavingCivId is not a participant in the embargo', () => {
      const embargo: Embargo = { id: 'emb-1', targetCivId: 'target', participants: ['civ-a'], proposedTurn: 5 };
      const warPairs = [{ civA: 'civ-a', civB: 'target' }];
      expect(shouldApplyLeaveEmbargoTreachery(embargo, 'civ-outsider', warPairs)).toBe(false);
    });
  });
});

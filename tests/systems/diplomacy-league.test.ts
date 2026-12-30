import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { canProposeLeague, proposeLeague, inviteToLeague, votePetition, leaveLeague, shouldApplyLeaveLeagueTreachery, checkLeagueDissolution, getLeagueForCiv, triggerLeagueDefense } from '@/domain/diplomacy/diplomacy-leagues.commands';
import type { DefensiveLeague } from '@/core/types';

describe('defensive leagues', () => {
  describe('canProposeLeague', () => {
    it('returns true with writing tech', () => {
      expect(canProposeLeague(['writing'], [], null)).toBe(true);
    });

    it('returns false without writing tech', () => {
      expect(canProposeLeague([], [], null)).toBe(false);
    });

    it('returns false if already in a league', () => {
      const league: DefensiveLeague = { id: 'l-1', members: ['self'], formedTurn: 1 };
      expect(canProposeLeague(['writing'], [], league)).toBe(false);
    });

    it('returns false if vassal', () => {
      expect(canProposeLeague(['writing'], [], null, true)).toBe(false);
    });
  });

  describe('proposeLeague', () => {
    it('creates a league with two founding members', () => {
      const leagues: DefensiveLeague[] = [];
      const result = proposeLeague(leagues, 'civ-a', 'civ-b', 10);
      expect(result).toHaveLength(1);
      expect(fixtureValue(result[0]).members).toContain('civ-a');
      expect(fixtureValue(result[0]).members).toContain('civ-b');
    });

    it('rejects founding a league with oneself or with a civ already in a league', () => {
      expect(proposeLeague([], 'civ-a', 'civ-a', 10)).toEqual([]);
      const existing: DefensiveLeague[] = [
        { id: 'league-5-0', members: ['civ-a', 'civ-b'], formedTurn: 5 },
      ];
      expect(proposeLeague(existing, 'civ-a', 'civ-c', 10)).toEqual(existing);
      expect(proposeLeague(existing, 'civ-c', 'civ-b', 10)).toEqual(existing);
    });

    it('allocates a unique league ID when an earlier league from the same turn dissolved', () => {
      const existing: DefensiveLeague[] = [
        { id: 'league-10-1', members: ['civ-a', 'civ-b'], formedTurn: 10 },
      ];
      const result = proposeLeague(existing, 'civ-c', 'civ-d', 10);
      expect(result).toHaveLength(2);
      expect(fixtureValue(result[1]).id).toBe('league-10-2');
    });
  });

  describe('inviteToLeague', () => {
    it('adds member to existing league', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 },
      ];
      const result = inviteToLeague(leagues, 'l-1', 'civ-c');
      expect(fixtureValue(result[0]).members).toContain('civ-c');
    });

    it('refuses to invite a civ that already belongs to another league', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 },
        { id: 'l-2', members: ['civ-c', 'civ-d'], formedTurn: 6 },
      ];
      const result = inviteToLeague(leagues, 'l-1', 'civ-c');
      expect(fixtureValue(result[0]).members).toEqual(['civ-a', 'civ-b']);
      expect(fixtureValue(result[1]).members).toEqual(['civ-c', 'civ-d']);
    });
  });

  describe('votePetition', () => {
    it('approves when majority has relationship > 10', () => {
      expect(votePetition({ 'civ-a': 15, 'civ-b': 20, 'civ-c': 5 })).toBe(true);
    });

    it('rejects when majority has relationship <= 10', () => {
      expect(votePetition({ 'civ-a': 5, 'civ-b': 8, 'civ-c': 15 })).toBe(false);
    });
  });

  describe('leaveLeague', () => {
    it('removes member from league', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b', 'civ-c'], formedTurn: 5 },
      ];
      const { leagues: result } = leaveLeague(leagues, 'l-1', 'civ-b');
      expect(fixtureValue(result[0]).members).not.toContain('civ-b');
    });

    it('dissolves league when < 2 members remain and reports dissolved ID', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 },
      ];
      const { leagues: result, dissolvedLeagueIds } = leaveLeague(leagues, 'l-1', 'civ-b');
      expect(result).toHaveLength(0);
      expect(dissolvedLeagueIds).toContain('l-1');
    });
  });

  describe('checkLeagueDissolution', () => {
    it('dissolves league when two members are at war', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b', 'civ-c'], formedTurn: 5 },
      ];
      const atWarPairs = [{ civA: 'civ-a', civB: 'civ-b' }];
      const result = checkLeagueDissolution(leagues, atWarPairs);
      expect(result).toHaveLength(0);
    });

    it('keeps league if no members at war', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 },
      ];
      const result = checkLeagueDissolution(leagues, []);
      expect(result).toHaveLength(1);
    });
  });

  describe('getLeagueForCiv', () => {
    it('returns the league a civ belongs to', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 },
      ];
      expect(getLeagueForCiv(leagues, 'civ-a')?.id).toBe('l-1');
    });

    it('returns null if civ is not in any league', () => {
      expect(getLeagueForCiv([], 'civ-a')).toBeNull();
    });
  });

  describe('triggerLeagueDefense', () => {
    it('returns list of civs that must declare war', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b', 'civ-c'], formedTurn: 5 },
      ];
      const result = triggerLeagueDefense(leagues, 'civ-a', 'attacker');
      expect(result).toContain('civ-b');
      expect(result).toContain('civ-c');
      expect(result).not.toContain('civ-a');
    });

    it('returns empty if target not in a league', () => {
      const result = triggerLeagueDefense([], 'civ-a', 'attacker');
      expect(result).toHaveLength(0);
    });

    it('returns empty when defenderId equals attackerId', () => {
      const leagues: DefensiveLeague[] = [
        { id: 'l-1', members: ['civ-a', 'civ-b', 'civ-c'], formedTurn: 5 },
      ];
      expect(triggerLeagueDefense(leagues, 'civ-a', 'civ-a')).toEqual([]);
    });
  });

  describe('shouldApplyLeaveLeagueTreachery', () => {
    it('returns false for a civilization that is not a member of the league', () => {
      const league: DefensiveLeague = { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 };
      expect(shouldApplyLeaveLeagueTreachery(league, 'outsider', [{ civA: 'civ-a', civB: 'enemy' }])).toBe(false);
    });

    it('ignores self-war pairs and rejects NaN relationship in canProposeLeague', () => {
      const league: DefensiveLeague = { id: 'l-1', members: ['civ-a', 'civ-b'], formedTurn: 5 };
      expect(shouldApplyLeaveLeagueTreachery(league, 'civ-a', [{ civA: 'civ-b', civB: 'civ-b' }])).toBe(false);
      expect(canProposeLeague(['writing'], [], null, false, { 'civ-b': Number.NaN }, 'civ-b')).toBe(false);
      expect(votePetition({ 'civ-a': Number.POSITIVE_INFINITY, 'civ-b': Number.POSITIVE_INFINITY, 'civ-c': 5 })).toBe(false);
    });
  });
});

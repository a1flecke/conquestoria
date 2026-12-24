import { describe, expect, it } from 'vitest';
import {
  canReceiveCivilizationCombatRewards,
  canCaptureDefeatedUnits,
  classifyOwner,
  isCrisisForceOwner,
  isAlwaysHostilePair,
  isMajorCivOwner,
  isPirateOwner,
  majorCivWarOpponentIds,
} from '@/kernel/owner-kind';

describe('owner-kind', () => {
  it('classifies every owner namespace through one canonical boundary', () => {
    expect(classifyOwner('player')).toBe('major');
    expect(classifyOwner('ai-1')).toBe('major');
    expect(classifyOwner('mc-sparta')).toBe('minor');
    expect(classifyOwner('barbarian')).toBe('barbarian');
    expect(classifyOwner('rebels')).toBe('rebel');
    expect(classifyOwner('beasts')).toBe('beast');
    expect(classifyOwner('pirate')).toBe('pirate');
    expect(classifyOwner('pirate-7')).toBe('pirate');
    expect(classifyOwner('crisis-force')).toBe('crisis');
  });

  it('keeps major-civilization and pirate predicates explicit', () => {
    expect(isMajorCivOwner('player')).toBe(true);
    expect(isMajorCivOwner('pirate-7')).toBe(false);
    expect(isPirateOwner('pirate-7')).toBe(true);
    expect(isPirateOwner('pirates')).toBe(false);
    expect(isCrisisForceOwner('crisis-force')).toBe(true);
    expect(isCrisisForceOwner('beasts')).toBe(false);
  });

  it('makes pirates and major civilizations mutually hostile without making pirate factions fight each other', () => {
    expect(isAlwaysHostilePair('player', 'pirate-7')).toBe(true);
    expect(isAlwaysHostilePair('pirate-7', 'player')).toBe(true);
    expect(isAlwaysHostilePair('pirate-7', 'pirate-8')).toBe(false);
    expect(isAlwaysHostilePair('pirate-7', 'pirate-7')).toBe(false);
  });

  it('does not give non-civilization owners ordinary treasury rewards', () => {
    expect(canReceiveCivilizationCombatRewards('player')).toBe(true);
    expect(canReceiveCivilizationCombatRewards('pirate-7')).toBe(false);
    expect(canReceiveCivilizationCombatRewards('barbarian')).toBe(false);
    expect(canReceiveCivilizationCombatRewards('mc-sparta')).toBe(false);
    expect(canReceiveCivilizationCombatRewards('crisis-force')).toBe(false);
    expect(canCaptureDefeatedUnits('player')).toBe(true);
    expect(canCaptureDefeatedUnits('crisis-force')).toBe(false);
  });

  it('makes crisis forces hostile to every other owner but not to themselves', () => {
    expect(isAlwaysHostilePair('player', 'crisis-force')).toBe(true);
    expect(isAlwaysHostilePair('crisis-force', 'mc-sparta')).toBe(true);
    expect(isAlwaysHostilePair('crisis-force', 'crisis-force')).toBe(false);
  });

  it('majorCivWarOpponentIds keeps only major-civ war ids, de-duplicated (#1041)', () => {
    expect(majorCivWarOpponentIds(['ai-1', 'mc-sparta', 'ai-2', 'barbarian', 'pirate-3', 'rebels']))
      .toEqual(['ai-1', 'ai-2']);
    expect(majorCivWarOpponentIds(['ai-1', 'ai-1', 'ai-2'])).toEqual(['ai-1', 'ai-2']);
    expect(majorCivWarOpponentIds(['mc-athens', 'mc-sparta'])).toEqual([]);
    expect(majorCivWarOpponentIds([])).toEqual([]);
    expect(majorCivWarOpponentIds(undefined)).toEqual([]);
  });
});

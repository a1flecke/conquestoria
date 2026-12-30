import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { getDominationProgress, checkDominationVictory } from '@/domain/victory/victory.queries';
import { graduateMinorCiv } from '@/domain/minor-civs/minor-civ-graduation-conversion.commands';
import { ripeGraduationState } from '../helpers/graduation-fixture';

// #497 PR 7: the campaign validation lives in minor-civ-graduation-campaign-<tier>.test.ts (one file per tier, #1934).

describe('#497 PR 7 -- Domination with a graduated civilization', () => {
  function graduatedWorld(): { before: GameState; after: GameState; civId: string } {
    const { state, minorCivId } = ripeGraduationState('graduation-domination');
    const result = graduateMinorCiv(state, minorCivId);
    if (!result.ok) throw new Error(`conversion refused: ${result.reason}`);
    return { before: state, after: result.state, civId: result.transition.civId };
  }

  it('counts the graduate as a living independent rival, so it can never be skipped over', () => {
    const { before, after, civId } = graduatedWorld();
    const progressBefore = getDominationProgress(before, 'player');
    const progressAfter = getDominationProgress(after, 'player');
    expect(progressBefore.unresolvedRivalIds).not.toContain(civId);
    expect(progressAfter.rivalCount).toBe(progressBefore.rivalCount + 1);
    expect(progressAfter.unresolvedRivalIds).toContain(civId);
    expect(progressAfter.conditionMet).toBe(false);
  });

  it('does not hand anyone a Domination victory only because a city-state graduated', () => {
    const { before, after } = graduatedWorld();
    expect(checkDominationVictory(before)).toBeNull();
    expect(checkDominationVictory(after)).toBeNull();
  });

  it('the graduate itself is a contender whose own progress starts with no rival secured', () => {
    const { after, civId } = graduatedWorld();
    const progress = getDominationProgress(after, civId);
    expect(progress.contenderId).toBe(civId);
    expect(progress.securedRivalCount).toBe(0);
    expect(progress.conditionMet).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { getGrandContestEligibility } from '@/domain/victory/grand-contest-eligibility.queries';

// festival-of-flight needs Aviation (an era 9 tech) on top of the era 8 floor, so the two halves can be split.
const ERA_8_TECHS = TECH_TREE.filter(t => t.era <= 8).map(t => t.id);

function stateWith(completed: string[], isEliminated = false): GameState {
  return {
    civilizations: { p1: { id: 'p1', isEliminated, techState: { completed } } },
  } as unknown as GameState;
}

describe('Grand Contest eligibility is conjunctive (#1693)', () => {
  it('era without tech → missing-tech', () => {
    expect(getGrandContestEligibility(stateWith(ERA_8_TECHS), 'p1', 'festival-of-flight'))
      .toEqual({ eligible: false, reason: 'missing-tech', techId: 'aviation', minEra: 8 });
  });

  it('tech without era → below-era', () => {
    expect(getGrandContestEligibility(stateWith(['aviation']), 'p1', 'festival-of-flight'))
      .toEqual({ eligible: false, reason: 'below-era', techId: 'aviation', minEra: 8 });
  });

  it('neither → missing-tech', () => {
    expect(getGrandContestEligibility(stateWith([]), 'p1', 'festival-of-flight'))
      .toMatchObject({ eligible: false, reason: 'missing-tech' });
  });

  it('both → eligible', () => {
    expect(getGrandContestEligibility(stateWith([...ERA_8_TECHS, 'aviation']), 'p1', 'festival-of-flight'))
      .toEqual({ eligible: true });
  });

  it('eliminated civ → eliminated', () => {
    expect(getGrandContestEligibility(stateWith([...ERA_8_TECHS, 'aviation'], true), 'p1', 'festival-of-flight'))
      .toMatchObject({ eligible: false, reason: 'eliminated' });
  });

  it('a civ that is not a major civilization → eliminated', () => {
    expect(getGrandContestEligibility(stateWith(ERA_8_TECHS), 'mc-1', 'festival-of-flight'))
      .toMatchObject({ eligible: false, reason: 'eliminated' });
  });
});

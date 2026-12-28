import { shortOf } from '../../helpers/force-demand';
import { describe, expect, it } from 'vitest';
import { techBlockedRoles } from '@/engine/ai/ai-blocked-needs';
import { NATIONAL_INTENT_POSTURE } from '@/engine/ai/ai-national-intent-posture';
import { planAIResearch, type AIResearchPlanningContext } from '@/engine/ai/ai-research';
import type { AIForceDemand } from '@/engine/ai/ai-unit-assignment';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { createTechState } from '@/domain/research/research.commands';

function demand(role: AIForceDemand['role'], overrides: Partial<AIForceDemand> = {}): AIForceDemand {
  return { role, desired: 1, assigned: 0, missing: 1, priority: 90, shortfallBySource: shortOf(['objective-readiness']), ...overrides };
}

/** The cheapest `count` technologies that can be researched without `without`, as a civ that skipped it would hold. */
function completedWithout(without: string, count: number): string[] {
  const completed: string[] = [];
  while (completed.length < count) {
    const next = TECH_TREE
      .filter(tech => tech.id !== without && !completed.includes(tech.id)
        && tech.prerequisites.every(id => completed.includes(id)))
      .sort((left, right) => left.cost - right.cost || left.id.localeCompare(right.id))[0];
    if (!next) throw new Error(`only ${completed.length} technologies are reachable without ${without}`);
    completed.push(next.id);
  }
  return completed;
}

function context(completed: string[], forceDemands: AIForceDemand[]): AIResearchPlanningContext {
  return {
    techState: { ...createTechState(), completed },
    personality: { traits: [], warLikelihood: 0.5, diplomacyFocus: 0.5, expansionDrive: 0.5 },
    posture: NATIONAL_INTENT_POSTURE.develop,
    modernizationDemand: 0,
    forceDemands,
    coastalEmpire: false,
    availableResources: new Set(),
    sciencePerTurn: 20,
  };
}

describe('techBlockedRoles (#1934)', () => {
  it('names a role no unit the civ knows can fill', () => {
    expect([...techBlockedRoles([demand('resource-expedition')], [])]).toEqual(['resource-expedition']);
  });

  it('does not name it once the technology is known', () => {
    expect(techBlockedRoles([demand('resource-expedition')], ['foraging']).size).toBe(0);
  });

  it('does not name a satisfied need, or one no city can march a unit to', () => {
    expect(techBlockedRoles([
      demand('resource-expedition', { missing: 0, assigned: 1 }),
      demand('ranged', { landUnreachable: true }),
    ], []).size).toBe(0);
  });

  it('counts the substitute production would train: a capture unit fills a frontline need', () => {
    expect(techBlockedRoles([demand('frontline')], []).size).toBe(0);
  });
});

describe('research unblocks a need (#1934)', () => {
  // Measured over five campaigns: 2,203 civ-rounds wanted an expedition with Foraging (19 science, no prerequisite)
  // unresearched, at a median of 37 technologies. The shortlist cut dropped it from 309 of 309 choices.
  // A stronger goal may still go first, so what is asked is that the need is met within a few choices, not at once.
  function choicesUntilForaging(count: number, demands: AIForceDemand[]): number {
    const completed = completedWithout('foraging', count);
    for (let choice = 1; choice <= 12; choice++) {
      const next = planAIResearch(context(completed, demands))?.frontierTechId;
      if (next === undefined || next === 'foraging') return choice;
      completed.push(next);
    }
    return Number.POSITIVE_INFINITY;
  }

  it.each([5, 10, 20, 40])('researches Foraging soon when a plan needs an expedition, after %i other technologies', count => {
    expect(choicesUntilForaging(count, [])).toBeGreaterThan(5);
    expect(choicesUntilForaging(count, [demand('resource-expedition')])).toBeLessThanOrEqual(4);
  });

  it('lets a blocked technology into the shortlist whatever its own rank', () => {
    const completed = completedWithout('archery', 10);
    const decision = planAIResearch(context(completed, [demand('ranged', { priority: 500, missing: 2 })]));

    expect(decision?.downstreamTargetTechId).toBe('archery');
    expect(decision?.trace.candidates[0]?.reasonCodes).toContain('blocked-need');
  });

  it('gives no such pull to a role the civ can already build', () => {
    const completed = completedWithout('foraging', 10);
    const decision = planAIResearch(context(completed, [demand('frontline')]));

    expect(decision?.trace.candidates.flatMap(candidate => candidate.reasonCodes)).not.toContain('blocked-need');
  });

  it('does not pull a second time while the technology is already being researched', () => {
    const base = context(completedWithout('foraging', 10), [demand('resource-expedition')]);
    const decision = planAIResearch({ ...base, techState: { ...base.techState, currentResearch: 'foraging' } });

    expect(decision?.trace.candidates.flatMap(candidate => candidate.reasonCodes)).not.toContain('blocked-need');
  });
});

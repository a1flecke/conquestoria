import { describe, expect, it } from 'vitest';
import type { AIStrategicPlan } from '@/core/types';
import { crossingExpansionOutranked } from '@/engine/ai/ai-crossing-expansion';
import { scoreObjectiveCandidate, type AIObjectiveCandidate } from '@/engine/ai/ai-objective-scoring';
import type { AIPlanCandidate } from '@/engine/ai/ai-plan-portfolio';

const crossing = {
  targetRegionKey: 'island',
  embarkTile: { q: 1, r: 0 },
  disembarkTile: { q: 5, r: 0 },
  navalDistance: 3,
};

function expandAcrossWater(strategicValue: number, withCrossing = true): AIObjectiveCandidate {
  return {
    objective: 'expand',
    target: { kind: 'region', id: 'settle:6,0', anchor: { q: 6, r: 0 } },
    theaterId: 'local:6,0',
    travelTurns: 4,
    strategicValue,
    expectedLossRatio: 0,
    supplyDistance: 0,
    explicitDistantReasons: [],
    requiredRoles: { settlement: 1, transport: 1 },
    ...(withCrossing ? { crossing } : {}),
  };
}

const captureTarget = { kind: 'city' as const, id: 'city-9', lastKnownPosition: { q: 3, r: 3 } };

function capturePlan(commitment = 0.25): AIStrategicPlan {
  return {
    id: 'ai-plan:ai-1:capture:city:city-9:10',
    actorId: 'ai-1',
    objective: 'capture',
    target: captureTarget,
    theaterId: 'local:3,3',
    phase: 'mobilizing',
    reasonCodes: ['nearby-opportunity'],
    commitment,
    createdTurn: 10,
    reconsiderAfterTurn: 13,
    expiresAfterTurn: 22,
    lastProgressTurn: 10,
    requiredRoles: { frontline: 2 },
    assignedUnitIds: [],
  };
}

function captureCandidate(score: number): AIPlanCandidate {
  return {
    objective: 'capture',
    target: captureTarget,
    theaterId: 'local:3,3',
    score,
    reasonCodes: ['nearby-opportunity'],
    requiredRoles: { frontline: 2 },
    commitment: 0.25,
    targetValid: true,
    reasonValid: true,
    expectedLossRatio: 0.5,
    progress: false,
  };
}

describe('crossingExpansionOutranked (#1934)', () => {
  // lh-standard-medium: the player's seat trained a settler for a site across the sea while a capture held the one
  // primary slot at roughly three times the expansion's score. The settler waited in its capital for 150 rounds.
  const expand = expandAcrossWater(60);
  const expandScore = scoreObjectiveCandidate(expand);

  it('is outranked when the plan holding the slot would keep it against the expansion', () => {
    expect(crossingExpansionOutranked(expand, capturePlan(), [captureCandidate(expandScore + 40)])).toBe(true);
  });

  it('counts the margin a challenger must clear to displace the primary plan', () => {
    // 10 + 20 * commitment: within it the capture keeps the slot, so the expansion would still not be chosen.
    expect(crossingExpansionOutranked(expand, capturePlan(0.5), [captureCandidate(expandScore - 15)])).toBe(true);
    expect(crossingExpansionOutranked(expand, capturePlan(0.5), [captureCandidate(expandScore - 25)])).toBe(false);
  });

  it('is not outranked when no plan holds the slot', () => {
    expect(crossingExpansionOutranked(expand, null, [captureCandidate(expandScore + 40)])).toBe(false);
  });

  it('never applies to a site the settler can walk to: side settlement uses it whatever holds the slot', () => {
    expect(crossingExpansionOutranked(expandAcrossWater(60, false), capturePlan(), [captureCandidate(expandScore + 40)]))
      .toBe(false);
  });

  it('is outranked by a held plan that no longer has a candidate (it keeps the slot without one)', () => {
    expect(crossingExpansionOutranked(expand, { ...capturePlan(), phase: 'consolidating' }, [])).toBe(true);
  });

  it('is not outranked without an expansion candidate', () => {
    expect(crossingExpansionOutranked(undefined, capturePlan(), [captureCandidate(100)])).toBe(false);
  });
});

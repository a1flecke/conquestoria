import { shortOf } from '../../helpers/force-demand';
import { fixtureValue } from '../../helpers/fixture-value';
import { draftOf, type Draft } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import type { AIStrategicPlan, MajorCivPlanPortfolio, UnitType } from '@/core/types';
import {
  assignUnitsToPortfolio,
  type AIUnitAssignmentCandidate,
} from '@/engine/ai/ai-unit-assignment';
import { createEmptyMajorCivPortfolio } from '@/engine/ai/ai-plan-portfolio';
import type { AITarget } from '@/core/types/ai';
import { aimAt, defensePlan } from '../../helpers/ai-plan-fixture';

/** A target of a kind the objective takes, for a test that does not care which. */
function anyTarget(id: string, objective: AIStrategicPlan['objective']): AITarget {
  const position = { q: 5, r: 0 };
  if (objective === 'expand') return { kind: 'region', id: `${id}-target`, anchor: position };
  if (objective === 'secure-resource') return { kind: 'resource', resource: 'iron', position };
  return { kind: 'city', id: `${id}-target`, lastKnownPosition: position };
}

function plan(
  id: string,
  objective: AIStrategicPlan['objective'],
  requiredRoles: AIStrategicPlan['requiredRoles'],
  target: AITarget = anyTarget(id, objective),
): Draft<AIStrategicPlan> {
  return {
    id,
    actorId: 'ai-1',
    ...draftOf(aimAt(target, objective)),
    theaterId: 'region-0',
    phase: 'mobilizing',
    reasonCodes: objective === 'defend' ? ['urgent-defense'] : ['nearby-opportunity'],
    commitment: 0.5,
    createdTurn: 5,
    reconsiderAfterTurn: 9,
    expiresAfterTurn: 20,
    lastProgressTurn: 8,
    requiredRoles,
    assignedUnitIds: [],
  };
}

function defense(id: string, requiredRoles: AIStrategicPlan['requiredRoles'], target?: AITarget) {
  return defensePlan(plan(id, 'defend', requiredRoles, target));
}

function unit(
  id: string,
  type: UnitType,
  travel: Record<string, number>,
  overrides: Partial<AIUnitAssignmentCandidate> = {},
): AIUnitAssignmentCandidate {
  return {
    id,
    type,
    health: 100,
    experience: 0,
    embarked: false,
    activeOtherDuty: false,
    travelTurnsByPlanId: travel,
    ...overrides,
  };
}

function portfolio(): MajorCivPlanPortfolio {
  return {
    ...createEmptyMajorCivPortfolio(),
    primaryPlan: plan('capture-rival', 'capture', { frontline: 1, capture: 1 }),
    defensePlansByCityId: {
      capital: defense('defend-capital', { frontline: 1 }),
    },
  };
}

describe('AI unit assignment', () => {
  it('credits a single multi-role unit to both capture capabilities without duplicate assignment', () => {
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: plan('capture', 'capture', { frontline: 1, capture: 1 }) },
      units: [unit('warrior', 'warrior', { capture: 1 })],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });
    expect(result.assignmentsByPlanId.capture).toEqual(['warrior']);
    expect(result.forceDemands).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'frontline', missing: 0 }),
      expect.objectContaining({ role: 'capture', missing: 0 }),
    ]));
  });

  it('caps multi-role capability credit at the requested role count', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('capture', 'capture', { frontline: 1, capture: 1 }),
      },
      units: [
        unit('warrior', 'warrior', { capture: 1 }),
        unit('swordsman', 'swordsman', { capture: 1 }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });

    expect(result.forceDemands).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'frontline', desired: 1, assigned: 1, missing: 0 }),
      expect.objectContaining({ role: 'capture', desired: 1, assigned: 1, missing: 0 }),
    ]));
  });

  it('regenerates the counted capture shortage when an assigned attacker is lost', () => {
    const context = {
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('capture', 'capture', { frontline: 2, capture: 1 }),
      },
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    };
    const withAttacker = assignUnitsToPortfolio({
      ...context,
      units: [unit('warrior', 'warrior', { capture: 1 })],
    });
    const afterLoss = assignUnitsToPortfolio({ ...context, units: [] });

    expect(withAttacker.forceDemands).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'frontline', desired: 2, assigned: 1, missing: 1 }),
      expect.objectContaining({ role: 'capture', desired: 1, assigned: 1, missing: 0 }),
    ]));
    expect(afterLoss.forceDemands).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'frontline', desired: 2, assigned: 0, missing: 2 }),
      expect.objectContaining({ role: 'capture', desired: 1, assigned: 0, missing: 1 }),
    ]));
  });

  it('assigns optional support after the critical capture force and emits its demand when absent', () => {
    const capture = { ...plan('capture', 'capture', { frontline: 1, capture: 1 }), supportRoles: { siege: 1 } };
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: capture },
      units: [unit('warrior', 'warrior', { capture: 1 })],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });
    expect(result.assignmentsByPlanId.capture).toEqual(['warrior']);
    expect(result.forceDemands).toContainEqual(expect.objectContaining({ role: 'siege', missing: 1 }));
  });

  it('uses unfilled physical capacity for optional support after multi-role critical readiness', () => {
    const capture = {
      ...plan('capture', 'capture', { frontline: 2, capture: 1 }),
      supportRoles: { siege: 1 },
    };
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: capture },
      units: [
        unit('warrior', 'warrior', { capture: 1 }),
        unit('swordsman', 'swordsman', { capture: 1 }),
        unit('catapult', 'catapult', { capture: 1 }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.capture).toEqual(['swordsman', 'warrior', 'catapult']);
    expect(result.forceDemands).toContainEqual(expect.objectContaining({
      role: 'siege', desired: 1, assigned: 1, missing: 0,
    }));
  });

  it('does not alias optional support roles into the assigned portfolio', () => {
    const capture = {
      ...plan('capture', 'capture', { frontline: 1, capture: 1 }),
      supportRoles: { siege: 1 },
    };
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: capture },
      units: [unit('warrior', 'warrior', { capture: 1 })],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });

    const assignedSupport = result.portfolio.primaryPlan?.supportRoles;
    expect(assignedSupport).toEqual({ siege: 1 });
    expect(assignedSupport).not.toBe(capture.supportRoles);
  });

  it('assigns an Anti-Tank Gun to a frontline defense slot without making it a generic production role', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        defensePlansByCityId: {
          capital: defense('defend-armor-threat', { frontline: 1 }),
        },
      },
      units: [unit('anti-tank', 'anti_tank_gun', { 'defend-armor-threat': 1 })],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-armor-threat': 100 },
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId['defend-armor-threat']).toEqual(['anti-tank']);
    expect(result.forceDemands.find(demand => demand.role === 'frontline')).toMatchObject({
      desired: 1,
      assigned: 1,
      missing: 0,
    });
  });

  it('keeps route-committed modernization units unavailable to plans', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('attack', 'capture', { frontline: 1 }),
      },
      units: [
        unit('routed', 'warrior', { attack: 1 }, { activeOtherDuty: true }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.attack).toEqual([]);
  });

  it('never assigns one unit to two plans', () => {
    const result = assignUnitsToPortfolio({
      portfolio: portfolio(),
      units: [
        unit('near-swordsman', 'swordsman', { 'defend-capital': 1, 'capture-rival': 2 }),
        unit('warrior', 'warrior', { 'defend-capital': 2, 'capture-rival': 1 }),
        unit('horseman', 'horseman', { 'defend-capital': 3, 'capture-rival': 2 }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-capital': 90 },
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });
    const assigned = Object.values(result.assignmentsByPlanId).flat();

    expect(new Set(assigned).size).toBe(assigned.length);
  });

  it('preempts the nearest viable offensive unit for urgent defense', () => {
    const result = assignUnitsToPortfolio({
      portfolio: portfolio(),
      units: [
        unit('near-swordsman', 'swordsman', { 'defend-capital': 1, 'capture-rival': 1 }),
        unit('far-warrior', 'warrior', { 'defend-capital': 4, 'capture-rival': 2 }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-capital': 90 },
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId['defend-capital']).toContain('near-swordsman');
    expect(result.assignmentsByPlanId['capture-rival']).not.toContain('near-swordsman');
  });

  it('#1088: emergency defense still preempts a consolidating primary plan\'s garrison', () => {
    // Mandatory arc coverage: a consolidating plan (#1088's retention fix) must not
    // become immune to emergency defense -- defense plans are still ordered before
    // primaryPlan in `orderedPlans` (ai-unit-assignment.ts), unchanged by the fix, so a
    // genuine home-city threat can still poach a garrison unit. The consolidating plan
    // itself must stay internally consistent (no corrupted/duplicate assignment, no
    // crash) with whatever units remain.
    const consolidating = plan('capture-consolidating', 'capture', { frontline: 1, capture: 1 });
    consolidating.phase = 'consolidating';
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: consolidating,
        defensePlansByCityId: {
          capital: defense('defend-capital', { frontline: 1 }),
        },
      },
      units: [
        unit('garrison-a', 'swordsman', { 'defend-capital': 1, 'capture-consolidating': 0 }),
        unit('garrison-b', 'warrior', { 'defend-capital': 2, 'capture-consolidating': 0 }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-capital': 90 },
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId['defend-capital']).toContain('garrison-a');
    expect(result.assignmentsByPlanId['capture-consolidating']).not.toContain('garrison-a');
    const assigned = Object.values(result.assignmentsByPlanId).flat();
    expect(new Set(assigned).size).toBe(assigned.length);
    expect(fixtureValue(result.portfolio.defensePlansByCityId.capital).assignedUnitIds).toContain('garrison-a');
  });

  it('never fills combat requirements with support specialists', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('attack', 'capture', { frontline: 2 }),
      },
      units: [
        unit('settler', 'settler', { attack: 0 }),
        unit('worker', 'worker', { attack: 0 }),
        unit('expedition', 'expedition', { attack: 0 }),
        unit('caravan', 'caravan', { attack: 0 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.attack).toEqual([]);
    expect(result.forceDemands).toContainEqual(expect.objectContaining({
      role: 'frontline',
      desired: 2,
      assigned: 0,
      missing: 2,
    }));
  });

  it('keeps settlement, worker, expedition, and trade demand distinct', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('develop', 'expand', {
          settlement: 1,
          worker: 1,
          'resource-expedition': 1,
          trade: 1,
        }),
      },
      units: [
        unit('settler', 'settler', { develop: 1 }),
        unit('worker', 'worker', { develop: 1 }),
        unit('expedition', 'expedition', { develop: 1 }),
        unit('caravan', 'caravan', { develop: 1 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.develop).toEqual([
      'settler',
      'worker',
      'expedition',
      'caravan',
    ]);
  });

  it('sends damaged units to recovery unless they alone prevent immediate capture', () => {
    const base = {
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        defensePlansByCityId: {
          capital: defense('defend', { frontline: 1 }),
        },
      },
      units: [unit('damaged', 'warrior', { defend: 0 }, { health: 20 })],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { defend: 100 },
      eliminationDefensePlanIds: ['defend'],
      requiresEmbarkationByPlanId: {},
    };

    const recovering = assignUnitsToPortfolio({
      ...base,
      onlyImmediateDefenderUnitIds: [],
    });
    const lastStand = assignUnitsToPortfolio({
      ...base,
      onlyImmediateDefenderUnitIds: ['damaged'],
    });

    expect(recovering.recoveryUnitIds).toContain('damaged');
    expect(recovering.assignmentsByPlanId.defend).toEqual([]);
    expect(lastStand.assignmentsByPlanId.defend).toContain('damaged');
  });

  it('excludes embarked cargo and protects siege with a frontline unit', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('siege', 'capture', { frontline: 1, siege: 1 }),
      },
      units: [
        unit('embarked-warrior', 'warrior', { siege: 0 }, { embarked: true }),
        unit('catapult', 'catapult', { siege: 1 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.siege).toEqual([]);
    expect(result.forceDemands.find(demand => demand.role === 'frontline')?.missing).toBe(1);
    expect(result.forceDemands.find(demand => demand.role === 'siege')?.missing).toBe(1);
  });

  it('counts a unit aboard the plan\'s own ship toward the plan (#1934)', () => {
    // lh-standard-medium: the AI-played seat's settler boarded its plan's transport, and from then on counted as
    // nobody: the expand plan lost its settler, dissolved, and production trained a second settler beside the first.
    const context = (cargoHull: string) => ({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('overseas-site', 'expand', { transport: 1, settlement: 1 }),
      },
      units: [
        unit('hull', 'transport', { 'overseas-site': 2 }),
        unit('other-hull', 'transport', { 'overseas-site': Number.POSITIVE_INFINITY }),
        unit('settler', 'settler', { 'overseas-site': Number.POSITIVE_INFINITY }, { embarked: true, transportId: cargoHull }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { 'overseas-site': true },
    });

    const aboard = assignUnitsToPortfolio(context('hull'));
    expect(aboard.assignmentsByPlanId['overseas-site']).toEqual(['hull', 'settler']);
    expect(aboard.forceDemands.find(demand => demand.role === 'settlement')?.missing).toBe(0);

    // Aboard a ship this plan does not hold, the settler is still nobody's: that ship is going elsewhere.
    const elsewhere = assignUnitsToPortfolio(context('other-hull'));
    expect(elsewhere.assignmentsByPlanId['overseas-site']).toEqual(['hull']);
    expect(elsewhere.forceDemands.find(demand => demand.role === 'settlement')?.missing).toBe(1);
  });

  it('respects transport capacity and cargo size for overseas plans', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('overseas', 'capture', { transport: 1, capture: 2 }),
      },
      units: [
        unit('transport', 'transport', { overseas: 1 }),
        unit('cavalry', 'cavalry', { overseas: 1 }),
        unit('warrior', 'warrior', { overseas: 1 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { overseas: true },
    });

    expect(result.assignmentsByPlanId.overseas).toContain('transport');
    expect(result.assignmentsByPlanId.overseas).toContain('cavalry');
    expect(result.assignmentsByPlanId.overseas).not.toContain('warrior');
    // #1866: the warrior exists and only waits for cargo space, so the plan asks for a second hull, not a second
    // soldier. Before this every round ordered both, and a soldier that was never shipped was ordered again.
    expect(result.forceDemands.find(demand => demand.role === 'capture')?.missing).toBe(0);
    expect(result.forceDemands.find(demand => demand.role === 'transport')).toMatchObject({
      assigned: 1,
      missing: 1,
    });
  });

  it('puts a second free transport to work when cargo waits, instead of ordering another every round (#1934)', () => {
    // lh-standard-medium: one troop transport held the plan's only transport slot, so each new one was never assigned
    // and the plan ordered another: eleven between rounds 313 and 334.
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('overseas', 'capture', { transport: 1, capture: 2 }),
      },
      units: [
        unit('hull-1', 'transport', { overseas: 1 }),
        unit('hull-2', 'transport', { overseas: 2 }),
        unit('hull-3', 'transport', { overseas: 3 }),
        unit('lake-hull', 'transport', { overseas: Number.POSITIVE_INFINITY }),
        unit('cavalry', 'cavalry', { overseas: 1 }),
        unit('warrior', 'warrior', { overseas: 1 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { overseas: true },
    });

    expect([...fixtureValue(result.assignmentsByPlanId.overseas)].sort()).toEqual(['cavalry', 'hull-1', 'hull-2', 'warrior']);
    expect(result.forceDemands.find(demand => demand.role === 'transport')?.missing).toBe(0);
  });

  it('asks for a hull, not more cargo, while no transport can make the crossing (#1866)', () => {
    // Persia in lh-late-era-medium: every transport sat in a lake port (no route to the crossing) and the plan
    // ordered one more expedition and one more transport every round, reaching 28 and 34.
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('wine', 'secure-resource', { 'resource-expedition': 1, transport: 1 }),
      },
      units: [
        unit('lake-hull', 'transport', { wine: Number.POSITIVE_INFINITY }),
        unit('expedition-1', 'expedition', { wine: 2 }),
        unit('expedition-2', 'expedition', { wine: 3 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { wine: true },
    });

    expect(result.assignmentsByPlanId.wine).toEqual([]);
    expect(result.forceDemands.find(demand => demand.role === 'resource-expedition')?.missing).toBe(0);
    expect(result.forceDemands.find(demand => demand.role === 'transport')?.missing).toBeGreaterThan(0);
  });

  it('a waiting unit covers one slot, so a plan short of a second soldier still asks for one (#1866)', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('overseas', 'capture', { transport: 1, capture: 2 }),
      },
      units: [unit('warrior', 'warrior', { overseas: 1 })],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { overseas: true },
    });

    expect(result.forceDemands.find(demand => demand.role === 'capture')?.missing).toBe(1);
  });

  it('orders nothing for a consolidating plan: its city is taken and its own defence plan garrisons it (#1934)', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: { ...plan('taken', 'capture', { capture: 1, transport: 1 }), phase: 'consolidating' },
      },
      units: [],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { taken: true },
    });

    expect(result.forceDemands.filter(demand => demand.missing > 0)).toEqual([]);
  });

  it('records each plan’s own shortfall on its demand, so production can serve the plans that are short (#1934)', () => {
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        defensePlansByCityId: {
          home: defense('defend-home', { ranged: 1 }),
          island: defense('defend-island', { ranged: 1 }),
        },
      },
      units: [unit('archer', 'archer', { 'defend-home': 0, 'defend-island': Number.POSITIVE_INFINITY })],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.forceDemands.find(demand => demand.role === 'ranged')).toMatchObject({
      missing: 1, shortfallBySource: [...shortOf(['defend-home'], 0), ...shortOf(['defend-island'], 1)],
    });
  });

  it('a staffed defence lends no urgency to another plan\'s missing soldier (#2308)', () => {
    const demandFor = (defenders: number) => assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: plan('capture-rival', 'capture', { frontline: 1 }),
        defensePlansByCityId: { home: defense('defend-home', { frontline: defenders }) },
      },
      units: [unit('guard', 'warrior', { 'defend-home': 0, 'capture-rival': 4 })],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-home': 60 },
      eliminationDefensePlanIds: ['defend-home'],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    }).forceDemands.find(demand => demand.role === 'frontline');

    // The guard fills the defence, so what is missing is the march's soldier, at the march's priority.
    expect(demandFor(1)).toMatchObject({ desired: 2, assigned: 1, missing: 1, priority: 100 });
    // A defence that is itself short keeps its emergency.
    expect(demandFor(2)).toMatchObject({ desired: 3, assigned: 1, missing: 2, priority: 1000 });
  });

  it('keeps a city\'s held garrison out of an offensive plan, so the plan asks production for a soldier (#1934)', () => {
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: plan('capture', 'capture', { frontline: 1 }) },
      units: [unit('guard', 'warrior', { capture: 1 }, { garrisonCityId: 'home' })],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });
    expect(result.assignmentsByPlanId.capture).toEqual([]);
    expect(result.rejectedByUnitId.guard).toEqual(['garrison']);
    expect(result.forceDemands).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'frontline', missing: 1 }),
    ]));
  });

  it('lets a held garrison defend its own city, never another city (#1934)', () => {
    const defend = (cityId: string) => defense(`defend-${cityId}`, { frontline: 1 }, { kind: 'city', id: cityId, lastKnownPosition: { q: 0, r: 0 } });
    const context = {
      portfolio: { ...createEmptyMajorCivPortfolio(), defensePlansByCityId: { capital: defend('capital'), port: defend('port') } },
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    };
    const heldInPort = assignUnitsToPortfolio({
      ...context,
      units: [unit('guard', 'warrior', { 'defend-capital': 0, 'defend-port': 0 }, { garrisonCityId: 'port' })],
    });
    expect(heldInPort.assignmentsByPlanId['defend-capital']).toEqual([]);
    expect(heldInPort.assignmentsByPlanId['defend-port']).toEqual(['guard']);
  });

  it('never reinforces an offensive plan with a held garrison (#1934)', () => {
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: plan('capture', 'capture', { frontline: 1 }) },
      units: [
        unit('attacker', 'warrior', { capture: 1 }),
        unit('guard', 'swordsman', { capture: 1 }, { garrisonCityId: 'home' }),
      ],
      profile: { maxPrimaryForce: 3, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {}, eliminationDefensePlanIds: [], onlyImmediateDefenderUnitIds: [], requiresEmbarkationByPlanId: {},
    });
    expect(result.assignmentsByPlanId.capture).toEqual(['attacker']);
  });

  it('uses stable IDs to break equal assignment ties and caps the primary force', () => {
    const primary = {
      ...plan('primary', 'capture', { frontline: 3 }),
      supportRoles: { siege: 1 },
    };
    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: primary,
      },
      units: [
        unit('unit-b', 'warrior', { primary: 1 }),
        unit('unit-a', 'warrior', { primary: 1 }),
        unit('unit-c', 'warrior', { primary: 1 }),
        unit('catapult', 'catapult', { primary: 1 }),
      ],
      profile: { maxPrimaryForce: 2, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId.primary).toEqual(['unit-a', 'unit-b']);
    expect(result.forceDemands.find(demand => demand.role === 'frontline')).toMatchObject({
      desired: 2,
      assigned: 2,
      missing: 0,
    });
    expect(result.forceDemands.find(demand => demand.role === 'siege')).toMatchObject({
      desired: 0,
      assigned: 0,
      missing: 0,
    });
  });
});

it('#1064 fills a settlement slot with a settler', () => {
  const plan: AIStrategicPlan = {
    id: 'expand-plan',
    actorId: 'ai-1',
    objective: 'expand',
    target: { kind: 'region', id: 'settle:6,0', anchor: { q: 6, r: 0 } },
    theaterId: 'local:6,0',
    phase: 'mobilizing',
    reasonCodes: ['nearby-opportunity'],
    commitment: 0.25,
    createdTurn: 1,
    reconsiderAfterTurn: 4,
    expiresAfterTurn: 13,
    lastProgressTurn: 1,
    requiredRoles: { settlement: 1 },
    assignedUnitIds: [],
  };

  const result = assignUnitsToPortfolio({
    portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: plan },
    units: [{
      id: 'settler-1',
      type: 'settler',
      health: 100,
      experience: 0,
      embarked: false,
      activeOtherDuty: false,
      travelTurnsByPlanId: { 'expand-plan': 3 },
    }],
    profile: { maxPrimaryForce: 6, retreatHealthPercent: 40 },
    defenseThreatScoreByPlanId: {},
    eliminationDefensePlanIds: [],
    onlyImmediateDefenderUnitIds: [],
    requiresEmbarkationByPlanId: {},
  });

  expect(result.assignmentsByPlanId['expand-plan']).toEqual(['settler-1']);
  expect(result.forceDemands.find(entry => entry.role === 'settlement')?.missing).toBe(0);
});

it('#1704 (B7b): commits surplus idle combat units to a capture plan up to maxPrimaryForce without inflating forceDemands', () => {
  const capturePlan = plan('capture-large', 'capture', { frontline: 2, capture: 1 });
  const result = assignUnitsToPortfolio({
    portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: capturePlan },
    units: [
      unit('u1', 'swordsman', { 'capture-large': 2 }),
      unit('u2', 'swordsman', { 'capture-large': 2 }),
      unit('u3', 'swordsman', { 'capture-large': 3 }),
      unit('u4', 'archer', { 'capture-large': 3 }),
      unit('u5', 'swordsman', { 'capture-large': 4 }),
      unit('u6', 'swordsman', { 'capture-large': 4 }),
      unit('u7', 'swordsman', { 'capture-large': 5 }),
    ],
    profile: { maxPrimaryForce: 6, retreatHealthPercent: 30 },
    defenseThreatScoreByPlanId: {},
    eliminationDefensePlanIds: [],
    onlyImmediateDefenderUnitIds: [],
    requiresEmbarkationByPlanId: {},
  });

  // Uses all 6 primary-force slots rather than stopping at requiredRoles (3 units), leaving u7 idle.
  expect(result.assignmentsByPlanId['capture-large']).toHaveLength(6);
  expect(result.rejectedByUnitId['u7']).toEqual(['no-open-compatible-slot']);
  // Force demands still reflect only the plan's minimum requiredRoles (2 frontline, 1 capture), never 6.
  expect(result.forceDemands).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'frontline', desired: 2, missing: 0 }),
    expect.objectContaining({ role: 'capture', desired: 1, missing: 0 }),
  ]));
});

describe('#2254 multi-theater unit assignment & march-continuity affinity', () => {
  it('partitions units strictly across defense, primary, and secondary plans with zero double-assignment', () => {
    const defendPlan = defense('defend-home', { frontline: 1 });
    const capturePlan = plan('capture-war', 'capture', { frontline: 1, capture: 1 });
    const expandPlan: AIStrategicPlan = {
      ...plan('expand-island', 'expand', { settlement: 1, transport: 1 }, { kind: 'region', id: 'settle:9,2', anchor: { q: 9, r: 2 } }),
    };
    const resourcePlan: AIStrategicPlan = {
      ...plan('resource-iron', 'secure-resource', { 'resource-expedition': 1 }, { kind: 'resource', resource: 'iron', position: { q: 6, r: 4 } }),
    };

    const result = assignUnitsToPortfolio({
      portfolio: {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: capturePlan,
        secondaryPlans: [expandPlan, resourcePlan],
        defensePlansByCityId: { capital: defendPlan },
      },
      units: [
        unit('guard-1', 'swordsman', { 'defend-home': 1, 'capture-war': 3 }),
        unit('siege-1', 'swordsman', { 'defend-home': 4, 'capture-war': 1 }),
        unit('hull-1', 'transport', { 'expand-island': 1 }),
        unit('settler-1', 'settler', { 'expand-island': 1 }),
      ],
      profile: { maxPrimaryForce: 4, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: { 'defend-home': 40 },
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: { 'expand-island': true },
    });

    expect(result.assignmentsByPlanId['defend-home']).toEqual(['guard-1']);
    expect(result.assignmentsByPlanId['capture-war']).toEqual(['siege-1']);
    expect(result.assignmentsByPlanId['expand-island']).toEqual(['hull-1', 'settler-1']);
    expect(result.assignmentsByPlanId['resource-iron']).toEqual([]);
    const allAssigned = Object.values(result.assignmentsByPlanId).flat();
    expect(new Set(allAssigned).size).toBe(allAssigned.length);
    // Unfilled secondary resource slot still emits its forceDemand at secondary priority.
    expect(result.forceDemands).toContainEqual(expect.objectContaining({
      role: 'resource-expedition',
      desired: 1,
      missing: 1,
    }));
  });

  it('keeps an already-marching unit committed to its advancing expedition over a slightly closer newly idle unit', () => {
    const capturePlan: AIStrategicPlan = {
      ...plan('capture-march', 'capture', { frontline: 1, capture: 1 }),
      phase: 'advancing',
      assignedUnitIds: ['veteran-marcher'],
    };
    const result = assignUnitsToPortfolio({
      portfolio: { ...createEmptyMajorCivPortfolio(), primaryPlan: capturePlan },
      units: [
        unit('veteran-marcher', 'swordsman', { 'capture-march': 3 }),
        unit('home-distraction', 'swordsman', { 'capture-march': 2 }),
      ],
      profile: { maxPrimaryForce: 1, retreatHealthPercent: 30 },
      defenseThreatScoreByPlanId: {},
      eliminationDefensePlanIds: [],
      onlyImmediateDefenderUnitIds: [],
      requiresEmbarkationByPlanId: {},
    });

    expect(result.assignmentsByPlanId['capture-march']).toEqual(['veteran-marcher']);
  });
});

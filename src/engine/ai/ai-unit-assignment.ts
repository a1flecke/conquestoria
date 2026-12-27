import { requireIndex } from '@/systems/record-entry';
import type { UnitType } from '@/core/types';
import type { AIStrategicObjective, AIStrategicPlan, AIStrategicRole, DemandShortfall, MajorCivPlanPortfolio } from '@/core/types/ai';
import { copyObjectiveTarget } from '@/systems/ai-objective-target';
import { mergeShortfalls, planSource } from './ai-demand-sources';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { canUnitFulfillAIStrategicRole, countAIStrategicRoleCapabilities, getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import { clamp } from '@/kernel/compare';

export interface AIUnitAssignmentCandidate {
  id: string;
  type: UnitType;
  health: number;
  experience: number;
  embarked: boolean;
  /** The ship an embarked unit is aboard. */
  transportId?: string;
  activeOtherDuty: boolean;
  /**
   * #1934: at war, the own city this unit is held in as its garrison (`chooseWarGarrisons`). Only that city's defence
   * plan may take it; a plan short of it asks production for a soldier instead of emptying the city.
   */
  garrisonCityId?: string;
  travelTurnsByPlanId: Record<string, number>;
}

export interface AIForceDemand {
  role: AIStrategicRole;
  desired: number;
  assigned: number;
  missing: number;
  priority: number;
  /** Who asked, and what each of them still lacks: the merged `missing` cannot say which source is short. */
  shortfallBySource: readonly DemandShortfall[];
  eligibleUnitTypesByCity?: Readonly<Record<string, readonly UnitType[]>>;
  /** #1934: cities that may not train a land unit for this demand (no short plan on their landmass); other domains,
   * and a city founded after planning, are unaffected. */
  landUnitExcludedCityIds?: readonly string[];
  /** #1934: no city this civ owns can march a land unit to any short plan (`restrictLandDemandsToReach`). */
  landUnreachable?: true;
}

export interface AIUnitAssignmentContext {
  portfolio: MajorCivPlanPortfolio;
  units: readonly AIUnitAssignmentCandidate[];
  profile: {
    maxPrimaryForce: number;
    retreatHealthPercent: number;
  };
  defenseThreatScoreByPlanId: Record<string, number>;
  eliminationDefensePlanIds: readonly string[];
  onlyImmediateDefenderUnitIds: readonly string[];
  requiresEmbarkationByPlanId: Record<string, boolean>;
}

export interface AIUnitAssignmentResult {
  portfolio: MajorCivPlanPortfolio;
  assignmentsByPlanId: Record<string, string[]>;
  recoveryUnitIds: string[];
  forceDemands: AIForceDemand[];
  rejectedByUnitId: Record<string, string[]>;
}

const ROLE_ORDER: AIStrategicRole[] = [
  'transport',
  'frontline',
  'anti-armor',
  'capture',
  'ranged',
  'siege',
  'mobile',
  'air-combat',
  'air-defense',
  'naval-combat',
  'escort',
  'recon',
  'detection',
  'settlement',
  'worker',
  'resource-expedition',
  'trade',
  'espionage',
];

function roleFit(type: UnitType, required: AIStrategicRole): number {
  const roles = getAIStrategicRoles(type);
  if (roles.includes(required)) return 1;
  if (canUnitFulfillAIStrategicRole(type, required)) return 0.7;
  return 0;
}

function veterancyTier(experience: number): number {
  if (experience >= 50) return 3;
  if (experience >= 25) return 2;
  if (experience >= 10) return 1;
  return 0;
}

function clonePlan<O extends AIStrategicObjective>(plan: AIStrategicPlan<O>, assignedUnitIds: string[]): AIStrategicPlan<O> {
  return {
    ...plan,
    ...copyObjectiveTarget(plan),
    reasonCodes: [...plan.reasonCodes],
    requiredRoles: { ...plan.requiredRoles },
    ...(plan.supportRoles ? { supportRoles: { ...plan.supportRoles } } : {}),
    assignedUnitIds,
  };
}

function orderedPlans(context: AIUnitAssignmentContext): AIStrategicPlan[] {
  const eliminationIds = new Set(context.eliminationDefensePlanIds);
  const defenses = Object.values(context.portfolio.defensePlansByCityId);
  const elimination = defenses
    .filter(plan => eliminationIds.has(plan.id))
    .sort((left, right) => left.id.localeCompare(right.id));
  const ordinaryDefense = defenses
    .filter(plan => !eliminationIds.has(plan.id))
    .sort((left, right) =>
      (context.defenseThreatScoreByPlanId[right.id] ?? 0)
      - (context.defenseThreatScoreByPlanId[left.id] ?? 0)
      || left.id.localeCompare(right.id));
  return [
    ...elimination,
    ...ordinaryDefense,
    ...(context.portfolio.primaryPlan ? [context.portfolio.primaryPlan] : []),
    ...(context.portfolio.secondaryPlans ?? []),
  ];
}

function isForceCappedPlan(plan: AIStrategicPlan, primaryId: string | undefined): boolean {
  return plan.id === primaryId
    || plan.objective === 'capture'
    || plan.objective === 'raid'
    || plan.objective === 'blockade'
    || plan.objective === 'support-ally';
}

function planPriority(
  plan: AIStrategicPlan,
  context: AIUnitAssignmentContext,
): number {
  if (context.eliminationDefensePlanIds.includes(plan.id)) return 1000;
  if (plan.objective === 'defend') {
    return 500 + (context.defenseThreatScoreByPlanId[plan.id] ?? 0);
  }
  return plan.id === context.portfolio.primaryPlan?.id ? 100 : 85;
}

export function assignUnitsToPortfolio(
  context: AIUnitAssignmentContext,
): AIUnitAssignmentResult {
  const plans = orderedPlans(context);
  const primaryId = context.portfolio.primaryPlan?.id;
  const usedUnitIds = new Set<string>();
  const immediateDefenders = new Set(context.onlyImmediateDefenderUnitIds);
  const recoveryUnitIds = context.units
    .filter(unit =>
      !unit.embarked
      && unit.health < context.profile.retreatHealthPercent
      && !immediateDefenders.has(unit.id))
    .map(unit => unit.id)
    .sort();
  const recovering = new Set(recoveryUnitIds);
  const assignmentsByPlanId: Record<string, string[]> = Object.fromEntries(
    plans.map(plan => [plan.id, []]),
  );
  const assignedSlotsByPlanId: Record<string, AIStrategicRole[]> = Object.fromEntries(
    plans.map(plan => [plan.id, []]),
  );
  const desiredSlotsByPlanId: Record<string, Partial<Record<AIStrategicRole, number>>> = {};
  const capacityBlockedPlanIds = new Set<string>();
  // #1866: a slot a unit could fill but for cargo space. That unit exists, so production owes the plan a transport
  // (the capacity demand below), not another unit of the role. Each waiting unit covers one slot only.
  const waitingSlotsByPlanId: Record<string, Partial<Record<AIStrategicRole, number>>> = {};
  const waitingUnitIds = new Set<string>();
  const rejectedByUnitId: Record<string, string[]> = {};

  const candidatesById = new Map(context.units.map(unit => [unit.id, unit]));
  for (const plan of plans) {
    let transportCapacity = 0;
    let cargoCapacityUsed = 0;
    // #1934: a unit aboard a ship this plan holds travels with it (#1875), so it can fill the plan's slots at the
    // ship's travel time. Counted as absent, a boarded settler left its expand plan short: the plan dissolved and
    // production trained a second settler. Aboard any other ship it stays out: that ship is going elsewhere.
    const planShipCarrying = (unit: AIUnitAssignmentCandidate) =>
      unit.embarked && unit.transportId !== undefined && requireIndex(assignmentsByPlanId, plan.id).includes(unit.transportId)
        ? candidatesById.get(unit.transportId)
        : undefined;
    const aboardPlanShip = (unit: AIUnitAssignmentCandidate) => planShipCarrying(unit) !== undefined;
    const heldElsewhere = (unit: AIUnitAssignmentCandidate) => unit.garrisonCityId !== undefined
      && !(plan.objective === 'defend' && plan.target.kind === 'city' && plan.target.id === unit.garrisonCityId);
    const travelTurns = (unit: AIUnitAssignmentCandidate) =>
      (planShipCarrying(unit) ?? unit).travelTurnsByPlanId[plan.id] ?? Number.POSITIVE_INFINITY;
    // #1934: cargo that waits for space takes a free ship this civ already owns. The plan's one transport slot was the
    // only way in, so the second hull its shortage ordered was never assigned and the plan ordered another every round.
    // The shipping code already pools the capacity of every ship a plan holds (#1902).
    const commissionSpareTransport = () => {
      if (transportCapacity === 0) return;
      const spare = context.units
        .filter(unit => !usedUnitIds.has(unit.id) && !recovering.has(unit.id) && !unit.embarked && !unit.activeOtherDuty
          && roleFit(unit.type, 'transport') > 0 && UNIT_DEFINITIONS[unit.type].cargoCapacity !== undefined
          && Number.isFinite(travelTurns(unit)))
        .sort((left, right) => travelTurns(left) - travelTurns(right) || left.id.localeCompare(right.id))
        .at(0);
      if (!spare) return;
      usedUnitIds.add(spare.id);
      requireIndex(assignmentsByPlanId, plan.id).push(spare.id);
      requireIndex(assignedSlotsByPlanId, plan.id).push('transport');
      transportCapacity += UNIT_DEFINITIONS[spare.type].cargoCapacity ?? 0;
    };
    const forceCapped = isForceCappedPlan(plan, primaryId);
    const previouslyAssigned = new Set(plan.assignedUnitIds);
    const marchContinuityBonus = (unitId: string) =>
      (plan.phase === 'advancing' || plan.phase === 'attacking') && previouslyAssigned.has(unitId)
        ? 15
        : 0;
    let remainingPrimarySlots = forceCapped
      ? Math.max(0, Math.floor(context.profile.maxPrimaryForce))
      : Number.POSITIVE_INFINITY;
    const criticalEntries = (Object.entries(plan.requiredRoles) as Array<[AIStrategicRole, number]>)
      .sort((left, right) =>
        ROLE_ORDER.indexOf(left[0]) - ROLE_ORDER.indexOf(right[0]))
      .map(([role, desired]) => {
        const effectiveDesired = Math.min(
          Math.max(0, Math.floor(desired)),
          remainingPrimarySlots,
        );
        remainingPrimarySlots -= effectiveDesired;
        return [role, effectiveDesired] as const;
      });
    desiredSlotsByPlanId[plan.id] = Object.fromEntries(criticalEntries);

    const assignEntries = (entries: ReadonlyArray<readonly [AIStrategicRole, number]>) => {
      for (const [role, desired] of entries) {
        for (let slot = 0; slot < desired; slot++) {
          if (
            role === 'siege'
            && !requireIndex(assignedSlotsByPlanId, plan.id).some(assigned =>
              assigned === 'frontline' || assigned === 'capture')
          ) {
            continue;
          }

          const compatibleCandidates = context.units
            .filter(unit =>
              !usedUnitIds.has(unit.id)
              && !recovering.has(unit.id)
              && (!unit.embarked || aboardPlanShip(unit))
              && !unit.activeOtherDuty
              && !heldElsewhere(unit)
              && roleFit(unit.type, role) > 0
              && Number.isFinite(travelTurns(unit)));
          const fitsAboard = (unit: AIUnitAssignmentCandidate) => {
            if (!context.requiresEmbarkationByPlanId[plan.id]) return true;
            const definition = UNIT_DEFINITIONS[unit.type];
            if (role === 'transport') return definition.cargoCapacity !== undefined;
            if ((definition.domain ?? 'land') !== 'land') return true;
            const cargoSize = definition.cargoSize ?? 1;
            return cargoCapacityUsed + cargoSize <= transportCapacity;
          };
          if (role !== 'transport' && compatibleCandidates.length > 0 && !compatibleCandidates.some(fitsAboard)) {
            commissionSpareTransport();
          }
          const capacityEligibleCandidates = compatibleCandidates.filter(fitsAboard);
          const waiting = capacityEligibleCandidates.length === 0
            ? compatibleCandidates.filter(unit => {
              const definition = UNIT_DEFINITIONS[unit.type];
              return context.requiresEmbarkationByPlanId[plan.id]
                && role !== 'transport'
                && (definition.domain ?? 'land') === 'land'
                && cargoCapacityUsed + (definition.cargoSize ?? 1) > transportCapacity;
            })
            : [];
          if (waiting.length > 0) {
            capacityBlockedPlanIds.add(plan.id);
            const waiter = waiting
              .filter(unit => !waitingUnitIds.has(unit.id))
              .sort((left, right) => left.id.localeCompare(right.id))[0];
            if (waiter) {
              waitingUnitIds.add(waiter.id);
              const slots = (waitingSlotsByPlanId[plan.id] ??= {});
              slots[role] = (slots[role] ?? 0) + 1;
            }
          }
          const candidates = capacityEligibleCandidates
            .map(unit => ({
              unit,
              score: roleFit(unit.type, role) * 40
                - travelTurns(unit) * 5
                + marchContinuityBonus(unit.id)
                + clamp(unit.health, 0, 100) * 0.2
                + veterancyTier(unit.experience) * 3
                - (unit.activeOtherDuty ? 20 : 0),
            }))
            .sort((left, right) =>
              right.score - left.score || left.unit.id.localeCompare(right.unit.id));
          const selected = candidates[0]?.unit;
          if (!selected) continue;

          usedUnitIds.add(selected.id);
          requireIndex(assignmentsByPlanId, plan.id).push(selected.id);
          requireIndex(assignedSlotsByPlanId, plan.id).push(role);
          const definition = UNIT_DEFINITIONS[selected.type];
          if (role === 'transport') {
            transportCapacity += definition.cargoCapacity ?? 0;
          } else if (
            context.requiresEmbarkationByPlanId[plan.id]
            && (definition.domain ?? 'land') === 'land'
          ) {
            cargoCapacityUsed += definition.cargoSize ?? 1;
          }
        }
      }
    };

    assignEntries(criticalEntries);

    // Support is deliberately appended after critical readiness: it may produce and
    // travel with the operation, but it must not consume the force before capture can act.
    // The primary cap is physical units, not role entries: a unit may satisfy both
    // frontline and capture capability, leaving room for a support unit.
    let remainingSupportSlots = forceCapped
      ? Math.max(0, Math.floor(context.profile.maxPrimaryForce) - requireIndex(assignmentsByPlanId, plan.id).length)
      : Number.POSITIVE_INFINITY;
    const supportEntries = (Object.entries(plan.supportRoles ?? {}) as Array<[AIStrategicRole, number]>)
      .sort((left, right) => ROLE_ORDER.indexOf(left[0]) - ROLE_ORDER.indexOf(right[0]))
      .map(([role, desired]) => {
        const effectiveDesired = Math.min(Math.max(0, Math.floor(desired)), remainingSupportSlots);
        remainingSupportSlots -= effectiveDesired;
        return [role, effectiveDesired] as const;
      });
    for (const [role, desired] of supportEntries) {
      requireIndex(desiredSlotsByPlanId, plan.id)[role] = (requireIndex(desiredSlotsByPlanId, plan.id)[role] ?? 0) + desired;
    }
    assignEntries(supportEntries);

    if (forceCapped && plan.objective === 'capture') {
      const assignedUnits = requireIndex(assignmentsByPlanId, plan.id)
        .map(id => context.units.find(unit => unit.id === id))
        .filter((unit): unit is AIUnitAssignmentCandidate => Boolean(unit));
      const satisfiedCounts = countAIStrategicRoleCapabilities(assignedUnits, plan.requiredRoles);
      const requiredRolesMet = Object.entries(plan.requiredRoles).every(
        ([role, desired]) => (satisfiedCounts[role as AIStrategicRole] ?? 0) >= Math.max(0, Math.floor(desired)),
      );
      const hasFrontlineOrCapture = requireIndex(assignedSlotsByPlanId, plan.id).some(
        assigned => assigned === 'frontline' || assigned === 'capture',
      );
      const reinforcementSlots = requiredRolesMet && hasFrontlineOrCapture
        ? Math.max(0, Math.floor(context.profile.maxPrimaryForce) - requireIndex(assignmentsByPlanId, plan.id).length)
        : 0;
      if (reinforcementSlots > 0) {
        const reinforcementRoles: readonly AIStrategicRole[] = ['frontline', 'ranged', 'siege'];
        for (let slot = 0; slot < reinforcementSlots; slot++) {
          let bestCandidate: { unit: AIUnitAssignmentCandidate; role: AIStrategicRole; score: number } | null = null;
          for (const unit of context.units) {
            if (
              usedUnitIds.has(unit.id)
              || recovering.has(unit.id)
              || (unit.embarked && !aboardPlanShip(unit))
              || unit.activeOtherDuty
              || heldElsewhere(unit)
            ) {
              continue;
            }
            const definition = UNIT_DEFINITIONS[unit.type];
            if (definition.strength <= 0 || !Number.isFinite(travelTurns(unit))) continue;
            if (
              context.requiresEmbarkationByPlanId[plan.id]
              && (definition.domain ?? 'land') === 'land'
              && cargoCapacityUsed + (definition.cargoSize ?? 1) > transportCapacity
            ) {
              continue;
            }
            for (const role of reinforcementRoles) {
              const fit = roleFit(unit.type, role);
              if (fit <= 0) continue;
              const score = fit * 40
                - travelTurns(unit) * 5
                + clamp(unit.health, 0, 100) * 0.2
                + veterancyTier(unit.experience) * 3;
              if (
                !bestCandidate
                || score > bestCandidate.score
                || (score === bestCandidate.score && unit.id.localeCompare(bestCandidate.unit.id) < 0)
              ) {
                bestCandidate = { unit, role, score };
              }
            }
          }
          if (!bestCandidate) break;
          usedUnitIds.add(bestCandidate.unit.id);
          requireIndex(assignmentsByPlanId, plan.id).push(bestCandidate.unit.id);
          requireIndex(assignedSlotsByPlanId, plan.id).push(bestCandidate.role);
          const definition = UNIT_DEFINITIONS[bestCandidate.unit.type];
          if (
            context.requiresEmbarkationByPlanId[plan.id]
            && (definition.domain ?? 'land') === 'land'
          ) {
            cargoCapacityUsed += definition.cargoSize ?? 1;
          }
        }
      }
    }
  }

  for (const unit of context.units) {
    if (usedUnitIds.has(unit.id) || recovering.has(unit.id)) continue;
    rejectedByUnitId[unit.id] = unit.embarked
      ? ['embarked']
      : unit.activeOtherDuty
        ? ['active-other-duty']
        : unit.garrisonCityId !== undefined ? ['garrison'] : ['no-open-compatible-slot'];
  }

  const demandByRole = new Map<AIStrategicRole, AIForceDemand>();
  for (const plan of plans) {
    // #1934: a consolidating plan has taken its city, whose own defence plan garrisons it. Its creation-time
    // capturer and transport are no longer needed, and ordering them trained units for a city already held.
    if (plan.phase === 'consolidating') continue;
    for (const [role, desiredRaw] of Object.entries(desiredSlotsByPlanId[plan.id] ?? {}) as Array<[AIStrategicRole, number]>) {
      const desired = Math.max(0, Math.floor(desiredRaw));
      const assigned = Math.min(desired, (countAIStrategicRoleCapabilities(
        (assignmentsByPlanId[plan.id] ?? [])
          .map(id => context.units.find(unit => unit.id === id))
          .filter((unit): unit is AIUnitAssignmentCandidate => Boolean(unit)),
        { [role]: desired },
      )[role] ?? 0) + (waitingSlotsByPlanId[plan.id]?.[role] ?? 0));
      const existing = demandByRole.get(role) ?? {
        role,
        desired: 0,
        assigned: 0,
        missing: 0,
        priority: 0,
        shortfallBySource: [],
      };
      existing.desired += desired;
      existing.assigned += assigned;
      existing.missing = existing.desired - existing.assigned;
      // #2308: urgency comes with a shortage. A last city's staffed defence made the march's missing soldier an
      // emergency, bought at any price round after round while no workshop or settler could be paid for.
      if (desired > assigned) existing.priority = Math.max(existing.priority, planPriority(plan, context));
      existing.shortfallBySource = [
        ...existing.shortfallBySource, { source: planSource(plan.id), cause: 'role', missing: desired - assigned },
      ];
      demandByRole.set(role, existing);
    }
  }
  for (const planId of capacityBlockedPlanIds) {
    const plan = plans.find(candidate => candidate.id === planId);
    if (!plan || plan.phase === 'consolidating') continue;
    const existing = demandByRole.get('transport') ?? {
      role: 'transport',
      desired: 0,
      assigned: 0,
      missing: 0,
      priority: 0,
      shortfallBySource: [],
    };
    existing.desired += 1;
    existing.missing = Math.max(0, existing.desired - existing.assigned);
    existing.priority = Math.max(existing.priority, planPriority(plan, context));
    existing.shortfallBySource = [
      ...existing.shortfallBySource, { source: planSource(plan.id), cause: 'cargo-capacity', missing: 1 },
    ];
    demandByRole.set('transport', existing);
  }

  const defensePlansByCityId = Object.fromEntries(
    Object.entries(context.portfolio.defensePlansByCityId).map(([cityId, plan]) => [
      cityId,
      clonePlan(plan, assignmentsByPlanId[plan.id] ?? []),
    ]),
  );
  const primaryPlan = context.portfolio.primaryPlan
    ? clonePlan(
        context.portfolio.primaryPlan,
        assignmentsByPlanId[context.portfolio.primaryPlan.id] ?? [],
      )
    : null;
  const secondaryPlans = (context.portfolio.secondaryPlans ?? []).map(plan =>
    clonePlan(plan, assignmentsByPlanId[plan.id] ?? []),
  );
  const { secondaryPlans: _oldSecondary, ...portfolioBase } = context.portfolio;

  return {
    portfolio: {
      ...portfolioBase,
      primaryPlan,
      ...(secondaryPlans.length > 0 ? { secondaryPlans } : {}),
      defensePlansByCityId,
      upgradeRoutesByUnitId: { ...context.portfolio.upgradeRoutesByUnitId },
    },
    assignmentsByPlanId,
    recoveryUnitIds,
    forceDemands: [...demandByRole.values()]
      .map(demand => ({
        ...demand,
        shortfallBySource: mergeShortfalls(demand.shortfallBySource),
      }))
      .sort((left, right) =>
        right.priority - left.priority || left.role.localeCompare(right.role)),
    rejectedByUnitId,
  };
}

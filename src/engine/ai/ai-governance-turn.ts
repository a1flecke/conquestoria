import {
  getProjectedCityLevyUnrestAmount,
  isCityHeldByRecentConquest,
} from '@/systems/city-levy-system';
import { getOwnedCities } from '@/domain/civs';
import { getEconomyStatusForCiv } from '@/systems/economy-system';
import { dispatchEngineCrisisChoice, dispatchEngineEmpireAction } from '@/engine/commands';
import { canToggleFederalism, FEDERALISM_TECH_ID } from '@/systems/faction-federalism';
import { computeUnrestPressure, getUnrestPressureBreakdown } from '@/systems/faction-pressure';
import { createUnrestEvaluationContext, UNREST_TRIGGER_PRESSURE } from '@/systems/faction-unrest-model';
import { getGovernanceCapacity, getGovernanceLoad, GOVERNOR_LOAD_COST } from '@/systems/governance-capacity';
import { GOVERNANCE_POLICY_DEFINITIONS } from '@/systems/governance-policy-definitions';
import {
  getGovernancePolicyEligibility,
  isGovernancePolicyActive,
} from '@/systems/governance-policy-system';
import {
  canToggleGovernor,
  GOVERNOR_UNREST_RELIEF,
  isCityGoverned,
} from '@/systems/governor-system';
import type { PreparedMajorCivPlan } from './ai-prepared-turn';
import { ownCiv, type AITurn, type GameState } from './ai-turn-agenda';

function actorForCiv(state: GameState, civId: string): { readonly kind: 'ai' | 'automation'; readonly civId: string } {
  return { kind: state.civilizations[civId]?.isHuman ? 'automation' : 'ai', civId };
}

/** Unrest pressure at which the AI wants a governor in a city. */
const AI_GOVERNOR_PRESSURE_THRESHOLD = 20;

/**
 * #1693: a city needs production to field defenders only while its defense plan is short of them. Before
 * this any defense plan set production focus, and a camp guard that never moved kept both of a civ's
 * cities on it for 90 rounds.
 */
function isDefenseShortOfUnits(prepared: PreparedMajorCivPlan, cityId: string): boolean {
  const plan = prepared.portfolio.defensePlansByCityId[cityId];
  if (!plan) return false;
  const required = Object.values(plan.requiredRoles).reduce((sum, count) => sum + (count), 0);
  return (prepared.assignments.assignmentsByPlanId[plan.id]?.length ?? 0) < required;
}

// City work focus (#1116 follow-up): unlike minor-civ economy processing
// (`assignCityFocus(..., posture === 'mobilizing' ? 'production' : ...)` in
// `minor-civ-economy-system.ts`), no AI code anywhere ever called
// `assignCityFocus` for a major civ -- every AI city sits at its founding
// default ('balanced') for the entire game, regardless of what it actually
// needs. Mirrors that proven, already-shipped pattern for the one signal a
// major civ already computes per-city and per-round: a city with an active
// defense plan (`portfolio.defensePlansByCityId`) needs production to field
// defenders, exactly like a 'mobilizing' minor civ. This intentionally does
// NOT add a science- or food-leaning focus -- neither has an equivalently
// direct, already-computed per-city justification, and a science lean in
// particular risks moving research pacing (`.claude/rules/balance-pacing-and-tech.md`
// "Pacing Regression Prevention") without the evidence that would require.
// Only reassigns when the desired focus actually differs from the current
// one, so this adds no per-round tile-scan cost to an already-settled city
// (#1069 perf contract).
export function chooseCityFocus(state: GameState, { civId, prepared }: AITurn): GameState {
  let next = state;
  for (const cityId of ownCiv(next, civId).cities) {
    const city = next.cities[cityId];
    if (!city || city.focus === 'custom') continue;
    const desiredFocus = isDefenseShortOfUnits(prepared, cityId) ? 'production' : 'balanced';
    if (city.focus === desiredFocus) continue;
    const focused = dispatchEngineEmpireAction(next, {
      actor: actorForCiv(next, civId),
      action: { kind: 'set-city-focus', cityId, focus: desiredFocus },
    });
    if (focused.ok) next = focused.state;
  }
  return next;
}

export function applyAiCityLevyPolicy(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ) return state;
  let nextState = state;
  const goldPressure = getEconomyStatusForCiv(nextState, civId).strainLevel !== 'none';
  for (const cityId of civ.cities) {
    const city = nextState.cities[cityId];
    if (!city) continue;
    const levied = city.levy === 'light';
    if (!levied && !isCityHeldByRecentConquest(city, nextState)) continue;
    const currentPressure = computeUnrestPressure(cityId, nextState);
    const projectedPressure = levied
      ? currentPressure
      : currentPressure + getProjectedCityLevyUnrestAmount(nextState, city);
    const unrestSafe = projectedPressure < UNREST_TRIGGER_PRESSURE - 4;
    const shouldLevy = !levied && goldPressure && unrestSafe;
    const shouldEnd = levied && (!unrestSafe || !goldPressure);
    if (!shouldLevy && !shouldEnd) continue;
    const result = dispatchEngineEmpireAction(nextState, {
      actor: actorForCiv(nextState, civId),
      action: { kind: 'set-city-levy', cityId, enabled: shouldLevy },
    });
    if (result.ok) nextState = result.state;
  }
  return nextState;
}

export function appeaseCities(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  for (const cityId of ownCiv(next, civId).cities) {
    const city = next.cities[cityId];
    if (!city || city.unrestLevel === 0) continue;
    const appeaseResult = dispatchEngineCrisisChoice(next, {
      actor: { kind: 'ai', civId },
      choice: { kind: 'appease-faction', cityId },
    });
    if (appeaseResult.ok) {
      next = appeaseResult.state;
    }
  }
  return next;
}

// #927 Rung 6: AI Federal Autonomy. Deterministic, no hidden information —
// reads only this civ's own cities and economy status. Never auto-disables
// (a compact/low-pressure civ simply never enables it, so no separate
// "disable when no longer needed" branch is required); never toggles when
// locked, so it cannot thrash every turn.
export function considerFederalism(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  if (civ.techState.completed.includes(FEDERALISM_TECH_ID)
    && civ.federalismEnabled !== true
    && canToggleFederalism(next, civId)) {
    const economyStatus = getEconomyStatusForCiv(next, civId);
    const federalismContext = createUnrestEvaluationContext();
    federalismContext.economyStatusByCivId?.set(civId, economyStatus);
    const pressuredOverextendedCities = civ.cities.filter(cityId => {
      const city = next.cities[cityId];
      if (!city) return false;
      return getUnrestPressureBreakdown(cityId, next, undefined, federalismContext)
        .some(row => row.label === 'Empire overextension' && row.amount > 0);
    }).length;
    if (pressuredOverextendedCities >= 2 && economyStatus.strainLevel !== 'critical') {
      const toggled = dispatchEngineEmpireAction(next, {
        actor: actorForCiv(next, civId),
        action: { kind: 'set-federalism', enabled: true },
      });
      if (toggled.ok) next = toggled.state;
    }
  }
  return next;
}

// #987: AI governance policies. Table-driven over GOVERNANCE_POLICY_DEFINITIONS —
// never a policy-id branch. A policy that relieves pressure (negative
// pressureAmount) is worth its load cost once the empire is meaningfully
// pressured; a policy that adds pressure is only adopted when the empire has
// slack (comfortably under pressure, economy not in critical strain) to
// absorb its cost. Recheck capacity after each adoption in the same turn.
export function chooseGovernancePolicies(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  const governanceOwnedCityIds = getOwnedCities(next, civId).map(city => city.id);
  if (governanceOwnedCityIds.length > 0) {
    const economyStatus = getEconomyStatusForCiv(next, civId);
    const governanceContext = createUnrestEvaluationContext();
    governanceContext.economyStatusByCivId?.set(civId, economyStatus);
    const averagePressure = governanceOwnedCityIds.reduce((sum, cityId) => sum + computeUnrestPressure(cityId, next, undefined, governanceContext), 0) / governanceOwnedCityIds.length;
    const pressured = averagePressure >= 20;
    for (const policy of GOVERNANCE_POLICY_DEFINITIONS) {
      const active = isGovernancePolicyActive(next, civId, policy.id);
      const shouldBeActive = policy.pressureAmount < 0
        ? pressured
        : !pressured && economyStatus.strainLevel !== 'critical';
      if (shouldBeActive !== active && getGovernancePolicyEligibility(next, civId, policy.id, shouldBeActive).ok) {
        const toggled = dispatchEngineEmpireAction(next, {
          actor: actorForCiv(next, civId),
          action: { kind: 'set-governance-policy', policyId: policy.id, enabled: shouldBeActive },
        });
        if (toggled.ok) next = toggled.state;
      }
    }
  }
  return next;
}

/**
 * One governor move, when there is no room for another governor: from the governed city that would stay
 * under the AI's governor threshold without its governor (its pressure plus the governor's relief) to the
 * ungoverned city in the most unrest at or over that threshold. Both ends must be past their reassignment
 * lock. The city it leaves stays under the threshold by construction, so it cannot pull the governor back.
 */
export function chooseAiGovernorMove(
  state: GameState,
  civId: string,
  pressureByCityId: ReadonlyMap<string, number>,
): { fromCityId: string; toCityId: string } | null {
  const capacity = getGovernanceCapacity(state, civId).total;
  const load = getGovernanceLoad(state, civId).total;
  // Removing then assigning a governor restores the same load. An empire
  // already over capacity cannot afford the second half of the move.
  if (load > capacity || load + GOVERNOR_LOAD_COST <= capacity) return null;
  const ownCityIds = getOwnedCities(state, civId).map(city => city.id).sort();
  const pressure = (cityId: string) => pressureByCityId.get(cityId) ?? 0;
  const from = ownCityIds
    .filter(cityId => isCityGoverned(state, cityId) && canToggleGovernor(state, civId, cityId))
    .filter(cityId => pressure(cityId) + GOVERNOR_UNREST_RELIEF < AI_GOVERNOR_PRESSURE_THRESHOLD)
    .sort((a, b) => pressure(a) - pressure(b) || a.localeCompare(b))[0];
  const to = ownCityIds
    .filter(cityId => !isCityGoverned(state, cityId) && canToggleGovernor(state, civId, cityId))
    .filter(cityId => pressure(cityId) >= AI_GOVERNOR_PRESSURE_THRESHOLD)
    .sort((a, b) => pressure(b) - pressure(a) || a.localeCompare(b))[0];
  return from && to ? { fromCityId: from, toCityId: to } : null;
}

// #928: AI governor assignment. Cities are considered in descending pressure order so scarce capacity
// goes to the worst city first; capacity/lock validation inside assignGovernor is the only gate, same as
// the governance-policy block above. With no room left, chooseAiGovernorMove may move one governor a turn
// from a city that no longer needs it (thrash-free: see that function).
export function assignGovernors(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  const governorOwnedCityIds = getOwnedCities(next, civId).map(city => city.id);
  if (governorOwnedCityIds.length > 0) {
    const governorContext = createUnrestEvaluationContext();
    const pressureByCityId = new Map(governorOwnedCityIds.map(cityId => [cityId, computeUnrestPressure(cityId, next, undefined, governorContext)]));
    const candidateCityIds = governorOwnedCityIds
      .filter(cityId => (pressureByCityId.get(cityId) ?? 0) >= AI_GOVERNOR_PRESSURE_THRESHOLD)
      .filter(cityId => !isCityGoverned(next, cityId))
      .filter(cityId => canToggleGovernor(next, civId, cityId))
      .sort((a, b) => (pressureByCityId.get(b) ?? 0) - (pressureByCityId.get(a) ?? 0) || a.localeCompare(b));
    for (const cityId of candidateCityIds) {
      const capacity = getGovernanceCapacity(next, civId).total;
      const load = getGovernanceLoad(next, civId).total;
      if (load + GOVERNOR_LOAD_COST > capacity) break;
      const assigned = dispatchEngineEmpireAction(next, {
        actor: actorForCiv(next, civId),
        action: { kind: 'assign-governor', cityId },
      });
      if (assigned.ok) next = assigned.state;
    }
    const move = chooseAiGovernorMove(next, civId, pressureByCityId);
    if (move) {
      const moved = dispatchEngineEmpireAction(next, {
        actor: actorForCiv(next, civId),
        action: { kind: 'move-governor', fromCityId: move.fromCityId, toCityId: move.toCityId },
      });
      if (moved.ok) next = moved.state;
    }
  }
  return next;
}

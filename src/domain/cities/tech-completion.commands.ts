import type { GameState } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { withMajorCiv } from '@/domain/civs';
import { TRAINABLE_UNITS } from '@/domain/production';
import { applyResearchBonus } from '@/domain/research';
import { isGeneTherapyEligibleUnitType } from '@/domain/roster';
import { EventBus } from '@/kernel/event-bus';

// Charges every combat unit (strength > 0) owned by civId on gene-therapy research completion.
// Strength-0 civilians (settler, worker, caravan, expedition, cyber_unit, transports) are left
// undefined — UNIT_DESCRIPTIONS.cyber_unit explicitly says Gene Therapy does not apply.
export function chargeUnitsOnGeneTherapyResearch(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;

  let units: WorkingState['units'] | null = null;
  for (const unitId of civ.units) {
    const unit = state.units[unitId];
    if (!unit || unit.owner !== civId || !Number.isFinite(unit.health) || unit.health <= 0) continue;
    if (!isGeneTherapyEligibleUnitType(unit.type)) continue;
    units ??= { ...state.units };
    units[unitId] = { ...unit, geneTherapyReady: true };
  }

  return units ? { ...state, units } : state;
}

/**
 * Applies shared consequences after a caller emits `tech:completed`. The state consequences always apply; the
 * events need a bus (a caller without one, such as a lookahead, stays silent).
 */
export function applyResearchCompletionConsequences(
  state: GameState,
  civId: string,
  techId: string,
  bus?: EventBus,
): GameState {
  if (state.civilizations[civId]?.isEliminated) return state;
  let nextState = techId === 'gene-therapy'
    ? chargeUnitsOnGeneTherapyResearch(state, civId)
    : state;
  const obsoletedTypes = TRAINABLE_UNITS
    .filter(unit => unit.obsoletedByTech === techId)
    .map(unit => unit.type);
  if (obsoletedTypes.length === 0) return nextState;

  for (const [unitId, unit] of Object.entries(nextState.units)) {
    if (unit.owner === civId && obsoletedTypes.includes(unit.type)) {
      bus?.emit('unit:obsolete', { civId, unitId, unitType: unit.type });
    }
  }

  const civEspionage = nextState.espionage?.[civId];
  if (!civEspionage) return nextState;
  const expired = new Set<string>();
  for (const [spyId, spy] of Object.entries(civEspionage.spies)) {
    if (!obsoletedTypes.includes(spy.unitType)) continue;
    if (spy.status !== 'embedded' && spy.status !== 'stationed' && spy.status !== 'on_mission') continue;
    expired.add(spyId);
    bus?.emit('espionage:spy-expired', { civId, spyId, spyName: spy.name, unitType: spy.unitType });
  }
  if (expired.size === 0) return nextState;
  const spies = Object.fromEntries(Object.entries(civEspionage.spies).filter(([spyId]) => !expired.has(spyId)));
  return {
    ...nextState,
    espionage: { ...nextState.espionage, [civId]: { ...civEspionage, spies } },
  };
}

/**
 * A completed technology, announced and settled the way the research step settles one: `tech:completed` (when a
 * bus is given) and then the shared consequences. Every path that can finish a tech outside the research step
 * (a city-state ally's science, a quest or beast reward, a village, a natural-wonder discovery) uses this or
 * `applyResearchGain`, so the player is told and obsolete spies and gene therapy are settled on every path.
 */
function settleCompletedTech(
  state: GameState,
  civId: string,
  techId: string,
  bus?: EventBus,
  carry?: { carriedProgress: number; carriedIntoTechId: string | null },
): GameState {
  bus?.emit('tech:completed', {
    civId,
    techId,
    carriedProgress: carry?.carriedProgress ?? 0,
    carriedIntoTechId: carry && carry.carriedProgress > 0 ? carry.carriedIntoTechId : null,
  });
  return applyResearchCompletionConsequences(state, civId, techId, bus);
}

/** A one-off science grant to a civ's current research; a tech it finishes is settled by `settleCompletedTech`. */
export function applyResearchGain(state: GameState, civId: string, amount: number, bus?: EventBus): GameState {
  if (!Number.isFinite(amount) || amount <= 0) return state;
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return state;
  const result = applyResearchBonus(civ.techState, amount);
  const next: GameState = withMajorCiv(state, civId, current => ({ ...current, techState: result.state }));
  if (!result.completedTech) return next;
  return settleCompletedTech(next, civId, result.completedTech, bus, {
    carriedProgress: result.carriedProgress,
    carriedIntoTechId: result.state.currentResearch,
  });
}

/** Settles every tech a civ completed between two states (for in-place legacy paths that cannot return one). */
export function settleTechsCompletedSince(before: readonly string[], state: GameState, civId: string, bus?: EventBus): GameState {
  const known = new Set(before);
  let next = state;
  for (const techId of state.civilizations[civId]?.techState.completed ?? []) {
    if (!known.has(techId)) next = settleCompletedTech(next, civId, techId, bus);
  }
  return next;
}

import type { GameState } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { withMajorCiv } from '@/domain/civs';
import { TRAINABLE_UNITS } from '@/domain/production';
import { applyResearchBonus } from '@/domain/research';
import { isGeneTherapyEligibleUnitType } from '@/domain/roster';
import type { CommandOutcome, PendingEvent } from '@/kernel/event-bus';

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
 * Applies shared consequences after a caller announces `tech:completed`. Returns their events for the caller to
 * publish (#2358); a lookahead takes only the state.
 */
export function applyResearchCompletionConsequences(
  state: GameState,
  civId: string,
  techId: string,
): CommandOutcome<GameState> {
  const events: PendingEvent[] = [];
  if (state.civilizations[civId]?.isEliminated) return { state, events };
  const nextState = techId === 'gene-therapy'
    ? chargeUnitsOnGeneTherapyResearch(state, civId)
    : state;
  const obsoletedTypes = TRAINABLE_UNITS
    .filter(unit => unit.obsoletedByTech === techId)
    .map(unit => unit.type);
  if (obsoletedTypes.length === 0) return { state: nextState, events };

  for (const [unitId, unit] of Object.entries(nextState.units)) {
    if (unit.owner === civId && obsoletedTypes.includes(unit.type)) {
      events.push({ type: 'unit:obsolete', data: { civId, unitId, unitType: unit.type } });
    }
  }

  const civEspionage = nextState.espionage?.[civId];
  if (!civEspionage) return { state: nextState, events };
  const expired = new Set<string>();
  for (const [spyId, spy] of Object.entries(civEspionage.spies)) {
    if (!obsoletedTypes.includes(spy.unitType)) continue;
    if (spy.status !== 'embedded' && spy.status !== 'stationed' && spy.status !== 'on_mission') continue;
    expired.add(spyId);
    events.push({ type: 'espionage:spy-expired', data: { civId, spyId, spyName: spy.name, unitType: spy.unitType } });
  }
  if (expired.size === 0) return { state: nextState, events };
  const spies = Object.fromEntries(Object.entries(civEspionage.spies).filter(([spyId]) => !expired.has(spyId)));
  return {
    state: {
      ...nextState,
      espionage: { ...nextState.espionage, [civId]: { ...civEspionage, spies } },
    },
    events,
  };
}

/**
 * A completed technology, settled the way the research step settles one: `tech:completed` first, and then the
 * shared consequences. Every path that can finish a tech outside the research step
 * (a city-state ally's science, a quest or beast reward, a village, a natural-wonder discovery) uses this or
 * `applyResearchGain`, so the player is told and obsolete spies and gene therapy are settled on every path.
 */
function settleCompletedTech(
  state: GameState,
  civId: string,
  techId: string,
  carry?: { carriedProgress: number; carriedIntoTechId: string | null },
): CommandOutcome<GameState> {
  const settled = applyResearchCompletionConsequences(state, civId, techId);
  return {
    state: settled.state,
    events: [
      {
        type: 'tech:completed',
        data: {
          civId,
          techId,
          carriedProgress: carry?.carriedProgress ?? 0,
          carriedIntoTechId: carry && carry.carriedProgress > 0 ? carry.carriedIntoTechId : null,
        },
      },
      ...settled.events,
    ],
  };
}

/** A one-off science grant to a civ's current research; a tech it finishes is settled by `settleCompletedTech`. */
export function applyResearchGain(state: GameState, civId: string, amount: number): CommandOutcome<GameState> {
  if (!Number.isFinite(amount) || amount <= 0) return { state, events: [] };
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { state, events: [] };
  const result = applyResearchBonus(civ.techState, amount);
  const next: GameState = withMajorCiv(state, civId, current => ({ ...current, techState: result.state }));
  if (!result.completedTech) return { state: next, events: [] };
  return settleCompletedTech(next, civId, result.completedTech, {
    carriedProgress: result.carriedProgress,
    carriedIntoTechId: result.state.currentResearch,
  });
}

/** Settles every tech a civ completed between two states (for in-place legacy paths that cannot return one). */
export function settleTechsCompletedSince(before: readonly string[], state: GameState, civId: string): CommandOutcome<GameState> {
  const known = new Set(before);
  const events: PendingEvent[] = [];
  let next = state;
  for (const techId of state.civilizations[civId]?.techState.completed ?? []) {
    if (known.has(techId)) continue;
    const settled = settleCompletedTech(next, civId, techId);
    next = settled.state;
    events.push(...settled.events);
  }
  return { state: next, events };
}

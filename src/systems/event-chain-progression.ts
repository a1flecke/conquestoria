// #990: chain-kind-specific per-turn behavior — the delayed-consequence effect
// for each shipped chain kind, plus the pending-choice-expiry auto-default
// path (a chain must never wait forever on a human who hasn't decided).
// Mirrors crisis-progression.ts's role: this is the "what a chain is" policy
// dispatched to generically by event-chain-lifecycle.ts, the same seam
// #1012 documented for crises.
import { entryOf } from '@/kernel/record-entry';
import type { ActiveEventChain, GameState } from '@/core/types';
import type { PendingEvent } from '@/kernel/event-bus';
import { majorCivWarOpponentIds } from '@/kernel/owner-kind';
import { resolveCivilizationEra } from '@/domain/research';
import {
  FINANCIAL_PANIC_DO_NOTHING_MIN_UNREST_LEVEL,
  FINANCIAL_PANIC_OPTIONS,
  FINANCIAL_PANIC_REFORM_WAR_MIN_UNREST_LEVEL,
  getEventChainStageDefinition,
  getFinancialPanicBailoutCost,
  getFinancialPanicGoldThreshold,
} from './event-chain-definitions';
import { applyEventChainChoice } from './event-chain-choices';
import { withCity, withMajorCiv } from '@/domain/civs';

/** Applies the stage's own `defaultOptionId` when a human decision-maker
 * hasn't chosen within the pending-choice window. Returns the chain unchanged
 * if no default is configured (a defensive no-op, never expected to trigger
 * for a well-formed definition) or if the window hasn't elapsed yet. */
function applyPendingChoiceExpiryIfDue(
  state: GameState,
  chain: ActiveEventChain,
): { chain: ActiveEventChain; events: readonly PendingEvent[] } {
  if (!chain.pendingChoice) return { chain, events: [] };
  if (
    chain.pendingChoiceExpiresTurn === undefined
    || !Number.isFinite(state.turn)
    || !Number.isFinite(chain.pendingChoiceExpiresTurn)
    || state.turn < chain.pendingChoiceExpiresTurn
  ) {
    return { chain, events: [] };
  }
  const stageDef = getEventChainStageDefinition(chain.kind, chain.stageId);
  const defaultOptionId = stageDef?.defaultOptionId;
  if (!defaultOptionId) return { chain, events: [] };
  return applyEventChainChoice(state, chain, defaultOptionId, chain.targetCivId, true);
}

function resolveFinancialPanicConsequence(
  state: GameState,
  chain: ActiveEventChain,
): { record: ActiveEventChain | null; state: GameState; events: readonly PendingEvent[] } {
  const civ = state.civilizations[chain.targetCivId];
  if (!civ || civ.isEliminated) {
    return {
      record: null,
      state,
      events: [{
        type: 'eventchain:resolved',
        data: {
          chainId: chain.id, kind: chain.kind, civId: chain.targetCivId, outcome: 'invalid', priorChoices: chain.priorChoices,
        },
      }],
    };
  }

  const onsetChoice = chain.priorChoices.find(c => c.stageId === 'onset');
  const optionId = onsetChoice?.optionId ?? FINANCIAL_PANIC_OPTIONS.doNothing;
  const era = resolveCivilizationEra(civ.techState.completed);

  let nextState = state;
  let minUnrestLevel: 0 | 1 | 2 = 0;

  const safeGold = Number.isFinite(civ.gold) ? civ.gold : 0;
  if (optionId === FINANCIAL_PANIC_OPTIONS.bailout) {
    // Billed now, not at choice time — the commitment was made 4 turns ago;
    // never blocks on insufficient gold (a real loan, not a cash purchase),
    // and always guarantees a clean resolution below.
    const cost = Math.max(0, Math.min(safeGold, getFinancialPanicBailoutCost(era)));
    nextState = withMajorCiv(nextState, chain.targetCivId, current => ({ ...current, gold: safeGold - cost }));
  } else if (optionId === FINANCIAL_PANIC_OPTIONS.reform) {
    // Reform holds only through calm — an ongoing major war undermines it.
    const atWar = majorCivWarOpponentIds(civ.diplomacy.atWarWith).some(opponentId => {
      const opponent = state.civilizations[opponentId];
      return Boolean(opponent && !opponent.isEliminated);
    });
    minUnrestLevel = atWar ? FINANCIAL_PANIC_REFORM_WAR_MIN_UNREST_LEVEL : 0;
  } else {
    // Do nothing: free and harmless if the treasury already recovered on its
    // own by evaluation time; costly if it never did.
    const recovered = safeGold >= getFinancialPanicGoldThreshold(era);
    minUnrestLevel = recovered ? 0 : FINANCIAL_PANIC_DO_NOTHING_MIN_UNREST_LEVEL;
  }

  if (minUnrestLevel > 0) {
    const cityId = chain.cityIds[0];
    const city = cityId ? nextState.cities[cityId] : undefined;
    if (city && city.owner === chain.targetCivId && city.unrestLevel < minUnrestLevel) {
      // Reset unrestTurns alongside the level bump, matching every unrest-level
      // transition elsewhere in faction-system.ts — a level change always starts
      // a fresh turns-at-level count.
      nextState = withCity(nextState, { ...city, unrestLevel: minUnrestLevel, unrestTurns: 0 });
    }
  }

  return {
    record: null,
    state: nextState,
    events: [{
      type: 'eventchain:resolved',
      data: {
        chainId: chain.id, kind: chain.kind, civId: chain.targetCivId, outcome: 'resolved', priorChoices: chain.priorChoices,
      },
    }],
  };
}

function tickFinancialPanic(
  state: GameState,
  chain: ActiveEventChain,
): { record: ActiveEventChain | null; state: GameState; events: readonly PendingEvent[] } {
  const safeTurnsInStage = Number.isFinite(chain.turnsInStage) ? Math.max(0, chain.turnsInStage) : 0;
  const expired = applyPendingChoiceExpiryIfDue(state, { ...chain, turnsInStage: safeTurnsInStage + 1 });
  const working = expired.chain;
  if (working.pendingChoice) return { record: working, state, events: expired.events }; // still awaiting a decision

  if (
    working.stageId === 'consequence'
    && Number.isFinite(state.turn)
    && (!Number.isFinite(working.nextEvaluationTurn) || state.turn >= working.nextEvaluationTurn)
  ) {
    const resolved = resolveFinancialPanicConsequence(state, working);
    return {
      record: resolved.record,
      state: resolved.state,
      events: [...expired.events, ...resolved.events],
    };
  }
  return { record: working, state, events: expired.events };
}

const EVENT_CHAIN_TICKS: Record<ActiveEventChain['kind'], typeof tickFinancialPanic> = {
  'financial-panic': tickFinancialPanic,
};

/** Chain-kind dispatch — the exact seam #1012 asked #990 to reuse rather than
 * duplicate: the reusable engine loop (staged-lifecycle-engine.ts, called via
 * event-chain-lifecycle.ts) is generic; this is the ONE place that switches on
 * chain kind, mirroring crisis-progression.ts's `tickCrisisByArchetype`. */
export function tickEventChainByKind(
  state: GameState,
  chain: ActiveEventChain,
): { record: ActiveEventChain | null; state: GameState; events: readonly PendingEvent[] } {
  // A damaged save may name a chain kind the game no longer has.
  const tick = entryOf(EVENT_CHAIN_TICKS, chain.kind);
  return tick ? tick(state, chain) : { record: chain, state, events: [] };
}

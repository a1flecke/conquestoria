/**
 * #1998: Deterministic replay engine for exported diagnostics bundles.
 *
 * Replays a `DiagnosticsReplayWindow` (`baseState` + ordered `RecordedIntent[]`) through
 * canonical gameplay executors so a bug report reproduces the exact failure state.
 */
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import {
  dispatchEngineCityProduction,
  dispatchEngineMove,
  dispatchEngineSelectTech,
} from '@/engine/commands';
import type { DiagnosticsReplayWindow, RecordedIntent } from '@/application/intent-journal';

type ReplayGameState = Parameters<typeof processTurn>[0];

interface ReplayStepOutcome {
  readonly seq: number;
  readonly kind: RecordedIntent['kind'];
  readonly applied: boolean;
  readonly reason?: string;
}

export interface DiagnosticsReplayResult {
  readonly finalState: ReplayGameState;
  readonly appliedCount: number;
  readonly steps: readonly ReplayStepOutcome[];
}

export function applyRecordedIntent(
  state: ReplayGameState,
  intent: RecordedIntent,
  bus: EventBus,
): { readonly state: ReplayGameState; readonly applied: boolean; readonly reason?: string } {
  switch (intent.kind) {
    case 'unit-move': {
      const result = dispatchEngineMove(state, {
        actor: { kind: 'human', civId: intent.actingCivId },
        unitId: intent.unitId,
        to: intent.to,
        bus,
        ...(intent.foreignCityEntryId ? { foreignCityEntryId: intent.foreignCityEntryId } : {}),
      });
      if (!result.ok) {
        return { state, applied: false, reason: result.reason };
      }
      return { state: result.state, applied: true };
    }
    case 'enqueue-production': {
      const cityOwner = state.cities[intent.cityId]?.owner;
      const actorCivId = cityOwner ?? state.currentPlayer;
      const actorKind = state.civilizations[actorCivId]?.isHuman ? 'human' : 'ai';
      const result = dispatchEngineCityProduction(state, {
        actor: { kind: actorKind, civId: actorCivId },
        cityId: intent.cityId,
        edit: { kind: 'enqueue', itemId: intent.itemId },
        bus,
      });
      if (!result.ok) {
        return { state, applied: false, reason: result.reason };
      }
      return { state: result.state, applied: true };
    }
    case 'set-research': {
      const civ = state.civilizations[intent.civId];
      if (!civ) {
        return { state, applied: false, reason: `unknown-civ:${intent.civId}` };
      }
      const actorKind = civ.isHuman ? 'human' : 'ai';
      const result = dispatchEngineSelectTech(state, {
        actor: { kind: actorKind, civId: intent.civId },
        edit: { kind: 'enqueue', techId: intent.techId },
        bus,
      });
      if (!result.ok) {
        return { state, applied: false, reason: result.reason };
      }
      return { state: result.state, applied: true };
    }
    case 'end-turn': {
      const nextState = processTurn(state, bus);
      return { state: nextState, applied: true };
    }
  }
}

export function replayIntentWindow(window: DiagnosticsReplayWindow<ReplayGameState>): DiagnosticsReplayResult {
  const bus = new EventBus();
  let current: ReplayGameState = structuredClone(window.baseState);
  const steps: ReplayStepOutcome[] = [];
  let appliedCount = 0;

  for (const intent of window.intents) {
    const outcome = applyRecordedIntent(current, intent, bus);
    current = outcome.state;
    if (outcome.applied) appliedCount++;
    steps.push({
      seq: intent.seq,
      kind: intent.kind,
      applied: outcome.applied,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
  }

  return {
    finalState: current,
    appliedCount,
    steps,
  };
}

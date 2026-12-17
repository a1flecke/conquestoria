import { requireIndex } from '@/systems/record-entry';
/** Completed-round run and AI-move capture and replay. */
import type { GameState } from '@/core/types';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import { runCompletedRound, type CompletedRoundResult } from '@/core/completed-round-orchestrator';
import { processImprovementTurns } from '@/systems/improvement-turn-system';
import { processNonHumanMajorRound } from '@/ai/ai-round-scheduler';
import { processTurn } from '@/core/turn-manager';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { applySupplyWarningTransitions } from '@/systems/supply-warning-system';
import type { TurnFlowController, TurnFlowControllerDeps, AIMoveRecord } from './turn-flow-shared';

export interface TurnRoundReplay {
  captureAIMoves: TurnFlowController['captureAIMoves'];
  replayAIMoves: TurnFlowController['replayAIMoves'];
  runCurrentCompletedRound: TurnFlowController['runCurrentCompletedRound'];
}

export function runCampaignRound(state: GameState, bus: TurnFlowControllerDeps['bus']): CompletedRoundResult {
  // `runCompletedRound` hands each phase a state it copied itself, so no step needs a copy of its own (#1934).
  return runCompletedRound(state, bus, {
    improvements: (current, eventBus) => processImprovementTurns(current, eventBus, { ownsInput: true }),
    majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus, { ownsInput: true }).state,
    world: (current, eventBus) => processTurn(current, eventBus, { ownsInput: true }),
    postprocess: (beforeRound, current, eventBus) => {
      const afterStrategic = applyStrategicWarningTransitions(beforeRound, current, eventBus);
      const afterCompacts = reconcileMinorCivLeagues(afterStrategic);
      applySupplyWarningTransitions(beforeRound, afterCompacts, eventBus);
      emitMinorCivLeagueNotices(beforeRound, afterCompacts, eventBus);
      return afterCompacts;
    },
  });
}

export function createTurnRoundReplay(deps: TurnFlowControllerDeps): TurnRoundReplay {
  const { session, renderLoop, bus, roundPresentationGate } = deps;

  function captureAIMoves(fn: () => void): AIMoveRecord[] {
    const moves: AIMoveRecord[] = [];
    const unsub = bus.on('unit:move', ({ presentationByViewer }) => {
      for (const [viewerId, presentation] of Object.entries(presentationByViewer)) {
        moves.push({
          unit: structuredClone(presentation.unit),
          viewerId,
          visibleSegments: structuredClone(presentation.visibleSegments),
        });
      }
    });
    fn();
    unsub();
    return moves;
  }

  async function replayAIMoves(moves: AIMoveRecord[]): Promise<void> {
    if (roundPresentationGate.isSuppressed()) return;
    const visibleMoves = moves
      .filter(move => move.viewerId === session.getState().currentPlayer)
      .slice(0, 6);
    for (const { unit, visibleSegments } of visibleMoves) {
      for (const path of visibleSegments.filter(segment => segment.length >= 2)) {
        if (roundPresentationGate.isSuppressed() || session.getState().currentPlayer !== visibleMoves[0]?.viewerId) return;
        await new Promise<void>(resolve => renderLoop.animateUnitMove(
          { ...unit, position: requireIndex(path, 0) },
          path,
          resolve,
        ));
      }
    }
  }

  return { captureAIMoves, replayAIMoves, runCurrentCompletedRound: state => runCampaignRound(state, bus) };
}

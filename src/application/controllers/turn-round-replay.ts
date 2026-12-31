import { published } from '@/kernel/event-bus';
import { publish } from '@/kernel/event-bus';
import { requireIndex } from '@/kernel/record-entry';
/** Completed-round run and AI-move capture and replay. */
import type { GameState } from '@/core/types';
import { emitMinorCivLeagueNotices } from '@/systems/minor-civ-league-presentation';
import { reconcileMinorCivLeagues } from '@/systems/minor-civ-league-system';
import type { CompletedRoundPhases, CompletedRoundResult } from '@/engine/turn/completed-round-orchestrator';
import { GameEventBuffer } from '@/engine/turn/game-event-buffer';
import {
  createRoundAdvanceCommand,
  dispatchCommand,
  registerCampaignRoundPhases,
} from '@/engine/commands';
import { processImprovementTurns } from '@/domain/units';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processTurn } from '@/engine/turn/turn-manager';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { supplyWarningNotices } from '@/systems/supply-warning-system';
import type { TurnFlowController, TurnFlowControllerDeps, AIMoveRecord } from './turn-flow-shared';

export interface TurnRoundReplay {
  captureAIMoves: TurnFlowController['captureAIMoves'];
  replayAIMoves: TurnFlowController['replayAIMoves'];
  invalidateReplay: () => void;
  runCurrentCompletedRound: TurnFlowController['runCurrentCompletedRound'];
}

const CAMPAIGN_ROUND_PHASES: CompletedRoundPhases = {
  improvements: (current, eventBus) => published(eventBus, processImprovementTurns(current)),
  majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus).state,
  world: (current, eventBus) => processTurn(current, eventBus),
  postprocess: (beforeRound, current, eventBus) => {
    const afterStrategic = published(eventBus, applyStrategicWarningTransitions(beforeRound, current));
    const afterCompacts = reconcileMinorCivLeagues(afterStrategic);
    publish(eventBus, supplyWarningNotices(beforeRound, afterCompacts));
    emitMinorCivLeagueNotices(beforeRound, afterCompacts, eventBus);
    return afterCompacts;
  },
};

registerCampaignRoundPhases(CAMPAIGN_ROUND_PHASES);

export function runCampaignRound(state: GameState, _bus: TurnFlowControllerDeps['bus']): CompletedRoundResult {
  const actorCiv = state.civilizations[state.currentPlayer];
  const actor = actorCiv?.isHuman && !actorCiv.isEliminated
    ? { kind: 'human' as const, civId: state.currentPlayer }
    : { kind: 'world' as const };
  const dispatched = dispatchCommand(
    state,
    createRoundAdvanceCommand({
      actor,
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
    }),
  );
  if (!dispatched.ok) {
    return {
      ok: false,
      state,
      error: new Error(dispatched.detail ?? dispatched.reason),
    };
  }
  const events = new GameEventBuffer();
  events.enqueue(dispatched.events);
  return { ok: true, state: dispatched.state, events };
}

export function createTurnRoundReplay(deps: TurnFlowControllerDeps): TurnRoundReplay {
  const { session, renderLoop, bus, roundPresentationGate } = deps;

  function captureAIMoves(fn: () => void): AIMoveRecord[] {
    const moves: AIMoveRecord[] = [];
    const unsub = bus.on('unit:move', ({ unitId, from, to, presentationByViewer }) => {
      for (const [viewerId, presentation] of Object.entries(presentationByViewer)) {
        const segmentSignature = presentation.visibleSegments
          .map(segment => segment.map(coord => `${coord.q},${coord.r}`).join('|'))
          .join(';');
        const eventKey = `${unitId}:${from.q},${from.r}->${to.q},${to.r}:${segmentSignature}`;
        moves.push({
          unit: structuredClone(presentation.unit),
          viewerId,
          visibleSegments: structuredClone(presentation.visibleSegments),
          originVisible: presentation.originVisible,
          endpointVisible: presentation.endpointVisible,
          eventKey,
        });
      }
    });
    try {
      fn();
    } catch (error) {
      moves.length = 0;
      throw error;
    } finally {
      unsub();
    }
    return moves;
  }

  let replayGeneration = 0;
  let lastReplayScopeKey = '';
  const replayedMoveKeys = new Set<string>();

  async function replayAIMoves(moves: AIMoveRecord[]): Promise<void> {
    const generation = ++replayGeneration;
    if (roundPresentationGate.isSuppressed()) return;
    const initialState = session.getState();
    const replayViewerId = initialState.currentPlayer;
    const viewerCiv = initialState.civilizations[replayViewerId];
    if (!viewerCiv || !viewerCiv.isHuman || viewerCiv.isEliminated) return;
    const replayGameId = initialState.gameId;
    const replayPlaythroughId = initialState.playthroughId;
    const replayTurn = initialState.turn;
    const scopeKey = `${replayGameId}:${replayPlaythroughId ?? ''}:${replayTurn}:${replayViewerId}`;
    if (scopeKey !== lastReplayScopeKey) {
      replayedMoveKeys.clear();
      lastReplayScopeKey = scopeKey;
    }

    const visibleMoves: AIMoveRecord[] = [];
    for (const move of moves) {
      if (move.viewerId !== replayViewerId) continue;
      if (!move.visibleSegments.some(segment => segment.length >= 2)) continue;
      const moveKey = move.eventKey
        ?? `${move.unit.id}:${move.visibleSegments.map(seg => seg.map(c => `${c.q},${c.r}`).join('|')).join(';')}`;
      if (replayedMoveKeys.has(moveKey)) continue;
      replayedMoveKeys.add(moveKey);
      visibleMoves.push(move);
      if (visibleMoves.length >= 6) break;
    }

    for (const { unit, visibleSegments } of visibleMoves) {
      for (const path of visibleSegments.filter(segment => segment.length >= 2)) {
        const latest = session.getState();
        if (
          generation !== replayGeneration
          || roundPresentationGate.isSuppressed()
          || latest.currentPlayer !== replayViewerId
          || latest.gameId !== replayGameId
          || latest.playthroughId !== replayPlaythroughId
          || latest.turn !== replayTurn
        ) {
          return;
        }
        await new Promise<void>(resolve => renderLoop.animateUnitMove(
          { ...unit, position: requireIndex(path, 0) },
          path,
          resolve,
        ));
      }
    }
  }

  function invalidateReplay(): void {
    replayGeneration++;
    replayedMoveKeys.clear();
    lastReplayScopeKey = '';
  }

  return { captureAIMoves, replayAIMoves, invalidateReplay, runCurrentCompletedRound: state => runCampaignRound(state, bus) };
}

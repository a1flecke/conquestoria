/** Turn advancement: `endTurn`, the hot-seat handoff, and entering a viewer's turn. The other slices are in `turn-*.ts`. */
import type { GameState } from '@/core/types';
import { reportHandledFailure } from '@/application/diagnostics-journal';
import {
  getNextActiveHumanPlayerId,
  isActiveHumanRoundComplete,
} from '@/engine/turn/turn-cycling';
import { resolveHotSeatPostSimulation } from '@/engine/turn/hotseat-outcome';
import { beginNetworkPlansForVictimTurn } from '@/domain/networks';
import { applyPendingChallengeForCiv, getCivilizationLiveness } from '@/domain/civs';
import { createCompletedRoundHandoffTransaction } from '@/engine/turn/completed-round-handoff';
import { acknowledgeTurnHandoffSummary } from '@/engine/turn/hotseat-events';
import { buildCurtainView, type CurtainView } from '@/engine/views';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { dispatchPlayerEmpireActionCommand } from './command-empire-action-dispatch';
import { createTurnRequiredChoices } from './turn-required-choices';
import { createTurnCityCapture } from './turn-city-capture';
import { createTurnPresentation } from './turn-presentation';
import { createTurnRoundReplay } from './turn-round-replay';
import type { TurnFlowController, TurnFlowControllerDeps } from './turn-flow-shared';

export type { TurnFlowController, TurnFlowControllerDeps, TurnFlowRenderer, TurnFlowAudio } from './turn-flow-shared';

export function createTurnFlowController(deps: TurnFlowControllerDeps): TurnFlowController {
  const { session, unpublished, selection, renderLoop, bus, uiLayer, audio, router, roundPresentationGate, ceremonies, notifier, userSettingsStore } = deps;

  const requiredChoices = createTurnRequiredChoices(deps);
  const cityCapture = createTurnCityCapture(deps);
  const presentation = createTurnPresentation(deps);
  const roundReplay = createTurnRoundReplay(deps);
  const slices = { ...requiredChoices, ...cityCapture, ...presentation, ...roundReplay };
  const {
    showRequiredChoicesIfNeeded, showReligionBoonIfNeeded, handleVictoryIfNeeded, centerOnCurrentPlayer,
    emitCurrentPlayerAudioSnapshot, runCurrentCompletedRound, captureAIMoves, replayAIMoves,
  } = slices;

  /** Opens due Exploit warnings only after the human viewer's identity has been confirmed. */
  function beginNetworkPlansForCurrentViewer(): void {
    const viewerId = session.getState().currentPlayer;
    if (!session.getState().civilizations[viewerId]?.isHuman) return;
    const result = beginNetworkPlansForVictimTurn(session.getState(), viewerId);
    unpublished.adopt(result.state, 'presentation-deferred');
    for (const warning of result.warnings) {
      const plan = Object.values(session.getState().autonomyByCiv ?? {})
        .map(autonomy => autonomy.plans[warning.planId])
        .find(Boolean);
      if (plan?.target.kind !== 'city') continue;
      bus.emit('network:exploit-warning', {
        planId: warning.planId,
        victimCivId: viewerId,
        cityId: plan.target.cityId,
      });
    }
  }

  /** From a handoff starting until a seat is revealed, the game concludes, or another campaign replaces it. */
  let veiledHandoff: { readonly playthroughId: string | undefined } | null = null;
  let handoffGeneration = 0;
  let activeCurtainView: CurtainView | null = null;
  let activeHandoffOverlay: ReturnType<TurnFlowControllerDeps['panelViews']['turnFlow']['handoff']> | null = null;

  function isHandoffVeiledForCurrentCampaign(): boolean {
    if (!veiledHandoff) return false;
    if (veiledHandoff.playthroughId !== session.getState().playthroughId) {
      veiledHandoff = null;
      return false;
    }
    return true;
  }

  function isLivingHumanSeat(state: GameState, civId: string | null): civId is string {
    if (!civId || state.gameOver) return false;
    const civ = state.civilizations[civId];
    return Boolean(civ?.isHuman && getCivilizationLiveness(state, civId).living);
  }

  function enterCurtainForHandoff(state: GameState, incomingSeatId: string | null): CurtainView {
    const curtain = buildCurtainView(state, incomingSeatId);
    activeCurtainView = curtain;
    roundReplay.invalidateReplay();
    selection.clear();
    selection.setPirateSelection(null, null);
    deps.deselectUnit();
    deps.panelViews.worldThreat.closePirateWaters(uiLayer);
    closePanelsForHandoff();
    deps.closeOutlinerForHandoff?.();
    ceremonies.clearForHandoff();
    notifier.clearForHandoff?.();
    deps.clearHudForHandoff?.(curtain);
    deps.panelViews.city.closeStrategicLaunch(uiLayer);
    renderLoop.clearHighlights?.();
    renderLoop.setJourneyPath?.(null);
    renderLoop.setKeyboardCursor?.(null);
    renderLoop.setSelectedUnitId?.(null);
    renderLoop.setSelectedPirateFactionId(null);
    renderLoop.setStrategicLaunchPreview(null);
    renderLoop.enterCurtain?.(curtain);
    audio.stopPirateAmbience('player-changed');
    audio.stopNaturalWonderAmbient?.('player-changed');
    audio.setMasterVolume(0);
    return curtain;
  }

  function cancelActiveHandoff(): void {
    handoffGeneration++;
    veiledHandoff = null;
    activeCurtainView = null;
    const overlay = activeHandoffOverlay;
    activeHandoffOverlay = null;
    overlay?.remove();
    roundReplay.invalidateReplay();
  }

  function getActiveCurtainView(): CurtainView | null {
    return activeCurtainView;
  }

  function enterViewerTurn(nextSlotId: string): void {
    handoffGeneration++;
    veiledHandoff = null;
    activeCurtainView = null;
    activeHandoffOverlay = null;
    centerOnCurrentPlayer();
    session.commit(session.getState());
    deps.scanBeastSightings();
    deps.scanSubmarineSightings();
    deps.maybeShowPendingHoardChoice();
    deps.maybeShowPendingGeneralChoice();
    roundPresentationGate.resume();
    audio.setMasterVolume(userSettingsStore.getMasterVolume());
    deps.setBlockingOverlay(null);
    emitCurrentPlayerAudioSnapshot(nextSlotId);
    if (handleVictoryIfNeeded()) return;
    showRequiredChoicesIfNeeded();
  }

  /**
   * Closes everything the outgoing seat can see: both panel-registry groups, then the decision modals and
   * overlays that live outside the registry. Pending decision records survive; only their DOM goes.
   */
  function closePanelsForHandoff(): void {
    router.closeGroup('main');
    router.closeGroup('transient');
    deps.closeVictoryProgressPanel();
    uiLayer.querySelector('#diplomacy-panel')?.remove();
    uiLayer.querySelector('#beast-hoard-panel')?.remove();
    uiLayer.querySelector('#general-candidate-panel')?.remove();
    uiLayer.querySelector('#beast-sighting-banner')?.remove();
    deps.getElementById('capture-verdict-modal')?.remove();
    deps.getElementById('intel-modal')?.remove();
    deps.getNetworkIntentPanel()?.remove();
  }

  async function beginHotSeatHandoff(
    hotSeat: NonNullable<GameState['hotSeat']>,
    completesRound: boolean,
  ): Promise<void> {
    const preSimulationState = session.getState();
    const previousHumanId = preSimulationState.currentPlayer;
    const handoffGen = ++handoffGeneration;
    const openingPlaythroughId = preSimulationState.playthroughId;
    const isCurrentHandoff = (): boolean =>
      handoffGen === handoffGeneration && session.getState().playthroughId === openingPlaythroughId;
    veiledHandoff = { playthroughId: openingPlaythroughId };
    let resolvedNextSlotId = completesRound
      ? null
      : getNextActiveHumanPlayerId(preSimulationState, previousHumanId);
    const nextPlayer = hotSeat.players.find(player => player.slotId === resolvedNextSlotId);
    deps.setBlockingOverlay('turn-handoff');
    roundPresentationGate.suppress();
    enterCurtainForHandoff(preSimulationState, resolvedNextSlotId);
    let readyState: 'pending' | 'started' = 'pending';
    const controller = deps.panelViews.turnFlow.handoff(
      uiLayer,
      preSimulationState,
      resolvedNextSlotId,
      resolvedNextSlotId ? (nextPlayer?.name ?? 'Player') : null,
      {
        initiallyReady: false,
        preparingLabel: 'Preparing next turn…',
        onReady: async summary => {
          if (readyState !== 'pending' || !resolvedNextSlotId || !isCurrentHandoff()) return false;
          const liveBeforeAck = session.getState();
          if (liveBeforeAck.gameOver) {
            readyState = 'started';
            controller.remove();
            concludeHandoff();
            return true;
          }
          if (liveBeforeAck.currentPlayer !== resolvedNextSlotId || !isLivingHumanSeat(liveBeforeAck, resolvedNextSlotId)) {
            return false;
          }
          readyState = 'started';
          const acknowledgement = acknowledgeTurnHandoffSummary(
            liveBeforeAck,
            resolvedNextSlotId,
            summary,
          );
          const acknowledgedState = {
            ...acknowledgement.state,
            commandSequence: (acknowledgement.state.commandSequence ?? 0) + 1,
          };
          unpublished.adopt(acknowledgedState, 'viewer-not-yet-revealed');
          beginNetworkPlansForCurrentViewer();
          let acknowledgementFailed = false;
          try {
            await deps.saves.autoSave(session.getState());
          } catch {
            acknowledgementFailed = true;
          }
          if (!isCurrentHandoff()) return false;
          const liveBeforeReveal = session.getState();
          if (liveBeforeReveal.currentPlayer !== resolvedNextSlotId || !isLivingHumanSeat(liveBeforeReveal, resolvedNextSlotId)) {
            return false;
          }
          enterViewerTurn(resolvedNextSlotId);
          if (acknowledgement.playStrategicWarningAudio) {
            bus.emit('ai:strategic-warning-audio', {
              viewerId: resolvedNextSlotId,
              turn: summary.turn,
            });
          }
          if (acknowledgementFailed) {
            deps.showNotification('Turn opened, but its summary may repeat after reload.', 'warning');
          }
          return true;
        },
      },
    );
    activeHandoffOverlay = controller;

    /** A handoff that ends in the game's conclusion: unmute and unsuppress before the shared conclusion screen. */
    const concludeHandoff = (): void => {
      if (!isCurrentHandoff()) return;
      handoffGeneration++;
      veiledHandoff = null;
      activeCurtainView = null;
      activeHandoffOverlay = null;
      roundPresentationGate.resume();
      audio.setMasterVolume(userSettingsStore.getMasterVolume());
      deps.setBlockingOverlay(null);
      handleVictoryIfNeeded();
    };

    const returnToSaves = (): void => {
      cancelActiveHandoff();
      roundPresentationGate.resume();
      deps.reloadPage();
    };

    let activeHandoffWork: Promise<void> | null = null;
    const runHandoffStep = (step: () => Promise<void>): Promise<void> => {
      if (activeHandoffWork) return activeHandoffWork;
      const run = step().finally(() => {
        if (activeHandoffWork === run) activeHandoffWork = null;
      });
      activeHandoffWork = run;
      return run;
    };

    const persistIntermediateHandoff = (): Promise<void> => runHandoffStep(async () => {
      if (!isCurrentHandoff()) return;
      try {
        await deps.saves.autoSave(session.getState());
        if (!isCurrentHandoff()) return;
        const latestState = session.getState();
        activeCurtainView = buildCurtainView(latestState, resolvedNextSlotId);
        renderLoop.enterCurtain?.(activeCurtainView);
        controller.setReady(latestState);
      } catch {
        if (!isCurrentHandoff()) return;
        controller.setError(
          'The turn handoff could not be saved. Retry saving before opening the next turn.',
          {
            onRetry: () => void persistIntermediateHandoff(),
            onReturnToSaves: returnToSaves,
          },
        );
      }
    });

    if (!completesRound) {
      if (!resolvedNextSlotId) {
        unpublished.adopt(resolveHotSeatPostSimulation(preSimulationState, previousHumanId).state, 'viewer-not-yet-revealed');
        controller.remove();
        concludeHandoff();
        return;
      }
      const handoffState = applyPendingChallengeForCiv(
        {
          ...preSimulationState,
          currentPlayer: resolvedNextSlotId,
          commandSequence: (preSimulationState.commandSequence ?? 0) + 1,
        },
        resolvedNextSlotId,
      );
      unpublished.adopt(handoffState, 'viewer-not-yet-revealed');
      void persistIntermediateHandoff();
      return;
    }

    const transaction = createCompletedRoundHandoffTransaction({
      initialState: preSimulationState,
      runCompletedRound: runCurrentCompletedRound,
      prepareCompletedState: state =>
        resolveHotSeatPostSimulation(state, previousHumanId).state,
      eventTarget: bus,
      adoptState: state => {
        if (!isCurrentHandoff()) return;
        unpublished.adopt(state, 'viewer-not-yet-revealed');
      },
      persistState: state => deps.saves.autoSave(state),
      onCommitErrors: errors => {
        if (errors.length > 0) {
          console.error('[handoff] Buffered presentation events failed to dispatch.', errors);
        }
      },
    });

    const persistCompletedHandoff = (): Promise<void> => runHandoffStep(async () => {
      if (!isCurrentHandoff()) return;
      const outcome = await transaction.persistCompletedRoundHandoff();
      if (!isCurrentHandoff()) return;
      if (outcome.status === 'ready') {
        if (outcome.state.gameOver) {
          controller.remove();
          concludeHandoff();
          return;
        }
        resolvedNextSlotId = outcome.state.currentPlayer;
        const recipient = hotSeat.players.find(player => player.slotId === resolvedNextSlotId);
        activeCurtainView = buildCurtainView(outcome.state, resolvedNextSlotId);
        renderLoop.enterCurtain?.(activeCurtainView);
        controller.setRecipient(outcome.state, resolvedNextSlotId, recipient?.name ?? 'Player');
        return;
      }
      controller.setError(
        'The round finished, but the handoff could not be saved. Retry saving before opening the next turn.',
        {
          onRetry: () => void persistCompletedHandoff(),
          onReturnToSaves: returnToSaves,
        },
      );
    });

    const simulate = (): Promise<void> => runHandoffStep(async () => {
      if (!isCurrentHandoff()) return;
      const outcome = await notifier.withHappenedTurn(
        preSimulationState.turn,
        () => transaction.runCompletedRoundSimulation(),
      );
      if (!isCurrentHandoff()) return;
      if (outcome.status === 'simulation-failed') {
        controller.setError(
          'The round could not be completed. Your turn is unchanged and was not autosaved.',
          {
            onRetry: () => void simulate(),
            onReturnToSaves: returnToSaves,
          },
        );
        return;
      }
      if (outcome.status === 'persistence-failed') {
        controller.setError(
          'The round finished, but the handoff could not be saved. Retry saving before opening the next turn.',
          {
            onRetry: () => void persistCompletedHandoff(),
            onReturnToSaves: returnToSaves,
          },
        );
        return;
      }
      if (outcome.state.gameOver) {
        controller.remove();
        concludeHandoff();
        return;
      }
      resolvedNextSlotId = outcome.state.currentPlayer;
      const recipient = hotSeat.players.find(player => player.slotId === resolvedNextSlotId);
      activeCurtainView = buildCurtainView(outcome.state, resolvedNextSlotId);
      renderLoop.enterCurtain?.(activeCurtainView);
      controller.setRecipient(outcome.state, resolvedNextSlotId, recipient?.name ?? 'Player');
    });
    void simulate();
  }

  /** A solo round that was adopted but not saved; the next End Turn retries the save before any new round. Keyed by playthrough. */
  let unsavedSoloRound: { playthroughId: string | undefined } | null = null;

  async function persistSoloRound(): Promise<boolean> {
    const state = session.getState();
    const pendingRecord = { playthroughId: state.playthroughId };
    unsavedSoloRound = pendingRecord;
    try {
      await deps.saves.autoSave(state);
    } catch (err) {
      reportHandledFailure(err, 'turn-flow:solo-autosave', 'save-failure');
      console.error('[endTurn] completed round could not be saved:', err);
      if (session.getState().playthroughId === state.playthroughId) {
        deps.showNotification(
          `Turn ${state.turn} could not be saved. End Turn will retry the save before the next round.`,
          'warning',
        );
      }
      return false;
    }
    if (unsavedSoloRound === pendingRecord) {
      unsavedSoloRound = null;
    }
    if (session.getState().playthroughId === state.playthroughId) {
      bus.emit('game:saved', { turn: state.turn });
    }
    return true;
  }

  /** Retries the pending save; true when nothing is left unsaved. */
  async function retryUnsavedSoloRound(): Promise<boolean> {
    if (!unsavedSoloRound) return true;
    if (unsavedSoloRound.playthroughId !== session.getState().playthroughId) {
      unsavedSoloRound = null;
      return true;
    }
    return persistSoloRound();
  }

  async function presentSoloRound(result: Extract<ReturnType<typeof runCurrentCompletedRound>, { ok: true }>, roundTurn: number): Promise<void> {
    const openingPlaythroughId = result.state.playthroughId;
    beginNetworkPlansForCurrentViewer();
    const soloMoves = captureAIMoves(() => {
      notifier.withHappenedTurn(roundTurn, () => {
        const errors = result.events.commitTo(bus);
        if (errors.length > 0) {
          for (const err of errors) reportHandledFailure(err, 'turn-flow:event-dispatch');
          console.error('[endTurn] Buffered round events failed to dispatch.', errors);
        }
      });
    });

    if (handleVictoryIfNeeded()) {
      session.commit(session.getState());
      return;
    }

    renderLoop.setRenderView(projectMapRenderView(session.getState()));
    await replayAIMoves(soloMoves);
    if (session.getState().playthroughId !== openingPlaythroughId) return;
    deps.updateHUD();
    deps.maybeShowPendingHoardChoice();
    deps.maybeShowPendingGeneralChoice();
    showRequiredChoicesIfNeeded();

    deps.showNotification(`Turn ${session.getState().turn}`, 'info');
    deps.checkAdvisors();
  }

  async function performEndTurn(options: { allowUnmovedUnits?: boolean } = {}): Promise<void> {
    if (isHandoffVeiledForCurrentCampaign()) return;
    const openingPlaythroughId = session.getState().playthroughId;
    if (unsavedSoloRound && !(await retryUnsavedSoloRound())) return;
    if (session.getState().playthroughId !== openingPlaythroughId) return;
    if (session.getState().gameOver) return;
    if (selection.getPendingIntent().kind === 'city-capture') {
      deps.showNotification('Choose whether to occupy or raze the captured city before ending the turn.', 'info');
      return;
    }
    try {
      if (showReligionBoonIfNeeded()) {
        deps.showNotification('Choose a boon for your religion before ending the turn.', 'info');
        return;
      }

      if (showRequiredChoicesIfNeeded()) {
        deps.showNotification('Resolve the required choices before ending the turn.', 'info');
        return;
      }

      if (!options.allowUnmovedUnits && deps.getUnitTurnFlow().showEndTurnUnitWarningIfNeeded()) {
        return;
      }

      dispatchPlayerEmpireActionCommand({ session, bus }, {
        action: { kind: 'record-assessment-digest' },
      });

      deps.audio.playCue('endTurn');
      deps.deselectUnit();

      const hotSeat = session.getState().hotSeat;

      if (hotSeat) {
        await beginHotSeatHandoff(
          hotSeat,
          isActiveHumanRoundComplete(session.getState(), session.getState().currentPlayer),
        );
      } else {
        // --- Solo Mode ---
        const roundTurn = session.getState().turn;
        const result = runCurrentCompletedRound(session.getState());
        if (!result.ok) {
          console.error('[endTurn] completed round simulation failed:', result.error);
          deps.showNotification('The turn could not be completed. Your turn is unchanged; try End Turn again.', 'warning');
          return;
        }
        unpublished.adopt(result.state, 'presentation-deferred');
        try {
          await presentSoloRound(result, roundTurn);
        } catch (err) {
          console.error('[endTurn] presenting the completed round failed:', err);
          if (session.getState().playthroughId !== result.state.playthroughId) return;
          session.commit(session.getState());
          deps.showNotification(`Turn ${session.getState().turn} began, but part of its display failed.`, 'warning');
        }
        if (session.getState().playthroughId !== result.state.playthroughId) return;
        await persistSoloRound();
      }
    } catch (err) {
      console.error('endTurn error:', err);
      deps.showNotification('Error processing turn!', 'warning');
    }
  }

  let endTurnInFlight: Promise<void> | null = null;
  const endTurnFollowers = new Set<(pending: Promise<void>) => void>();

  function endTurn(options: { allowUnmovedUnits?: boolean } = {}): Promise<void> {
    if (endTurnInFlight) return endTurnInFlight;

    const execution = performEndTurn(options);
    const flight = execution.finally(() => {
      if (endTurnInFlight === flight) endTurnInFlight = null;
    });
    endTurnInFlight = flight;
    for (const show of endTurnFollowers) show(flight);
    return flight;
  }

  function followEndTurns(show: (pending: Promise<void>) => void): () => void {
    endTurnFollowers.add(show);
    if (endTurnInFlight) show(endTurnInFlight);
    return () => { endTurnFollowers.delete(show); };
  }

  return {
    ...slices,
    endTurn,
    followEndTurns,
    beginHotSeatHandoff,
    enterCurtainForHandoff,
    cancelActiveHandoff,
    getActiveCurtainView,
    enterViewerTurn,
    closePanelsForHandoff,
    beginNetworkPlansForCurrentViewer,
  };
}

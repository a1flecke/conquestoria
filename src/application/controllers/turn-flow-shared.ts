/** The deps, narrowed renderer/audio slices, AI-move record and public `TurnFlowController` interface. Slices import from here, never from the composite. */
import type { EventBus } from '@/kernel/event-bus';
import type { UnitTurnFlow } from '@/application/controllers/unit-turn-flow';
import type { GameState, HexCoord, Unit, Civilization, CivBonusEffect } from '@/core/types';
import type { GameAudio, GameSession, MapRenderer, Notifier, SaveRepository, SelectionStore, UnpublishedStateWriter } from '@/application/ports';
import type { PanelRouter } from '@/application/panel-router';
import type { PanelViews } from '@/application/panel-views-port';
import type { CeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import type { UserSettingsStore } from '@/application/user-settings-store';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { type CompletedRoundResult } from '@/engine/turn/completed-round-orchestrator';
import type { CurtainView } from '@/engine/views';

/** The narrow slice of `MapRenderer` this controller needs. */
export type TurnFlowRenderer = Pick<MapRenderer, 'setRenderView' | 'animateUnitMove' | 'setSelectedPirateFactionId' | 'setStrategicLaunchPreview'> & Partial<Pick<MapRenderer, 'enterCurtain' | 'getCurtainView' | 'clearHighlights' | 'setJourneyPath' | 'setKeyboardCursor' | 'setSelectedUnitId'>> & {
  readonly camera: Pick<MapRenderer['camera'], 'centerOn'>;
};

/** The narrow slice of `GameAudio` this controller needs. */
export type TurnFlowAudio = Pick<GameAudio, 'playCue' | 'setMasterVolume' | 'stopPirateAmbience'> & Partial<Pick<GameAudio, 'stopNaturalWonderAmbient'>>;

export type AIMoveRecord = {
  unit: Unit;
  viewerId: string;
  visibleSegments: HexCoord[][];
  originVisible?: boolean;
  endpointVisible?: boolean;
  eventKey?: string;
};

export interface TurnFlowControllerDeps {
  readonly session: GameSession;
  readonly saves: Pick<SaveRepository, 'autoSave'>;
  readonly unpublished: UnpublishedStateWriter;
  readonly selection: SelectionStore;
  readonly renderLoop: TurnFlowRenderer;
  /** The concrete class: `EventBus` has a private field, so no narrowed type can be satisfied by a literal. */
  readonly bus: EventBus;
  readonly uiLayer: HTMLElement;
  /** #2056 B4: the between-turn screens, and the Pirate Waters and strategic launch panels a handoff closes. */
  readonly panelViews: Pick<PanelViews, 'turnFlow' | 'worldThreat' | 'city'>;
  readonly audio: TurnFlowAudio;
  readonly router: Pick<PanelRouter, 'close' | 'open' | 'closeGroup'>;
  /** The concrete class, for the same private-field reason as `bus`. */
  readonly roundPresentationGate: RoundPresentationGate;
  readonly ceremonies: Pick<CeremonyCoordinator, 'clearForHandoff' | 'enqueueVictory'>;
  readonly notifier: Pick<Notifier, 'withHappenedTurn' | 'clearForHandoff'>;
  readonly clearHudForHandoff?: (curtain: CurtainView) => void;
  readonly closeOutlinerForHandoff?: () => void;
  readonly userSettingsStore: Pick<UserSettingsStore, 'getMasterVolume'>;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly getNetworkIntentPanel: () => Element | null;
  /** Clears a viewer-private panel before the next hot-seat player can see it. */
  readonly closeVictoryProgressPanel: () => void;
  /** Refreshes the open viewer-private panel after a deliberate un-published capture write. */
  readonly refreshVictoryProgressPanel: () => void;
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
  readonly updateHUD: () => void;
  readonly setBlockingOverlay: (id: string | null) => void;
  readonly currentCiv: () => Civilization;
  readonly getUnitTurnFlow: () => Pick<UnitTurnFlow, 'showEndTurnUnitWarningIfNeeded'>;
  readonly deselectUnit: () => void;
  readonly selectNextUnit: () => void;
  readonly scheduleSelectNextUnit?: (delayMs?: number) => void;
  readonly scanBeastSightings: () => void;
  readonly scanSubmarineSightings: () => void;
  readonly maybeShowPendingHoardChoice: () => void;
  readonly maybeShowPendingGeneralChoice: () => void;
  /** Offers the turn-1 homeland choice once the required choices are settled (#1837). */
  readonly maybeShowHomelandChoice: () => void;
  readonly checkAdvisors: () => void;
  readonly showGameModeSelection: () => void;
  readonly reloadPage: () => void;
  readonly openCityPanelForCity: (city: GameState['cities'][string]) => void;
}

export interface TurnFlowController {
  endTurn(options?: { allowUnmovedUnits?: boolean }): Promise<void>;
  /** Calls `show` with the turn in flight, now and for each later one, whichever control started it. Returns how to stop. */
  followEndTurns(show: (pending: Promise<void>) => void): () => void;
  beginHotSeatHandoff(hotSeat: NonNullable<GameState['hotSeat']>, completesRound: boolean): Promise<void>;
  enterCurtainForHandoff(state: GameState, incomingSeatId: string | null): CurtainView;
  cancelActiveHandoff(): void;
  getActiveCurtainView(): CurtainView | null;
  enterViewerTurn(nextSlotId: string): void;
  closePanelsForHandoff(): void;
  beginNetworkPlansForCurrentViewer(): void;
  runCurrentCompletedRound(state: GameState): CompletedRoundResult;
  captureAIMoves(fn: () => void): AIMoveRecord[];
  replayAIMoves(moves: AIMoveRecord[]): Promise<void>;
  handleVictoryIfNeeded(): boolean;
  centerOnCurrentPlayer(): void;
  emitCurrentPlayerAudioSnapshot(civId: string): void;
  maybeShowCouncilInterrupt(): void;
  showRequiredChoicesIfNeeded(): boolean;
  showReligionBoonIfNeeded(): boolean;
  refreshRequiredChoicesAfterAction(): void;
  closeRequiredChoicePanel(): void;
  finalizePendingCityCaptureChoice(disposition: 'occupy' | 'raze', attackerBonus?: CivBonusEffect): void;
}

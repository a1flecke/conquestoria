import { requireIndex } from '@/kernel/record-entry';
import type { HexCoord } from '@/kernel/hex';
import type { CurtainView } from '@/engine/views';
import { Camera } from '@/application/view-models/camera';
import type { MapRenderer } from '@/application/ports';
import type {
  MapRenderView,
  PirateHeadquartersMapEntity,
  RenderCombatPresentation,
  RenderMovingUnit,
  RenderSceneView,
} from '@/application/view-models/map-render-view.types';
import {
  drawHexMap,
  drawRivers,
  drawRoads,
  drawMinorCivTerritories,
  drawHexHighlight,
  drawKeyboardCursor,
  shouldShowTerrainLabel,
} from './hex-renderer';
import { drawFogOfWar } from './fog-renderer';
import { createRegionalTerrainVariants, selectTerrainAtlasTier, type TerrainAtlasTier, type TerrainVariantSelector } from './terrain/terrain-atlas';
import { CoastalEdgeCache } from './terrain/coastal-edge-cache';
import { drawUnitPresentations } from './unit-renderer';
import { drawCities, getVisibleCityBadgeSlots, getVisibleHexViewportCopies } from './city-renderer';
import type { CityBadgeSlot, CityBadgeSlotLayout } from '@/application/view-models/city-badge-slots';
import { AnimationSystem, type EffectAnimationData, type EffectAnimationType } from './animation-system';
import { drawBreachedCityMarkers, drawLastStandHoldMarkers, FINAL_COMMAND_GOLD, type GeneralAbilityEffectType } from './general-ability-effects';
import type { GeneralAbilityMoment } from '@/systems/great-general-ability-presentation';
import { onCanvasAssetReady } from './canvas-asset-ready';
import { beginPaintTracking, paintAmbientRegion, paintWasTimeVarying, type PaintBounds } from './paint-clock';
import { hexToPixel, hexKey, isInMapBounds } from '@/kernel/hex-utils';
import { collectVisibleMapTiles, getHorizontalWrapRenderCoords, nearestWrappedCoord } from './wrap-rendering';
import { createMovementAnimation, getMovingUnitIds, type UnitMovementAnimation } from './unit-movement-animation';
import { paintMovementAccent, prepareMovementAccentFrame, type MovementTerrainAccent } from './terrain/movement-accents';
import { spriteCache } from './sprites/sprite-loader';
import type { WonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import { SpriteOverlay } from './sprite-overlay';
import { buildUnitMapPresentations } from './unit-map-presentation';
import { CIVTYPE_TO_FACTION, civTypeToFaction } from './civilization-visual-family';
import { buildTerrainLabelSuppressionSet } from './terrain-label-presentation';
import { buildPirateHeadquartersSpriteEntities, drawPirateHeadquartersMapPresentation } from './pirate-headquarters-presentation';
import { PirateSpriteStateController, DEATH_STATE_MS } from './pirate-sprite-state';
import { drawAirDefenseOverlay } from './air-defense-overlay';
import { drawSupplyOverlay } from './supply-overlay-renderer';
import { drawBorderTensionOverlay } from './border-tension-overlay-renderer';
import { drawStrategicLaunchPreviewOverlay } from './strategic-launch-overlay-renderer';
import type { StrategicLaunchPreviewPresentation } from '@/systems/strategic-launch-preview-presentation';
import { drawStampedeRouteOverlay } from './stampede-route-overlay';
import {
  drawZoneOfControlChevrons,
  buildUnitEntities,
  buildUnitDeathEntities,
  buildMovingUnitEntities,
  drawUnitMovementAnimations,
  positionMovingPirateHeadquarters,
  recordCombatDeathSnapshots,
  type UnitDeathSnapshot,
} from './render-loop-entities';
import {
  type HexHighlight,
  getHexHighlightStyle,
  prefersReducedMotion,
  REDUCED_MOTION_QUERY,
  observeMediaQuery,
  observeElementSize,
} from './render-loop-highlights';

export { CIVTYPE_TO_FACTION, civTypeToFaction };
export {
  buildUnitEntities,
  buildMovingUnitEntities,
  positionMovingPirateHeadquarters,
  type HexHighlight,
  getHexHighlightStyle,
};

export interface CombatVisualSummary {
  readonly attackerId: string;
  readonly defenderId: string;
  readonly attackerSurvived: boolean;
  readonly defenderSurvived: boolean;
}

type LoopScheduleState =
  | { readonly kind: 'stopped' }
  | {
      readonly kind: 'running';
      frameId: number | null;
      wakeTimer: ReturnType<typeof setTimeout> | null;
    };

interface AppliedCanvasMetrics {
  readonly dpr: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
}

interface LastPaintSnapshot {
  readonly generation: number;
  readonly ambientRegion: readonly PaintBounds[] | null;
}

export class RenderLoop implements MapRenderer {
  private ctx: CanvasRenderingContext2D;
  private canvas: HTMLCanvasElement;
  private appliedMetrics: AppliedCanvasMetrics | null = null;
  private resizeObserverDisconnect: (() => void) | null = null;
  private dprQueryUnsubscribe: (() => void) | null = null;
  private terrainAtlasTier?: TerrainAtlasTier;
  private terrainVariants?: TerrainVariantSelector;
  private readonly coastalEdges = new CoastalEdgeCache();
  readonly camera: Camera;
  private readonly timeline: AnimationSystem;
  private generation = 0;
  private seatRevision = 0;
  private curtainView: CurtainView | null = null;
  private readonly unsubscribers: Array<() => void> = [];
  private renderView: MapRenderView | null = null;
  private schedule: LoopScheduleState = { kind: 'stopped' };
  private highlights: HexHighlight[] = [];
  private journeyPath: HexCoord[] | null = null;
  private keyboardCursor: HexCoord | null = null;
  private unitMovementAnimations: Array<UnitMovementAnimation & {
    startTime: number;
    onComplete?: () => void;
    detachedFromState?: boolean;
  }> = [];
  private movementAccent?: MovementTerrainAccent;
  private spriteOverlay: SpriteOverlay | null = null;
  private touchHandlerRef: { isPinching: boolean } | null = null;
  private pinchUnsubscribe: (() => void) | null = null;
  private lastSyncedGeneration: number | null = null;
  private overlayStale = false;
  private lastPaint: LastPaintSnapshot | null = null;
  private fullPaintCount = 0;
  private ambientPaintCount = 0;
  private selectedUnitId: string | null = null;
  private selectedPirateFactionId: string | null = null;
  private airDefenseOverlayEnabledByViewer = new Map<string, boolean>();
  private supplyOverlayEnabledByViewer = new Map<string, boolean>();
  private onSupplyOverlayChanged: ((viewerId: string, enabled: boolean) => void) | null = null;
  private strategicLaunchPreview: StrategicLaunchPreviewPresentation | null = null;
  private pirateSpriteState = new PirateSpriteStateController();
  private unitDeathSnapshots = new Map<string, UnitDeathSnapshot>();
  private pirateLandmarkDeathSnapshots = new Map<string, {
    entity: PirateHeadquartersMapEntity;
    expiresAtMs: number;
  }>();
  private disposed = false;

  setSupplyOverlayChangeHandler(handler: ((viewerId: string, enabled: boolean) => void) | null): void {
    this.onSupplyOverlayChanged = handler;
  }

  toggleAirDefenseOverlay(): boolean {
    const viewerId = this.renderView?.viewerId;
    if (!viewerId) return false;
    const enabled = !this.airDefenseOverlayEnabledByViewer.get(viewerId);
    this.airDefenseOverlayEnabledByViewer.set(viewerId, enabled);
    this.invalidate();
    return enabled;
  }

  isAirDefenseOverlayEnabled(viewerId = this.renderView?.viewerId): boolean {
    return viewerId !== undefined && this.airDefenseOverlayEnabledByViewer.get(viewerId) === true;
  }

  toggleSupplyOverlay(): boolean {
    const viewerId = this.renderView?.viewerId;
    if (!viewerId) return false;
    const enabled = !this.supplyOverlayEnabledByViewer.get(viewerId);
    this.supplyOverlayEnabledByViewer.set(viewerId, enabled);
    this.onSupplyOverlayChanged?.(viewerId, enabled);
    this.invalidate();
    return enabled;
  }

  isSupplyOverlayEnabled(viewerId = this.renderView?.viewerId): boolean {
    return viewerId !== undefined && this.supplyOverlayEnabledByViewer.get(viewerId) === true;
  }

  visibleHexCopies(coord: HexCoord): Array<{ x: number; y: number }> {
    return this.renderView && !this.curtainView
      ? getVisibleHexViewportCopies(this.renderView, this.camera, coord)
      : [];
  }

  cityBadgeSlots(cityId: string, slot: CityBadgeSlot): CityBadgeSlotLayout[] {
    return this.renderView && !this.curtainView
      ? getVisibleCityBadgeSlots(this.renderView, this.camera, cityId, slot)
      : [];
  }

  getCurtainView(): CurtainView | null { return this.curtainView; }
  getSeatRevision(): number { return this.seatRevision; }

  /** Tear down outgoing seat visuals, derived caches, pooled sprites and canvas pixels (#2471, #2472). */
  enterCurtain(curtain: CurtainView): void {
    this.curtainView = curtain;
    this.renderView = null;
    this.seatRevision++;
    spriteCache.advanceViewerEpoch();
    this.coastalEdges.clear();
    this.selectedUnitId = null;
    this.selectedPirateFactionId = null;
    this.highlights = [];
    this.journeyPath = null;
    this.keyboardCursor = null;
    this.strategicLaunchPreview = null;
    this.unitDeathSnapshots.clear();
    this.pirateLandmarkDeathSnapshots.clear();
    this.pirateSpriteState.clear();
    this.timeline.clear();
    this.unitMovementAnimations = [];
    this.movementAccent = undefined;
    this.camera.vx = 0;
    this.camera.vy = 0;
    this.spriteOverlay?.clear();
    const { width, height } = this.canvas.getBoundingClientRect();
    this.ctx.clearRect(0, 0, width, height);
    this.overlayStale = true;
    this.lastPaint = null;
    this.invalidate();
  }

  setStrategicLaunchPreview(presentation: StrategicLaunchPreviewPresentation | null): void {
    this.strategicLaunchPreview = presentation;
    this.invalidate();
  }

  setTouchHandler(th: { isPinching: boolean; onPinchChange?(listener: () => void): () => void }): void {
    if (this.disposed) return;
    this.pinchUnsubscribe?.();
    this.touchHandlerRef = th;
    this.pinchUnsubscribe = th.onPinchChange?.(() => {
      if (th.isPinching) this.movementAccent = undefined;
      this.invalidate();
    }) ?? null;
    this.invalidate();
  }

  setSelectedUnitId(unitId: string | null): void {
    if (this.curtainView && unitId !== null) return;
    this.selectedUnitId = unitId;
    this.invalidate();
  }

  setSelectedPirateFactionId(factionId: string | null): void {
    this.selectedPirateFactionId = factionId;
    this.invalidate();
  }

  applyDeliveryVisual(unitId: string, nowMs = performance.now()): void {
    if (this.curtainView) return;
    this.pirateSpriteState.apply({ type: 'work', entityId: unitId }, nowMs);
    this.invalidate();
  }

  applyCombatVisual(
    result: CombatVisualSummary,
    presentationOrNowMs?: RenderCombatPresentation | number,
    nowMsArg?: number,
  ): void {
    if (this.curtainView) return;
    const presentation = typeof presentationOrNowMs === 'object' ? presentationOrNowMs : undefined;
    const nowMs = typeof presentationOrNowMs === 'number' ? presentationOrNowMs : (nowMsArg ?? performance.now());
    if (presentation && !presentation.attackerVisible && !presentation.defenderVisible) return;
    const filteredResult: CombatVisualSummary = presentation
      ? {
          ...result,
          attackerId: presentation.attackerVisible ? result.attackerId : '',
          defenderId: presentation.defenderVisible ? result.defenderId : '',
        }
      : result;
    this.pirateSpriteState.apply({ type: 'combat', ...filteredResult }, nowMs);
    this.invalidate();
    recordCombatDeathSnapshots(this.unitDeathSnapshots, this.renderView, result, presentation, nowMs);
  }

  applyPirateHeadquartersAssaultVisual(
    factionId: string,
    unitId: string,
    options: { destroyed: boolean; attackerSurvived: boolean },
    nowMs = performance.now(),
  ): void {
    const entityId = `pirate-headquarters-${factionId}`;
    this.pirateSpriteState.apply({
      type: options.destroyed ? 'destroyed' : 'hurt',
      entityId,
    }, nowMs);
    if (!options.attackerSurvived) {
      this.pirateSpriteState.apply({ type: 'destroyed', entityId: unitId }, nowMs);
    } else {
      this.pirateSpriteState.apply({ type: 'hurt', entityId: unitId }, nowMs);
    }
    this.invalidate();
    if (!options.destroyed || !this.renderView) return;
    const entity = this.renderView.pirateHeadquarters.entities.find(candidate => candidate.factionId === factionId);
    if (entity) {
      this.pirateLandmarkDeathSnapshots.set(entityId, {
        entity: { ...entity, selected: true },
        expiresAtMs: nowMs + DEATH_STATE_MS,
      });
    }
  }

  setHighlights(highlights: HexHighlight[]): void {
    this.highlights = highlights;
    this.invalidate();
  }

  frameMovement(from: HexCoord, to: HexCoord, topInset: number): void {
    const map = this.renderView?.map;
    const destination = map?.wrapsHorizontally ? nearestWrappedCoord(from, to, map.width) : to;
    this.camera.frameHexPair(from, destination, topInset);
  }

  clearHighlights(): void {
    this.highlights = [];
    this.invalidate();
  }

  setKeyboardCursor(coord: HexCoord | null): void {
    if (this.curtainView && coord !== null) return;
    this.keyboardCursor = coord ? { ...coord } : null;
    this.invalidate();
  }

  setJourneyPath(path: HexCoord[] | null): void {
    if (this.curtainView && path !== null) return;
    this.journeyPath = path;
    this.invalidate();
  }

  requestWonderDiscoveryHighlight(
    coord: HexCoord,
    visual: WonderVisualDefinition,
    options: { reducedMotion: boolean },
  ): void {
    this.camera.centerOn(coord);
    this.playEffect(
      options.reducedMotion ? 'wonder-discovery-static-highlight' : 'wonder-discovery-pulse',
      900,
      {
        coord,
        accent: visual.palette.accent,
        glow: visual.palette.glow,
      },
    );
  }

  animateUnitMove(
    unit: RenderMovingUnit,
    path: HexCoord[],
    onComplete?: () => void,
    revealedTiles?: readonly HexCoord[],
  ): void {
    this.queueUnitMovement(unit, path, onComplete, false, revealedTiles);
  }

  private queueUnitMovement(
    unit: RenderMovingUnit,
    path: HexCoord[],
    onComplete: (() => void) | undefined,
    detachedFromState: boolean,
    revealedTiles?: readonly HexCoord[],
  ): void {
    if (this.disposed || this.curtainView) return;
    this.movementAccent = undefined;
    const superseded = this.unitMovementAnimations.filter(a => a.unit.id === unit.id).flatMap(a => (a.onComplete ? [a.onComplete] : []));
    this.unitMovementAnimations = this.unitMovementAnimations.filter(a => a.unit.id !== unit.id);
    if (!this.renderView || path.length < 2) {
      if (superseded.length > 0) this.invalidate();
      for (const cb of superseded) { try { cb(); } catch (error) { console.error('[render-loop] superseded movement callback failed:', error); } }
      onComplete?.();
      return;
    }
    const animation = {
      ...createMovementAnimation(unit, path, this.renderView.map),
      startTime: performance.now(),
      onComplete,
      detachedFromState,
    };
    this.unitMovementAnimations.push(animation);
    if (!detachedFromState && unit.owner === this.renderView.viewerId && !this.suppressMovementAccent()) {
      this.movementAccent = { kind: 'pending', animation, revealedTiles };
    }
    this.invalidate();
    for (const cb of superseded) { try { cb(); } catch (error) { console.error('[render-loop] superseded movement callback failed:', error); } }
  }

  private suppressMovementAccent(): boolean {
    return this.camera.zoom < 0.8 || this.camera.isMoving() || this.touchHandlerRef?.isPinching === true
      || this.highlights.length > 0 || this.strategicLaunchPreview !== null
      || this.isSupplyOverlayEnabled() || this.isAirDefenseOverlayEnabled()
      || prefersReducedMotion() || (typeof document !== 'undefined' && document.hidden);
  }

  animateUnitSlide(unit: RenderMovingUnit, destination: HexCoord): void {
    this.queueUnitMovement(unit, [unit.position, destination], undefined, true);
  }

  animateUnitAppear(position: HexCoord): void {
    if (prefersReducedMotion()) return;
    this.playEffect('disembark-flash', 500, { coord: position });
  }

  playGeneralAbility(moment: GeneralAbilityMoment): void {
    const reduced = prefersReducedMotion();
    const type: GeneralAbilityEffectType = reduced ? 'general-ability-static'
      : moment.kind === 'rally' ? 'general-rally'
      : moment.kind === 'seize' ? 'general-seize'
      : moment.kind === 'breach' ? 'general-breach'
      : 'general-last-stand';
    const duration = reduced ? 1400 : moment.kind === 'seize' ? 650 : moment.kind === 'rally' ? 950 : moment.kind === 'breach' ? 1300 : 1150;
    const style = { accent: moment.accent, glow: moment.glow };
    for (const coord of moment.affectedCoords) this.playEffect(type, duration, { coord, ...style });
    if (moment.isFinalCommand) {
      this.playEffect(
        reduced ? 'general-ability-static' : 'general-final-command',
        reduced ? 1800 : 1500,
        { coord: moment.generalCoord, ...style, accent: reduced ? FINAL_COMMAND_GOLD : moment.accent, radiusHexes: 1.4 },
      );
    } else {
      this.playEffect(type, duration, { coord: moment.generalCoord, ...style, radiusHexes: 1.4 });
    }
  }

  playEffect(
    type: EffectAnimationType,
    duration: number,
    data: EffectAnimationData,
    onComplete?: () => void,
  ): string {
    if (this.disposed || this.curtainView) return '';
    const id = this.timeline.add(type, duration, data, onComplete);
    this.invalidate();
    return id;
  }

  get renderGeneration(): number {
    return this.generation;
  }

  private invalidate(): void {
    this.generation++;
    this.requestFrame();
    this.armWakeTimer();
  }

  private requestFrame(): void {
    if (this.schedule.kind !== 'running' || this.schedule.frameId !== null) return;
    this.schedule.frameId = requestAnimationFrame(this.tick);
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.timeline.clear();
    this.pirateSpriteState.clear();
    this.coastalEdges.clear();
    this.unitMovementAnimations = [];
    this.movementAccent = undefined;
    this.unitDeathSnapshots.clear();
    this.pirateLandmarkDeathSnapshots.clear();
    this.spriteOverlay?.dispose();
    this.spriteOverlay = null;
    this.pinchUnsubscribe?.();
    this.pinchUnsubscribe = null;
    this.touchHandlerRef = null;
    this.resizeObserverDisconnect?.();
    this.resizeObserverDisconnect = null;
    this.dprQueryUnsubscribe?.();
    this.dprQueryUnsubscribe = null;
    for (const off of this.unsubscribers.splice(0)) off();
  }

  hasMovingUnit(unitId: string): boolean {
    return this.unitMovementAnimations.some(animation => animation.unit.id === unitId);
  }

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.camera = new Camera();
    this.unsubscribers.push(
      this.camera.onChange(() => {
        this.movementAccent = undefined;
        this.invalidate();
      }),
      onCanvasAssetReady(() => {
        if (this.curtainView || !this.renderView) return;
        this.invalidate();
      }),
      observeMediaQuery(REDUCED_MOTION_QUERY, () => {
        if (prefersReducedMotion()) this.movementAccent = undefined;
        this.invalidate();
      }),
    );
    this.timeline = new AnimationSystem();
    this.resizeCanvas();
    this.resizeObserverDisconnect = observeElementSize(canvas, () => this.onCanvasMetricsChanged());
    this.observeDevicePixelRatio();
    if (typeof document !== 'undefined') {
      const mountPoint = canvas.parentElement ?? document.body;
      this.spriteOverlay = new SpriteOverlay(mountPoint);
      const abandonHiddenAccent = () => {
        if (document.hidden) this.movementAccent = undefined;
      };
      document.addEventListener('visibilitychange', abandonHiddenAccent);
      this.unsubscribers.push(() => document.removeEventListener('visibilitychange', abandonHiddenAccent));
    }
  }

  resizeCanvas(): void {
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    const backingWidth = Math.round(rect.width * dpr);
    const backingHeight = Math.round(rect.height * dpr);
    let backingChanged = false;
    if (this.canvas.width !== backingWidth) {
      this.canvas.width = backingWidth;
      backingChanged = true;
    }
    if (this.canvas.height !== backingHeight) {
      this.canvas.height = backingHeight;
      backingChanged = true;
    }
    if (backingChanged || this.appliedMetrics?.dpr !== dpr) {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (this.camera.width !== rect.width || this.camera.height !== rect.height) {
      this.camera.setViewport(rect.width, rect.height);
    }
    this.appliedMetrics = { dpr, cssWidth: rect.width, cssHeight: rect.height };
    this.invalidate();
  }

  private onCanvasMetricsChanged(): void {
    if (typeof window === 'undefined') return;
    const dpr = window.devicePixelRatio || 1;
    const rect = this.canvas.getBoundingClientRect();
    if (
      this.appliedMetrics !== null
      && rect.width === this.appliedMetrics.cssWidth
      && rect.height === this.appliedMetrics.cssHeight
      && dpr === this.appliedMetrics.dpr
    ) {
      return;
    }
    this.resizeCanvas();
  }

  private observeDevicePixelRatio(): void {
    this.dprQueryUnsubscribe?.();
    this.dprQueryUnsubscribe = null;
    if (typeof window === 'undefined') return;
    const dpr = window.devicePixelRatio || 1;
    this.dprQueryUnsubscribe = observeMediaQuery(`(resolution: ${dpr}dppx)`, () => {
      this.resizeCanvas();
      this.observeDevicePixelRatio();
    });
  }

  /**
   * Publishes a strictly projected `MapRenderView` or empty `CurtainView` (#2472).
   * Clears painted pixels and derived caches immediately on curtain, seat, or campaign change.
   */
  setRenderView(view: RenderSceneView): void {
    if (view.kind === 'curtain') {
      this.enterCurtain(view);
      return;
    }
    const prevCampaign = this.renderView?.campaignKey ?? null;
    const nextCampaign = view.campaignKey;
    const campaignChanged = prevCampaign !== null && nextCampaign !== null && prevCampaign !== nextCampaign;
    const seatChanged = Boolean(
      this.curtainView
      || (this.renderView && this.renderView.viewerId !== view.viewerId)
      || campaignChanged,
    );
    let retiredCallbacks: Array<() => void> = [];
    if (campaignChanged || (this.renderView && this.renderView.viewerId !== view.viewerId)) {
      this.unitDeathSnapshots.clear();
      this.pirateLandmarkDeathSnapshots.clear();
      this.pirateSpriteState.clear();
      this.timeline.clear();
      this.coastalEdges.clear();
      this.highlights = [];
      this.journeyPath = null;
      this.selectedUnitId = null;
      this.keyboardCursor = null;
      this.strategicLaunchPreview = null;
      this.selectedPirateFactionId = null;
      this.overlayStale = true;
      this.lastPaint = null;
      if (campaignChanged) {
        this.airDefenseOverlayEnabledByViewer.clear();
        this.supplyOverlayEnabledByViewer.clear();
      }
      this.spriteOverlay?.clear();
      const { width, height } = this.canvas.getBoundingClientRect();
      this.ctx.clearRect(0, 0, width, height);
      retiredCallbacks = this.unitMovementAnimations.flatMap(a => (a.onComplete ? [a.onComplete] : []));
      this.unitMovementAnimations = [];
    }
    if (seatChanged) {
      this.seatRevision++;
      this.movementAccent = undefined;
      spriteCache.advanceViewerEpoch();
    }
    this.curtainView = null;
    const wrapWidth = view.map.wrapsHorizontally ? view.map.width : 0;
    const previousWrapWidth = this.renderView?.map.wrapsHorizontally ? this.renderView.map.width : 0;
    if (!this.terrainVariants || view.gameId !== this.renderView?.gameId || wrapWidth !== previousWrapWidth) {
      this.terrainVariants = createRegionalTerrainVariants(view.gameId, wrapWidth);
    }
    this.renderView = view;
    this.invalidate();
    for (const cb of retiredCallbacks) {
      try { cb(); } catch (error) { console.error('[render-loop] retired movement callback failed:', error); }
    }
  }

  start(): void {
    if (this.disposed || this.schedule.kind === 'running') return;
    this.schedule = { kind: 'running', frameId: null, wakeTimer: null };
    this.paintFrame();
  }

  stop(): void {
    if (this.schedule.kind !== 'running') return;
    if (this.schedule.frameId !== null) {
      cancelAnimationFrame(this.schedule.frameId);
    }
    if (this.schedule.wakeTimer !== null) {
      clearTimeout(this.schedule.wakeTimer);
    }
    this.schedule = { kind: 'stopped' };
  }

  private tick = (): void => {
    if (this.schedule.kind !== 'running') return;
    this.schedule.frameId = null;
    this.paintFrame();
  };

  private paintFrame(): void {
    this.camera.applyInertia();
    const paintedGeneration = this.generation;
    const ambientRegion = this.ambientOnlyRegion(paintedGeneration);
    beginPaintTracking();
    if (ambientRegion) this.renderAmbientRegion(ambientRegion);
    else {
      this.fullPaintCount++;
      this.render();
    }
    this.lastPaint = {
      generation: paintedGeneration,
      ambientRegion: paintAmbientRegion(),
    };
    const needsFrames = this.generation !== paintedGeneration
      || this.camera.isMoving()
      || this.unitMovementAnimations.length > 0
      || this.timeline.hasActive()
      || paintWasTimeVarying();
    this.armWakeTimer();
    if (needsFrames) this.requestFrame();
  }

  private ambientOnlyRegion(generation: number): readonly PaintBounds[] | null {
    const previous = this.lastPaint;
    if (!previous?.ambientRegion || !this.renderView || this.curtainView) return null;
    if (generation !== previous.generation || this.camera.isMoving()) return null;
    if (this.unitMovementAnimations.length > 0 || this.timeline.hasActive()) return null;
    if (this.overlayStale || this.pirateSpriteState.nextExpiryMs() !== null) return null;
    if (this.unitDeathSnapshots.size > 0 || this.pirateLandmarkDeathSnapshots.size > 0) return null;
    return previous.ambientRegion;
  }

  private renderAmbientRegion(region: readonly PaintBounds[]): void {
    const dpr = window.devicePixelRatio || 1;
    this.ambientPaintCount++;
    this.ctx.save();
    this.ctx.beginPath();
    for (const bounds of region) {
      const x0 = Math.floor(bounds.x0 * dpr) / dpr - 1;
      const y0 = Math.floor(bounds.y0 * dpr) / dpr - 1;
      const x1 = Math.ceil(bounds.x1 * dpr) / dpr + 1;
      const y1 = Math.ceil(bounds.y1 * dpr) / dpr + 1;
      this.ctx.rect(x0, y0, x1 - x0, y1 - y0);
    }
    this.ctx.clip();
    try {
      this.render(region);
    } finally {
      this.ctx.restore();
    }
  }

  get paintCounts(): { full: number; ambient: number } {
    return { full: this.fullPaintCount, ambient: this.ambientPaintCount };
  }

  private nextDeadlineMs(): number | null {
    const candidates: number[] = [];
    for (const animation of this.unitMovementAnimations) {
      candidates.push(animation.startTime + animation.duration);
    }
    const effect = this.timeline.nextDeadline();
    if (effect !== null) candidates.push(effect);
    for (const snapshot of this.unitDeathSnapshots.values()) candidates.push(snapshot.expiresAtMs);
    for (const snapshot of this.pirateLandmarkDeathSnapshots.values()) candidates.push(snapshot.expiresAtMs);
    const transient = this.pirateSpriteState.nextExpiryMs();
    if (transient !== null) candidates.push(transient);
    return candidates.length === 0 ? null : Math.min(...candidates);
  }

  private clearWakeTimer(): void {
    if (this.schedule.kind === 'running' && this.schedule.wakeTimer !== null) {
      clearTimeout(this.schedule.wakeTimer);
      this.schedule.wakeTimer = null;
    }
  }

  private armWakeTimer(): void {
    this.clearWakeTimer();
    if (this.schedule.kind !== 'running') return;
    const deadline = this.nextDeadlineMs();
    if (deadline === null) return;
    const delay = Math.max(0, deadline - performance.now()) + 1;
    const running = this.schedule;
    running.wakeTimer = setTimeout(() => {
      if (this.schedule !== running) return;
      running.wakeTimer = null;
      this.advance(performance.now());
      this.invalidate();
      if (this.schedule === running && running.frameId === null) this.armWakeTimer();
    }, delay);
  }

  private isDisposed(): boolean {
    return this.disposed;
  }

  private advance(nowMs: number): void {
    if (this.isDisposed()) return;
    this.timeline.advance(nowMs);
    if (this.isDisposed()) return;
    if (this.pirateSpriteState.pruneExpired(nowMs)) {
      this.overlayStale = true;
    }
    for (const [unitId, snapshot] of this.unitDeathSnapshots) {
      if (snapshot.expiresAtMs <= nowMs) {
        this.unitDeathSnapshots.delete(unitId);
        this.overlayStale = true;
      }
    }
    for (const [entityId, snapshot] of this.pirateLandmarkDeathSnapshots) {
      if (snapshot.expiresAtMs <= nowMs) {
        this.pirateLandmarkDeathSnapshots.delete(entityId);
        this.overlayStale = true;
      }
    }
    this.advanceUnitMovements(nowMs);
  }

  private render(ambientRepaintRegion?: readonly PaintBounds[]): void {
    const { width, height } = this.canvas.getBoundingClientRect();
    this.ctx.clearRect(0, 0, width, height);
    if (this.curtainView) { this.spriteOverlay?.clear(); return; }
    const view = this.renderView;
    if (!view) return;
    const generationAtPaint = this.generation;
    const now = performance.now();
    this.advance(now);
    const viewerId = view.viewerId;

    this.ctx.fillStyle = '#1a1a2e';
    this.ctx.fillRect(0, 0, width, height);

    const movingUnitIds = new Set(getMovingUnitIds(this.unitMovementAnimations));
    const unitPresentations = view.viewerExists
      ? buildUnitMapPresentations(view, movingUnitIds, this.selectedUnitId)
      : [];
    const pirateHeadquartersPresentation = {
      entities: view.pirateHeadquarters.entities.map(entity => ({
        ...entity,
        selected: entity.factionId === this.selectedPirateFactionId,
      })),
      regions: view.pirateHeadquarters.regions.map(region => ({
        ...region,
        selected: region.factionId === this.selectedPirateFactionId,
      })),
    };
    const visibleTiles = collectVisibleMapTiles(view.map, this.camera, ambientRepaintRegion);
    this.terrainAtlasTier = selectTerrainAtlasTier(
      this.camera.hexSize * 2 * this.camera.zoom * (this.appliedMetrics?.dpr ?? 1),
      this.terrainAtlasTier,
    );

    let terrainLabelSuppressedCoords: ReadonlySet<string> | undefined;
    if (shouldShowTerrainLabel(this.camera.zoom)) {
      const movingVisibleCoords = this.unitMovementAnimations
        .flatMap(animation => [animation.from, animation.to])
        .filter(coord => Boolean(view.tiles[hexKey(coord)]));
      terrainLabelSuppressedCoords = buildTerrainLabelSuppressionSet({
        view,
        visibleUnitCoords: [
          ...unitPresentations.map(presentation => presentation.coord),
          ...movingVisibleCoords,
          ...pirateHeadquartersPresentation.entities.map(entity => entity.coord),
        ],
        visibleTiles,
      });
    }
    const accentFrame = this.movementAccent && !this.suppressMovementAccent()
      ? prepareMovementAccentFrame(
          this.movementAccent,
          { view, units: unitPresentations, pirateBases: pirateHeadquartersPresentation.entities },
          this.camera,
          now,
        )
      : undefined;
    this.movementAccent = accentFrame?.active;
    drawHexMap(
      this.ctx,
      view,
      this.camera,
      terrainLabelSuppressedCoords,
      ambientRepaintRegion,
      visibleTiles,
      this.terrainAtlasTier,
      this.coastalEdges,
      this.terrainVariants,
      accentFrame?.tilePaint,
    );
    drawRivers(this.ctx, view, this.camera);
    paintMovementAccent(this.ctx, this.camera, accentFrame?.overlayPaint);
    const roadTiles = collectVisibleMapTiles(
      view.map,
      this.camera,
      ambientRepaintRegion,
      2 * this.camera.hexSize * this.camera.zoom,
    );
    drawRoads(this.ctx, view, this.camera, ambientRepaintRegion, roadTiles);

    if (this.isAirDefenseOverlayEnabled(viewerId)) {
      drawAirDefenseOverlay(this.ctx, this.camera, view.map, view.airDefenseProviders);
    }
    drawStampedeRouteOverlay(this.ctx, this.camera, view.herdRoutes.routes);

    drawMinorCivTerritories(this.ctx, view.minorCivTerritories, view.map, this.camera);

    for (const highlight of this.highlights) {
      if (!isInMapBounds(view.map, highlight.coord)) continue;
      const renderCoords = view.map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(highlight.coord, view.map.width, this.camera)
        : [highlight.coord];
      const terrain = view.tiles[hexKey(highlight.coord)]?.terrain;
      const style = getHexHighlightStyle(highlight.type, terrain);
      for (const renderCoord of renderCoords) {
        if (!this.camera.isHexVisible(renderCoord)) continue;
        const pixel = hexToPixel(renderCoord, this.camera.hexSize);
        const screen = this.camera.worldToScreen(pixel.x, pixel.y);
        const scaledSize = this.camera.hexSize * this.camera.zoom;
        if (style.underOutline) {
          drawHexHighlight(this.ctx, screen.x, screen.y, scaledSize, style.color, style.outline, style.underOutline);
        } else {
          drawHexHighlight(this.ctx, screen.x, screen.y, scaledSize, style.color, style.outline);
        }
        if (highlight.type === 'zoc-limited') {
          drawZoneOfControlChevrons(this.ctx, screen.x, screen.y, scaledSize);
        }
      }
    }

    if (this.journeyPath && this.journeyPath.length >= 2) {
      const renderPath: HexCoord[] = [requireIndex(this.journeyPath, 0)];
      for (let i = 1; i < this.journeyPath.length; i++) {
        renderPath.push(
          view.map.wrapsHorizontally
            ? nearestWrappedCoord(requireIndex(renderPath, i - 1), requireIndex(this.journeyPath, i), view.map.width)
            : requireIndex(this.journeyPath, i),
        );
      }
      this.ctx.save();
      this.ctx.strokeStyle = 'rgba(255, 200, 50, 0.8)';
      this.ctx.lineWidth = 3;
      this.ctx.setLineDash([6, 4]);
      for (const offset of this.visibleWrapOffsets(renderPath)) {
        this.ctx.beginPath();
        let started = false;
        for (const coord of renderPath) {
          const pixel = hexToPixel({ q: coord.q + offset, r: coord.r }, this.camera.hexSize);
          const screen = this.camera.worldToScreen(pixel.x, pixel.y);
          if (!started) { this.ctx.moveTo(screen.x, screen.y); started = true; }
          else { this.ctx.lineTo(screen.x, screen.y); }
        }
        this.ctx.stroke();
      }
      this.ctx.restore();
    }

    if (this.keyboardCursor) {
      const cursorCoords = view.map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(this.keyboardCursor, view.map.width, this.camera)
        : [this.keyboardCursor];
      for (const renderCoord of cursorCoords) {
        if (!this.camera.isHexVisible(renderCoord)) continue;
        const pixel = hexToPixel(renderCoord, this.camera.hexSize);
        const screen = this.camera.worldToScreen(pixel.x, pixel.y);
        drawKeyboardCursor(this.ctx, screen.x, screen.y, this.camera.hexSize * this.camera.zoom);
      }
    }

    this.drawTradeRouteLines(view);

    drawCities(this.ctx, view, this.camera, {
      reducedMotion: prefersReducedMotion(),
      nowMs: performance.now(),
    });

    if (view.viewerExists) {
      const nowMs = performance.now();
      const syncOverlay = this.generation !== this.lastSyncedGeneration
        || this.unitMovementAnimations.length > 0
        || this.overlayStale
        || this.pirateSpriteState.nextExpiryMs() !== null
        || this.unitDeathSnapshots.size > 0
        || this.pirateLandmarkDeathSnapshots.size > 0
        || this.spriteOverlay === null;
      if (syncOverlay) {
        const unitEntities = buildUnitEntities(
          view,
          movingUnitIds,
          this.selectedUnitId,
          this.pirateSpriteState,
          nowMs,
        );
        unitEntities.push(...buildUnitDeathEntities(this.unitDeathSnapshots, viewerId, nowMs));
        const movingUnitEntities = buildMovingUnitEntities(view, this.unitMovementAnimations, nowMs);
        const landmarkPresentationEntities = positionMovingPirateHeadquarters(
          pirateHeadquartersPresentation.entities,
          this.unitMovementAnimations,
          nowMs,
        );
        for (const [entityId, snapshot] of this.pirateLandmarkDeathSnapshots) {
          if (snapshot.expiresAtMs <= nowMs) continue;
          if (!landmarkPresentationEntities.some(entity => entity.id === entityId)) {
            landmarkPresentationEntities.push(snapshot.entity);
          }
        }
        const landmarkEntities = buildPirateHeadquartersSpriteEntities(
          landmarkPresentationEntities,
          this.pirateSpriteState,
          nowMs,
        );
        this.spriteOverlay?.sync(
          this.camera,
          [...unitEntities, ...movingUnitEntities, ...landmarkEntities],
          {
            width: view.map.width,
            wrapsHorizontally: view.map.wrapsHorizontally,
          },
          {
            isPinching: this.touchHandlerRef?.isPinching ?? false,
            reducedMotion: prefersReducedMotion(),
          },
          view.colorLookup,
        );
        this.lastSyncedGeneration = generationAtPaint;
        this.overlayStale = false;
      }
      drawPirateHeadquartersMapPresentation(
        this.ctx,
        { entities: pirateHeadquartersPresentation.entities, regions: [] },
        this.camera,
        view.map,
        this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
      drawLastStandHoldMarkers(this.ctx, unitPresentations, this.camera, view.map);
      drawBreachedCityMarkers(this.ctx, view.breachedCityMarkers, view.map, this.camera);
      drawUnitPresentations(
        this.ctx,
        unitPresentations,
        this.camera,
        view.map,
        view.colorLookup,
        this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
      drawUnitMovementAnimations(
        this.ctx,
        view,
        this.camera,
        this.unitMovementAnimations,
        nowMs,
        this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
    } else {
      this.spriteOverlay?.sync(
        this.camera,
        [],
        { width: view.map.width, wrapsHorizontally: view.map.wrapsHorizontally },
        { isPinching: false, reducedMotion: prefersReducedMotion() },
      );
    }

    if (this.isSupplyOverlayEnabled(viewerId) && view.supplyOverlay) {
      drawSupplyOverlay(
        this.ctx,
        view.supplyOverlay,
        view.map.width,
        view.map.height,
        this.camera,
        view.map.wrapsHorizontally,
      );
    }

    drawBorderTensionOverlay(
      this.ctx,
      view.borderTension,
      view.map.width,
      this.camera,
      view.map.wrapsHorizontally,
    );

    if (this.strategicLaunchPreview) {
      drawStrategicLaunchPreviewOverlay(
        this.ctx,
        this.strategicLaunchPreview,
        view.map.width,
        view.map.height,
        this.camera,
        view.map.wrapsHorizontally,
      );
    }

    if (view.viewerExists) {
      drawFogOfWar(
        this.ctx,
        view.tiles,
        view.map.width,
        view.map.height,
        this.camera,
        view.map.wrapsHorizontally,
        visibleTiles,
      );
    }

    this.drawFreightCourse(view);

    drawPirateHeadquartersMapPresentation(
      this.ctx,
      { entities: [], regions: pirateHeadquartersPresentation.regions },
      this.camera,
      view.map,
    );

    this.timeline.draw(this.ctx, this.camera, view.map, performance.now());
  }

  private advanceUnitMovements(nowMs: number): void {
    if (this.unitMovementAnimations.length === 0) return;
    const remaining: typeof this.unitMovementAnimations = [];
    const completedCallbacks: Array<() => void> = [];
    for (const animation of this.unitMovementAnimations) {
      const projectedUnit = this.renderView?.units[animation.unit.id];
      const orphaned = !animation.detachedFromState
        && (!projectedUnit || projectedUnit.owner !== animation.unit.owner);
      if (orphaned || nowMs - animation.startTime >= animation.duration) {
        if (this.movementAccent?.animation === animation) this.movementAccent = undefined;
        if (animation.onComplete) completedCallbacks.push(animation.onComplete);
      } else {
        remaining.push(animation);
      }
    }
    this.unitMovementAnimations = remaining;
    for (const cb of completedCallbacks) {
      if (this.disposed) break;
      try { cb(); } catch (error) { console.error('[render-loop] movement completion callback failed:', error); }
    }
  }

  private drawTradeRouteLines(view: MapRenderView): void {
    if (view.tradeRoutes.length === 0) return;
    this.ctx.save();
    this.ctx.setLineDash([6, 4]);
    this.ctx.lineWidth = Math.max(2, 1.5 * this.camera.zoom);
    this.ctx.strokeStyle = '#f4d583';
    for (const route of view.tradeRoutes) {
      this.drawTradeRouteSegment(route.from, route.to);
    }
    this.ctx.restore();
  }

  private drawFreightCourse(view: MapRenderView): void {
    const points = view.freightCourse?.points;
    if (!points?.length) return;
    this.ctx.save();
    this.ctx.setLineDash([6, 4]);
    this.ctx.strokeStyle = '#f4ecbd';
    this.ctx.lineWidth = 2.5;
    for (let i = 1; i < points.length; i++) {
      this.drawTradeRouteSegment(requireIndex(points, i - 1), requireIndex(points, i));
    }
    this.ctx.restore();
  }

  private drawTradeRouteSegment(from: HexCoord, to: HexCoord): void {
    const map = this.renderView?.map;
    const destination = map?.wrapsHorizontally ? nearestWrappedCoord(from, to, map.width) : to;
    for (const offset of this.visibleWrapOffsets([from, destination])) {
      const a = hexToPixel({ q: from.q + offset, r: from.r }, this.camera.hexSize);
      const b = hexToPixel({ q: destination.q + offset, r: destination.r }, this.camera.hexSize);
      const start = this.camera.worldToScreen(a.x, a.y);
      const end = this.camera.worldToScreen(b.x, b.y);
      this.ctx.beginPath();
      this.ctx.moveTo(start.x, start.y);
      this.ctx.lineTo(end.x, end.y);
      this.ctx.stroke();
    }
  }

  private visibleWrapOffsets(coords: readonly HexCoord[]): number[] {
    if (!this.renderView?.map.wrapsHorizontally || coords.length === 0) return [0];
    const width = this.renderView.map.width;
    const offsets = new Set<number>();
    for (const endpoint of [requireIndex(coords, 0), requireIndex(coords, coords.length - 1)]) {
      for (const copy of getHorizontalWrapRenderCoords(endpoint, width, this.camera)) {
        offsets.add(copy.q - endpoint.q);
      }
    }
    return Array.from(offsets).filter(offset =>
      coords.some(coord => this.camera.isHexVisible({ q: coord.q + offset, r: coord.r })),
    );
  }
}

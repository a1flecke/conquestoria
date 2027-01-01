import { requireIndex } from '@/kernel/record-entry';
import type { GameState, HexCoord, Unit } from '@/core/types';
import type { CurtainView } from '@/engine/views';
import { getVisibility, type ViewerCombatPresentation } from '@/domain/visibility';
import { Camera } from '@/application/view-models/camera';
import type { MapRenderer } from '@/application/ports';
import { drawHexMap, hasVisibleTerrainResource, drawRivers, drawRoads, drawMinorCivTerritory, drawHexHighlight, drawKeyboardCursor, shouldShowTerrainLabel } from './hex-renderer';
import { MINOR_CIV_DEFINITIONS } from '@/domain/civs';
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
import { getFreightCourseForViewer, type FreightCoursePresentation } from '@/application/view-models/tile-presentation';
import { createMovementAnimation, getMovingUnitIds, type UnitMovementAnimation } from './unit-movement-animation';
import { drawUnitMovementAnimations, getFishSchoolFrame, paintMovementAccent, selectMovementAccent, type MovementTerrainAccent } from './unit-movement-renderer';
import type { WonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import { SpriteOverlay } from './sprite-overlay';
import { buildUnitMapPresentations } from './unit-map-presentation';
import { CIVTYPE_TO_FACTION, civTypeToFaction } from './civilization-visual-family';
import { buildTerrainLabelSuppressionSet } from './terrain-label-presentation';
import { buildPirateHeadquartersMapPresentation, buildPirateHeadquartersSpriteEntities, drawPirateHeadquartersMapPresentation } from './pirate-headquarters-presentation';
import { PirateSpriteStateController, DEATH_STATE_MS } from './pirate-sprite-state';
import type { CombatResult } from '@/core/types';
import { getWorldPressurePresentationForViewer, type WorldPressurePresentation } from '@/systems/world-pressure-presentation';
import { getLoyaltyPressurePresentationForViewer, type LoyaltyPressurePresentation } from '@/systems/loyalty-pressure-presentation';
import { getReligionBadgePresentationForViewer, type ReligionBadgePresentation } from '@/systems/religion-badge-presentation';
import { drawAirDefenseOverlay } from './air-defense-overlay';
import { drawSupplyOverlay } from './supply-overlay-renderer';
import { drawBorderTensionOverlay } from './border-tension-overlay-renderer';
import { EMPTY_BORDER_TENSION_PRESENTATION, getBorderTensionPresentationForViewer, type BorderTensionPresentation } from '@/domain/diplomacy';
import { getSupplyOverlayPresentationForViewer, type SupplyOverlayPresentation } from '@/systems/supply-overlay-presentation';
import { drawStrategicLaunchPreviewOverlay } from './strategic-launch-overlay-renderer';
import type { StrategicLaunchPreviewPresentation } from '@/systems/strategic-launch-preview-presentation';
import { drawStampedeRouteOverlay } from './stampede-route-overlay';
import { getHerdRoutePresentationForViewer, type HerdRoutePresentation } from '@/systems/stampede-route-system';
import { getKnownAirDefenseProviders, type ResolvedAirDefenseProvider } from '@/systems/air-defense-system';

export { CIVTYPE_TO_FACTION, civTypeToFaction };

import {
  drawZoneOfControlChevrons,
  buildUnitEntities,
  buildUnitDeathEntities,
  buildMovingUnitEntities,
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

export {
  buildUnitEntities,
  buildMovingUnitEntities,
  positionMovingPirateHeadquarters,
  type HexHighlight,
  getHexHighlightStyle,
};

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
  /** DPR and CSS size the current backing store and camera viewport were built from; null until the first resize. */
  private appliedMetrics: AppliedCanvasMetrics | null = null;
  /** Releases the canvas-size observer (ResizeObserver, or the window-resize fallback). */
  private resizeObserverDisconnect: (() => void) | null = null;
  /** Releases the current device-pixel-ratio media query; re-armed whenever the ratio changes. */
  private dprQueryUnsubscribe: (() => void) | null = null;
  private terrainAtlasTier?: TerrainAtlasTier;
  private terrainVariants?: TerrainVariantSelector;
  private readonly coastalEdges = new CoastalEdgeCache();
  readonly camera: Camera;
  /** Timed effects. Private: enroll through `playEffect` so enrollment always invalidates. */
  private readonly timeline: AnimationSystem;
  private generation = 0;
  private seatRevision = 0;
  private curtainView: CurtainView | null = null;
  private readonly unsubscribers: Array<() => void> = [];
  private state: GameState | null = null;
  private freightCourse?: FreightCoursePresentation;
  // Computed once per setGameState (not per animation frame) -- see
  // getWorldPressurePresentationForViewer's own doc comment for the cost this avoids.
  private worldPressurePresentation: WorldPressurePresentation = { cityBadges: [], statusLinesByCivId: {} };
  private herdRoutePresentation: HerdRoutePresentation = { routes: [] };
  // #593 MR6: same per-setGameState caching convention as worldPressurePresentation above.
  private loyaltyPressurePresentation: LoyaltyPressurePresentation = { cityBadges: [] };
  // #594 MR7: same per-setGameState caching convention as worldPressurePresentation above.
  private religionBadgePresentation: ReligionBadgePresentation = { cityBadges: [] };
  /** Stopped, or running with optional queued RAF handle and deadline wake timer. */
  private schedule: LoopScheduleState = { kind: 'stopped' };
  private highlights: HexHighlight[] = [];
  private journeyPath: HexCoord[] | null = null;
  /** #1459: the keyboard map cursor; null when the player is not using the keyboard on the map. */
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
  /** Generation at the last DOM-overlay sync; null until the first sync. */
  private lastSyncedGeneration: number | null = null;
  /** Set when time-bound work (a death snapshot) retired and the overlay must drop it. */
  private overlayStale = false;
  /** Generation and bounded ambient regions from the previous paint; null until the first paint. */
  private lastPaint: LastPaintSnapshot | null = null;
  private fullPaintCount = 0;
  private ambientPaintCount = 0;
  private selectedUnitId: string | null = null;
  private selectedPirateFactionId: string | null = null;
  private airDefenseOverlayEnabledByViewer = new Map<string, boolean>();
  // Viewer-scoped and refreshed with each authoritative state commit, so render frames
  // reuse the same fog-safe provider list instead of rebuilding it from game state.
  private airDefenseOverlayProviders: ResolvedAirDefenseProvider[] = [];

  toggleAirDefenseOverlay(): boolean {
    const viewerId = this.state?.currentPlayer;
    if (!viewerId) return false;
    const enabled = !this.airDefenseOverlayEnabledByViewer.get(viewerId);
    this.airDefenseOverlayEnabledByViewer.set(viewerId, enabled);
    this.invalidate();
    return enabled;
  }

  isAirDefenseOverlayEnabled(viewerId = this.state?.currentPlayer): boolean {
    return viewerId !== undefined && this.airDefenseOverlayEnabledByViewer.get(viewerId) === true;
  }

  // #544 MR2: same per-viewer toggle convention as airDefenseOverlayEnabledByViewer
  // above -- each hot-seat player's overlay preference persists independently
  // across handoffs instead of one flag leaking between players.
  private supplyOverlayEnabledByViewer = new Map<string, boolean>();
  private supplyOverlayPresentation: SupplyOverlayPresentation = { tiles: [], sources: [] };
  // #1766: the disputed-radius overlay, recomputed with every published state like the other viewer presentations.
  private borderTensionPresentation: BorderTensionPresentation = EMPTY_BORDER_TENSION_PRESENTATION;

  toggleSupplyOverlay(): boolean {
    const viewerId = this.state?.currentPlayer;
    if (!viewerId) return false;
    const enabled = !this.supplyOverlayEnabledByViewer.get(viewerId);
    this.supplyOverlayEnabledByViewer.set(viewerId, enabled);
    if (enabled && this.state) {
      this.supplyOverlayPresentation = getSupplyOverlayPresentationForViewer(this.state, viewerId);
    }
    this.invalidate();
    return enabled;
  }

  isSupplyOverlayEnabled(viewerId = this.state?.currentPlayer): boolean {
    return viewerId !== undefined && this.supplyOverlayEnabledByViewer.get(viewerId) === true;
  }

  // Read-only geometry of what is drawn (the published state, its viewer, this camera); the e2e harness clicks on it.
  visibleHexCopies(coord: HexCoord): Array<{ x: number; y: number }> {
    return this.state && !this.curtainView ? getVisibleHexViewportCopies(this.state, this.camera, this.state.currentPlayer, coord) : [];
  }

  cityBadgeSlots(cityId: string, slot: CityBadgeSlot): CityBadgeSlotLayout[] {
    return this.state && !this.curtainView ? getVisibleCityBadgeSlots(this.state, this.camera, this.state.currentPlayer, cityId, slot) : [];
  }

  getCurtainView(): CurtainView | null { return this.curtainView; }
  getSeatRevision(): number { return this.seatRevision; }

  /** Tear down outgoing seat visuals, caches, pooled sprites and canvas pixels, publishing only `CurtainView` (#2471). */
  enterCurtain(curtain: CurtainView): void {
    this.curtainView = curtain;
    this.seatRevision++;
    this.selectedUnitId = null; this.selectedPirateFactionId = null; this.highlights = []; this.journeyPath = null;
    this.keyboardCursor = null; this.strategicLaunchPreview = null; this.freightCourse = undefined;
    this.worldPressurePresentation = { cityBadges: [], statusLinesByCivId: {} }; this.herdRoutePresentation = { routes: [] };
    this.loyaltyPressurePresentation = { cityBadges: [] }; this.religionBadgePresentation = { cityBadges: [] };
    this.airDefenseOverlayProviders = []; this.supplyOverlayPresentation = { tiles: [], sources: [] };
    this.borderTensionPresentation = EMPTY_BORDER_TENSION_PRESENTATION;
    this.unitDeathSnapshots.clear(); this.pirateLandmarkDeathSnapshots.clear(); this.pirateSpriteState.clear();
    this.timeline.clear(); this.unitMovementAnimations = []; this.movementAccent = undefined;
    this.camera.vx = 0; this.camera.vy = 0;
    this.spriteOverlay?.clear();
    const { width, height } = this.canvas.getBoundingClientRect();
    this.ctx.clearRect(0, 0, width, height);
    this.overlayStale = true; this.lastPaint = null;
    this.invalidate();
  }

  private strategicLaunchPreview: StrategicLaunchPreviewPresentation | null = null;

  /** #545 MR4: set by strategic-launch-flow.ts on stage-2 entry, cleared on
   * stage-2 exit (cancel, back, or advancing to stage 3) and on flow close. */
  setStrategicLaunchPreview(presentation: StrategicLaunchPreviewPresentation | null): void {
    this.strategicLaunchPreview = presentation;
    this.invalidate();
  }
  private pirateSpriteState = new PirateSpriteStateController();
  private unitDeathSnapshots = new Map<string, UnitDeathSnapshot>();
  private pirateLandmarkDeathSnapshots = new Map<string, {
    entity: ReturnType<typeof buildPirateHeadquartersMapPresentation>['entities'][number];
    expiresAtMs: number;
  }>();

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

  /** Brief "work" pulse for a unit that just performed its civilian action (e.g. a
   * trade-line unit delivering goods on route arrival) -- same transient mechanism
   * as applyCombatVisual's attack/hurt, just a different trigger. */
  applyDeliveryVisual(unitId: string, nowMs = performance.now()): void {
    if (this.curtainView) return;
    this.pirateSpriteState.apply({ type: 'work', entityId: unitId }, nowMs);
    this.invalidate();
  }

  applyCombatVisual(
    result: CombatResult,
    presentationOrNowMs?: ViewerCombatPresentation | number,
    nowMsArg?: number,
  ): void {
    if (this.curtainView) return;
    const presentation = typeof presentationOrNowMs === 'object' ? presentationOrNowMs : undefined;
    const nowMs = typeof presentationOrNowMs === 'number' ? presentationOrNowMs : (nowMsArg ?? performance.now());
    if (presentation && !presentation.attackerVisible && !presentation.defenderVisible) return;
    const filteredResult: CombatResult = presentation
      ? {
          ...result,
          attackerId: presentation.attackerVisible ? result.attackerId : '',
          defenderId: presentation.defenderVisible ? result.defenderId : '',
        }
      : result;
    this.pirateSpriteState.apply({ type: 'combat', ...filteredResult }, nowMs);
    this.invalidate();
    recordCombatDeathSnapshots(this.unitDeathSnapshots, this.state, result, presentation, nowMs);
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
    if (!options.destroyed || !this.state) return;
    const entity = buildPirateHeadquartersMapPresentation(
      this.state,
      this.state.currentPlayer,
      factionId,
    ).entities.find(candidate => candidate.factionId === factionId);
    if (entity) this.pirateLandmarkDeathSnapshots.set(entityId, { entity, expiresAtMs: nowMs + DEATH_STATE_MS });
  }

  setHighlights(highlights: HexHighlight[]): void {
    this.highlights = highlights;
    this.invalidate();
  }

  frameMovement(from: HexCoord, to: HexCoord, topInset: number): void {
    const map = this.state?.map;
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

  animateUnitMove(unit: Unit, path: HexCoord[], onComplete?: () => void, revealedTiles?: readonly HexCoord[]): void {
    this.queueUnitMovement(unit, path, onComplete, false, revealedTiles);
  }

  private disposed = false;

  private queueUnitMovement(
    unit: Unit, path: HexCoord[], onComplete: (() => void) | undefined, detachedFromState: boolean,
    revealedTiles?: readonly HexCoord[],
  ): void {
    if (this.disposed || this.curtainView) return;
    this.movementAccent = undefined;
    const superseded = this.unitMovementAnimations.filter(a => a.unit.id === unit.id).flatMap(a => (a.onComplete ? [a.onComplete] : []));
    this.unitMovementAnimations = this.unitMovementAnimations.filter(a => a.unit.id !== unit.id);
    if (!this.state || path.length < 2) {
      if (superseded.length > 0) this.invalidate();
      for (const cb of superseded) { try { cb(); } catch (error) { console.error('[render-loop] superseded movement callback failed:', error); } }
      onComplete?.();
      return;
    }
    const animation = { ...createMovementAnimation(unit, path, this.state.map), startTime: performance.now(), onComplete, detachedFromState };
    this.unitMovementAnimations.push(animation);
    if (!detachedFromState && unit.owner === this.state.currentPlayer && !this.suppressMovementAccent()) {
      this.movementAccent = selectMovementAccent(this.state, this.camera, animation, revealedTiles);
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

  /**
   * Slide a unit from its current position to `destination` in one step.
   * Used for boarding animations: the unit has already been removed from
   * game state (loaded onto the transport), so only the animation renders it.
   */
  animateUnitSlide(unit: Unit, destination: HexCoord): void {
    this.queueUnitMovement(unit, [unit.position, destination], undefined, true);
  }

  /**
   * Flash a teal expanding ring at `position` to signal a unit disembarking.
   * Skipped when the user prefers reduced motion.
   */
  animateUnitAppear(position: HexCoord): void {
    if (prefersReducedMotion()) return;
    this.playEffect('disembark-flash', 500, { coord: position });
  }

  /**
   * A Great General command's map effect (#889): one effect on each unit it touched and a larger one on the General,
   * in the General's crest colours. Reduced motion draws one steady ring per hex instead of any motion. Enrolled
   * through `playEffect`, so it wakes the renderer and completes on the wake timer like every other timed visual.
   */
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

  /** The only way to enroll a timed effect: enrollment wakes the renderer. */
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

  /** Monotonic count of canvas-visible input changes; the scheduler repaints when it moves. */
  get renderGeneration(): number {
    return this.generation;
  }

  /** Every canvas-visible input change lands here: bump the generation and make sure a frame is coming. */
  private invalidate(): void {
    this.generation++;
    this.requestFrame();
    this.armWakeTimer();
  }

  private requestFrame(): void {
    if (this.schedule.kind !== 'running' || this.schedule.frameId !== null) return;
    this.schedule.frameId = requestAnimationFrame(this.tick);
  }

  /** Release camera / asset / runtime-environment subscriptions and detach the sprite overlay. Safe to call more than once. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    this.timeline.clear();
    this.pirateSpriteState.clear();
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
      onCanvasAssetReady(() => this.invalidate()),
      // #1439: a runtime reduced-motion change alters canvas and DOM-sprite presentation, so it must
      // wake an idle loop. The paint reads the live preference, so one bounded repaint is enough.
      observeMediaQuery(REDUCED_MOTION_QUERY, () => {
        if (prefersReducedMotion()) this.movementAccent = undefined;
        this.invalidate();
      }),
    );
    this.timeline = new AnimationSystem();
    this.resizeCanvas();
    this.resizeObserverDisconnect = observeElementSize(canvas, () => this.onCanvasMetricsChanged());
    this.observeDevicePixelRatio();
    // Mount the sprite overlay — guarded for test environments without DOM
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

  /**
   * Bring the backing store, the context transform and the camera viewport in line with the canvas's
   * current CSS size and the current device pixel ratio, then repaint. `resizeCanvas` is a real canvas
   * input (a window resize, the HUD, the tests' forced repaint) and keeps the historical contract that
   * it always invalidates. The backing store itself is only re-sized when its effective device-pixel
   * size actually moved, so repeated calls never reallocate or compound the DPR scale. The observer
   * path additionally dedupes no-op notifications through `onCanvasMetricsChanged`.
   */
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
    // Assigning width/height clears the context transform, so re-apply the DPR scale whenever the
    // backing store was resized or the ratio itself moved. `setTransform` replaces rather than
    // compounds, so the canvas never ends up double-scaled.
    if (backingChanged || this.appliedMetrics?.dpr !== dpr) {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    // The camera works in CSS pixels, not device pixels.
    if (this.camera.width !== rect.width || this.camera.height !== rect.height) {
      this.camera.setViewport(rect.width, rect.height);
    }
    this.appliedMetrics = { dpr, cssWidth: rect.width, cssHeight: rect.height };
    this.invalidate();
  }

  /**
   * The canvas-size observer's dedupe. A ResizeObserver can fire with an unchanged content box (and
   * some engines fire once as soon as `observe` is called), so only a genuine CSS-size or DPR change is
   * forwarded to `resizeCanvas`. This is what keeps an untouched, idle campaign from repainting on a
   * no-op notification (#1439).
   */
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

  /**
   * Watch for a device-pixel-ratio change (a monitor move, browser zoom). The resolution media query is
   * pinned to the current ratio, so it is re-armed after every change; the change itself only resizes
   * the backing store. Nothing is scheduled while the ratio is unchanged.
   */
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

  setGameState(state: GameState): void {
    const prevKey = this.state ? (this.state.playthroughId ?? this.state.gameId ?? null) : null;
    const nextKey = state.playthroughId ?? state.gameId ?? null;
    let retiredCallbacks: Array<() => void> = [];
    if (prevKey !== null && nextKey !== null && prevKey !== nextKey) {
      this.unitDeathSnapshots.clear(); this.pirateLandmarkDeathSnapshots.clear(); this.pirateSpriteState.clear(); this.timeline.clear();
      this.airDefenseOverlayEnabledByViewer.clear(); this.supplyOverlayEnabledByViewer.clear(); this.highlights = []; this.journeyPath = null;
      this.selectedUnitId = null; this.keyboardCursor = null;
      this.supplyOverlayPresentation = { tiles: [], sources: [] }; this.strategicLaunchPreview = null; this.selectedPirateFactionId = null; this.overlayStale = true;
      retiredCallbacks = this.unitMovementAnimations.flatMap(a => (a.onComplete ? [a.onComplete] : []));
      this.unitMovementAnimations = [];
    }
    if (this.curtainView || (this.state && this.state.currentPlayer !== state.currentPlayer) || (prevKey !== null && nextKey !== null && prevKey !== nextKey)) {
      this.seatRevision++;
      this.movementAccent = undefined;
    }
    this.curtainView = null;
    const wrapWidth = state.map.wrapsHorizontally ? state.map.width : 0;
    const previousWrapWidth = this.state?.map.wrapsHorizontally ? this.state.map.width : 0;
    if (!this.terrainVariants || state.gameId !== this.state?.gameId || wrapWidth !== previousWrapWidth) {
      this.terrainVariants = createRegionalTerrainVariants(state.gameId, wrapWidth);
    }
    this.state = state;
    this.freightCourse = getFreightCourseForViewer(state, state.currentPlayer);
    this.worldPressurePresentation = getWorldPressurePresentationForViewer(state, state.currentPlayer);
    this.herdRoutePresentation = getHerdRoutePresentationForViewer(state, state.currentPlayer);
    this.loyaltyPressurePresentation = getLoyaltyPressurePresentationForViewer(state, state.currentPlayer);
    this.religionBadgePresentation = getReligionBadgePresentationForViewer(state, state.currentPlayer);
    this.airDefenseOverlayProviders = getKnownAirDefenseProviders(state, state.currentPlayer);
    this.borderTensionPresentation = getBorderTensionPresentationForViewer(state, state.currentPlayer);
    // #544 MR2: unlike the unconditional presentations above, this one can be
    // a full-territory-tile scan, so it's only recomputed when the current
    // viewer actually has the overlay toggled on.
    if (this.isSupplyOverlayEnabled(state.currentPlayer)) {
      this.supplyOverlayPresentation = getSupplyOverlayPresentationForViewer(state, state.currentPlayer);
    }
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

  /**
   * One scheduled frame: settle camera inertia, advance time-dependent work, paint, then decide
   * whether anything still needs frames. The generation is read before painting, so an
   * invalidation raised during the paint (or by a completion callback) is never erased: it keeps
   * the generation ahead of the snapshot and queues another frame.
   */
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

  /**
   * The regions an ambient-only frame may repaint, or null when this frame must be a full paint.
   * It is ambient-only exactly when the previous paint left every canvas input untouched (same
   * generation, so no camera, state, presentation, asset or size change since) and everything
   * time-bound is quiet, so the only thing that differs from the pixels already on screen is the
   * bounded ambient motion the previous paint reported (#1439 phase 3).
   */
  private ambientOnlyRegion(generation: number): readonly PaintBounds[] | null {
    const previous = this.lastPaint;
    if (!previous?.ambientRegion || !this.state || this.curtainView) return null;
    if (generation !== previous.generation || this.camera.isMoving()) return null;
    if (this.unitMovementAnimations.length > 0 || this.timeline.hasActive()) return null;
    if (this.overlayStale || this.pirateSpriteState.nextExpiryMs() !== null) return null;
    if (this.unitDeathSnapshots.size > 0 || this.pirateLandmarkDeathSnapshots.size > 0) return null;
    return previous.ambientRegion;
  }

  /**
   * Runs the unchanged full paint pipeline clipped to the ambient regions. The clip makes every
   * pixel outside them untouched (so the previous frame stays), and every pixel inside them is
   * produced by the same z-ordered draw sequence a full paint would run, so the result is
   * identical to a full paint at this instant.
   */
  private renderAmbientRegion(region: readonly PaintBounds[]): void {
    const dpr = window.devicePixelRatio || 1;
    this.ambientPaintCount++;
    this.ctx.save();
    this.ctx.beginPath();
    for (const bounds of region) {
      // Align outward to whole device pixels so antialiased edges are never half-clipped.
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

  /** Diagnostics: how many paints ran the whole canvas versus only the ambient regions. */
  get paintCounts(): { full: number; ambient: number } {
    return { full: this.fullPaintCount, ambient: this.ambientPaintCount };
  }

  /**
   * Earliest moment any timed work expires: a movement tween, a timed effect, a pirate death
   * snapshot or a sprite-state transient. Null when nothing is time-bound.
   */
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

  /** Schedule the wake for the next deadline. Completion must not depend on a frame being delivered. */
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

  /**
   * Time-driven lifecycle, separate from drawing: completes movement tweens and timed effects
   * (firing their callbacks exactly once) and retires expired pirate death snapshots. Runs at the
   * top of every paint and from the deadline wake, so skipping a paint can never strand it.
   */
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
    if (!this.state) return;
    // Read before advancing: a completion callback that invalidates must force the next sync.
    const generationAtPaint = this.generation;
    const now = performance.now();
    this.advance(now);
    const viewerId = this.state.currentPlayer;
    const viewerVisibility = this.state.civilizations[viewerId]?.visibility;
    const viewerTechs = new Set<string>(
      this.state.civilizations[viewerId]?.techState.completed ?? []
    );

    // Background
    this.ctx.fillStyle = '#1a1a2e';
    this.ctx.fillRect(0, 0, width, height);

    // Draw hex map
    const villagePositions = new Set(
      Object.values(this.state.tribalVillages).map(v => `${v.position.q},${v.position.r}`),
    );
    const beastLairGlyphs = this.state.beasts
      ? new Map(
          Object.values(this.state.beasts.lairs).map(lair => [
            `${lair.position.q},${lair.position.r}`,
            lair.status === 'slain' || lair.status === 'claimed' ? '🏆' : '🐾',
          ]),
        )
      : undefined;
    const movingUnitIds = new Set(getMovingUnitIds(this.unitMovementAnimations));
    const unitPresentations = viewerVisibility
      ? buildUnitMapPresentations(
          this.state,
          viewerId,
          viewerVisibility,
          movingUnitIds,
          this.selectedUnitId,
        )
      : [];
    const pirateHeadquartersPresentation = buildPirateHeadquartersMapPresentation(
      this.state,
      viewerId,
      this.selectedPirateFactionId,
    );
    const visibleTiles = collectVisibleMapTiles(this.state.map, this.camera, ambientRepaintRegion);
    this.terrainAtlasTier = selectTerrainAtlasTier(
      this.camera.hexSize * 2 * this.camera.zoom * (this.appliedMetrics?.dpr ?? 1), this.terrainAtlasTier,
    );
    let terrainLabelSuppressedCoords: ReadonlySet<string> | undefined;
    if (shouldShowTerrainLabel(this.camera.zoom)) {
      const movingVisibleCoords = viewerVisibility
        ? this.unitMovementAnimations.flatMap(animation => [animation.from, animation.to])
            .filter(coord => getVisibility(viewerVisibility, coord) !== 'unexplored')
        : [];
      terrainLabelSuppressedCoords = buildTerrainLabelSuppressionSet({
        state: this.state,
        viewerId,
        visibleUnitCoords: [
          ...unitPresentations.map(presentation => presentation.coord),
          ...movingVisibleCoords,
          ...pirateHeadquartersPresentation.entities.map(entity => entity.coord),
        ],
        villagePositions,
        beastLairPositions: new Set(beastLairGlyphs?.keys() ?? []),
        viewerTechs,
        visibleTiles,
      });
    }
    const completedTechsByCiv = Object.fromEntries(
      Object.entries(this.state.civilizations).map(([id, civ]) => [id, civ.techState.completed]),
    );
    if (this.movementAccent && this.suppressMovementAccent()) this.movementAccent = undefined;
    const fish = this.movementAccent?.water?.kind === 'fish'
      ? getFishSchoolFrame(this.state, viewerVisibility, this.movementAccent, now) : undefined;
    if (fish === null) this.movementAccent = undefined;
    drawHexMap(
      this.ctx,
      this.state.map,
      this.camera,
      villagePositions,
      beastLairGlyphs,
      viewerId,
      viewerVisibility,
      viewerTechs,
      terrainLabelSuppressedCoords,
      this.state.turn,
      completedTechsByCiv,
      ambientRepaintRegion,
      visibleTiles,
      this.terrainAtlasTier,
      this.coastalEdges,
      this.terrainVariants,
      fish ?? undefined,
    );
    // Draw rivers
    drawRivers(this.ctx, this.state.map, this.camera, viewerVisibility);

    const cityTileKeys = new Set(Object.values(this.state.cities).map(city => hexKey(city.position)));
    if (this.movementAccent?.deer) {
      const key = hexKey(this.movementAccent.anchor);
      if (viewerVisibility && getVisibility(viewerVisibility, this.movementAccent.anchor) === 'visible') {
        const resource = this.state.map.tiles[key]?.resource;
        if (cityTileKeys.has(key) || villagePositions.has(key) || beastLairGlyphs?.has(key)
          || (resource && hasVisibleTerrainResource(resource, viewerTechs))
          || unitPresentations.some(unit => hexKey(unit.coord) === key)
          || pirateHeadquartersPresentation.entities.some(entity => hexKey(entity.coord) === key)) {
          this.movementAccent = undefined;
        }
      }
    }
    if (this.movementAccent && this.movementAccent.water?.kind !== 'fish' && !paintMovementAccent(
      this.ctx, this.state, this.camera.hexSize * this.camera.zoom, viewerVisibility, this.movementAccent, now,
    )) this.movementAccent = undefined;

    // Draw roads (overlay, drawn under units — see drawUnits below)
    // Include both ends of a road near the viewport so seam pairs keep their original draw order.
    const roadTiles = collectVisibleMapTiles(
      this.state.map, this.camera, ambientRepaintRegion, 2 * this.camera.hexSize * this.camera.zoom,
    );
    drawRoads(this.ctx, this.state.map, this.camera, cityTileKeys, viewerVisibility, completedTechsByCiv, ambientRepaintRegion, roadTiles);
    if (this.isAirDefenseOverlayEnabled(viewerId)) {
      drawAirDefenseOverlay(this.ctx, this.camera, this.state.map, this.airDefenseOverlayProviders);
    }
    drawStampedeRouteOverlay(this.ctx, this.camera, this.herdRoutePresentation.routes);

    // Draw minor civ territory
    for (const mc of Object.values(this.state.minorCivs)) {
      if (mc.isDestroyed) continue;
      const city = this.state.cities[mc.cityId];
      if (!city) continue;
      const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
      if (!def) continue;
      drawMinorCivTerritory(
        this.ctx,
        city.position,
        def.color,
        this.camera,
        this.state.map.width,
        this.state.map.wrapsHorizontally,
        viewerVisibility,
        viewerId,
        mc.id,
        this.state.map.height,
      );
    }

    // Draw movement/attack highlights (behind units and cities)
    for (const highlight of this.highlights) {
      if (!isInMapBounds(this.state.map, highlight.coord)) continue;
      const renderCoords = this.state.map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(highlight.coord, this.state.map.width, this.camera)
        : [highlight.coord];

      const terrain = this.state.map.tiles[hexKey(highlight.coord)]?.terrain;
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

    // Draw journey path overlay. Seam-crossing steps are unwrapped into a
    // pixel-continuous polyline, then drawn once per visible wrap copy.
    if (this.journeyPath && this.journeyPath.length >= 2) {
      const renderPath: HexCoord[] = [requireIndex(this.journeyPath, 0)];
      for (let i = 1; i < this.journeyPath.length; i++) {
        renderPath.push(
          this.state.map.wrapsHorizontally
            ? nearestWrappedCoord(requireIndex(renderPath, i - 1), requireIndex(this.journeyPath, i), this.state.map.width)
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

    // #1459: keyboard cursor ring -- a dark under-stroke plus a bright stroke so it reads on any terrain.
    if (this.keyboardCursor) {
      const cursorCoords = this.state.map.wrapsHorizontally
        ? getHorizontalWrapRenderCoords(this.keyboardCursor, this.state.map.width, this.camera)
        : [this.keyboardCursor];
      for (const renderCoord of cursorCoords) {
        if (!this.camera.isHexVisible(renderCoord)) continue;
        const pixel = hexToPixel(renderCoord, this.camera.hexSize);
        const screen = this.camera.worldToScreen(pixel.x, pixel.y);
        drawKeyboardCursor(this.ctx, screen.x, screen.y, this.camera.hexSize * this.camera.zoom);
      }
    }

    // Keep the route behind city names and separate from empire and water colors.
    this.drawTradeRouteLines(viewerId);

    // Draw cities
    drawCities(this.ctx, this.state, this.camera, viewerId, {
      reducedMotion: prefersReducedMotion(),
      nowMs: performance.now(),
      worldPressurePresentation: this.worldPressurePresentation,
      loyaltyPressurePresentation: this.loyaltyPressurePresentation,
      religionBadgePresentation: this.religionBadgePresentation,
    });

    // Prepare and draw units. Static high-zoom stacks may use DOM; movement stays Canvas below fog.
    if (viewerVisibility) {
      const colorLookup: Record<string, string> = { barbarian: '#8b4513' };
      for (const [id, civ] of Object.entries(this.state.civilizations)) {
        colorLookup[id] = civ.color;
      }
      // Add minor civ colors
      for (const mc of Object.values(this.state.minorCivs)) {
        const def = MINOR_CIV_DEFINITIONS.find(d => d.id === mc.definitionId);
        if (def) colorLookup[mc.id] = def.color;
      }
      const nowMs = performance.now();
      // The DOM overlay's entity set only changes with an input (generation) or while a movement
      // tween is live. A frame kept alive purely by an ambient canvas animation reuses the last
      // sync (its active ids still gate the canvas draws) instead of rewriting the DOM.
      const syncOverlay = this.generation !== this.lastSyncedGeneration
        || this.unitMovementAnimations.length > 0
        || this.overlayStale
        || this.pirateSpriteState.nextExpiryMs() !== null
        || this.unitDeathSnapshots.size > 0
        || this.pirateLandmarkDeathSnapshots.size > 0
        || this.spriteOverlay === null;
      if (syncOverlay) {
      const unitEntities = buildUnitEntities(
        this.state,
        viewerId,
        viewerVisibility,
        movingUnitIds,
        this.selectedUnitId,
        this.pirateSpriteState,
        nowMs,
      );
      unitEntities.push(...buildUnitDeathEntities(this.state, this.unitDeathSnapshots, viewerId, nowMs));
      const movingUnitEntities = buildMovingUnitEntities(
        this.state,
        this.unitMovementAnimations,
        nowMs,
        colorLookup,
        viewerVisibility,
      );
      const landmarkPresentationEntities = positionMovingPirateHeadquarters(
        this.state,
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
        this.state,
        landmarkPresentationEntities,
        this.pirateSpriteState,
        nowMs,
      );
      this.spriteOverlay?.sync(
        this.camera,
        [...unitEntities, ...movingUnitEntities, ...landmarkEntities],
        {
          width: this.state.map.width,
          wrapsHorizontally: this.state.map.wrapsHorizontally,
        },
        {
          isPinching: this.touchHandlerRef?.isPinching ?? false,
          reducedMotion: prefersReducedMotion(),
        },
        colorLookup,
      );
      this.lastSyncedGeneration = generationAtPaint;
      this.overlayStale = false;
      }
      drawPirateHeadquartersMapPresentation(
        this.ctx,
        { entities: pirateHeadquartersPresentation.entities, regions: [] },
        this.camera,
        this.state.map,
        this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
      drawLastStandHoldMarkers(this.ctx, unitPresentations, this.camera, this.state);
      drawBreachedCityMarkers(
        this.ctx,
        this.state,
        this.camera,
        viewerId,
        coord => getVisibility(viewerVisibility, coord) === 'visible',
      );
      drawUnitPresentations(
        this.ctx,
        unitPresentations,
        this.camera,
        this.state,
        colorLookup,
        this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
      drawUnitMovementAnimations(
        this.ctx, this.state, this.camera, this.unitMovementAnimations, nowMs,
        colorLookup, viewerVisibility, this.spriteOverlay?.getActiveIds() ?? new Set(),
      );
    } else {
      this.spriteOverlay?.sync(
        this.camera,
        [],
        { width: this.state.map.width, wrapsHorizontally: this.state.map.wrapsHorizontally },
        { isPinching: false, reducedMotion: prefersReducedMotion() },
      );
    }

    // Draw the toggleable supply overlay (#544 MR2), before fog so fog's own
    // dimming still reads correctly over any tile the overlay covers.
    if (this.isSupplyOverlayEnabled(viewerId)) {
      drawSupplyOverlay(
        this.ctx,
        this.supplyOverlayPresentation,
        this.state.map.width,
        this.state.map.height,
        this.camera,
        this.state.map.wrapsHorizontally,
      );
    }

    drawBorderTensionOverlay(
      this.ctx,
      this.borderTensionPresentation,
      this.state.map.width,
      this.camera,
      this.state.map.wrapsHorizontally,
    );

    // #545 MR4: the strategic-launch stage-2 target/preview overlay, same
    // before-fog placement as the supply overlay above.
    if (this.strategicLaunchPreview) {
      drawStrategicLaunchPreviewOverlay(
        this.ctx,
        this.strategicLaunchPreview,
        this.state.map.width,
        this.state.map.height,
        this.camera,
        this.state.map.wrapsHorizontally,
      );
    }

    // Draw fog of war
    if (viewerVisibility) {
      drawFogOfWar(
        this.ctx,
        viewerVisibility,
        this.state.map.width,
        this.state.map.height,
        this.camera,
        this.state.map.wrapsHorizontally,
        visibleTiles,
      );
    }
    this.drawFreightCourse();

    drawPirateHeadquartersMapPresentation(
      this.ctx,
      { entities: [], regions: pirateHeadquartersPresentation.regions },
      this.camera,
      this.state.map,
    );

    // Draw animations (world-anchored: screen position derives from the camera each frame)
    this.timeline.draw(this.ctx, this.camera, this.state.map, performance.now());

  }

  /** Retire finished or orphaned movement tweens and fire their callbacks exactly once (#1039). */
  private advanceUnitMovements(nowMs: number): void {
    if (this.unitMovementAnimations.length === 0) return;
    const remaining: typeof this.unitMovementAnimations = [];
    const completedCallbacks: Array<() => void> = [];
    for (const animation of this.unitMovementAnimations) {
      const authoritativeUnit = this.state?.units[animation.unit.id];
      const orphaned = !animation.detachedFromState
        && (!authoritativeUnit || authoritativeUnit.owner !== animation.unit.owner);
      // A finished animation must still fire its completion callback even when it was never
      // drawn (unexplored destination) -- several callers `await` it or advance focus from it.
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

  private drawTradeRouteLines(viewerId: string): void {
    if (!this.state?.marketplace?.tradeRoutes.length) return;
    const playerCiv = this.state.civilizations[viewerId];
    if (!playerCiv) return;

    this.ctx.save();
    this.ctx.setLineDash([6, 4]);
    this.ctx.lineWidth = Math.max(2, 1.5 * this.camera.zoom);
    this.ctx.strokeStyle = '#f4d583';

    for (const route of this.state.marketplace.tradeRoutes) {
      const fromCity = this.state.cities[route.fromCityId];
      const toCity   = this.state.cities[route.toCityId];
      if (!fromCity || !toCity) continue;
      if (fromCity.owner !== viewerId) continue; // privacy: only show own routes
      if (this.freightCourse && this.freightCourse.routeId === route.id) continue;

      // Both endpoints must be at least fog-seen
      const fromVis = getVisibility(playerCiv.visibility, fromCity.position);
      const toVis   = getVisibility(playerCiv.visibility, toCity.position);
      if (fromVis === 'unexplored' || toVis === 'unexplored') continue;

      this.drawTradeRouteSegment(fromCity.position, toCity.position);
    }

    this.ctx.restore();
  }

  private drawFreightCourse(): void {
    const points = this.freightCourse?.points;
    if (!points?.length) return;
    this.ctx.save();
    this.ctx.setLineDash([6, 4]);
    this.ctx.strokeStyle = '#f4ecbd';
    this.ctx.lineWidth = 2.5;
    for (let i = 1; i < points.length; i++) this.drawTradeRouteSegment(requireIndex(points, i - 1), requireIndex(points, i));
    this.ctx.restore();
  }

  private drawTradeRouteSegment(from: HexCoord, to: HexCoord): void {
    const map = this.state?.map;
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

  /**
   * Wrap offsets (multiples of map width, applied to q) under which at least
   * one of `coords` lands on screen. Always [0] for non-wrapping maps, so
   * callers can share one code path.
   */
  private visibleWrapOffsets(coords: readonly HexCoord[]): number[] {
    if (!this.state?.map.wrapsHorizontally || coords.length === 0) return [0];
    const width = this.state.map.width;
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

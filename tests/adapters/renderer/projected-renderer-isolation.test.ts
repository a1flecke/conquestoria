// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createMapRenderViewCache, projectMapRenderView } from '@/application/view-models/map-render-view';
import { RenderLoop } from '@/adapters/renderer/render-loop';
import { DEATH_STATE_MS } from '@/adapters/renderer/pirate-sprite-state';
import { onCanvasAssetReady } from '@/adapters/renderer/canvas-asset-ready';
import { spriteCache } from '@/adapters/renderer/sprites/sprite-loader';
import { hexKey } from '@/kernel/hex-utils';
import { buildCurtainView } from '@/engine/views';
import type { GameState } from '@/core/types';
import { owned } from '../../helpers/owned-state';

interface RecordedCanvas {
  canvas: HTMLCanvasElement;
  mount: HTMLDivElement;
  operations: string[];
  clearRectCalls: Array<{ x: number; y: number; width: number; height: number }>;
  fillTexts: string[];
  ctx: CanvasRenderingContext2D;
}

function createRecordingCanvas(width = 800, height = 600): RecordedCanvas {
  const mount = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  });
  mount.appendChild(canvas);
  document.body.appendChild(mount);

  const operations: string[] = [];
  const clearRectCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
  const fillTexts: string[] = [];

  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    font: '12px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowColor: '',
    shadowBlur: 0,
    save: () => { operations.push('save'); },
    restore: () => { operations.push('restore'); },
    setTransform: () => {},
    transform: () => {},
    scale: () => {},
    translate: (x: number, y: number) => { operations.push(`translate:${Math.round(x)},${Math.round(y)}`); },
    rotate: () => {},
    beginPath: () => { operations.push('beginPath'); },
    closePath: () => { operations.push('closePath'); },
    moveTo: (x: number, y: number) => { operations.push(`moveTo:${Math.round(x)},${Math.round(y)}`); },
    lineTo: (x: number, y: number) => { operations.push(`lineTo:${Math.round(x)},${Math.round(y)}`); },
    bezierCurveTo: () => { operations.push('bezierCurveTo'); },
    arc: (x: number, y: number, r: number) => { operations.push(`arc:${Math.round(x)},${Math.round(y)},${Math.round(r)}`); },
    ellipse: () => { operations.push('ellipse'); },
    rect: (x: number, y: number, w: number, h: number) => { operations.push(`rect:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`); },
    clip: () => {},
    fill: () => { operations.push(`fill:${ctx.fillStyle}`); },
    stroke: () => { operations.push(`stroke:${ctx.strokeStyle}`); },
    fillRect: (x: number, y: number, w: number, h: number) => {
      operations.push(`fillRect:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}:${ctx.fillStyle}`);
    },
    clearRect: (x: number, y: number, w: number, h: number) => {
      clearRectCalls.push({ x, y, width: w, height: h });
      operations.push(`clearRect:${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`);
    },
    fillText: (text: string) => {
      fillTexts.push(text);
      operations.push(`text:${text}`);
    },
    measureText: (text: string) => ({ width: text.length * 4 }),
    drawImage: () => { operations.push('drawImage'); },
    setLineDash: () => {},
    createLinearGradient: () => ({ addColorStop: () => {} }),
  } as unknown as CanvasRenderingContext2D;

  canvas.getContext = (() => ctx) as unknown as typeof canvas.getContext;
  return { canvas, mount, operations, clearRectCalls, fillTexts, ctx };
}

function renderOnce(loop: RenderLoop): void {
  (loop as unknown as { render: () => void }).render();
}

class StubPath2D {
  moveTo(): void {}
  lineTo(): void {}
  bezierCurveTo(): void {}
  arc(): void {}
  ellipse(): void {}
  closePath(): void {}
  addPath(): void {}
}

let deferImageLoads = false;
const pendingImages: Array<{ onload: (() => void) | null; onerror: (() => void) | null; src: string }> = [];

class TestImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private _src = '';
  set src(value: string) {
    this._src = value;
    if (deferImageLoads) {
      pendingImages.push(this);
    } else {
      queueMicrotask(() => { this.onerror?.(); });
    }
  }
  get src(): string {
    return this._src;
  }
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeAll(() => {
  vi.stubGlobal('Path2D', StubPath2D);
  vi.stubGlobal('Image', TestImage);
  URL.createObjectURL = vi.fn(() => 'blob:mock-sprite');
  URL.revokeObjectURL = vi.fn();
});

afterAll(() => {
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.unstubAllGlobals();
});

const activeLoops: RenderLoop[] = [];
afterEach(() => {
  for (const loop of activeLoops.splice(0)) {
    loop.dispose();
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('projected map renderer isolation (#2472 / M3.5)', () => {
  it('fails closed when the viewer is missing or unknown (no observer fallback)', () => {
    const state = createNewGame(undefined, 'm35-fail-closed', 'small');
    const view = projectMapRenderView(state, undefined, { viewerId: 'unknown-observer' });

    expect(view.viewerExists).toBe(false);
    expect(Object.keys(view.tiles)).toEqual([]);
    expect(Object.keys(view.units)).toEqual([]);
    expect(view.cities).toEqual([]);
    expect(view.rivers).toEqual([]);
    expect(view.minorCivTerritories).toEqual([]);
    expect(view.tradeRoutes).toEqual([]);
    expect(view.assetDemand.items).toEqual([]);

    const rec = createRecordingCanvas();
    const loop = new RenderLoop(rec.canvas);
    activeLoops.push(loop);
    loop.setRenderView(view);
    loop.camera.isHexVisible = () => true;
    loop.camera.zoom = 2;
    rec.operations.length = 0;
    rec.fillTexts.length = 0;
    renderOnce(loop);

    expect(rec.fillTexts).toEqual([]);
    expect(rec.mount.querySelectorAll('[data-entity-id]').length).toBe(0);
  });

  it('keeps canvas draw operations and sprite asset demand invariant under unseen roads, unseen cities, unseen units, and tech-blocked resources', () => {
    const state = createNewGame(undefined, 'm35-invariance', 'small');
    const playerVis = owned(owned(state.civilizations, 'player'), 'visibility');
    const allKeys = Object.keys(state.map.tiles);
    const visibleKey = allKeys.find(key => playerVis.tiles[key] === 'visible');
    const unexploredKeys = allKeys.filter(key => (playerVis.tiles[key] ?? 'unexplored') === 'unexplored');
    expect(visibleKey !== undefined).toBe(true);
    expect(unexploredKeys.length).toBeGreaterThanOrEqual(2);

    const vKey = visibleKey!;
    const uKey1 = unexploredKeys[0]!;
    const uKey2 = unexploredKeys[1]!;

    // Ensure Seat A does NOT have bronze-working (the enabling tech for iron).
    owned(state.civilizations, 'player').techState.completed = [];
    owned(state.map.tiles, vKey).resource = null;

    const requestSpy = vi.spyOn(spriteCache, 'request');

    const beforeView = projectMapRenderView(state, undefined, { viewerId: 'player' });
    const recBefore = createRecordingCanvas();
    const loopBefore = new RenderLoop(recBefore.canvas);
    activeLoops.push(loopBefore);
    loopBefore.setRenderView(beforeView);
    loopBefore.camera.centerOn(state.map.tiles[vKey]!.coord);
    recBefore.operations.length = 0;
    renderOnce(loopBefore);
    const beforeOps = [...recBefore.operations];
    const beforeRequests = requestSpy.mock.calls.map(call => `${call[0]}:${call[1]}`);

    // Mutate unseen state behind fog + add a tech-blocked resource on the visible tile.
    owned(state.map.tiles, uKey1).hasRoad = true;
    owned(state.map.tiles, uKey2).hasRoad = true;
    const hiddenCity = foundCity('ai-1', state.map.tiles[uKey1]!.coord, state.map, state.idCounters);
    hiddenCity.productionQueue = ['catapult'];
    state.cities[hiddenCity.id] = hiddenCity;
    owned(state.civilizations, 'ai-1').cities.push(hiddenCity.id);
    const hiddenUnit = createUnit('catapult', 'ai-1', state.map.tiles[uKey2]!.coord, state.idCounters);
    state.units[hiddenUnit.id] = hiddenUnit;
    owned(state.map.tiles, vKey).resource = 'iron';

    requestSpy.mockClear();
    const afterView = projectMapRenderView(state, undefined, { viewerId: 'player' });
    const recAfter = createRecordingCanvas();
    const loopAfter = new RenderLoop(recAfter.canvas);
    activeLoops.push(loopAfter);
    loopAfter.setRenderView(afterView);
    loopAfter.camera.centerOn(state.map.tiles[vKey]!.coord);
    recAfter.operations.length = 0;
    renderOnce(loopAfter);
    const afterOps = [...recAfter.operations];
    const afterRequests = requestSpy.mock.calls.map(call => `${call[0]}:${call[1]}`);

    expect(afterOps).toEqual(beforeOps);
    expect(afterRequests).toEqual(beforeRequests);
    expect(afterRequests.some(req => req.startsWith('catapult:'))).toBe(false);
    expect(afterView.assetDemand.items.some(item => item.id === 'catapult')).toBe(false);
    expect(afterView.tiles[vKey]?.resource).toBeNull();
  });

  it('paints known units, remembered fogged cities, and visible M3.3 death snapshots (and expires them) without raw unit lookups or hidden unit asset loads', () => {
    const state = createNewGame(undefined, 'm35-death-and-fog', 'small');
    const playerVis = owned(owned(state.civilizations, 'player'), 'visibility');
    const visibleKey = Object.keys(state.map.tiles).find(key => playerVis.tiles[key] === 'visible')!;
    const visibleCoord = state.map.tiles[visibleKey]!.coord;
    const unexploredKey = Object.keys(state.map.tiles).find(key => (playerVis.tiles[key] ?? 'unexplored') === 'unexplored')!;
    const unexploredCoord = state.map.tiles[unexploredKey]!.coord;
    const fogKey = Object.keys(state.map.tiles).find(key => key !== visibleKey && key !== unexploredKey)!;
    const fogCoord = state.map.tiles[fogKey]!.coord;

    // Remembered fogged city whose live version has changed.
    const fogCity = foundCity('ai-1', fogCoord, state.map, state.idCounters);
    fogCity.name = 'Secret Live Fortress';
    fogCity.population = 12;
    fogCity.productionQueue = ['catapult'];
    state.cities[fogCity.id] = fogCity;
    owned(state.civilizations, 'ai-1').cities.push(fogCity.id);
    playerVis.tiles[fogKey] = 'fog';
    playerVis.lastSeen ??= {};
    playerVis.lastSeen[fogKey] = {
      coord: { ...fogCoord },
      terrain: 'plains',
      elevation: 'lowland',
      resource: null,
      improvement: 'none',
      improvementTurnsLeft: 0,
      owner: 'ai-1',
      hasRiver: false,
      wonder: null,
      city: { id: fogCity.id, name: 'Old Port', owner: 'ai-1', population: 3 },
    };

    // Visible enemy archer + hidden enemy knight.
    const visibleEnemy = createUnit('archer', 'ai-1', visibleCoord, state.idCounters);
    const hiddenEnemy = createUnit('knight', 'ai-1', unexploredCoord, state.idCounters);
    state.units[visibleEnemy.id] = visibleEnemy;
    state.units[hiddenEnemy.id] = hiddenEnemy;

    const rec = createRecordingCanvas();
    const loop = new RenderLoop(rec.canvas);
    activeLoops.push(loop);
    loop.camera.isHexVisible = () => true;
    loop.camera.zoom = 2;

    const requestSpy = vi.spyOn(spriteCache, 'request');

    // Remove the visible enemy from live state (simulating death already committed before combat visuals).
    delete state.units[visibleEnemy.id];
    const postDeathView = projectMapRenderView(state, undefined, { viewerId: 'player' });
    loop.setRenderView(postDeathView);

    const nowMs = 10_000;
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(nowMs);

    // Visible M3.3 combat presentation provides killed defender snapshot; hidden combat must be ignored.
    loop.applyCombatVisual(
      {
        attackerId: 'player-attacker',
        defenderId: visibleEnemy.id,
        attackerSurvived: true,
        defenderSurvived: false,
      },
      {
        viewerId: 'player',
        attackerVisible: true,
        defenderVisible: true,
        attacker: { visible: true, ownerId: 'player', type: 'warrior', position: visibleCoord },
        defender: { visible: true, ownerId: 'ai-1', type: 'archer', position: visibleCoord },
      },
      nowMs,
    );
    loop.applyCombatVisual(
      {
        attackerId: 'ai-attacker',
        defenderId: hiddenEnemy.id,
        attackerSurvived: true,
        defenderSurvived: false,
      },
      {
        viewerId: 'player',
        attackerVisible: false,
        defenderVisible: false,
        attacker: { visible: false, ownerId: null, type: null, position: null },
        defender: { visible: false, ownerId: null, type: null, position: null },
      },
      nowMs,
    );

    renderOnce(loop);

    // Remembered fog city painted from last-seen data, not live secret city.
    expect(rec.fillTexts).toContain('Old Port (3)');
    expect(rec.fillTexts).not.toContain('Secret Live Fortress (12)');

    // Visible killed archer paints its death snapshot; hidden knight has zero overlay/asset activity.
    const deathNode = rec.mount.querySelector(`[data-entity-id="${visibleEnemy.id}"]`)?.firstElementChild;
    expect(deathNode?.getAttribute('data-state')).toBe('death');
    expect(rec.mount.querySelector(`[data-entity-id="${hiddenEnemy.id}"]`)).toBeNull();
    expect(requestSpy.mock.calls.some(call => call[0] === 'knight')).toBe(false);

    // Advance past DEATH_STATE_MS and confirm death snapshot expires cleanly.
    nowSpy.mockReturnValue(nowMs + DEATH_STATE_MS + 100);
    renderOnce(loop);
    expect(rec.mount.querySelector(`[data-entity-id="${visibleEnemy.id}"]`)).toBeNull();
  });

  it('clears canvas pixels, sprite overlay, caches, and drops late sprite loads across curtain and seat switch', async () => {
    const state = createNewGame(undefined, 'm35-curtain-epoch', 'small');
    const rec = createRecordingCanvas(640, 480);
    const loop = new RenderLoop(rec.canvas);
    activeLoops.push(loop);
    loop.camera.isHexVisible = () => true;
    loop.camera.zoom = 2;

    const seatAView = projectMapRenderView(state, undefined, { viewerId: 'player' });
    loop.setRenderView(seatAView);
    renderOnce(loop);
    expect(rec.mount.querySelectorAll('[data-entity-id]').length).toBeGreaterThan(0);

    // Intercept Image creation to simulate an in-flight sprite load that completes AFTER curtain.
    const OriginalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await new Promise(resolve => setTimeout(resolve, 0));
    pendingImages.length = 0;
    deferImageLoads = true;

    const assetReadySpy = vi.fn();
    const unsubReady = onCanvasAssetReady(assetReadySpy);

    try {
      const uniqueCivId = 'seat-a-late-test-civ';
      spriteCache.registerCiv(uniqueCivId, '#336699');
      const requestPromise = spriteCache.request('granary', uniqueCivId);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(pendingImages.length).toBeGreaterThan(0);

      const epochBeforeCurtain = spriteCache.getViewerEpoch();
      rec.clearRectCalls.length = 0;

      // Enter handoff curtain: clears pixels, overlay, caches, and advances viewerEpoch.
      loop.enterCurtain(buildCurtainView(state, 'ai-1'));

      expect(spriteCache.getViewerEpoch()).toBe(epochBeforeCurtain + 1);
      expect(rec.clearRectCalls).toEqual([{ x: 0, y: 0, width: 640, height: 480 }]);
      expect(rec.mount.querySelectorAll('[data-entity-id]').length).toBe(0);

      // Late Seat A sprite load now completes while curtained — MUST be dropped and NOT announce ready.
      for (const img of pendingImages.splice(0)) {
        img.onload?.();
      }
      await requestPromise;

      expect(assetReadySpy).toHaveBeenCalledTimes(0);
      expect(spriteCache.getBuilding('granary', uniqueCivId)).toBeNull();

      // Switch to Seat B: renders only Seat B entities and can still load its own authorized sprites.
      const seatBView = projectMapRenderView(state, undefined, { viewerId: 'ai-1' });
      loop.setRenderView(seatBView);
      renderOnce(loop);

      const seatBUnitIds = new Set(Object.keys(seatBView.units));
      const seatAUnitIds = new Set(Object.keys(seatAView.units));
      const renderedEntityIds = [...rec.mount.querySelectorAll('[data-entity-id]')]
        .map(el => el.getAttribute('data-entity-id') ?? '');
      for (const id of renderedEntityIds) {
        if (seatAUnitIds.has(id) && !seatBUnitIds.has(id)) {
          throw new Error(`Leaked Seat A unit entity into Seat B overlay: ${id}`);
        }
      }
      expect(renderedEntityIds.some(id => seatBUnitIds.has(id))).toBe(true);
    } finally {
      deferImageLoads = false;
      for (const img of pendingImages.splice(0)) {
        img.onerror?.();
      }
      unsubReady();
      vi.stubGlobal('fetch', OriginalFetch);
    }
  });

  it('reuses cached tiles on warm frames and incrementally rebuilds only dirty tiles on single-tile updates', () => {
    const state = createNewGame(undefined, 'm35-warm-frame', 'small');
    const cache = createMapRenderViewCache();

    const cold = projectMapRenderView(state, cache, { viewerId: 'player' });
    const totalExplored = Object.keys(cold.tiles).length;
    expect(totalExplored).toBeGreaterThan(0);

    // Untouched warm frame reuses 100% of tiles and PlayerView.
    const warm = projectMapRenderView(state, cache, { viewerId: 'player' });
    expect(warm.reusedPlayerView).toBe(true);
    expect(warm.rebuiltTileCount).toBe(0);
    expect(warm.reusedTileCount).toBe(totalExplored);
    expect(warm.tiles).toBe(cold.tiles);

    // Mutate one visible tile via shallow state update (matching immutable turn pipeline).
    const playerVis = state.civilizations.player!.visibility!;
    const targetKey = Object.keys(cold.tiles).find(key => playerVis.tiles[key] === 'visible')!;
    const targetTile = state.map.tiles[targetKey]!;
    const nextState: GameState = {
      ...state,
      map: {
        ...state.map,
        tiles: {
          ...state.map.tiles,
          [targetKey]: { ...targetTile, hasRoad: !targetTile.hasRoad },
        },
      },
    };

    const incremental = projectMapRenderView(nextState, cache, { viewerId: 'player' });
    expect(incremental.dirtyTileKeys).toContain(targetKey);
    expect(incremental.rebuiltTileCount).toBeGreaterThan(0);
    expect(incremental.rebuiltTileCount).toBeLessThan(totalExplored);
    expect(incremental.reusedTileCount).toBeGreaterThan(0);
    expect(incremental.tiles[targetKey]?.hasRoad).toBe(!targetTile.hasRoad);

    // Mutating a render-only tile field (freightPassage.open) must also invalidate that tile
    // even when PlayerView's coarse tile hash is unchanged (#2472 / issue-1125 regression).
    const withClosedPassage: GameState = {
      ...nextState,
      map: {
        ...nextState.map,
        tiles: {
          ...nextState.map.tiles,
          [targetKey]: {
            ...nextState.map.tiles[targetKey]!,
            freightPassage: {
              id: 'test-strait',
              ownerId: 'player',
              open: false,
              allowedOperatorIds: [],
              approaches: [targetTile.coord, targetTile.coord],
            },
          },
        },
      },
    };
    const closedView = projectMapRenderView(withClosedPassage, cache, { viewerId: 'player' });
    expect(closedView.tiles[targetKey]?.freightPassage?.open).toBe(false);

    const withOpenPassage: GameState = {
      ...withClosedPassage,
      map: {
        ...withClosedPassage.map,
        tiles: {
          ...withClosedPassage.map.tiles,
          [targetKey]: {
            ...withClosedPassage.map.tiles[targetKey]!,
            freightPassage: {
              ...withClosedPassage.map.tiles[targetKey]!.freightPassage!,
              open: true,
            },
          },
        },
      },
    };
    const openView = projectMapRenderView(withOpenPassage, cache, { viewerId: 'player' });
    expect(openView.dirtyTileKeys).toContain(targetKey);
    expect(openView.tiles[targetKey]?.freightPassage?.open).toBe(true);
    expect(openView.rebuiltTileCount).toBe(1);
    expect(openView.reusedTileCount).toBe(totalExplored - 1);
  });

  it('handles pan, zoom, horizontal wrap, pinch, and visibility-edge transitions cleanly for both Seat A and Seat B', () => {
    const state = createNewGame(undefined, 'm35-pan-zoom-wrap', 'small');
    owned(state, 'map').wrapsHorizontally = true;

    const rec = createRecordingCanvas(640, 480);
    const loop = new RenderLoop(rec.canvas);
    activeLoops.push(loop);

    const pinchListeners = new Set<() => void>();
    const touchHandler = {
      isPinching: false,
      onPinchChange(listener: () => void): () => void {
        pinchListeners.add(listener);
        return () => { pinchListeners.delete(listener); };
      },
    };
    loop.setTouchHandler(touchHandler);

    const cache = createMapRenderViewCache();
    const seatAInitial = projectMapRenderView(state, cache, { viewerId: 'player' });
    loop.setRenderView(seatAInitial);

    // Pan, zoom, horizontal wrap, and pinch toggle for Seat A.
    loop.camera.centerOn({ q: 0, r: 0 });
    loop.camera.zoom = 1.25;
    renderOnce(loop);
    expect(loop.visibleHexCopies({ q: 0, r: 0 }).length).toBeGreaterThan(0);

    touchHandler.isPinching = true;
    for (const listener of pinchListeners) listener();
    renderOnce(loop);
    touchHandler.isPinching = false;
    for (const listener of pinchListeners) listener();
    loop.camera.zoom = 0.75;
    loop.camera.centerOn({ q: state.map.width - 1, r: 0 });
    renderOnce(loop);

    // Cross a visibility edge for Seat A: reveal a previously unexplored tile.
    const playerVis = owned(owned(state.civilizations, 'player'), 'visibility');
    const newlySeenKey = Object.keys(state.map.tiles).find(
      key => (playerVis.tiles[key] ?? 'unexplored') === 'unexplored',
    )!;
    const nextState: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: {
          ...state.civilizations.player!,
          visibility: {
            ...playerVis,
            tiles: { ...playerVis.tiles, [newlySeenKey]: 'visible' },
          },
        },
      },
    };
    const seatAUpdated = projectMapRenderView(nextState, cache, { viewerId: 'player' });
    expect(seatAUpdated.tiles[newlySeenKey]?.visibility).toBe('visible');
    expect(seatAInitial.tiles[newlySeenKey]).toBeUndefined();
    loop.setRenderView(seatAUpdated);
    renderOnce(loop);

    // Handoff curtain -> Seat B, verify Seat B does not inherit Seat A's newly revealed tile.
    loop.enterCurtain(buildCurtainView(nextState, 'ai-1'));
    const seatBView = projectMapRenderView(nextState, cache, { viewerId: 'ai-1' });
    const seatBVis = nextState.civilizations['ai-1']!.visibility!;
    if ((seatBVis.tiles[newlySeenKey] ?? 'unexplored') === 'unexplored') {
      expect(seatBView.tiles[newlySeenKey]).toBeUndefined();
    }
    loop.setRenderView(seatBView);
    const seatBUnit = Object.values(seatBView.units)[0]!;
    loop.camera.centerOn(seatBUnit.position);
    loop.camera.zoom = 1.1;
    renderOnce(loop);

    expect(loop.visibleHexCopies(seatBUnit.position).length).toBeGreaterThan(0);
    expect(hexKey(seatBUnit.position).length).toBeGreaterThan(0);
  });
});

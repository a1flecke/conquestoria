import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const paintProbe = vi.hoisted(() => ({ timeVarying: false, bounded: null as null | { cx: number; cy: number; radius: number } }));
const drawHexMapMock = vi.hoisted(() => vi.fn());

vi.mock('@/adapters/renderer/hex-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/hex-renderer')>();
  const { markTimeVaryingPaint, withAmbientBounds } = await import('@/adapters/renderer/paint-clock');
  drawHexMapMock.mockImplementation(() => {
    if (!paintProbe.timeVarying) return;
    const area = paintProbe.bounded;
    if (area) withAmbientBounds(area.cx, area.cy, area.radius, () => markTimeVaryingPaint());
    else markTimeVaryingPaint();
  });
  return {
    ...actual,
    drawHexMap: drawHexMapMock,
  };
});

import { RenderLoop } from '@/adapters/renderer/render-loop';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { notifyCanvasAssetReady } from '@/adapters/renderer/canvas-asset-ready';
import type { GameState } from '@/core/types';

interface Counting {
  canvas: HTMLCanvasElement;
  calls: Map<string, ReturnType<typeof vi.fn>>;
  paints: () => number;
}

function createCanvas(): Counting {
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const ctx = new Proxy({}, {
    get: (_t, prop: string) => {
      if (!calls.has(prop)) calls.set(prop, vi.fn());
      return calls.get(prop);
    },
    set: () => true,
  });
  const canvas = {
    id: 'game-canvas',
    getContext: () => ctx as unknown as CanvasRenderingContext2D,
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
  } as unknown as HTMLCanvasElement;
  return { canvas, calls, paints: () => calls.get('clearRect')?.mock.calls.length ?? 0 };
}

function state(): GameState {
  return {
    turn: 1,
    currentPlayer: 'player',
    map: {
      width: 5,
      height: 3,
      wrapsHorizontally: false,
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
      },
      rivers: [],
    },
    tribalVillages: {}, minorCivs: {}, cities: {},
    units: { u1: { id: 'u1', owner: 'player', type: 'warrior', position: { q: 1, r: 0 }, health: 100 } },
    civilizations: {
      player: {
        id: 'player',
        color: '#4a90d9',
        visibility: { tiles: { '0,0': 'visible', '1,0': 'visible' } },
        techState: { completed: [], currentResearch: null, progress: 0 },
        diplomacy: { atWarWith: [], relationships: {}, treaties: [], vassalage: { overlord: null, vassals: [] } },
      },
    },
  } as unknown as GameState;
}

let frames: Array<{ id: number; cb: FrameRequestCallback }> = [];
let nextId = 1;
const g = globalThis as unknown as Record<string, unknown>;

function runFrame(): void {
  const next = frames.shift();
  next?.cb(performance.now());
}

function drain(max = 400): number {
  let n = 0;
  while (frames.length && n < max) { runFrame(); n++; }
  return n;
}

beforeEach(() => {
  paintProbe.timeVarying = false;
  paintProbe.bounded = null;
  drawHexMapMock.mockClear();
  frames = [];
  nextId = 1;
  g.window = { devicePixelRatio: 1 };
  g.requestAnimationFrame = (cb: FrameRequestCallback) => { frames.push({ id: nextId, cb }); return nextId++; };
  g.cancelAnimationFrame = (id: number) => { frames = frames.filter(f => f.id !== id); };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});

afterEach(() => {
  vi.useRealTimers();
  delete g.requestAnimationFrame;
  delete g.cancelAnimationFrame;
  vi.restoreAllMocks();
});

function makeLoop() {
  const c = createCanvas();
  const loop = new RenderLoop(c.canvas);
  loop.setRenderView(projectMapRenderView(state()));
  return { loop, ...c };
}

describe('idle-aware render scheduling (#1439)', () => {
  it('paints once on start, then queues no further frames when nothing changes', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    expect(paints()).toBe(1);
    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(10_000);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('repaints exactly once per burst of changes, then returns to idle', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    loop.camera.pan(5, 5);
    loop.setSelectedUnitId('u1');
    loop.setHighlights([]);
    expect(frames).toHaveLength(1);
    runFrame();
    expect(paints()).toBe(2);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('keeps an invalidation raised during a paint', () => {
    const { loop, calls } = makeLoop();
    loop.start();
    let fired = false;
    calls.get('fillRect')!.mockImplementation(() => {
      if (!fired) { fired = true; loop.setSelectedUnitId('late'); }
    });
    loop.camera.pan(1, 1);
    runFrame(); // this paint raises another invalidation mid-flight
    expect(frames).toHaveLength(1);
    runFrame();
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('runs frames through fling inertia and goes idle once it settles', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    loop.camera.vx = 40;
    const ran = drain();
    expect(ran).toBeGreaterThan(5);
    expect(loop.camera.vx).toBe(0);
    expect(frames).toHaveLength(0);
    expect(paints()).toBeGreaterThan(5);
    loop.stop();
  });

  it('repaints on canvas asset readiness only', async () => {
    const { loop, paints } = makeLoop();
    loop.start();
    notifyCanvasAssetReady();
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    runFrame();
    expect(paints()).toBe(2);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('keeps painting while a visible paint reports time-varying content', () => {
    const { loop, paints } = makeLoop();
    paintProbe.timeVarying = true;
    loop.start();
    expect(frames).toHaveLength(1);
    runFrame(); runFrame(); runFrame();
    expect(paints()).toBe(4);
    expect(frames).toHaveLength(1);
    paintProbe.timeVarying = false;
    runFrame();
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('drives a movement to completion with frames, callback exactly once, then idles', () => {
    const { loop } = makeLoop();
    loop.start();
    const done = vi.fn();
    loop.animateUnitMove(state().units.u1!, [{ q: 0, r: 0 }, { q: 1, r: 0 }], done);
    expect(loop.hasMovingUnit('u1')).toBe(true);
    for (let i = 0; i < 40 && frames.length; i++) { vi.advanceTimersByTime(16); runFrame(); }
    expect(done).toHaveBeenCalledTimes(1);
    expect(loop.hasMovingUnit('u1')).toBe(false);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('completes a movement on time even if no animation frame is ever delivered', () => {
    const { loop } = makeLoop();
    loop.start();
    const done = vi.fn();
    loop.animateUnitMove(state().units.u1!, [{ q: 0, r: 0 }, { q: 1, r: 0 }], done);
    frames = []; // hidden tab: the browser never calls back
    vi.advanceTimersByTime(5_000);
    expect(done).toHaveBeenCalledTimes(1);
    expect(loop.hasMovingUnit('u1')).toBe(false);
    loop.stop();
  });

  it('completes a timed effect on time without frames, exactly once', () => {
    const { loop } = makeLoop();
    loop.start();
    const done = vi.fn();
    loop.playEffect('combat-flash', 400, { coord: { q: 1, r: 0 } }, done);
    frames = [];
    vi.advanceTimersByTime(1_000);
    expect(done).toHaveBeenCalledTimes(1);
    drain();
    expect(done).toHaveBeenCalledTimes(1);
    loop.stop();
  });

  it('wakes a repaint when a combat transient expires, with no state publication', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    loop.applyCombatVisual({
      attackerId: 'u1', defenderId: 'x', attackerSurvived: true, defenderSurvived: true,
    } as never, performance.now());
    drain();
    const before = paints();
    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(2_000); // past the attack transient
    expect(frames).toHaveLength(1);
    runFrame();
    expect(paints()).toBe(before + 1);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('stop() cancels frames and timers; invalidation while stopped schedules nothing; start() repaints', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    loop.playEffect('combat-flash', 400, { coord: { q: 1, r: 0 } });
    loop.stop();
    expect(frames).toHaveLength(0);
    loop.camera.pan(1, 1);
    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(5_000);
    expect(frames).toHaveLength(0);
    const before = paints();
    loop.start();
    expect(paints()).toBe(before + 1);
    loop.stop();
  });

  it('start() is idempotent and a second start paints nothing extra', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    loop.start();
    expect(paints()).toBe(1);
    loop.stop();
  });

  it('repaints when a pinch gesture ends', () => {
    const { loop, paints } = makeLoop();
    let listener: (() => void) | null = null;
    const touch = { isPinching: true, onPinchChange: (l: () => void) => { listener = l; return () => { listener = null; }; } };
    loop.setTouchHandler(touch);
    loop.start();
    drain();
    const before = paints();
    touch.isPinching = false;
    listener!();
    expect(frames).toHaveLength(1);
    runFrame();
    expect(paints()).toBe(before + 1);
    loop.dispose();
    expect(listener).toBeNull();
  });

  it('does not rewrite the DOM sprite overlay on frames kept alive only by an ambient canvas animation', () => {
    const { loop } = makeLoop();
    const sync = vi.fn();
    (loop as unknown as { spriteOverlay: unknown }).spriteOverlay = { sync, getActiveIds: () => new Set<string>() };
    paintProbe.timeVarying = true;
    loop.start();
    runFrame(); runFrame(); runFrame();
    expect(sync).toHaveBeenCalledTimes(1);
    loop.camera.pan(3, 3); // a real input: the overlay must follow
    runFrame();
    expect(sync).toHaveBeenCalledTimes(2);
    paintProbe.timeVarying = false;
    drain();
    loop.stop();
  });

  it('syncs the DOM sprite overlay on every frame of a live movement', () => {
    const { loop } = makeLoop();
    const sync = vi.fn();
    (loop as unknown as { spriteOverlay: unknown }).spriteOverlay = { sync, getActiveIds: () => new Set<string>() };
    loop.start();
    loop.animateUnitMove(state().units.u1!, [{ q: 0, r: 0 }, { q: 1, r: 0 }]);
    const before = sync.mock.calls.length;
    vi.advanceTimersByTime(16); runFrame();
    vi.advanceTimersByTime(16); runFrame();
    expect(sync.mock.calls.length).toBe(before + 2);
    loop.stop();
  });

  describe('ambient-only frames repaint just the animated region (#1439 phase 3)', () => {
    const AREA = { cx: 100, cy: 80, radius: 20 };

    it('keeps animating a bounded wonder with clipped paints after one full paint', () => {
      const { loop, calls } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = AREA;
      loop.start();
      expect(loop.paintCounts).toEqual({ full: 1, ambient: 0 });
      runFrame(); runFrame(); runFrame();
      expect(loop.paintCounts).toEqual({ full: 1, ambient: 3 });
      expect(frames).toHaveLength(1); // still animating
      const rect = calls.get('rect')!.mock.calls[0]!;
      // The clip covers the declared area (aligned outward) and is far smaller than the 320x240 canvas.
      expect(rect[0]).toBeLessThanOrEqual(AREA.cx - AREA.radius);
      expect(rect[1]).toBeLessThanOrEqual(AREA.cy - AREA.radius);
      expect(rect[0] + rect[2]).toBeGreaterThanOrEqual(AREA.cx + AREA.radius);
      expect(rect[1] + rect[3]).toBeGreaterThanOrEqual(AREA.cy + AREA.radius);
      expect(rect[2] * rect[3]).toBeLessThan(320 * 240 / 10);
      expect(calls.get('clip')!.mock.calls).toHaveLength(3);
      expect(calls.get('save')!.mock.calls.length).toBe(calls.get('restore')!.mock.calls.length);
      loop.stop();
    });

    it('passes the clipped ambient region to the terrain renderer only on ambient paints', () => {
      const { loop } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = AREA;
      loop.start();
      // Full paint: no ambient cull region is offered to the terrain renderer.
      expect(drawHexMapMock).toHaveBeenCalledTimes(1);
      expect(drawHexMapMock.mock.calls[0]![4]).toBeUndefined();
      // Ambient paints: exactly the region that was clipped.
      const expected = [{
        x0: AREA.cx - AREA.radius, y0: AREA.cy - AREA.radius,
        x1: AREA.cx + AREA.radius, y1: AREA.cy + AREA.radius,
      }];
      runFrame();
      expect(drawHexMapMock.mock.calls[1]![4]).toEqual(expected);
      runFrame();
      expect(drawHexMapMock.mock.calls[2]![4]).toEqual(expected);
      expect(loop.paintCounts).toEqual({ full: 1, ambient: 2 });
      loop.stop();
    });

    it('falls back to full paints when any ambient mark is unbounded', () => {
      const { loop } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = null;
      loop.start();
      runFrame(); runFrame(); runFrame();
      expect(loop.paintCounts).toEqual({ full: 4, ambient: 0 });
      loop.stop();
    });

    it.each([
      ['camera pan', (loop: RenderLoop) => loop.camera.pan(3, 3)],
      ['selection', (loop: RenderLoop) => loop.setSelectedUnitId('u1')],
      ['render view publication', (loop: RenderLoop) => loop.setRenderView(projectMapRenderView(state()))],
      ['canvas resize', (loop: RenderLoop) => loop.resizeCanvas()],
    ])('runs a full paint when a real input (%s) arrives between ambient frames', (_name, input) => {
      const { loop } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = AREA;
      loop.start();
      runFrame(); runFrame();
      expect(loop.paintCounts).toEqual({ full: 1, ambient: 2 });
      input(loop);
      runFrame();
      expect(loop.paintCounts.full).toBe(2);
      runFrame();
      expect(loop.paintCounts).toEqual({ full: 2, ambient: 3 });
      loop.stop();
    });

    it('runs full paints while a timed effect or movement is live, then returns to ambient paints', () => {
      const { loop } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = AREA;
      loop.start();
      runFrame();
      expect(loop.paintCounts.ambient).toBe(1);
      loop.playEffect('combat-flash', 400, { coord: { q: 1, r: 0 } });
      const fullBefore = loop.paintCounts.full;
      vi.advanceTimersByTime(16); runFrame();
      vi.advanceTimersByTime(16); runFrame();
      expect(loop.paintCounts.full).toBe(fullBefore + 2);
      vi.advanceTimersByTime(1_000);
      drain(10);
      const ambientAfterEffect = loop.paintCounts.ambient;
      runFrame();
      expect(loop.paintCounts.ambient).toBe(ambientAfterEffect + 1);
      loop.stop();
    });

    it('goes idle, with no clip, once the ambient content disappears', () => {
      const { loop, calls } = makeLoop();
      paintProbe.timeVarying = true;
      paintProbe.bounded = AREA;
      loop.start();
      runFrame();
      paintProbe.timeVarying = false; // e.g. the wonder scrolled away or motion was disabled
      runFrame(); // last clipped paint reports nothing time-varying
      expect(frames).toHaveLength(0);
      const clips = calls.get('clip')!.mock.calls.length;
      vi.advanceTimersByTime(10_000);
      expect(frames).toHaveLength(0);
      expect(calls.get('clip')!.mock.calls.length).toBe(clips);
      loop.stop();
    });
  });

  describe('Great General command effects (#889)', () => {
    const moment = {
      kind: 'rally', civId: 'player', generalUnitId: 'gen-1', generalName: 'Hannibal Barca', isFinalCommand: false,
      generalCoord: { q: 0, r: 0 }, affectedCoords: [{ q: 1, r: 0 }, { q: 2, r: 0 }], affectedCount: 2,
      accent: '#ff0000', glow: '#00ff00', summary: 'Rally: 2 units steadied, 60 HP restored.',
    } as const;

    // Arcs one repaint draws that the effects did not (the unit glyphs): measured on a control repaint of the same world.
    function effectOps(loop: RenderLoop, calls: Map<string, ReturnType<typeof vi.fn>>, play: () => void): { arc: number; lineTo: number } {
      const count = (op: string) => calls.get(op)?.mock.calls.length ?? 0;
      const controlStart = { arc: count('arc'), lineTo: count('lineTo') };
      loop.setHighlights([]);
      runFrame();
      const control = { arc: count('arc') - controlStart.arc, lineTo: count('lineTo') - controlStart.lineTo };
      const start = { arc: count('arc'), lineTo: count('lineTo') };
      play();
      runFrame();
      return { arc: count('arc') - start.arc - control.arc, lineTo: count('lineTo') - start.lineTo - control.lineTo };
    }
    const effectArcs = (loop: RenderLoop, calls: Map<string, ReturnType<typeof vi.fn>>, play: () => void): number =>
      effectOps(loop, calls, play).arc;

    it('wakes an idle loop, draws on the next frame, retires on time, then idles again', () => {
      const { loop, paints } = makeLoop();
      loop.start();
      drain();
      expect(frames).toHaveLength(0);
      const before = paints();

      loop.playGeneralAbility(moment);
      expect(frames).toHaveLength(1);
      runFrame();
      expect(paints()).toBe(before + 1);

      vi.advanceTimersByTime(3_000); // past every effect
      drain();
      expect(frames).toHaveLength(0);
      const settled = paints();
      vi.advanceTimersByTime(10_000);
      expect(frames).toHaveLength(0);
      expect(paints()).toBe(settled);
      loop.stop();
    });

    it('draws one effect per touched hex plus a larger one on the General', () => {
      const { loop, calls } = makeLoop();
      loop.start();
      drain();
      // A rally draws two rings per effect: (2 hexes + the General) x 2 rings.
      expect(effectArcs(loop, calls, () => loop.playGeneralAbility(moment))).toBe(6);
      loop.stop();
    });

    it('draws only the affected hexes it is given, so a viewer-filtered AI moment cannot reveal hidden targets', () => {
      const { loop, calls } = makeLoop();
      loop.start();
      drain();
      // One visible affected hex + the General, two rally rings each.
      const filtered = { ...moment, affectedCoords: [{ q: 0, r: 0 }] };
      expect(effectArcs(loop, calls, () => loop.playGeneralAbility(filtered))).toBe(4);
      loop.stop();
    });

    it('a Final Command gives the General its own, larger effect instead of the ordinary one', () => {
      const arcsFor = (isFinalCommand: boolean) => {
        const { loop, calls } = makeLoop();
        loop.start();
        drain();
        const drawn = effectArcs(loop, calls, () => loop.playGeneralAbility({ ...moment, isFinalCommand }));
        loop.stop();
        return drawn;
      };
      // Ordinary: (2 hexes + the General) x 2 rally rings = 6. Final: 2 hexes x 2 rings + the General's 3-arc gold effect = 7.
      expect(arcsFor(false)).toBe(6);
      expect(arcsFor(true)).toBe(7);
    });

    it('under reduced motion every effect is one steady ring, with no moving rays or rising marks', () => {
      g.window = {
        devicePixelRatio: 1,
        matchMedia: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }),
      };
      const { loop, calls } = makeLoop();
      loop.start();
      drain();
      const drawn = effectOps(loop, calls, () => loop.playGeneralAbility({ ...moment, kind: 'seize' }));
      expect(drawn.arc).toBe(3); // 2 hexes + the General, one ring each
      expect(drawn.lineTo).toBe(0); // no rays
      loop.stop();
    });
  });

  it('returns to true idle after an unread combat transient expires (no permanent 1ms wake loop)', () => {
    const { loop, paints } = makeLoop();
    loop.start();
    // Both attacker and defender are absent from state.units (e.g. fogged or killed without a death snapshot).
    loop.applyCombatVisual({
      attackerId: 'missing-attacker',
      defenderId: 'missing-defender',
      attackerSurvived: false,
      defenderSurvived: false,
    } as never, performance.now());
    drain();
    expect(frames).toHaveLength(0);

    vi.advanceTimersByTime(2_000);
    expect(frames).toHaveLength(1);
    runFrame();
    const settledPaints = paints();
    expect(frames).toHaveLength(0);

    // Without pruning expired transients in advance(), armWakeTimer() would keep firing every 1ms forever.
    vi.advanceTimersByTime(10_000);
    expect(frames).toHaveLength(0);
    expect(paints()).toBe(settledPaints);
    loop.stop();
  });

  it('clears transient overlays, combat transients, and movement animations on campaign switch', () => {
    const { loop } = makeLoop();
    const campaignA = { ...state(), playthroughId: 'campaign-a' } as GameState;
    const campaignB = { ...state(), playthroughId: 'campaign-b' } as GameState;
    loop.setRenderView(projectMapRenderView(campaignA));
    loop.start();
    loop.toggleAirDefenseOverlay();
    loop.toggleSupplyOverlay();
    expect(loop.isAirDefenseOverlayEnabled('player')).toBe(true);
    expect(loop.isSupplyOverlayEnabled('player')).toBe(true);

    const movedDone = vi.fn();
    loop.animateUnitMove(campaignA.units.u1!, [{ q: 0, r: 0 }, { q: 1, r: 0 }], movedDone);
    loop.applyCombatVisual({
      attackerId: 'missing-attacker',
      defenderId: 'missing-defender',
      attackerSurvived: true,
      defenderSurvived: true,
    } as never, performance.now());
    expect(loop.hasMovingUnit('u1')).toBe(true);

    loop.setRenderView(projectMapRenderView(campaignB));
    expect(movedDone).toHaveBeenCalledTimes(1);
    expect(loop.hasMovingUnit('u1')).toBe(false);
    expect(loop.isAirDefenseOverlayEnabled('player')).toBe(false);
    expect(loop.isSupplyOverlayEnabled('player')).toBe(false);

    drain();
    expect(frames).toHaveLength(0);
    // No stale combat transient timers should wake the loop in campaign B.
    vi.advanceTimersByTime(5_000);
    expect(frames).toHaveLength(0);
    loop.stop();
  });

  it('still completes remaining movement animations when an earlier movement callback throws', () => {
    const { loop } = makeLoop();
    const s = state();
    loop.setRenderView(projectMapRenderView({
      ...s,
      units: {
        ...s.units,
        u2: { id: 'u2', owner: 'player', type: 'warrior', position: { q: 0, r: 0 }, health: 100 },
      },
    } as unknown as GameState));
    loop.start();
    const secondDone = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      loop.animateUnitMove(s.units.u1!, [{ q: 0, r: 0 }, { q: 1, r: 0 }], () => {
        throw new Error('stale movement callback');
      });
      loop.animateUnitMove(
        { id: 'u2', owner: 'player', type: 'warrior', position: { q: 0, r: 0 }, health: 100 } as never,
        [{ q: 0, r: 0 }, { q: 1, r: 0 }],
        secondDone,
      );
      frames = [];
      vi.advanceTimersByTime(5_000);

      expect(secondDone).toHaveBeenCalledTimes(1);
      expect(loop.hasMovingUnit('u1')).toBe(false);
      expect(loop.hasMovingUnit('u2')).toBe(false);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      loop.stop();
    }
  });
});

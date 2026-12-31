import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const rendererMocks = vi.hoisted(() => ({
  drawHexMap: vi.fn(),
  drawMeadowGust: vi.fn(),
  drawRivers: vi.fn(),
  drawHexHighlight: vi.fn(),
  drawKeyboardCursor: vi.fn(),
  drawMinorCivTerritories: vi.fn(),
  drawUnitGlyph: vi.fn(),
  drawPirateHeadquarters: vi.fn(),
  drawStrategicLaunchPreviewOverlay: vi.fn(),
  drawSupplyOverlay: vi.fn(),
  drawAirDefenseOverlay: vi.fn(),
}));

vi.mock('@/adapters/renderer/hex-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/hex-renderer')>();
  return {
    ...actual,
    drawHexMap: rendererMocks.drawHexMap,
    drawMeadowGust: rendererMocks.drawMeadowGust,
    drawRivers: rendererMocks.drawRivers,
    drawHexHighlight: rendererMocks.drawHexHighlight,
    drawKeyboardCursor: rendererMocks.drawKeyboardCursor,
    drawMinorCivTerritories: rendererMocks.drawMinorCivTerritories,
  };
});

vi.mock('@/adapters/renderer/fog-renderer', () => ({ drawFogOfWar: vi.fn() }));

vi.mock('@/adapters/renderer/city-renderer', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/adapters/renderer/city-renderer')>(),
  drawCities: vi.fn(),
}));

vi.mock('@/adapters/renderer/unit-renderer', () => ({
  drawUnits: vi.fn(),
  drawUnitPresentations: vi.fn(),
  drawUnitGlyph: rendererMocks.drawUnitGlyph,
}));

vi.mock('@/adapters/renderer/pirate-headquarters-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/pirate-headquarters-presentation')>();
  return {
    ...actual,
    drawPirateHeadquartersMapPresentation: rendererMocks.drawPirateHeadquarters,
  };
});

vi.mock('@/adapters/renderer/strategic-launch-overlay-renderer', () => ({
  drawStrategicLaunchPreviewOverlay: rendererMocks.drawStrategicLaunchPreviewOverlay,
}));

vi.mock('@/adapters/renderer/supply-overlay-renderer', () => ({
  drawSupplyOverlay: rendererMocks.drawSupplyOverlay,
}));

vi.mock('@/adapters/renderer/air-defense-overlay', () => ({
  drawAirDefenseOverlay: rendererMocks.drawAirDefenseOverlay,
}));

import { RenderLoop } from '@/adapters/renderer/render-loop';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { AnimationSystem } from '@/adapters/renderer/animation-system';
import { spriteCache } from '@/adapters/renderer/sprites/sprite-loader';
import { LOD_SPRITE_ZOOM_THRESHOLD } from '@/adapters/renderer/sprites/sprite-system';
import { drawCities } from '@/adapters/renderer/city-renderer';
import { markTimeVaryingPaint, withAmbientBounds } from '@/adapters/renderer/paint-clock';
import type { GameState, Unit } from '@/core/types';
import { drawHexMap } from '@/adapters/renderer/hex-renderer';
import { drawWaterMovementAccent } from '@/adapters/renderer/terrain/water-movement-accent';
import { completeCivs } from '../../helpers/complete-civs';

function createCanvas(rect = { width: 320, height: 240 }): HTMLCanvasElement {
  const ctx = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    globalAlpha: 1,
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    scale: vi.fn(),
    translate: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    closePath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
  };
  return {
    id: 'game-canvas',
    getContext: () => ctx as unknown as CanvasRenderingContext2D,
    getBoundingClientRect: () => rect,
  } as unknown as HTMLCanvasElement;
}

function minimalState(overrides: Record<string, unknown> = {}): GameState {
  return completeCivs({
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
    tribalVillages: {},
    minorCivs: {},
    cities: {},
    units: {},
    civilizations: {
      player: { color: '#4a90d9', visibility: { tiles: { '0,0': 'visible', '1,0': 'visible' } } },
    },
    ...overrides,
  } as unknown as GameState);
}

function renderOnce(loop: RenderLoop): void {
  (loop as unknown as { render: () => void }).render();
}

interface ScheduledFrame { id: number; callback: FrameRequestCallback }
let scheduledFrames: ScheduledFrame[] = [];
let nextFrameId = 1;
let rafSpy: ReturnType<typeof vi.fn>;
let cafSpy: ReturnType<typeof vi.fn>;
interface RenderLoopGlobals {
  window?: unknown;
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
}
const globals = globalThis as unknown as RenderLoopGlobals;

beforeEach(() => {
  // The hoisted renderer mocks are module-level; every test starts from a
  // clean call history so call counts describe one scenario.
  Object.values(rendererMocks).forEach(mock => mock.mockReset());
  globals.window = { devicePixelRatio: 1 } as Window & typeof globalThis;
  scheduledFrames = [];
  nextFrameId = 1;
  rafSpy = vi.fn((callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    scheduledFrames.push({ id, callback });
    return id;
  });
  cafSpy = vi.fn((id: number) => {
    scheduledFrames = scheduledFrames.filter(frame => frame.id !== id);
  });
  globals.requestAnimationFrame = rafSpy as unknown as (callback: FrameRequestCallback) => number;
  globals.cancelAnimationFrame = cafSpy as unknown as (handle: number) => void;
});

afterEach(() => {
  delete globals.requestAnimationFrame;
  delete globals.cancelAnimationFrame;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Deliver the next queued animation frame the way the browser would. */
function runNextFrame(): void {
  const next = scheduledFrames.shift();
  next?.callback(performance.now());
}

describe('render-loop lifecycle (#1439 characterization)', () => {
  it('start() paints the first frame immediately, goes idle, and repaints on the next invalidation', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));

    loop.start();

    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(1);
    expect(rafSpy).not.toHaveBeenCalled(); // nothing is changing: no perpetual frame chain
    expect(scheduledFrames).toHaveLength(0);

    loop.setSelectedUnitId('u1');
    expect(scheduledFrames).toHaveLength(1);
    runNextFrame();

    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(2);
    expect(scheduledFrames).toHaveLength(0);

    loop.stop();
  });

  it('start() is idempotent while the loop is already running', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));

    loop.start();
    loop.start();

    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(1);
    expect(scheduledFrames).toHaveLength(0);

    loop.stop();
  });

  it('stop() cancels the pending frame so a queued callback paints nothing', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));

    loop.start();
    loop.setSelectedUnitId('u1');
    expect(scheduledFrames).toHaveLength(1);
    loop.stop();

    expect(cafSpy).toHaveBeenCalledTimes(1);
    expect(scheduledFrames).toHaveLength(0);

    runNextFrame(); // a frame delivered after stop() must be inert
    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(1);
  });

  it('applies camera inertia before each scheduled paint', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.camera.vx = 500;
    loop.camera.vy = 0;
    const startX = loop.camera.x;

    loop.start();

    // tick() orders applyInertia() before render(): one fling frame moves the
    // camera before the paint, so inertia needs its own continuation logic in
    // any future frame-skipping scheduler.
    expect(loop.camera.x).toBe(startX - 500);
    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(1);

    runNextFrame();
    // friction 0.9 keeps moving while |vx| > 0.1
    expect(loop.camera.x).toBeLessThan(startX - 500);

    loop.stop();
  });

  it('resume after stop() schedules a fresh frame', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));

    loop.start();
    loop.stop();
    loop.start();

    expect(rendererMocks.drawHexMap).toHaveBeenCalledTimes(2); // resume paints immediately
    loop.setSelectedUnitId('u1');
    expect(scheduledFrames).toHaveLength(1);

    loop.stop();
  });
});

describe('render-loop state publication (#1439 characterization)', () => {
  it('renders from the latest published view after setRenderView', () => {
    const loop = new RenderLoop(createCanvas());
    const first = minimalState();
    const firstView = projectMapRenderView(first);
    loop.setRenderView(firstView);
    renderOnce(loop);

    expect(rendererMocks.drawHexMap).toHaveBeenLastCalledWith(
      expect.anything(),
      firstView,
      expect.anything(),
      expect.anything(),
      undefined, // a full paint offers no ambient cull region (#1439 phase 6)
      expect.any(Array),
      expect.any(Number),
      expect.anything(),
      expect.any(Function),
      undefined,
    );
    const terrainVariants = rendererMocks.drawHexMap.mock.lastCall?.[8];

    const second = minimalState({ turn: 42 });
    const secondView = projectMapRenderView(second);
    loop.setRenderView(secondView);
    renderOnce(loop);

    expect(rendererMocks.drawHexMap).toHaveBeenLastCalledWith(
      expect.anything(),
      secondView,
      expect.anything(),
      expect.anything(),
      undefined, // a full paint offers no ambient cull region (#1439 phase 6)
      expect.any(Array),
      expect.any(Number),
      expect.anything(),
      terrainVariants,
      undefined,
    );

    loop.setRenderView(projectMapRenderView({ ...second, gameId: 'new-campaign' }));
    renderOnce(loop);
    expect(rendererMocks.drawHexMap.mock.lastCall?.[8]).not.toBe(terrainVariants);
  });

  it('resizeCanvas propagates the new viewport into the camera and resets the DPR transform', () => {
    const canvas = createCanvas({ width: 800, height: 600 });
    const loop = new RenderLoop(canvas);
    const ctx = canvas.getContext('2d') as unknown as { setTransform: ReturnType<typeof vi.fn> };

    loop.resizeCanvas();

    expect(loop.camera.width).toBe(800);
    expect(loop.camera.height).toBe(600);
    expect(ctx.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, 0);
  });
});

describe('render-loop presentation setters (#1439 characterization)', () => {
  it('draws the strategic-launch preview overlay only while a preview is set', () => {
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));

    renderOnce(loop);
    expect(rendererMocks.drawStrategicLaunchPreviewOverlay).not.toHaveBeenCalled();

    loop.setStrategicLaunchPreview({} as unknown as Parameters<RenderLoop['setStrategicLaunchPreview']>[0]);
    renderOnce(loop);
    expect(rendererMocks.drawStrategicLaunchPreviewOverlay).toHaveBeenCalledTimes(1);

    loop.setStrategicLaunchPreview(null);
    renderOnce(loop);
    expect(rendererMocks.drawStrategicLaunchPreviewOverlay).toHaveBeenCalledTimes(1);
  });

  it('suppresses the disembark flash when the viewer prefers reduced motion', () => {
    (globals.window as { matchMedia?: unknown }).matchMedia = (query: string) => ({
      matches: query.includes('reduce'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    });
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    const add = vi.spyOn(AnimationSystem.prototype, 'add');

    loop.animateUnitAppear({ q: 1, r: 0 });

    expect(add).not.toHaveBeenCalled();
  });

  it('schedules the disembark flash when motion is allowed', () => {
    (globals.window as { matchMedia?: unknown }).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
      onchange: null,
    });
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    const add = vi.spyOn(AnimationSystem.prototype, 'add');

    loop.animateUnitAppear({ q: 1, r: 0 });

    expect(add).toHaveBeenCalledWith('disembark-flash', 500, { coord: { q: 1, r: 0 } }, undefined);
  });
});

describe('render-loop animation completion (#1439 characterization)', () => {
  it('fires a timed effect callback exactly once after its duration elapses', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.camera.isHexVisible = () => true;
    const onComplete = vi.fn();

    loop.playEffect('combat-flash', 400, { coord: { q: 1, r: 0 } }, onComplete);

    nowSpy.mockReturnValue(1_400); // exactly past the 400ms effect
    renderOnce(loop);
    expect(onComplete).toHaveBeenCalledTimes(1);

    renderOnce(loop);
    expect(onComplete).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it('does not fire a timed effect callback before its duration elapses', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.camera.isHexVisible = () => true;
    const onComplete = vi.fn();

    loop.playEffect('combat-flash', 400, { coord: { q: 1, r: 0 } }, onComplete);

    nowSpy.mockReturnValue(1_300); // 300ms into a 400ms effect
    renderOnce(loop);

    expect(onComplete).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('fires a movement completion callback exactly once across repeated renders', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'u1', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false,
      hasActed: false, isResting: false,
    } as Unit;
    loop.setRenderView(projectMapRenderView(minimalState({ units: { u1: unit } })));
    loop.camera.isHexVisible = () => true;
    const onComplete = vi.fn();

    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }], onComplete);

    nowSpy.mockReturnValue(1_000); // past the 220ms slide
    renderOnce(loop);
    renderOnce(loop);
    renderOnce(loop);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(loop.hasMovingUnit('u1')).toBe(false);
    nowSpy.mockRestore();
  });

  it.each([
    ['bank', true], ['wrapped bank', true], ['shore', true], ['long shore', true],
    ['superseded shore', true], ['shore lost to fog', true], ['bank beside wonder', true],
    ['remembered shore', false], ['remembered bank', false],
    ['road crossing', false], ['long river endpoint', false], ['reduced motion', false],
  ] as const)('paints a local water accent during %s only when safe', (scene, draws) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const canvas = createCanvas();
    const curve = canvas.getContext('2d')!.quadraticCurveTo;
    const loop = new RenderLoop(canvas);
    const shore = scene.includes('shore');
    const long = scene === 'long shore';
    const ambient = scene === 'bank beside wonder';
    if (ambient) rendererMocks.drawHexMap.mockImplementation(() => withAmbientBounds(10, 10, 5, markTimeVaryingPaint));
    const wraps = scene === 'wrapped bank';
    const from = { q: wraps ? 4 : 0, r: 0 };
    const to = { q: wraps ? 0 : 1, r: 0 };
    const bank = shore ? { q: 0, r: 1 } : to;
    const riverEnd = scene === 'long river endpoint' ? { q: 3, r: 0 } : to;
    const unit = { id: 'mover', type: shore ? 'galley' : 'scout', owner: 'player', position: to, health: 100 } as Unit;
    const base = minimalState({ units: { mover: unit } });
    const tile = (coord: Unit['position'], terrain: 'plains' | 'coast') =>
      ({ coord, terrain, improvement: 'none', hasRiver: !shore, hasRoad: scene === 'road crossing' } as GameState['map']['tiles'][string]);
    const key = ({ q, r }: Unit['position']) => `${q},${r}`;
    const state: GameState = {
      ...base,
      map: { ...base.map, wrapsHorizontally: wraps, rivers: shore ? [] : [{ from, to: riverEnd }],
        tiles: { [key(bank)]: tile(bank, 'plains'), [key(from)]: tile(from, shore ? 'coast' : 'plains'),
          [key(to)]: tile(to, shore ? 'coast' : 'plains') } },
      civilizations: { player: { ...base.civilizations.player!, visibility: { tiles: {
        [key(from)]: 'visible', [key(to)]: 'visible', [key(bank)]: scene.includes('remembered') ? 'fog' : 'visible',
      } } } },
    };
    loop.setRenderView(projectMapRenderView(state));
    loop.camera.centerOn(from);
    loop.start();
    if (scene === 'reduced motion') {
      media.setMatches('prefers-reduced-motion', true);
      media.emit('prefers-reduced-motion');
    }
    loop.animateUnitMove(unit, long ? [from, to, { q: 2, r: 0 }] : [from, to]);
    now.mockReturnValue(110);
    runNextFrame();
    expect(curve).toHaveBeenCalledTimes(draws ? 1 : 0);
    if (scene === 'superseded shore') loop.animateUnitMove(unit, [to]);
    if (scene === 'shore lost to fog') {
      const player = state.civilizations.player!;
      loop.setRenderView(projectMapRenderView({ ...state, civilizations: { player: {
        ...player, visibility: { tiles: { ...player.visibility.tiles, [key(bank)]: 'fog' } },
      } } }));
      now.mockReturnValue(165);
      runNextFrame();
      expect(curve).toHaveBeenCalledTimes(1);
    }
    if (long) {
      now.mockReturnValue(330);
      runNextFrame();
      expect(curve).toHaveBeenCalledTimes(2);
    }
    now.mockReturnValue(long ? 440 : 220);
    runNextFrame();
    expect(loop.hasMovingUnit(unit.id)).toBe(false);
    if (ambient) {
      now.mockReturnValue(237);
      runNextFrame();
      expect(loop.paintCounts.ambient).toBe(1);
    } else {
      expect(scheduledFrames).toHaveLength(0);
      if (scene === 'bank') expect(rafSpy).toHaveBeenCalledTimes(2);
    }
    expect(curve).toHaveBeenCalledTimes(long ? 2 : Number(draws));
    loop.dispose();
    now.mockRestore();
  });

  it.each([
    'visible', 'short', 'fog', 'wonder', 'reduced motion', 'wrap', 'pan',
  ] as const)('shows three fish only in an eligible coastal move (%s)', (scene) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const canvas = createCanvas();
    const fish = canvas.getContext('2d')!.ellipse;
    rendererMocks.drawHexMap.mockImplementation((...args: Parameters<typeof drawHexMap>) => {
      const frame = args[9];
      if (frame) drawWaterMovementAccent(args[0], frame.x, frame.y,
        args[2].hexSize * args[2].zoom, frame.water, frame.progress);
    });
    const loop = new RenderLoop(canvas);
    const wraps = scene === 'wrap';
    const path = (wraps ? [4, 0, 1, 2] : [0, 1, 2, 3]).map(q => ({ q, r: 1 }));
    const from = path[0]!;
    const bank = { q: from.q, r: 0 };
    const landmark = { q: from.q, r: 2 };
    const key = ({ q, r }: Unit['position']) => `${q},${r}`;
    const unit = { id: 'mover', type: 'galley', owner: 'player', position: path.at(-1)!, health: 100 } as Unit;
    const base = minimalState({ units: { mover: unit } });
    const coast = (coord: Unit['position']) => ({ coord, terrain: 'coast', improvement: 'none' } as const);
    const visibility = Object.fromEntries([...path, bank, landmark].map(coord => [key(coord), 'visible' as const]));
    const state: GameState = {
      ...base,
      map: { ...base.map, wrapsHorizontally: wraps, tiles: {
        ...Object.fromEntries(path.map(coord => [key(coord), coast(coord)])),
        [key(bank)]: { ...coast(bank), terrain: 'plains' },
        [key(landmark)]: { ...coast(landmark), wonder: scene === 'wonder' ? 'coral_reef' : undefined },
      } as GameState['map']['tiles'] },
      civilizations: { player: { ...base.civilizations.player!, visibility: { tiles: {
        ...visibility, ...(scene === 'fog' ? { [key(path[1]!)]: 'fog' } : {}),
      } } } },
    };
    loop.setRenderView(projectMapRenderView(state));
    loop.camera.centerOn(from);
    loop.start();
    if (scene === 'reduced motion') {
      media.setMatches('prefers-reduced-motion', true);
      media.emit('prefers-reduced-motion');
    }
    loop.animateUnitMove(unit, scene === 'short' ? path.slice(0, 3) : path);
    now.mockReturnValue(130);
    runNextFrame();
    const eligible = scene === 'visible' || scene === 'wrap' || scene === 'pan';
    expect(fish).toHaveBeenCalledTimes(eligible ? 3 : 0);
    if (scene === 'pan') {
      loop.camera.centerOn(landmark);
      loop.camera.centerOn(from);
      now.mockReturnValue(200);
      runNextFrame();
      expect(fish).toHaveBeenCalledTimes(3);
    }
    now.mockReturnValue(660);
    if (scheduledFrames.length) runNextFrame();
    expect(loop.hasMovingUnit(unit.id)).toBe(false);
    expect(scheduledFrames).toHaveLength(0);
    loop.camera.centerOn(bank);
    loop.camera.centerOn(from);
    runNextFrame();
    expect(fish).toHaveBeenCalledTimes(eligible ? 3 : 0);
    loop.dispose();
    now.mockRestore();
  });

  it.each([
    'first reveal', 'revisit', 'short move', 'fogged woodland', 'livestock', 'hidden livestock', 'improvement', 'lair',
    'occupied', 'second clearing', 'meadow fallback', 'pan', 'handoff', 'cancel', 'reduced motion',
  ] as const)('shows a deer only during an eligible woodland discovery (%s)', (scene) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const canvas = createCanvas();
    const context = canvas.getContext('2d')!;
    const deer = vi.fn();
    vi.mocked(context.fill).mockImplementation(() => {
      if (context.fillStyle === '#8a5537') deer();
    });
    const loop = new RenderLoop(canvas);
    const path = [0, 1, 2, 3].map(q => ({ q, r: 1 }));
    const clearing = { q: 3, r: 0 };
    const trees = { q: 4, r: 0 };
    const secondClearing = { q: 2, r: 2 };
    const secondWoodland = { q: 1, r: 2 };
    const scout = { id: 'scout', type: 'scout', owner: 'player', position: path[3]!, health: 100 } as Unit;
    const units = scene === 'occupied' || scene === 'second clearing' || scene === 'meadow fallback'
      ? { scout, guard: { ...scout, id: 'guard', health: 100, position: clearing } } : { scout };
    const base = minimalState({ units });
    const player = base.civilizations.player!;
    const clearingTile = {
      coord: clearing, terrain: 'plains', elevation: 'lowland', owner: null,
      resource: scene.endsWith('livestock') ? 'sheep' : null,
      improvement: scene === 'improvement' ? 'farm' : 'none',
      improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    } as const;
    const state: GameState = {
      ...base,
      map: { ...base.map, tiles: {
        '3,1': { ...clearingTile, coord: path[3]!, resource: null, improvement: 'none' },
        '3,0': clearingTile,
        '4,0': { ...clearingTile, coord: trees, terrain: 'forest', resource: null, improvement: 'none' },
        ...(scene === 'second clearing' ? {
          '2,2': { ...clearingTile, coord: secondClearing },
          '1,2': { ...clearingTile, coord: secondWoodland, terrain: 'forest' as const },
        } : {}),
        ...(scene === 'meadow fallback' ? {
          '1,1': { ...clearingTile, coord: path[1]!, terrain: 'grassland' as const },
        } : {}),
      } },
      ...(scene === 'lair' ? { beasts: { mode: 'calm', sightingsByCiv: {}, lairs: {
        den: { id: 'den', beastId: 'dire_wolf', status: 'dormant', position: clearing, strength: 0, unitIds: [] },
      } } } : {}),
      civilizations: { player: { ...player, techState: { ...player.techState,
        completed: scene === 'livestock' ? ['animal-husbandry'] : [],
      }, visibility: { tiles: {
        ...player.visibility.tiles,
        '0,1': 'visible', '1,1': 'visible', '2,1': 'visible', '3,1': 'visible',
        '3,0': 'visible', '4,0': scene === 'fogged woodland' ? 'fog' : 'visible',
        ...(scene === 'second clearing' ? { '2,2': 'visible' as const, '1,2': 'visible' as const } : {}),
      } } } },
    };
    loop.setRenderView(projectMapRenderView(state));
    loop.camera.centerOn(path[1]!);
    loop.start();
    if (scene === 'reduced motion') {
      media.setMatches('prefers-reduced-motion', true);
      media.emit('prefers-reduced-motion');
    }
    loop.animateUnitMove(scout, scene === 'short move' ? path.slice(1) : path, undefined,
      scene === 'revisit' ? [] : scene === 'second clearing' ? [clearing, secondClearing] : [clearing]);
    if (scene === 'meadow fallback') {
      now.mockReturnValue(110);
      runNextFrame();
      expect(rendererMocks.drawMeadowGust).toHaveBeenCalledTimes(1);
    }
    now.mockReturnValue(290);
    runNextFrame();
    const eligible = ['first reveal', 'hidden livestock', 'second clearing', 'pan', 'handoff', 'cancel'].includes(scene);
    expect(deer).toHaveBeenCalledTimes(Number(eligible));

    if (scene === 'pan') loop.camera.centerOn(clearing);
    if (scene === 'handoff') loop.setRenderView(projectMapRenderView({ ...state, currentPlayer: 'other' }));
    if (scene === 'cancel') loop.animateUnitMove(scout, [path[3]!]);
    if (scene === 'pan' || scene === 'handoff' || scene === 'cancel') {
      now.mockReturnValue(320);
      runNextFrame();
      expect(deer).toHaveBeenCalledTimes(1);
    }
    now.mockReturnValue(660);
    if (scheduledFrames.length) runNextFrame();
    expect(loop.hasMovingUnit(scout.id)).toBe(false);
    expect(scheduledFrames).toHaveLength(0);
    loop.camera.centerOn(clearing);
    loop.camera.centerOn(path[1]!);
    runNextFrame();
    expect(deer).toHaveBeenCalledTimes(Number(eligible));
    loop.dispose();
    now.mockRestore();
  });

  it.each([
    'finish', 'pan', 'pinch', 'target', 'overlay', 'fog', 'handoff', 'supersede',
    'reduced motion', 'hidden tab', 'long move', 'bounded ambient motion',
  ] as const)(
    'retires the scout meadow gust on %s without extending the movement frame chain',
    (event) => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(0);
      const media = createMediaQueryController();
      (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
      const ambient = event === 'bounded ambient motion';
      const long = event === 'long move';
      if (ambient) rendererMocks.drawHexMap.mockImplementation(() => withAmbientBounds(10, 10, 5, markTimeVaryingPaint));
      const loop = new RenderLoop(createCanvas());
      const from = { q: 0, r: 0 };
      const meadow = { q: 1, r: 0 };
      const nextMeadow = { q: 2, r: 0 };
      const path = long ? [from, meadow, nextMeadow] : [from, meadow];
      const scout = { id: 'scout', type: 'scout', owner: 'player', position: path.at(-1)!, health: 100 } as Unit;
      const base = minimalState({ units: { scout } });
      const tile = { coord: meadow, terrain: 'grassland', improvement: 'none' } as GameState['map']['tiles'][string];
      const civ = base.civilizations.player!;
      const state = {
        ...base,
        map: { ...base.map, tiles: { '1,0': tile, '2,0': { ...tile, coord: nextMeadow } } },
        civilizations: { player: { ...civ, visibility: { tiles: { ...civ.visibility.tiles, '2,0': 'visible' as const } } } },
      };
      loop.setRenderView(projectMapRenderView(state));
      loop.camera.centerOn(from);
      loop.start();
      loop.animateUnitMove(scout, path);
      now.mockReturnValue(110);
      runNextFrame();
      expect(rendererMocks.drawMeadowGust).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), expect.any(Number), expect.any(Number), expect.any(Number), 0.5,
      );
      rendererMocks.drawMeadowGust.mockClear();

      if (event === 'pan') loop.camera.centerOn(meadow);
      if (event === 'pinch') loop.setTouchHandler({ isPinching: true });
      if (event === 'target') loop.setHighlights([{ coord: meadow, type: 'move' }]);
      if (event === 'overlay') loop.toggleAirDefenseOverlay();
      if (event === 'fog') {
        loop.setRenderView(projectMapRenderView({ ...state, civilizations: { player: { ...civ, visibility: { tiles: {} } } } }));
      }
      if (event === 'handoff') loop.setRenderView(projectMapRenderView({ ...state, currentPlayer: 'other' }));
      if (event === 'supersede') loop.animateUnitMove(scout, [meadow]);
      if (event === 'hidden tab') vi.stubGlobal('document', { hidden: true });
      if (event === 'reduced motion') {
        media.setMatches('prefers-reduced-motion', true);
        media.emit('prefers-reduced-motion');
      }
      const fullBeforeFinish = loop.paintCounts.full;
      now.mockReturnValue(long ? 330 : event === 'finish' || ambient ? 220 : 165);
      runNextFrame();
      expect(rendererMocks.drawMeadowGust).not.toHaveBeenCalled();

      now.mockReturnValue(long ? 440 : 221);
      runNextFrame();
      if (ambient) {
        expect(loop.paintCounts).toEqual({ full: fullBeforeFinish + 1, ambient: 1 });
        expect(rendererMocks.drawMeadowGust).not.toHaveBeenCalled();
      } else {
        expect(scheduledFrames).toHaveLength(0);
      }
      if (event === 'finish') expect(rafSpy).toHaveBeenCalledTimes(2);
      if (long) expect(rafSpy).toHaveBeenCalledTimes(3);
      loop.dispose();
    },
  );

  it('fires a movement callback synchronously when no state is published yet', () => {
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'u1', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false,
      hasActed: false, isResting: false,
    } as Unit;
    const onComplete = vi.fn();

    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }], onComplete);

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(loop.hasMovingUnit('u1')).toBe(false);
  });

  it('passes a cached motion sprite to the glyph draw, or null while the cache is empty', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'u1', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false,
      hasActed: false, isResting: false,
    } as Unit;
    loop.setRenderView(projectMapRenderView(minimalState({ units: { u1: unit } })));
    loop.camera.isHexVisible = () => true;
    loop.camera.zoom = LOD_SPRITE_ZOOM_THRESHOLD + 0.1;

    const missingSprite = vi.spyOn(spriteCache, 'getUnitMotion').mockReturnValue(null);
    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }]);
    nowSpy.mockReturnValue(100);
    renderOnce(loop);

    expect(rendererMocks.drawUnitGlyph).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.anything(),
      expect.objectContaining({ useSprites: true, spriteOverride: null }),
    );

    // Once the async sprite cache has an image for the motion frame, the very
    // same draw path must pick it up -- today this only works because the loop
    // repaints unconditionally every frame (issue #1439).
    const cachedSprite = {} as HTMLImageElement;
    missingSprite.mockReturnValue(cachedSprite);
    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }]);
    nowSpy.mockReturnValue(100);
    renderOnce(loop);

    expect(rendererMocks.drawUnitGlyph).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.anything(),
      expect.objectContaining({ useSprites: true, spriteOverride: cachedSprite }),
    );
    missingSprite.mockRestore();
    nowSpy.mockRestore();
  });
});

type ChangeListener = () => void;

interface MediaQueryEntry {
  query: string;
  listeners: Set<ChangeListener>;
}

/**
 * A minimal window.matchMedia double. `matches` is remembered per query string, so a fresh
 * `matchMedia(query)` call (how the renderer reads the live preference) sees the value a test set.
 */
function createMediaQueryController(api: 'modern' | 'legacy' = 'modern') {
  const matchesByQuery = new Map<string, boolean>();
  const entries: MediaQueryEntry[] = [];
  const matchMedia = vi.fn((query: string) => {
    if (!matchesByQuery.has(query)) matchesByQuery.set(query, false);
    const entry: MediaQueryEntry = { query, listeners: new Set<ChangeListener>() };
    entries.push(entry);
    const mql: Record<string, unknown> = {
      media: query,
      get matches() { return matchesByQuery.get(query) ?? false; },
      dispatchEvent: () => false,
      onchange: null,
    };
    if (api === 'modern') {
      mql.addEventListener = (type: string, listener: ChangeListener) => {
        if (type === 'change') entry.listeners.add(listener);
      };
      mql.removeEventListener = (type: string, listener: ChangeListener) => {
        if (type === 'change') entry.listeners.delete(listener);
      };
    } else {
      mql.addListener = (listener: ChangeListener) => entry.listeners.add(listener);
      mql.removeListener = (listener: ChangeListener) => entry.listeners.delete(listener);
    }
    return mql;
  });
  const matching = (text: string) => entries.filter(entry => entry.query.includes(text));
  return {
    matchMedia,
    setMatches(text: string, value: boolean) {
      for (const query of matchesByQuery.keys()) if (query.includes(text)) matchesByQuery.set(query, value);
    },
    listenerCount(text: string): number {
      return matching(text).reduce((count, entry) => count + entry.listeners.size, 0);
    },
    emit(text: string): void {
      for (const entry of matching(text)) for (const listener of [...entry.listeners]) listener();
    },
  };
}

/** A synchronous ResizeObserver double; `disconnect()` makes later `emit()` a no-op like the real one. */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly targets: unknown[] = [];
  disconnected = false;
  constructor(private readonly callback: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this);
  }
  observe(target: unknown): void { this.targets.push(target); }
  unobserve(): void {}
  disconnect(): void { this.disconnected = true; }
  emit(): void { if (!this.disconnected) this.callback([], this as unknown as ResizeObserver); }
}

describe('render-loop runtime observers (#1439)', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).ResizeObserver;
    FakeResizeObserver.instances = [];
  });

  it('wakes an idle renderer for one bounded repaint when reduced motion flips', () => {
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    expect(scheduledFrames).toHaveLength(0); // idle: nothing is changing

    media.setMatches('prefers-reduced-motion', true);
    media.emit('prefers-reduced-motion');

    expect(scheduledFrames).toHaveLength(1); // exactly one wake, not a loop
    runNextFrame();
    expect(scheduledFrames).toHaveLength(0); // and it goes idle again
    expect(vi.mocked(drawCities)).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ reducedMotion: true }),
    );
    loop.stop();
  });

  it('subscribes to reduced motion with exactly one callback on the modern API', () => {
    const media = createMediaQueryController('modern');
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const loop = new RenderLoop(createCanvas());

    expect(media.matchMedia).toHaveBeenCalledWith('(prefers-reduced-motion: reduce)');
    expect(media.listenerCount('prefers-reduced-motion')).toBe(1);

    loop.start();
    loop.start(); // restarting must not add a second subscription
    expect(media.listenerCount('prefers-reduced-motion')).toBe(1);
    loop.stop();
  });

  it('falls back to the legacy addListener API when addEventListener is absent', () => {
    const media = createMediaQueryController('legacy');
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const loop = new RenderLoop(createCanvas());

    expect(media.listenerCount('prefers-reduced-motion')).toBe(1);
    loop.dispose();
    expect(media.listenerCount('prefers-reduced-motion')).toBe(0);
  });

  it('observes canvas size changes that never fire a window resize event', () => {
    (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
    const rect = { width: 320, height: 240 };
    const canvas = createCanvas(rect);
    const loop = new RenderLoop(canvas);
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(FakeResizeObserver.instances[0]!.targets).toContain(canvas);

    rect.height = 400;
    FakeResizeObserver.instances[0]!.emit();

    expect(scheduledFrames).toHaveLength(1);
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(400);
    runNextFrame();
    expect(scheduledFrames).toHaveLength(0);
    loop.stop();
  });

  it('falls back to a window resize listener when ResizeObserver is unavailable', () => {
    delete (globalThis as Record<string, unknown>).ResizeObserver;
    const rect = { width: 320, height: 240 };
    const resizeListeners: ChangeListener[] = [];
    (globals.window as { addEventListener?: unknown }).addEventListener = (_type: string, listener: ChangeListener) => {
      resizeListeners.push(listener);
    };
    (globals.window as { removeEventListener?: unknown }).removeEventListener = vi.fn();
    const canvas = createCanvas(rect);
    const loop = new RenderLoop(canvas);
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    expect(resizeListeners).toHaveLength(1);

    rect.width = 500;
    resizeListeners[0]!();
    expect(scheduledFrames).toHaveLength(1);
    expect(canvas.width).toBe(500);
    loop.stop();
  });

  it('does not repaint for repeated canvas-size notifications with unchanged dimensions', () => {
    (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
    const loop = new RenderLoop(createCanvas({ width: 320, height: 240 }));
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    const before = loop.renderGeneration;

    FakeResizeObserver.instances[0]!.emit();
    FakeResizeObserver.instances[0]!.emit();

    expect(loop.renderGeneration).toBe(before);
    expect(scheduledFrames).toHaveLength(0);
    loop.stop();
  });

  it('keeps the backing store and transform aligned across a 1 -> 2 -> 1 DPR change', () => {
    const canvas = createCanvas({ width: 320, height: 240 });
    const loop = new RenderLoop(canvas);
    const ctx = canvas.getContext('2d') as unknown as {
      setTransform: ReturnType<typeof vi.fn>;
      scale: ReturnType<typeof vi.fn>;
    };

    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(240);
    expect(ctx.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, 0);

    (globals.window as { devicePixelRatio: number }).devicePixelRatio = 2;
    loop.resizeCanvas();
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(480);
    expect(ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);

    (globals.window as { devicePixelRatio: number }).devicePixelRatio = 1;
    loop.resizeCanvas();
    expect(canvas.width).toBe(320);
    expect(canvas.height).toBe(240);
    expect(ctx.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, 0);
    expect(ctx.scale).not.toHaveBeenCalled(); // never compounds the scale
    loop.stop();
  });

  it('re-arms the DPR media query so a density change repaints with the new backing store', () => {
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    const canvas = createCanvas({ width: 320, height: 240 });
    const loop = new RenderLoop(canvas);
    expect(media.matchMedia).toHaveBeenCalledWith('(resolution: 1dppx)');
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    expect(scheduledFrames).toHaveLength(0);

    (globals.window as { devicePixelRatio: number }).devicePixelRatio = 2;
    media.emit('resolution: 1dppx');

    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(480);
    expect(media.matchMedia).toHaveBeenCalledWith('(resolution: 2dppx)');
    expect(media.listenerCount('resolution: 1dppx')).toBe(0); // the stale query is released
    expect(media.listenerCount('resolution: 2dppx')).toBe(1);
    expect(scheduledFrames).toHaveLength(1);
    loop.stop();
  });

  it('disposes every runtime observer so leftovers cannot redraw a disposed renderer', () => {
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
    const rect = { width: 320, height: 240 };
    const loop = new RenderLoop(createCanvas(rect));
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    const before = loop.renderGeneration;

    loop.dispose();

    expect(FakeResizeObserver.instances[0]!.disconnected).toBe(true);
    expect(media.listenerCount('prefers-reduced-motion')).toBe(0);

    media.emit('prefers-reduced-motion');
    rect.width = 640;
    FakeResizeObserver.instances[0]!.emit();

    expect(loop.renderGeneration).toBe(before);
    expect(scheduledFrames).toHaveLength(0);
  });

  it('does not attach a second set of observers when the loop restarts', () => {
    const media = createMediaQueryController();
    (globals.window as { matchMedia?: unknown }).matchMedia = media.matchMedia;
    (globalThis as Record<string, unknown>).ResizeObserver = FakeResizeObserver;
    const loop = new RenderLoop(createCanvas());
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.start();
    loop.stop();
    loop.start();

    expect(FakeResizeObserver.instances).toHaveLength(1);
    expect(media.listenerCount('prefers-reduced-motion')).toBe(1);
    loop.stop();
  });

  it('never draws highlights whose coordinates lie outside the map bounds', () => {
    rendererMocks.drawHexHighlight.mockClear();
    const loop = new RenderLoop(createCanvas({ width: 800, height: 600 }));
    loop.setRenderView(projectMapRenderView(minimalState()));
    loop.camera.centerOn({ q: 2, r: 0 });
    loop.setHighlights([
      { coord: { q: 2, r: 0 }, type: 'supply-projected' },
      { coord: { q: 2, r: -1 }, type: 'supply-projected' },
      { coord: { q: 2, r: 3 }, type: 'move' },
      { coord: { q: -1, r: 0 }, type: 'move' },
      { coord: { q: 5, r: 0 }, type: 'move' },
    ]);

    renderOnce(loop);

    expect(rendererMocks.drawHexHighlight).toHaveBeenCalledTimes(1);
  });

  it('retires superseded movement animations for the same unit and clears cursor/selection on campaign switch', () => {
    const loop = new RenderLoop(createCanvas({ width: 800, height: 600 }));
    const stateA = minimalState();
    const unit = {
      id: 'u-1',
      type: 'warrior',
      owner: 'player',
      position: { q: 1, r: 1 },
      health: 100,
      movementLeft: 2,
      maxMovement: 2,
      strength: 20,
      hasAttacked: false,
      fortified: false,
    } as unknown as GameState['units'][string];
    const campaignA: GameState = {
      ...stateA,
      playthroughId: 'campaign-a',
      units: { 'u-1': unit },
    };
    const campaignB: GameState = {
      ...stateA,
      playthroughId: 'campaign-b',
      units: {},
    };
    loop.setRenderView(projectMapRenderView(campaignA));
    loop.setSelectedUnitId('u-1');
    loop.setKeyboardCursor({ q: 1, r: 1 });

    const firstComplete = vi.fn();
    const secondComplete = vi.fn();
    loop.animateUnitMove(unit, [{ q: 1, r: 1 }, { q: 2, r: 1 }], firstComplete);
    loop.animateUnitMove(unit, [{ q: 2, r: 1 }, { q: 3, r: 1 }], secondComplete);
    expect(firstComplete).toHaveBeenCalledTimes(1);
    expect(secondComplete).not.toHaveBeenCalled();

    loop.setRenderView(projectMapRenderView(campaignB));
    expect(secondComplete).toHaveBeenCalledTimes(1);

    rendererMocks.drawKeyboardCursor.mockClear();
    renderOnce(loop);
    expect(rendererMocks.drawKeyboardCursor).not.toHaveBeenCalled();

    // Disposing prevents start() from scheduling frames again.
    loop.dispose();
    const before = loop.paintCounts.full;
    loop.start();
    expect(loop.paintCounts.full).toBe(before);
    expect(scheduledFrames).toHaveLength(0);
  });

  it('clears movement queues on dispose, ignores post-dispose registrations, and aborts remaining movement callbacks on dispose', () => {
    const loop = new RenderLoop(createCanvas({ width: 800, height: 600 }));
    const unitA = {
      id: 'u-a', type: 'warrior', owner: 'player', position: { q: 1, r: 1 },
      health: 100, movementLeft: 2, maxMovement: 2, strength: 20, hasAttacked: false, fortified: false,
    } as unknown as GameState['units'][string];
    const unitB = {
      id: 'u-b', type: 'warrior', owner: 'player', position: { q: 2, r: 1 },
      health: 100, movementLeft: 2, maxMovement: 2, strength: 20, hasAttacked: false, fortified: false,
    } as unknown as GameState['units'][string];
    const base = minimalState();
    loop.setRenderView(projectMapRenderView({ ...base, units: { 'u-a': unitA, 'u-b': unitB } }));

    const secondCallback = vi.fn();
    loop.animateUnitMove(unitA, [{ q: 1, r: 1 }, { q: 1, r: 2 }], () => {
      loop.dispose();
    });
    loop.animateUnitMove(unitB, [{ q: 2, r: 1 }, { q: 2, r: 2 }], secondCallback);
    expect(loop.hasMovingUnit('u-a')).toBe(true);
    expect(loop.hasMovingUnit('u-b')).toBe(true);

    // Trigger both movements to complete by removing both units from state and rendering.
    loop.setRenderView(projectMapRenderView({ ...base, units: {} }));
    renderOnce(loop);

    expect(secondCallback).not.toHaveBeenCalled();
    expect(loop.hasMovingUnit('u-a')).toBe(false);
    expect(loop.hasMovingUnit('u-b')).toBe(false);

    // Post-dispose registrations are ignored and do not leak subscriptions or queue work.
    const onPinchChange = vi.fn(() => () => {});
    loop.setTouchHandler({ isPinching: false, onPinchChange });
    expect(onPinchChange).not.toHaveBeenCalled();

    const postDisposeEffect = vi.fn();
    expect(loop.playEffect('combat-flash', 100, { coord: { q: 1, r: 1 } }, postDisposeEffect)).toBe('');
    const postDisposeMove = vi.fn();
    loop.animateUnitMove(unitA, [{ q: 1, r: 1 }, { q: 2, r: 1 }], postDisposeMove);
    expect(loop.hasMovingUnit('u-a')).toBe(false);
    expect(postDisposeMove).not.toHaveBeenCalled();
  });
});

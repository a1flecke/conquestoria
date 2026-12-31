import { owned } from '../../helpers/owned-state';
import { describe, expect, it, vi } from 'vitest';

const rendererMocks = vi.hoisted(() => ({
  drawHexHighlight: vi.fn(),
  drawMinorCivTerritories: vi.fn(),
  drawUnitGlyph: vi.fn(),
  drawPirateHeadquarters: vi.fn(),
}));

vi.mock('@/adapters/renderer/hex-renderer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/adapters/renderer/hex-renderer')>();
  return {
    ...actual,
    drawHexMap: vi.fn(),
    drawRivers: vi.fn(),
    drawHexHighlight: rendererMocks.drawHexHighlight,
    drawMinorCivTerritories: rendererMocks.drawMinorCivTerritories,
  };
});

vi.mock('@/adapters/renderer/fog-renderer', () => ({
  drawFogOfWar: vi.fn(),
}));

vi.mock('@/adapters/renderer/city-renderer', () => ({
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

import {
  RenderLoop,
  buildMovingUnitEntities,
  positionMovingPirateHeadquarters,
} from '@/adapters/renderer/render-loop';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import type { PirateHeadquartersMapEntity } from '@/adapters/renderer/pirate-headquarters-presentation';
import type { GameState, Unit } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { completeCivs } from '../../helpers/complete-civs';

interface LineRecordingCtx {
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  scale: ReturnType<typeof vi.fn>;
  setTransform: ReturnType<typeof vi.fn>;
}

function createCanvasWithCtx(): { canvas: HTMLCanvasElement; ctx: LineRecordingCtx } {
  const ctx = {
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    globalAlpha: 1,
    scale: vi.fn(),
    setTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
  };

  const canvas = {
    getContext: () => ctx as unknown as CanvasRenderingContext2D,
    getBoundingClientRect: () => ({ width: 320, height: 240 }),
  } as unknown as HTMLCanvasElement;

  return { canvas, ctx };
}

function createCanvas(): HTMLCanvasElement {
  return createCanvasWithCtx().canvas;
}

/**
 * Reconstruct drawn line segments from moveTo/lineTo mock calls using their
 * global invocation order: each lineTo continues from the previous point.
 */
function orderedLineSegments(ctx: LineRecordingCtx): Array<{ fromX: number; toX: number }> {
  const events = [
    ...ctx.moveTo.mock.calls.map((call, index) => ({
      kind: 'moveTo' as const,
      x: call[0] as number,
      order: ctx.moveTo.mock.invocationCallOrder[index]!,
    })),
    ...ctx.lineTo.mock.calls.map((call, index) => ({
      kind: 'lineTo' as const,
      x: call[0] as number,
      order: ctx.lineTo.mock.invocationCallOrder[index]!,
    })),
  ].sort((a, b) => a.order - b.order);

  const segments: Array<{ fromX: number; toX: number }> = [];
  for (let i = 1; i < events.length; i++) {
    if (events[i]!.kind === 'lineTo') {
      segments.push({ fromX: events[i - 1]!.x, toX: events[i]!.x });
    }
  }
  return segments;
}

describe('render-loop wrap parity', () => {
  (globalThis as typeof globalThis & { window?: unknown }).window = { devicePixelRatio: 1 } as Window & typeof globalThis;

  it('frames movement using the nearby map copy across the wrap seam', () => {
    const loop = new RenderLoop(createCanvas());
    const state = createNewGame(undefined, 'frame-movement', 'small');
    owned(state, 'map').wrapsHorizontally = true;
    loop.setRenderView(projectMapRenderView(state));
    const from = { q: state.map.width - 1, r: 1 };
    const frame = vi.spyOn(loop.camera, 'frameHexPair');
    loop.frameMovement(from, { q: 0, r: 1 }, 60);
    expect(frame).toHaveBeenCalledWith(from, { q: state.map.width, r: 1 }, 60);
  });

  it('draws water-recovery highlights with the amber recovery color', () => {
    rendererMocks.drawHexHighlight.mockReset();
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {},
      minorCivs: {},
      cities: {},
      units: {},
      civilizations: {
        player: { color: '#4a90d9', visibility: { tiles: {} } },
      },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setHighlights([{ coord: { q: 0, r: 0 }, type: 'water-recovery' }]);
    loop.camera.isHexVisible = () => true;

    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawHexHighlight).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      'rgba(245, 184, 73, 0.55)',
      '#fff0a8',
    );
  });

  it('resets the device-pixel transform on every viewport resize instead of compounding it', () => {
    const windowRef = globalThis.window as Window & typeof globalThis;
    const originalDpr = windowRef.devicePixelRatio;
    windowRef.devicePixelRatio = 2;
    try {
      const { canvas, ctx } = createCanvasWithCtx();
      const loop = new RenderLoop(canvas);

      loop.resizeCanvas();

      expect(ctx.setTransform).toHaveBeenLastCalledWith(2, 0, 0, 2, 0, 0);
      expect(ctx.scale).not.toHaveBeenCalled();
    } finally {
      windowRef.devicePixelRatio = originalDpr;
    }
  });

  it('refreshes cached overlay providers and toggle state for a hot-seat handoff', () => {
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'human-a',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, units: {},
      cities: {
        aegis: {
          id: 'aegis', owner: 'human-a', position: { q: 1, r: 1 },
          buildings: ['anti_air_battery'],
        },
      },
      civilizations: {
        'human-a': { color: '#4a90d9', visibility: { tiles: {} } },
        'human-b': { color: '#ef4444', visibility: { tiles: {} } },
      },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    const cachedProviders = (loop as unknown as { renderView: { airDefenseProviders: unknown[] } }).renderView.airDefenseProviders;
    expect(cachedProviders)
      .toHaveLength(1);
    expect(loop.toggleAirDefenseOverlay()).toBe(true);
    (loop as unknown as { render(): void }).render();
    (loop as unknown as { render(): void }).render();
    expect((loop as unknown as { renderView: { airDefenseProviders: unknown[] } }).renderView.airDefenseProviders)
      .toBe(cachedProviders);

    loop.setRenderView(projectMapRenderView({ ...state, currentPlayer: 'human-b' }));

    expect(loop.isAirDefenseOverlayEnabled('human-b')).toBe(false);
    expect((loop as unknown as { renderView: { airDefenseProviders: unknown[] } }).renderView.airDefenseProviders)
      .toHaveLength(0);
  });

  it('scopes the supply overlay to the current viewer across a hot-seat handoff (#544 MR6 item 85)', () => {
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'human-a',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, units: {},
      cities: {
        'human-a-city': {
          id: 'human-a-city', owner: 'human-a', position: { q: 1, r: 1 },
          buildings: [], maturity: 'town', foundedTurn: 1,
        },
        'human-b-city': {
          id: 'human-b-city', owner: 'human-b', position: { q: 3, r: 1 },
          buildings: [], maturity: 'town', foundedTurn: 1,
        },
      },
      civilizations: {
        'human-a': {
          color: '#4a90d9', techState: { completed: [] },
          visibility: { tiles: { '1,1': 'visible' } },
        },
        'human-b': {
          color: '#ef4444', techState: { completed: [] },
          visibility: { tiles: { '3,1': 'visible' } },
        },
      },
    } as unknown as GameState);

    let activeState = state;
    loop.setSupplyOverlayChangeHandler((viewerId, enabled) => {
      loop.setRenderView(projectMapRenderView(activeState, undefined, { viewerId, includeSupplyOverlay: enabled }));
    });
    loop.setRenderView(projectMapRenderView(activeState));
    expect(loop.toggleSupplyOverlay()).toBe(true);
    expect(loop.isSupplyOverlayEnabled('human-a')).toBe(true);
    const presentationForA = (loop as unknown as {
      renderView: { supplyOverlay: { sources: Array<{ coord: { q: number; r: number } }> } };
    }).renderView.supplyOverlay;
    expect(presentationForA.sources.some(s => s.coord.q === 1 && s.coord.r === 1)).toBe(true);
    expect(presentationForA.sources.some(s => s.coord.q === 3 && s.coord.r === 1)).toBe(false);

    activeState = { ...state, currentPlayer: 'human-b' };
    loop.setRenderView(projectMapRenderView(activeState));

    // human-b never toggled the overlay on -- their own per-viewer flag must
    // start disabled, not inherit human-a's enabled state.
    expect(loop.isSupplyOverlayEnabled('human-b')).toBe(false);
    expect(loop.toggleSupplyOverlay()).toBe(true);
    const presentationForB = (loop as unknown as {
      renderView: { supplyOverlay: { sources: Array<{ coord: { q: number; r: number } }> } };
    }).renderView.supplyOverlay;
    expect(presentationForB.sources.some(s => s.coord.q === 3 && s.coord.r === 1)).toBe(true);
    expect(presentationForB.sources.some(s => s.coord.q === 1 && s.coord.r === 1)).toBe(false);
  });

  it('draws air-mission highlights with distinct strike and recon colors', () => {
    rendererMocks.drawHexHighlight.mockReset();
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {},
      minorCivs: {},
      cities: {},
      units: {},
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: {} } } },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setHighlights([
      { coord: { q: 0, r: 0 }, type: 'air-strike' },
      { coord: { q: 1, r: 0 }, type: 'air-recon' },
    ]);
    loop.camera.isHexVisible = () => true;

    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawHexHighlight).toHaveBeenCalledWith(
      expect.anything(), expect.any(Number), expect.any(Number), expect.any(Number), '#f97316', undefined,
    );
    expect(rendererMocks.drawHexHighlight).toHaveBeenCalledWith(
      expect.anything(), expect.any(Number), expect.any(Number), expect.any(Number), '#38bdf8', undefined,
    );
  });

  it('mirrors movement highlights through the horizontal seam', () => {
    rendererMocks.drawHexHighlight.mockReset();
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: true, tiles: {}, rivers: [] },
      tribalVillages: {},
      minorCivs: {},
      cities: {},
      units: {},
      civilizations: {
        player: {
          color: '#4a90d9',
          visibility: { tiles: {} },
        },
      },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setHighlights([{ coord: { q: 0, r: 0 }, type: 'move' }]);
    loop.camera.isHexVisible = (coord) => coord.q === 0 || coord.q === 5;

    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawHexHighlight).toHaveBeenCalledTimes(2);
  });

  it('mirrors minor-civ territory through the horizontal seam', () => {
    rendererMocks.drawMinorCivTerritories.mockReset();
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: true, tiles: {}, rivers: [] },
      tribalVillages: {},
      minorCivs: {
        'mc-sparta': {
          id: 'mc-sparta',
          cityId: 'city-1',
          definitionId: 'sparta',
          isDestroyed: false,
        },
      },
      cities: {
        'city-1': {
          id: 'city-1',
          name: 'Sparta',
          owner: 'mc-sparta',
          population: 2,
          buildings: [],
          position: { q: 0, r: 0 },
        },
      },
      units: {},
      civilizations: {
        player: {
          color: '#4a90d9',
          visibility: { tiles: { '0,0': 'visible' } },
        },
      },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawMinorCivTerritories).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([
        expect.objectContaining({ minorCivId: 'mc-sparta', coords: expect.arrayContaining([{ q: 0, r: 0 }]) }),
      ]),
      { width: 5, height: 3, wrapsHorizontally: true },
      expect.anything(),
    );
  });

  it('passes viewer-scoped pirate headquarters presentation into the map layer', () => {
    rendererMocks.drawPirateHeadquarters.mockReset();
    const loop = new RenderLoop(createCanvas());
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: {},
      pirates: { version: 1, factions: {}, history: [], pressure: { value: 0, suppression: [] }, intelByCiv: {}, nextSpawnCheckTurn: 1 },
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: {} } } },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setSelectedPirateFactionId('pirate-1');
    (loop as unknown as { render: () => void }).render();

    const expectedMapMeta = { width: 5, height: 3, wrapsHorizontally: false };
    expect(rendererMocks.drawPirateHeadquarters).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ entities: expect.any(Array), regions: [] }),
      expect.anything(),
      expectedMapMeta,
      expect.any(Set),
    );
    expect(rendererMocks.drawPirateHeadquarters).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ entities: [], regions: expect.any(Array) }),
      expect.anything(),
      expectedMapMeta,
    );
  });

  it('draws a seam-crossing journey path as a short wrapped step, not a full-map line', () => {
    const { canvas, ctx } = createCanvasWithCtx();
    const loop = new RenderLoop(canvas);
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: true, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: {},
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: {} } } },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setJourneyPath([{ q: 4, r: 1 }, { q: 0, r: 1 }]);
    loop.camera.centerOn({ q: 4.5, r: 1 });

    (loop as unknown as { render: () => void }).render();

    const segments = orderedLineSegments(ctx);
    expect(segments.length).toBeGreaterThan(0);
    const hexStep = Math.sqrt(3) * loop.camera.hexSize;
    for (const segment of segments) {
      expect(Math.abs(segment.toX - segment.fromX)).toBeLessThan(hexStep * 2);
    }
  });

  it('draws the journey path at the visible ghost copy when the camera views the seam', () => {
    const { canvas, ctx } = createCanvasWithCtx();
    const loop = new RenderLoop(canvas);
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: true, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: {},
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: {} } } },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.setJourneyPath([{ q: 0, r: 1 }, { q: 1, r: 1 }]);
    loop.camera.centerOn({ q: 5, r: 1 });

    (loop as unknown as { render: () => void }).render();

    const points = [
      ...ctx.moveTo.mock.calls.map(call => call[0] as number),
      ...ctx.lineTo.mock.calls.map(call => call[0] as number),
    ];
    expect(points.some(x => x >= 0 && x <= 320)).toBe(true);
  });

  it('draws a seam-crossing trade route as a short wrapped line, not a full-map line', () => {
    const { canvas, ctx } = createCanvasWithCtx();
    const loop = new RenderLoop(canvas);
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: true, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {},
      cities: {
        c1: { id: 'c1', owner: 'player', position: { q: 4, r: 1 } },
        c2: { id: 'c2', owner: 'player', position: { q: 0, r: 1 } },
      },
      units: {},
      marketplace: { tradeRoutes: [{ fromCityId: 'c1', toCityId: 'c2' }] },
      civilizations: {
        player: {
          color: '#4a90d9',
          visibility: { tiles: { '4,1': 'visible', '0,1': 'visible' } },
        },
      },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.camera.centerOn({ q: 4.5, r: 1 });

    (loop as unknown as { render: () => void }).render();

    const segments = orderedLineSegments(ctx);
    expect(segments.length).toBeGreaterThan(0);
    const hexStep = Math.sqrt(3) * loop.camera.hexSize;
    for (const segment of segments) {
      expect(Math.abs(segment.toX - segment.fromX)).toBeLessThan(hexStep * 2);
    }
  });

  it('runs movement completion callbacks after the unit leaves the moving set', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'u1',
      owner: 'player',
      type: 'warrior',
      position: { q: 0, r: 0 },
      movementPointsLeft: 1,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {},
      minorCivs: {},
      cities: {},
      units: { u1: unit },
      civilizations: {
        player: {
          color: '#4a90d9',
          visibility: { tiles: { '1,0': 'visible' } },
        },
      },
    } as unknown as GameState);
    let callbackSawMoving = true;

    loop.setRenderView(projectMapRenderView(state));
    loop.camera.isHexVisible = () => true;
    loop.animateUnitMove(unit as Unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }], () => {
      callbackSawMoving = loop.hasMovingUnit('u1');
    });
    nowSpy.mockReturnValue(1000);

    (loop as unknown as { render: () => void }).render();

    expect(callbackSawMoving).toBe(false);
    nowSpy.mockRestore();
  });

  it('#1039: still fires the completion callback when the destination tile is unexplored', () => {
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'u1', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: true,
      hasActed: false, isResting: false,
    } as Unit;
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: { u1: unit },
      // '1,0' — the move destination — is NOT in the visibility map, so it reads
      // as 'unexplored'. The slide is not drawn, but the callback must still run.
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: {} } } },
    } as unknown as GameState);
    let completed = false;

    loop.setRenderView(projectMapRenderView(state));
    loop.camera.isHexVisible = () => true;
    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }], () => { completed = true; });
    nowSpy.mockReturnValue(1000); // past the animation duration

    (loop as unknown as { render: () => void }).render();

    expect(completed).toBe(true);
    expect(loop.hasMovingUnit('u1')).toBe(false);
    nowSpy.mockRestore();
  });

  it('drops a normal movement snapshot when the authoritative unit is deleted', () => {
    rendererMocks.drawUnitGlyph.mockReset();
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'deleted', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false,
      hasActed: false, isResting: false,
    } as Unit;
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: { width: 5, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: {},
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: { '1,0': 'visible' } } } },
    } as unknown as GameState);
    let completed = false;

    loop.setRenderView(projectMapRenderView(state));
    loop.camera.isHexVisible = () => true;
    loop.animateUnitMove(unit, [{ q: 0, r: 0 }, { q: 1, r: 0 }], () => { completed = true; });
    nowSpy.mockReturnValue(100);
    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawUnitGlyph).not.toHaveBeenCalled();
    expect(completed).toBe(true);
    expect(loop.hasMovingUnit('deleted')).toBe(false);
    nowSpy.mockRestore();
  });

  it('keeps a detached boarding slide visible after cargo leaves authoritative map state', () => {
    rendererMocks.drawUnitGlyph.mockReset();
    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    const loop = new RenderLoop(createCanvas());
    const unit = {
      id: 'cargo', owner: 'player', type: 'warrior', position: { q: 0, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false,
      hasActed: false, isResting: false,
    } as Unit;
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map: {
        width: 5,
        height: 3,
        wrapsHorizontally: false,
        tiles: {
          '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
        rivers: [],
      },
      tribalVillages: {}, minorCivs: {}, cities: {}, units: {},
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: { '1,0': 'visible' } } } },
    } as unknown as GameState);

    loop.setRenderView(projectMapRenderView(state));
    loop.camera.isHexVisible = () => true;
    loop.animateUnitSlide(unit, { q: 1, r: 0 });
    nowSpy.mockReturnValue(100);
    (loop as unknown as { render: () => void }).render();

    expect(rendererMocks.drawUnitGlyph).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  it('builds one interpolated DOM entity for a moving pirate without a stale endpoint duplicate', () => {
    const pirate = {
      id: 'pirate-ship', owner: 'pirate-1', type: 'pirate_corsair', position: { q: 5, r: 0 },
      movementPointsLeft: 2, health: 60, experience: 0, hasMoved: true,
      hasActed: false, isResting: false,
    } as Unit;
    const map = {
      width: 6,
      height: 3,
      wrapsHorizontally: true,
      tiles: {
        '5,0': { coord: { q: 5, r: 0 }, terrain: 'ocean', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
      },
      rivers: [],
    } as unknown as GameState['map'];
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map,
      cities: {},
      minorCivs: {},
      tribalVillages: {},
      units: { [pirate.id]: pirate },
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: { '5,0': 'visible' }, lastSeen: {} } } },
    } as unknown as GameState);
    const view = projectMapRenderView(state);
    const animation = {
      unit: pirate,
      path: [{ q: 0, r: 0 }, { q: 5, r: 0 }],
      renderPath: [{ q: 0, r: 0 }, { q: -1, r: 0 }],
      from: { q: 0, r: 0 }, to: { q: 5, r: 0 }, duration: 220, startTime: 0,
    };

    const entities = buildMovingUnitEntities(
      { ...view, colorLookup: { ...view.colorLookup, 'pirate-1': '#8b2635' } },
      [animation],
      110,
    );

    expect(entities).toHaveLength(1);
    expect(entities[0]).toMatchObject({
      id: 'pirate-ship', faction: 'pirates', state: 'walk', coord: { q: -0.5, r: 0 },
    });
  });

  it('does not place moving DOM sprites above fog on merely seen tiles', () => {
    const pirate = {
      id: 'hidden-pirate', owner: 'pirate-1', type: 'pirate_corsair', position: { q: 1, r: 0 },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: true,
      hasActed: false, isResting: false,
    } as Unit;
    const map = { width: 6, height: 3, wrapsHorizontally: false, tiles: {}, rivers: [] } as GameState['map'];
    const state = completeCivs({
      turn: 1,
      currentPlayer: 'player',
      map,
      cities: {},
      minorCivs: {},
      tribalVillages: {},
      units: { [pirate.id]: pirate },
      civilizations: { player: { color: '#4a90d9', visibility: { tiles: { '1,0': 'fog' }, lastSeen: {} } } },
    } as unknown as GameState);
    const animation = {
      unit: { ...pirate, position: { q: 0, r: 0 } },
      path: [{ q: 0, r: 0 }, { q: 1, r: 0 }], renderPath: [{ q: 0, r: 0 }, { q: 1, r: 0 }],
      from: { q: 0, r: 0 }, to: { q: 1, r: 0 }, duration: 220, startTime: 0,
    };

    expect(buildMovingUnitEntities(
      projectMapRenderView(state),
      [animation],
      110,
    )).toEqual([]);
  });

  it('moves a flotilla landmark with its flagship across the short wrapped path', () => {
    const pirate = {
      id: 'flagship', owner: 'pirate-1', type: 'pirate_mothership', position: { q: 5, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true,
      hasActed: true, isResting: false,
    } as Unit;
    const entity = {
      id: 'pirate-headquarters-pirate-1', factionId: 'pirate-1', subtype: 'deep-sea-flotilla',
      coord: { q: 5, r: 0 }, stage: 5, tier: 3, mode: 'current', behaviorMode: 'blockade',
      damage: 0, selected: false, label: 'headquarters', flagshipUnitId: 'flagship',
    } satisfies PirateHeadquartersMapEntity;
    const animation = {
      unit: { ...pirate, position: { q: 0, r: 0 } },
      path: [{ q: 0, r: 0 }, { q: 5, r: 0 }], renderPath: [{ q: 0, r: 0 }, { q: -1, r: 0 }],
      from: { q: 0, r: 0 }, to: { q: 5, r: 0 }, duration: 220, startTime: 0,
    };

    expect(positionMovingPirateHeadquarters([entity], [animation], 110)[0]).toMatchObject({
      coord: { q: -0.5, r: 0 }, behaviorMode: 'relocating',
    });
  });
});

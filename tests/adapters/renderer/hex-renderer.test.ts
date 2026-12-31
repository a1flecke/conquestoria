import { draftOf, type Draft } from '@/kernel/immutability';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, hexToPixel, mapHexesInRange } from '@/kernel/hex-utils';
import { fixtureValue } from '../../helpers/fixture-value';
import { owned } from '../../helpers/owned-state';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Camera } from '@/application/view-models/camera';
import { collectVisibleMapTiles } from '@/adapters/renderer/wrap-rendering';
import {
  drawHexHighlight,
  drawHexMap,
  drawRoads,
  drawRivers,
  drawMinorCivTerritories,
  IMPROVEMENT_ICONS,
  roadAmbientHalfWidth,
  segmentIntersectsAmbientRegions,
  tileMayTouchAmbientRegions,
} from '@/adapters/renderer/hex-renderer';
import { getRailSegmentImage } from '@/adapters/renderer/improvements/rail-segment-loader';
import { CoastalEdgeCache } from '@/adapters/renderer/terrain/coastal-edge-cache';
import * as mapRenderView from '@/application/view-models/map-render-view';
import { getChartedFreightPassage, resolveTilePresentationForViewer } from '@/application/view-models/tile-presentation';
import type {
  MapRenderView,
  RenderMinorCivTerritoryView,
  RenderTileView,
} from '@/application/view-models/map-render-view.types';
import { beginPaintTracking, paintAmbientRegion, paintWasTimeVarying, type PaintBounds } from '@/adapters/renderer/paint-clock';
import { createNewGame } from '@/engine/setup/game-state';
import { RESOURCE_TECH } from '@/domain/resources';
import type { GameMap, HexTile, TerrainType } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';

vi.mock('@/adapters/renderer/improvements/rail-segment-loader', () => ({
  getRailSegmentImage: vi.fn(() => ({} as HTMLImageElement)),
}));

class MockCanvasContext {
  strokeCalls: string[] = [];
  textCalls: string[] = [];
  fillTextCalls: Array<{ text: string; x: number; y: number; font: string }> = [];
  fillRectCalls: Array<{ x: number; y: number; width: number; height: number }> = [];
  drawImageCalls = 0;
  fillCalls: string[] = [];
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 0;
  font = '';
  textAlign: CanvasTextAlign = 'start';
  textBaseline: CanvasTextBaseline = 'alphabetic';
  globalAlpha = 1;
  shadowColor = '';
  shadowBlur = 0;

  save(): void {}
  restore(): void {}
  translate(): void {}
  transform(_a: number, _b: number, _c: number, _d: number, _x: number, _y: number): void {}
  rotate(): void {}
  beginPath(): void {}
  moveTo(_x: number, _y: number): void {}
  lineTo(_x: number, _y: number): void {}
  bezierCurveTo(_x1: number, _y1: number, _x2: number, _y2: number, _x: number, _y: number): void {}
  arc(): void {}
  ellipse(): void {}
  closePath(): void {}
  fillRect(x: number, y: number, width: number, height: number): void {
    this.fillRectCalls.push({ x, y, width, height });
  }
  fill(): void {
    this.fillCalls.push(this.fillStyle);
  }
  drawImage(): void {
    this.drawImageCalls += 1;
  }
  fillText(text: string, x: number = 0, y: number = 0): void {
    this.textCalls.push(text);
    this.fillTextCalls.push({ text, x, y, font: this.font });
  }
  stroke(): void {
    this.strokeCalls.push(this.strokeStyle);
  }
}

beforeAll(() => { vi.stubGlobal('Path2D', MockCanvasContext); });
afterAll(() => { vi.unstubAllGlobals(); });

function makeMap(): Draft<GameMap> {
  return draftOf({
    width: 2,
    height: 1,
    wrapsHorizontally: false,
    rivers: [],
    tiles: {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain: 'grassland',
        elevation: 'flat',
        movementCost: 1,
        owner: 'player',
        improvement: 'none',
        improvementTurnsLeft: 0,
      },
      '1,0': {
        coord: { q: 1, r: 0 },
        terrain: 'grassland',
        elevation: 'flat',
        movementCost: 1,
        owner: 'ai-1',
        improvement: 'none',
        improvementTurnsLeft: 0,
      },
    },
  } as unknown as GameMap);
}

function makeCamera(): Camera {
  return {
    hexSize: 48,
    zoom: 1,
    isHexVisible: () => true,
    worldToScreen: (x: number, y: number) => ({ x, y }),
  } as unknown as Camera;
}

interface TestHexViewOptions {
  viewerId?: string;
  visibility?: VisibilityMap;
  viewerTechs?: ReadonlySet<string>;
  completedTechsByCiv?: Readonly<Record<string, readonly string[]>>;
  villagePositions?: ReadonlySet<string>;
  lairGlyphs?: ReadonlyMap<string, string>;
  cityTileKeys?: ReadonlySet<string>;
  currentTurn?: number;
  revisionKey?: string;
}

function makeHexView(
  map: GameMap,
  options: TestHexViewOptions = {},
): Pick<MapRenderView, 'viewerId' | 'revisionKey' | 'dirtyTileKeys' | 'map' | 'tiles' | 'tileDrawOrder' | 'rivers'> {
  const viewerId = options.viewerId ?? 'player';
  const visibility = options.visibility;
  const viewerTechs = options.viewerTechs ?? new Set<string>();
  const completedTechsByCiv = options.completedTechsByCiv ?? {};
  const villagePositions = options.villagePositions ?? new Set<string>();
  const lairGlyphs = options.lairGlyphs ?? new Map<string, string>();
  const cityTileKeys = options.cityTileKeys ?? new Set<string>();
  const currentTurn = options.currentTurn;
  const tiles: Record<string, RenderTileView> = {};

  for (const [key, rawTile] of Object.entries(map.tiles)) {
    const presentation = resolveTilePresentationForViewer(map, visibility, rawTile.coord, completedTechsByCiv);
    if (presentation.kind === 'unexplored') continue;
    const rawPassage = getChartedFreightPassage(rawTile, viewerId, visibility);
    const freightPassage = rawPassage
      ? {
          approaches: [{ ...rawPassage.approaches[0] }, { ...rawPassage.approaches[1] }] as const,
          open: rawPassage.open,
        }
      : undefined;
    const tile = presentation.tile;
    const owner = tile.owner;
    const ownerCompleted = owner ? completedTechsByCiv[owner] : undefined;
    const resource = tile.resource && viewerTechs.has(RESOURCE_TECH[tile.resource] ?? '')
      ? (tile.resource as RenderTileView['resource'])
      : null;
    const isLive = presentation.kind === 'live';
    const isDevastated = isLive
      && currentTurn !== undefined
      && rawTile.devastatedUntilTurn !== undefined
      && rawTile.devastatedUntilTurn > currentTurn;
    const lairGlyph = isLive ? lairGlyphs.get(key) : undefined;
    tiles[key] = {
      visibility: isLive ? 'visible' : 'fog',
      presentationKind: presentation.kind,
      coord: { ...rawTile.coord },
      terrain: tile.terrain,
      elevation: tile.elevation,
      resource,
      improvement: tile.improvement,
      improvementTurnsLeft: tile.improvementTurnsLeft,
      fortTier: isLive && ownerCompleted?.includes('fortification-engineering') ? 'citadel' : 'fort',
      owner,
      showOwnerBorder: Boolean(owner),
      hasRiver: tile.hasRiver,
      wonder: tile.wonder,
      hasRoad: Boolean(tile.hasRoad),
      hasRail: presentation.hasRail,
      isDevastated,
      isVillage: isLive && villagePositions.has(key),
      ...(lairGlyph !== undefined ? { lairGlyph } : {}),
      ...(freightPassage ? { freightPassage } : {}),
      hasProjectedCity: cityTileKeys.has(key),
    };
  }

  const tileDrawOrder = Object.values(tiles)
    .sort((a, b) => a.coord.r - b.coord.r || a.coord.q - b.coord.q)
    .map(tile => hexKey(tile.coord));

  return {
    viewerId,
    revisionKey: options.revisionKey ?? `${viewerId}:0`,
    dirtyTileKeys: [],
    map: {
      width: map.width,
      height: map.height,
      wrapsHorizontally: Boolean(map.wrapsHorizontally),
    },
    tiles,
    tileDrawOrder,
    rivers: map.rivers.map(river => ({ from: { ...river.from }, to: { ...river.to } })),
  };
}

describe('adjacent river crossings', () => {
  it.each([
    { q: 1, r: 0 }, { q: 0, r: 1 }, { q: -1, r: 1 },
    { q: -1, r: 0 }, { q: 0, r: -1 }, { q: 1, r: -1 },
  ])('spans the shared edge in direction $q,$r', (direction) => {
    const from = { q: 3, r: 3 };
    const to = { q: from.q + direction.q, r: from.r + direction.r };
    const map = makeMap();
    const tile = fixtureValue(map.tiles['0,0']);
    map.width = map.height = 7;
    map.tiles = { [hexKey(from)]: { ...tile, coord: from }, [hexKey(to)]: { ...tile, coord: to } };
    map.rivers.push({ from, to });
    const camera = makeCamera();
    const context = new MockCanvasContext();
    const move = vi.spyOn(context, 'moveTo');
    const curve = vi.spyOn(context, 'bezierCurveTo');

    drawRivers(context as unknown as CanvasRenderingContext2D, makeHexView(map), camera);

    const [startX, startY] = fixtureValue(move.mock.calls[0]);
    const [controlX1, controlY1, controlX2, controlY2, endX, endY] = fixtureValue(curve.mock.calls[0]);
    const a = hexToPixel(from, camera.hexSize);
    const b = hexToPixel(to, camera.hexSize);
    for (const center of [a, b]) {
      expect(Math.hypot(startX - center.x, startY - center.y)).toBeCloseTo(camera.hexSize);
      expect(Math.hypot(endX - center.x, endY - center.y)).toBeCloseTo(camera.hexSize);
    }
    expect(Math.hypot(startX - endX, startY - endY)).toBeCloseTo(camera.hexSize);
    const midpointX = (startX + 3 * controlX1 + 3 * controlX2 + endX) / 8;
    const midpointY = (startY + 3 * controlY1 + 3 * controlY2 + endY) / 8;
    expect(midpointX).toBeCloseTo((a.x + b.x) / 2);
    expect(midpointY).toBeCloseTo((a.y + b.y) / 2);
    expect(new Set(context.strokeCalls).size).toBe(3);
  });

  it('draws the shortest wrapped crossing once per visible copy even with reversed records', () => {
    const map = makeMap();
    const from = { q: 0, r: 0 };
    const to = { q: 6, r: 0 };
    map.width = 7;
    map.wrapsHorizontally = true;
    map.tiles['6,0'] = { ...fixtureValue(map.tiles['1,0']), coord: to };
    map.rivers.push({ from, to }, { from: to, to: from });
    const camera = makeCamera();
    camera.isHexVisible = coord => Math.abs(coord.q) <= 1;
    const context = new MockCanvasContext();
    const move = vi.spyOn(context, 'moveTo');
    const curve = vi.spyOn(context, 'bezierCurveTo');

    drawRivers(context as unknown as CanvasRenderingContext2D, makeHexView(map), camera);

    expect(move).toHaveBeenCalledTimes(1);
    const [startX, startY] = fixtureValue(move.mock.calls[0]);
    const [, , , , endX, endY] = fixtureValue(curve.mock.calls[0]);
    expect(startX).toBeCloseTo(-Math.sqrt(3) * camera.hexSize / 2);
    expect(endX).toBeCloseTo(startX);
    expect(Math.abs(endY - startY)).toBeCloseTo(camera.hexSize);
  });

  it('joins a bend and branch at their real corner and leaves a disconnected crossing separate', () => {
    const map = makeMap();
    const a = { q: 1, r: 1 };
    const b = { q: 2, r: 1 };
    const c = { q: 1, r: 2 };
    const d = { q: 4, r: 4 };
    const e = { q: 5, r: 4 };
    map.width = map.height = 7;
    const tile = fixtureValue(map.tiles['0,0']);
    map.tiles = Object.fromEntries([a, b, c, d, e].map(coord => [hexKey(coord), { ...tile, coord }]));
    const context = new MockCanvasContext();
    const move = vi.spyOn(context, 'moveTo');
    const curve = vi.spyOn(context, 'bezierCurveTo');
    const check = () => {
      move.mockClear();
      curve.mockClear();
      drawRivers(context as unknown as CanvasRenderingContext2D, makeHexView(map), makeCamera());
      const ends = curve.mock.calls.map(([, , , , x, y]) => [x, y] as const);
      const distances = [...move.mock.calls, ...ends].map(([x, y]) => {
        const center = hexToPixel(a, 48);
        return Math.hypot(x - center.x - Math.sqrt(3) * 24, y - center.y - 24);
      });
      return distances.filter(distance => distance < 0.01).length;
    };

    map.rivers = [{ from: a, to: b }, { from: a, to: c }, { from: d, to: e }];
    expect(check()).toBe(2);
    expect(move).toHaveBeenCalledTimes(3);
    map.rivers = [...map.rivers, { from: b, to: c }];
    expect(check()).toBe(3);
    expect(move).toHaveBeenCalledTimes(4);
  });

  it('keeps an adjacent edge out of the render when either side has no charted terrain', () => {
    const map = makeMap();
    map.rivers.push({ from: { q: 0, r: 0 }, to: { q: 1, r: 0 } });
    const context = new MockCanvasContext();
    const visibility: VisibilityMap = { tiles: { '0,0': 'visible', '1,0': 'fog' } };

    drawRivers(context as unknown as CanvasRenderingContext2D, makeHexView(map, { visibility }), makeCamera());

    expect(context.strokeCalls).toEqual([]);
  });
});

describe('long geographic river records', () => {
  it('paints only the charted river-bearing endpoints and leaves the intervening hexes clear', () => {
    const map = makeMap();
    const tile = fixtureValue(map.tiles['0,0']);
    map.width = 5;
    for (let q = 0; q < map.width; q++) {
      map.tiles[`${q},0`] = { ...tile, coord: { q, r: 0 }, hasRiver: q === 0 || q === 4 };
    }
    const from = { q: 0, r: 0 };
    const to = { q: 4, r: 0 };
    map.rivers = [{ from, to }, { from: to, to: from }];
    const visibility: VisibilityMap = { tiles: { '0,0': 'visible', '4,0': 'fog' } };
    const end = fixtureValue(map.tiles['4,0']);
    const camera = makeCamera();
    const paint = (intel: VisibilityMap, sources: HexCoord[]) => {
      const context = new MockCanvasContext();
      const transforms = vi.spyOn(context, 'transform');
      drawRivers(context as unknown as CanvasRenderingContext2D, makeHexView(map, { visibility: intel }), camera);

      expect(context.strokeCalls).toEqual([]);
      expect(context.fillCalls).toHaveLength(2 * sources.length);
      const placed = transforms.mock.calls.filter(([a, b]) => Math.hypot(a, b) > 1);
      const touched = placed.map(([, , , , x, y]) => {
        const endpoint = sources.find(coord => {
          const center = hexToPixel(coord, camera.hexSize);
          return Math.hypot(x - center.x, y - center.y) < 0.01;
        });
        return hexKey(fixtureValue(endpoint));
      });
      expect(touched.sort()).toEqual(sources.map(hexKey).sort());
      return context.fillCalls.length;
    };

    const visible = paint(visibility, [from]);
    expect(paint({ ...visibility, lastSeen: { '4,0': { ...end, hasRiver: false } } }, [from])).toBe(visible);
    expect(paint({ ...visibility, lastSeen: { '4,0': end } }, [from, to])).toBe(2 * visible);
    map.rivers = [{ from, to }];
    expect(paint(visibility, [from])).toBe(visible);
  });

  it('uses the same charted endpoint for a wrapped copy', () => {
    const map = makeMap();
    map.width = 5;
    map.wrapsHorizontally = true;
    const from = { q: 0, r: 0 };
    const to = { q: 2, r: 0 };
    const tile = fixtureValue(map.tiles['0,0']);
    tile.hasRiver = true;
    map.tiles['2,0'] = { ...tile, coord: to };
    map.rivers = [{ from, to }];
    const camera = makeCamera();
    camera.isHexVisible = ({ q }) => q >= 5 && q <= 7;
    const ctx = new MockCanvasContext();
    const transforms = vi.spyOn(ctx, 'transform');
    drawRivers(ctx as unknown as CanvasRenderingContext2D, makeHexView(map, {
      visibility: { tiles: { '0,0': 'visible', '2,0': 'fog' } },
    }), camera);

    const center = hexToPixel({ q: 5, r: 0 }, camera.hexSize);
    expect(ctx.fillCalls).toHaveLength(2);
    expect(transforms.mock.calls.filter(([a, b]) => Math.hypot(a, b) > 1)
      .map(([, , , , x, y]) => [x, y])).toEqual([[center.x, center.y]]);
    expect(ctx.strokeCalls).toEqual([]);
  });
});

describe('terrain label zoom', () => {
  it('hides terrain names at overview and restores them at normal zoom', () => {
    const map = makeMap();
    fixtureValue(map.tiles['1,0']).terrain = 'ocean';
    const camera = makeCamera();
    const paint = () => {
      const ctx = new MockCanvasContext();
      drawHexMap(ctx as unknown as CanvasRenderingContext2D, makeHexView(map), camera);
      return ctx.textCalls;
    };

    expect(paint()).toEqual(['Grass', 'Ocean']);
    camera.zoom = 0.75;
    expect(paint()).toEqual([]);
    camera.zoom = 1;
    expect(paint()).toEqual(['Grass', 'Ocean']);
  });
});

describe('charted coastal shelf', () => {
  it('reuses coast neighbors for the same view and rechecks them when fog intel changes', () => {
    const map = makeMap();
    fixtureValue(map.tiles['0,0']).terrain = 'coast';
    const known: VisibilityMap = { tiles: { '0,0': 'visible', '1,0': 'visible' } };
    const fog: VisibilityMap = { tiles: { '0,0': 'visible', '1,0': 'fog' } };
    const cache = new CoastalEdgeCache();
    const findEdges = vi.spyOn(mapRenderView, 'resolveTerrainTransitionsFromRenderTiles');
    const knownView = makeHexView(map, { visibility: known, revisionKey: 'player:1' });
    const fogView = makeHexView(map, { visibility: fog, revisionKey: 'player:2' });
    const paint = (view: ReturnType<typeof makeHexView>) => {
      const ctx = new MockCanvasContext();
      drawHexMap(ctx as unknown as CanvasRenderingContext2D, view, makeCamera(), undefined, undefined, undefined, undefined, cache);
      return ctx.fillCalls;
    };
    try {
      const painted = paint(knownView);
      expect(paint(knownView)).toEqual(painted);
      expect(findEdges).toHaveBeenCalledTimes(1);
      const hidden = paint(fogView);
      expect(painted).toContain('rgba(145, 193, 165, 0.43)');
      expect(hidden).not.toContain('rgba(145, 193, 165, 0.43)');
      expect(paint(fogView)).toEqual(hidden);
      expect(findEdges).toHaveBeenCalledTimes(2);
    } finally {
      findEdges.mockRestore();
    }
  });

  it.each([0.4, 1, 2.5])('paints shallow water over the fallback at %sx', zoom => {
    const map = makeMap();
    const coast = fixtureValue(map.tiles['0,0']);
    const neighbor = fixtureValue(map.tiles['1,0']);
    coast.terrain = 'coast';
    const camera = makeCamera();
    camera.zoom = zoom;
    const paint = (visibility: VisibilityMap) => {
      const ctx = new MockCanvasContext();
      drawHexMap(ctx as unknown as CanvasRenderingContext2D, makeHexView(map, { visibility }), camera);
      return ctx.fillCalls;
    };
    const visible: VisibilityMap = { tiles: { '0,0': 'visible', '1,0': 'visible' } };
    const land = paint(visible);
    neighbor.terrain = 'ocean';
    const water = paint(visible);
    expect(land.length).toBeGreaterThan(water.length);

    const fog: VisibilityMap = { tiles: { '0,0': 'visible', '1,0': 'fog' } };
    const unknown = paint(fog);
    neighbor.terrain = 'swamp';
    expect(paint(fog)).toEqual(unknown);
    const remembered = { ...fog, lastSeen: { '1,0': { ...neighbor, terrain: 'plains' as const } } };
    expect(paint(remembered).length).toBeGreaterThan(unknown.length);
  });
});

describe('hex renderer privacy', () => {
  it('changes the surveyed passage from a barrier to a navigable channel for its operator', () => {
    const map = makeMap();
    map.width = 3;
    map.tiles['2,0'] = { ...fixtureValue(map.tiles['0,0']), coord: { q: 2, r: 0 }, terrain: 'coast' };
    fixtureValue(map.tiles['0,0']).terrain = 'coast';
    const passage = {
      id: 'strait', ownerId: 'player', open: false, allowedOperatorIds: ['ally'],
      approaches: [{ q: 0, r: 0 }, { q: 2, r: 0 }] as [HexTile['coord'], HexTile['coord']],
    };
    fixtureValue(map.tiles['1,0']).freightPassage = passage;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' } };
    const paint = (viewer: string, intel: VisibilityMap) => {
      const ctx = new MockCanvasContext();
      drawHexMap(ctx as unknown as CanvasRenderingContext2D, makeHexView(map, { viewerId: viewer, visibility: intel }), makeCamera());
      return ctx.textCalls;
    };

    const ctx = new MockCanvasContext();
    const camera = makeCamera();
    camera.zoom = 0.66;
    drawHexMap(ctx as unknown as CanvasRenderingContext2D, makeHexView(map, { viewerId: 'player', visibility }), camera);
    const label = ctx.fillTextCalls.find(call => call.text === 'Closed');
    expect(label).toBeDefined();
    expect(label?.font).toContain('9px');
    const backing = ctx.fillRectCalls.find(rect => label!.x === rect.x + rect.width / 2
      && label!.y >= rect.y && label!.y <= rect.y + rect.height);
    expect(backing).toBeDefined();
    // At this y, the lower corners of the badge must fit inside the tapered pointy-top hex.
    const bottom = backing!.y + backing!.height;
    const radius = camera.hexSize * camera.zoom;
    const hexHalfWidth = Math.sqrt(3) * Math.min(radius / 2, radius - bottom);
    expect(backing!.width / 2).toBeLessThan(hexHalfWidth);

    expect(paint('player', visibility)).toContain('Closed');
    passage.open = true;
    expect(paint('player', visibility)).toContain('Open');
    expect(paint('ally', visibility)).toContain('Open');
    expect(paint('ai-1', visibility)).not.toContain('Open');
    const fog = { tiles: { ...visibility.tiles, '1,0': 'fog' as const } };
    expect(paint('player', fog)).toContain('Open');
    expect(paint('ally', fog)).not.toContain('Open');
    expect(paint('player', { tiles: { ...visibility.tiles, '2,0': 'unexplored' } })).not.toContain('Open');
  });

  it('derives a visible Citadel marker from the Fort owner, not the viewer', () => {
    const state = createNewGame(undefined, 'fort-owner-tier', 'small');
    const key = Object.keys(state.map.tiles)[0]!;
    const tile = owned(state.map.tiles, key);
    tile.improvement = 'fort';
    tile.owner = 'ai-1';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[key] = 'visible';

    owned(state.civilizations, 'player').techState.completed = ['fortification-engineering'];
    owned(state.civilizations, 'ai-1').techState.completed = [];
    expect(mapRenderView.projectMapRenderView(state, undefined, { viewerId: 'player' }).tiles[key]?.fortTier).toBe('fort');

    owned(state.civilizations, 'player').techState.completed = [];
    owned(state.civilizations, 'ai-1').techState.completed = ['fortification-engineering'];
    expect(mapRenderView.projectMapRenderView(state, undefined, { viewerId: 'player' }).tiles[key]?.fortTier).toBe('citadel');
  });

  it('does not update a fogged Fort marker from unearned owner research', () => {
    const state = createNewGame(undefined, 'fort-fog-tier', 'small');
    const key = Object.keys(state.map.tiles)[0]!;
    const tile = owned(state.map.tiles, key);
    tile.improvement = 'fort';
    tile.owner = 'ai-1';
    owned(state.civilizations, 'ai-1').techState.completed = ['fortification-engineering'];
    owned(state.civilizations, 'player').visibility = {
      tiles: { [key]: 'fog' },
      lastSeen: {
        [key]: {
          coord: { ...tile.coord },
          terrain: tile.terrain,
          elevation: tile.elevation,
          resource: null,
          improvement: 'fort',
          improvementTurnsLeft: 0,
          owner: 'ai-1',
          hasRiver: false,
          wonder: null,
        },
      },
    };

    expect(mapRenderView.projectMapRenderView(state, undefined, { viewerId: 'player' }).tiles[key]?.fortTier).toBe('fort');
  });

  it('draws foreign ownership borders on visible tiles', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible', '1,0': 'visible' } };

    drawHexMap(ctx, makeHexView(makeMap(), { visibility }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).strokeCalls).toContain('rgba(217,74,74,0.5)');
  });

  it('does not draw foreign ownership borders on fogged tiles', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible', '1,0': 'fog' } };

    drawHexMap(ctx, makeHexView(makeMap(), { visibility }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).strokeCalls).not.toContain('rgba(217,74,74,0.5)');
  });

  it('keeps player ownership borders on fogged tiles', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog', '1,0': 'unexplored' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: 'player',
          hasRiver: false,
          wonder: null,
        },
      },
    };

    drawHexMap(ctx, makeHexView(makeMap(), { visibility }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).strokeCalls).toContain('rgba(74,144,217,0.5)');
  });

  it('does not draw the old generic star glyph for natural wonders', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeMap();
    fixtureValue(map.tiles['0,0']).wonder = 'great_volcano';
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible', '1,0': 'visible' } };

    drawHexMap(ctx, makeHexView(map, { visibility }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('✦');
  });

  it('does not reveal the current beast-lair marker through fog without stored lair intel', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog', '1,0': 'unexplored' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'grassland',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        },
      },
    };

    drawHexMap(
      ctx,
      makeHexView(makeMap(), { lairGlyphs: new Map([['0,0', '🐾']]), visibility }),
      makeCamera(),
    );

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('🐾');
  });

  it('draws only visible minor-civ territory hexes', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const territories: RenderMinorCivTerritoryView[] = [{
      minorCivId: 'mc-sparta',
      color: '#ccaa44',
      coords: [{ q: 0, r: 0 }, { q: 1, r: 0 }],
    }];

    drawMinorCivTerritories(
      ctx,
      territories,
      { width: 10, height: 10, wrapsHorizontally: false },
      makeCamera(),
    );

    expect((ctx as unknown as MockCanvasContext).strokeCalls.length).toBe(2);
  });

  it('never draws off-map minor-civ territory hexes near the map edge', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const mapMeta = { width: 10, height: 10, wrapsHorizontally: false };
    const inBoundsCoords = mapHexesInRange(mapMeta, { q: 0, r: 0 }, 2);

    drawMinorCivTerritories(
      ctx,
      [{ minorCivId: 'mc-edge', color: '#ccaa44', coords: inBoundsCoords }],
      mapMeta,
      makeCamera(),
    );

    // Within axial range 2 of (0,0), only 6 hexes have q >= 0 and r >= 0:
    // (0,0), (1,0), (2,0), (0,1), (1,1), (0,2).
    expect((ctx as unknown as MockCanvasContext).strokeCalls.length).toBe(6);
  });
});

describe('hex highlight rendering', () => {
  it('adds a high-contrast outline when the highlight style supplies one', () => {
    const mock = new MockCanvasContext();

    drawHexHighlight(
      mock as unknown as CanvasRenderingContext2D,
      50,
      50,
      48,
      'rgba(245, 184, 73, 0.55)',
      '#fff0a8',
    );

    expect(mock.fillStyle).toBe('rgba(245, 184, 73, 0.55)');
    expect(mock.strokeCalls).toEqual(['#fff0a8']);
    expect(mock.lineWidth).toBe(3);
  });
});

function makeResourceMap(opts: {
  resource?: string | null;
  improvement?: string;
  improvementTurnsLeft?: number;
} = {}): Draft<GameMap> {
  return draftOf({
    width: 1,
    height: 1,
    wrapsHorizontally: false,
    rivers: [],
    tiles: {
      '0,0': {
        coord: { q: 0, r: 0 },
        terrain: 'mountain',
        elevation: 'highland',
        movementCost: 2,
        owner: null,
        improvement: opts.improvement ?? 'none',
        improvementTurnsLeft: opts.improvementTurnsLeft ?? 0,
        resource: opts.resource ?? null,
        hasRiver: false,
        wonder: null,
      },
    },
  } as unknown as GameMap);
}

describe('resource icon rendering', () => {
  const visibleAll: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };

  it('draws resource icon when viewer has the enabling tech', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });

    drawHexMap(ctx, makeHexView(map, { visibility: visibleAll, viewerTechs: new Set(['gathering']) }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).toContain('🪨');
  });

  it('does not draw resource icon when viewer lacks the enabling tech', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });

    drawHexMap(ctx, makeHexView(map, { visibility: visibleAll, viewerTechs: new Set() }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('🪨');
  });

  it('draws resource icon at top-left corner when a completed improvement is present', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone', improvement: 'mine', improvementTurnsLeft: 0 });

    drawHexMap(ctx, makeHexView(map, { visibility: visibleAll, viewerTechs: new Set(['gathering']) }), makeCamera());

    // For tile at q=0,r=0: hexToPixel gives {x:0,y:0}; worldToScreen is identity.
    // scaledSize = hexSize(48) * zoom(1) = 48.
    // Corner position: cx - size*0.3 = 0 - 14.4 = -14.4
    const mockCtx = ctx as unknown as MockCanvasContext;
    const call = mockCtx.fillTextCalls.find(c => c.text === '🪨');
    expect(call).toBeDefined();
    expect(call!.x).toBeCloseTo(-14.4);
    expect(call!.y).toBeCloseTo(-14.4);
  });

  it('draws resource icon at center when improvement is still under construction', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    // improvementTurnsLeft > 0 means construction in progress — improvement icon is NOT shown
    const map = makeResourceMap({ resource: 'stone', improvement: 'mine', improvementTurnsLeft: 2 });

    drawHexMap(ctx, makeHexView(map, { visibility: visibleAll, viewerTechs: new Set(['gathering']) }), makeCamera());

    // No completed improvement visible → resource draws centered at cx=0, cy=0
    const mockCtx = ctx as unknown as MockCanvasContext;
    const call = mockCtx.fillTextCalls.find(c => c.text === '🪨');
    expect(call).toBeDefined();
    expect(call!.x).toBeCloseTo(0);
    expect(call!.y).toBeCloseTo(0);
  });

  it('does not draw resource icon for unexplored tiles (presentation layer nullifies resource)', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });
    const unexplored: Draft<VisibilityMap> = { tiles: { '0,0': 'unexplored' } };

    // viewerTechs has 'gathering' — but unexplored tiles are omitted from projected view
    drawHexMap(ctx, makeHexView(map, { visibility: unexplored, viewerTechs: new Set(['gathering']) }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('🪨');
  });

  it('draws resource icon on last-seen tile when viewer has the enabling tech', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });
    const fog: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'mountain',
          elevation: 'highland',
          resource: 'stone',
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        },
      },
    };

    drawHexMap(ctx, makeHexView(map, { visibility: fog, viewerTechs: new Set(['gathering']) }), makeCamera());

    // Player remembers what they last saw — resource shows if they have the tech
    expect((ctx as unknown as MockCanvasContext).textCalls).toContain('🪨');
  });

  it('does not draw resource icon when tile has a wonder (wonder visual takes priority)', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });
    fixtureValue(map.tiles['0,0']).wonder = 'great_volcano';

    drawHexMap(ctx, makeHexView(map, { visibility: visibleAll, viewerTechs: new Set(['gathering']) }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('🪨');
  });

  it('draws resource icon at top-left corner when tile has a village', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });
    // Pass coord as a village position — the village glyph would occupy the center
    const villagePositions = new Set(['0,0']);

    drawHexMap(ctx, makeHexView(map, { villagePositions, visibility: visibleAll, viewerTechs: new Set(['gathering']) }), makeCamera());

    // Village causes corner layout: cx - size*0.3 = 0 - 14.4 = -14.4
    const mockCtx = ctx as unknown as MockCanvasContext;
    const call = mockCtx.fillTextCalls.find(c => c.text === '🪨');
    expect(call).toBeDefined();
    expect(call!.x).toBeCloseTo(-14.4);
    expect(call!.y).toBeCloseTo(-14.4);
  });

  it('does not draw resource icon on last-seen tile when viewer lacks the enabling tech', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const map = makeResourceMap({ resource: 'stone' });
    const fog: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'mountain',
          elevation: 'highland',
          resource: 'stone',
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: null,
          hasRiver: false,
          wonder: null,
        },
      },
    };

    drawHexMap(ctx, makeHexView(map, { visibility: fog, viewerTechs: new Set() }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('🪨');
  });
});

describe('terrain label hierarchy', () => {
  const visibleAll: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };

  it('keeps an empty control tile labeled', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;

    drawHexMap(ctx, makeHexView(makeResourceMap(), { visibility: visibleAll }), makeCamera());

    expect((ctx as unknown as MockCanvasContext).textCalls).toContain('Mtn');
  });

  it('suppresses only the terrain label when the canonical coordinate is occupied', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;

    drawHexMap(
      ctx,
      makeHexView(makeResourceMap(), { visibility: visibleAll }),
      makeCamera(),
      new Set(['0,0']),
    );

    expect((ctx as unknown as MockCanvasContext).textCalls).not.toContain('Mtn');
  });

  it('uses terrain geometry rather than full-size improvement emoji, including during construction', () => {
    const completedCtx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(
      completedCtx,
      makeHexView(makeResourceMap({ improvement: 'farm' }), { visibility: visibleAll }),
      makeCamera(),
    );

    const buildingCtx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(
      buildingCtx,
      makeHexView(makeResourceMap({ improvement: 'farm', improvementTurnsLeft: 2 }), { visibility: visibleAll }),
      makeCamera(),
    );

    expect((completedCtx as unknown as MockCanvasContext).textCalls).not.toContain('🌾');
    expect((buildingCtx as unknown as MockCanvasContext).textCalls).not.toContain('🔨');
    expect((buildingCtx as unknown as MockCanvasContext).textCalls).toContain('2t');
  });
});

describe('IMPROVEMENT_ICONS', () => {
  it('has entries for all 4 original improvement types', () => {
    expect(IMPROVEMENT_ICONS['farm']).toBe('🌾');
    expect(IMPROVEMENT_ICONS['mine']).toBe('⛏️');
    expect(IMPROVEMENT_ICONS['lumber_camp']).toBe('🪵');
    expect(IMPROVEMENT_ICONS['watermill']).toBe('💧');
  });

  it('has entries for all 4 new improvement types', () => {
    expect(IMPROVEMENT_ICONS['plantation']).toBe('🌿');
    expect(IMPROVEMENT_ICONS['pasture']).toBe('🐂');
    expect(IMPROVEMENT_ICONS['camp']).toBe('⛺');
    expect(IMPROVEMENT_ICONS['quarry']).toBe('⚒️');
  });

  it('has a Fort inspection icon', () => {
    expect(IMPROVEMENT_ICONS['fort']).toBe('🏰');
  });

  it('does not have an entry for none', () => {
    expect(IMPROVEMENT_ICONS['none']).toBeUndefined();
  });
});

describe('drawRoads', () => {
  it('draws one segment between two adjacent road tiles, including wrap-around ghost tiles', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const map: GameMap = {
      width: 4,
      height: 1,
      wrapsHorizontally: true,
      rivers: [],
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: false },
        '3,0': { coord: { q: 3, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
      },
    } as unknown as GameMap;
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(map), makeCamera());
    expect((ctx as unknown as MockCanvasContext).strokeCalls.length).toBeGreaterThan(0);
  });

  it('draws a seam-crossing road pair as short stubs on both sides, never a full-map line', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const map: GameMap = {
      width: 6,
      height: 1,
      wrapsHorizontally: true,
      rivers: [],
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
        '5,0': { coord: { q: 5, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
      },
    } as unknown as GameMap;
    const segments: Array<{ fromX: number; toX: number }> = [];
    let penX = 0;
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    (ctx as unknown as { moveTo: (x: number) => void }).moveTo = (x: number) => { penX = x; };
    (ctx as unknown as { lineTo: (x: number) => void }).lineTo = (x: number) => {
      segments.push({ fromX: penX, toX: x });
      penX = x;
    };

    const camera = makeCamera();
    drawRoads(ctx, makeHexView(map), camera);

    // Both sides of the seam get a stub (base pass + ghost pass).
    expect(segments.length).toBeGreaterThanOrEqual(2);
    const hexStep = Math.sqrt(3) * camera.hexSize;
    for (const segment of segments) {
      expect(Math.abs(segment.toX - segment.fromX)).toBeLessThanOrEqual(hexStep * 1.5);
    }
  });

  it('draws a road segment into a city tile even without hasRoad on the city hex', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const map: GameMap = {
      width: 2,
      height: 1,
      wrapsHorizontally: false,
      rivers: [],
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: false },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
      },
    } as unknown as GameMap;
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(map, { cityTileKeys: new Set(['0,0']) }), makeCamera());
    expect((ctx as unknown as MockCanvasContext).strokeCalls.length).toBeGreaterThan(0);
  });

  it('draws nothing when no tile has a road (negative)', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const map = makeMap();
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(map), makeCamera());
    expect((ctx as unknown as MockCanvasContext).strokeCalls.length).toBe(0);
  });
});

describe('drawRoads rail visual', () => {
  function makeRailMap(secondTileOwner: string | null, secondTileHasRoad: boolean): Draft<GameMap> {
    return draftOf({
      width: 2,
      height: 1,
      wrapsHorizontally: false,
      rivers: [],
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: secondTileOwner, improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: secondTileHasRoad },
      },
    } as unknown as GameMap);
  }

  it('draws rail art (drawImage) when both segment endpoints are rail', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(makeRailMap('player', true), { completedTechsByCiv: { player: ['railway-expansion'] } }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.drawImageCalls).toBeGreaterThan(0);
    expect(mockCtx.strokeCalls.length).toBe(0);
  });

  it('falls back to the plain road line when only one endpoint qualifies (mixed-tech boundary, negative)', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    // '1,0' has no road at all, so it can never be rail regardless of tech.
    drawRoads(
      ctx,
      makeHexView(makeRailMap('player', false), { cityTileKeys: new Set(['1,0']), completedTechsByCiv: { player: ['railway-expansion'] } }),
      makeCamera(),
    );
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.drawImageCalls).toBe(0);
    expect(mockCtx.strokeCalls.length).toBeGreaterThan(0);
  });

  it('falls back to the plain road line when neither tile has a road at all (negative)', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const map = makeMap();
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(map, { cityTileKeys: new Set(['0,0', '1,0']), completedTechsByCiv: { player: ['railway-expansion'] } }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.drawImageCalls).toBe(0);
  });

  it('renders rail art identically on the wrap-ghost pass on a wrapping map', async () => {
    const { drawRoads } = await import('@/adapters/renderer/hex-renderer');
    const wrapMap: GameMap = {
      width: 2,
      height: 1,
      wrapsHorizontally: true,
      rivers: [],
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null, hasRoad: true },
      },
    } as unknown as GameMap;
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawRoads(ctx, makeHexView(wrapMap, { completedTechsByCiv: { player: ['railway-expansion'] } }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.drawImageCalls).toBeGreaterThan(0);
    expect(mockCtx.strokeCalls.length).toBe(0);
  });
});

describe('devastated tile tint (MR2 catastrophe crises)', () => {
  function makeDevastationMap(devastatedUntilTurn: number | undefined): Draft<GameMap> {
    return draftOf({
      width: 2,
      height: 1,
      wrapsHorizontally: false,
      rivers: [],
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland',
          resource: null, improvement: 'none', owner: 'player',
          improvementTurnsLeft: 0, hasRiver: false, wonder: null,
          devastatedUntilTurn,
        },
      },
    } as unknown as GameMap);
  }

  it('draws the devastation tint on a live, currently-devastated tile', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };
    drawHexMap(ctx, makeHexView(makeDevastationMap(50), { visibility, currentTurn: 40 }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.fillCalls).toContain('rgba(40,30,20,0.45)');
  });

  it('does not tint a tile whose devastation has already passed', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };
    drawHexMap(ctx, makeHexView(makeDevastationMap(40), { visibility, currentTurn: 40 }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.fillCalls).not.toContain('rgba(40,30,20,0.45)');
  });

  it('does not tint a non-devastated tile', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = { tiles: { '0,0': 'visible' } };
    drawHexMap(ctx, makeHexView(makeDevastationMap(undefined), { visibility, currentTurn: 40 }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.fillCalls).not.toContain('rgba(40,30,20,0.45)');
  });

  it('never reveals a devastated tile through fog (last-seen presentation has no devastation field)', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland',
          resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0,
          hasRiver: false, wonder: null,
        } as any,
      },
    };
    drawHexMap(ctx, makeHexView(makeDevastationMap(50), { visibility, currentTurn: 40 }), makeCamera());
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(mockCtx.fillCalls).not.toContain('rgba(40,30,20,0.45)');
  });
});

/**
 * #1439 phase 6 clip-aware terrain culling. During an ambient-only paint the canvas is clipped to
 * the animated region(s), so a terrain tile whose whole drawing footprint lies outside every
 * region cannot put a pixel on screen and can be skipped. These tests pin the geometry contract:
 * conservative overdraw margins (a culled tile is a no-op, a wrongly-kept one costs a little work,
 * but a wrongly-skipped one leaves stale pixels), wrapping, fog, zoom and the time-varying wonder
 * mark that must survive culling.
 */
describe('ambient-region terrain culling (#1439 phase 6)', () => {
  // A small hex so tile centres are easy to reason about: on r=0 centres sit at q·√3·size and the
  // conservative cull half-extent is (√3/2 + margin)·size wide.
  const HEX_SIZE = 10;

  function makeSizedCamera(zoom = 1): Camera {
    return {
      hexSize: HEX_SIZE,
      zoom,
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;
  }

  interface TileSpec {
    q: number;
    terrain?: TerrainType;
    improvement?: string;
    wonder?: string | null;
  }

  function makeTiledMap(specs: TileSpec[], options: { width?: number; wrapsHorizontally?: boolean } = {}): Draft<GameMap> {
    const tiles: Draft<Record<string, HexTile>> = {};
    for (const spec of specs) {
      tiles[`${spec.q},0`] = draftOf({
        coord: { q: spec.q, r: 0 },
        terrain: spec.terrain ?? 'grassland',
        elevation: 'lowland',
        movementCost: 1,
        owner: null,
        improvement: spec.improvement ?? 'none',
        improvementTurnsLeft: 0,
        resource: null,
        hasRiver: false,
        wonder: spec.wonder ?? null,
      } as unknown as HexTile);
    }
    return draftOf({
      width: options.width ?? specs.length,
      height: 1,
      wrapsHorizontally: options.wrapsHorizontally ?? false,
      rivers: [],
      tiles,
    } as unknown as GameMap);
  }

  function visibleMap(...keys: string[]): Draft<VisibilityMap> {
    return { tiles: Object.fromEntries(keys.map(key => [key, 'visible'])) };
  }

  function renderedLabels(ctx: CanvasRenderingContext2D): string[] {
    return (ctx as unknown as MockCanvasContext).textCalls;
  }

  it('draws every tile when no ambient region is supplied (full paint path)', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 0 }, { q: 1 }, { q: 2 }]), { visibility: visibleMap('0,0', '1,0', '2,0') }),
      makeSizedCamera(),
    );
    expect((ctx as unknown as MockCanvasContext).fillCalls).toHaveLength(3);
  });

  it('skips terrain entirely outside the region and keeps intersecting terrain', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    // Centres at 0 / 17.32 / 34.64 / 51.96 px; region [45, 60] excludes q=0, q=1.
    const region: PaintBounds[] = [{ x0: 45, y0: -6, x1: 60, y1: 6 }];
    drawHexMap(
      ctx,
      makeHexView(
        makeTiledMap([{ q: 0, terrain: 'mountain' }, { q: 1, terrain: 'desert' }, { q: 2, terrain: 'tundra' }, { q: 3, terrain: 'snow' }]),
        { visibility: visibleMap('0,0', '1,0', '2,0', '3,0') },
      ),
      makeSizedCamera(),
      undefined,
      region,
    );
    const labels = renderedLabels(ctx);
    expect(labels).toContain('Tundra');
    expect(labels).toContain('Snow');
    expect(labels).not.toContain('Mtn');
    expect(labels).not.toContain('Desert');
  });

  it('keeps a tile whose centre is outside the region but whose artwork overlaps it', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    // q=1 centre (17.32) is left of region [25, 30], but its half-width reaches 33.5.
    const region: PaintBounds[] = [{ x0: 25, y0: -6, x1: 30, y1: 6 }];
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 0, terrain: 'grassland' }, { q: 1, terrain: 'mountain' }]), { visibility: visibleMap('0,0', '1,0') }),
      makeSizedCamera(),
      undefined,
      region,
    );
    const labels = renderedLabels(ctx);
    expect(labels).toContain('Mtn');
    expect(labels).not.toContain('Grass');
  });

  it('keeps a tile in each of several disjoint regions and culls the gap between them', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const region: PaintBounds[] = [
      { x0: -6, y0: -6, x1: 6, y1: 6 },
      { x0: 167, y0: -6, x1: 179, y1: 6 },
    ];
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 0, terrain: 'grassland' }, { q: 10, terrain: 'desert' }]), { visibility: visibleMap('0,0', '10,0') }),
      makeSizedCamera(),
      undefined,
      region,
    );
    const labels = renderedLabels(ctx);
    expect(labels).toContain('Grass');
    expect(labels).toContain('Desert');
    expect((ctx as unknown as MockCanvasContext).fillCalls).toHaveLength(2);
  });

  it('culls a wrapped copy outside the region while drawing the copy inside it', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const region: PaintBounds[] = [{ x0: -6, y0: -6, x1: 6, y1: 6 }];
    // Wrapping map width 4: tile q=0 renders at q=-4, 0 and 4 (centres -69.28, 0, 69.28).
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 0 }], { width: 4, wrapsHorizontally: true }), { visibility: visibleMap('0,0') }),
      makeSizedCamera(),
      undefined,
      region,
    );
    expect((ctx as unknown as MockCanvasContext).fillCalls).toHaveLength(1);
  });

  it('draws a seam-adjacent tile through the wrapped copy that lands in the region', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const region: PaintBounds[] = [{ x0: -20, y0: -6, x1: -14, y1: 6 }];
    // Tile q=3 on a width-4 map renders at q=-1, 3, 7; only the seam ghost (-17.32) is in region.
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 3, terrain: 'snow' }], { width: 4, wrapsHorizontally: true }), { visibility: visibleMap('3,0') }),
      makeSizedCamera(),
      undefined,
      region,
    );
    const mockCtx = ctx as unknown as MockCanvasContext;
    expect(renderedLabels(ctx)).toContain('Snow');
    expect(mockCtx.fillCalls).toHaveLength(1);
  });

  it('culls by geometry alone, independent of fog, last-seen or unexplored visibility', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const region: PaintBounds[] = [{ x0: 18, y0: -6, x1: 18.3, y1: 6 }];
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'visible', '1,0': 'fog', '2,0': 'unexplored' },
      lastSeen: {
        '1,0': {
          coord: { q: 1, r: 0 }, terrain: 'desert', elevation: 'lowland',
          resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0,
          hasRiver: false, wonder: null,
        } as any,
      },
    };
    drawHexMap(
      ctx,
      makeHexView(makeTiledMap([{ q: 0, terrain: 'mountain' }, { q: 1 }, { q: 2 }]), { visibility }),
      makeSizedCamera(),
      undefined,
      region,
    );
    const labels = renderedLabels(ctx);
    // The fogged tile inside the region is processed (its last-seen look is drawn) ...
    expect(labels).toContain('Desert');
    // ... while its visible and unexplored neighbours, outside the region, are not.
    expect(labels).not.toContain('Mtn');
    expect(labels).not.toContain('Grass');
    expect((ctx as unknown as MockCanvasContext).fillCalls).toHaveLength(1);
  });

  it('scales the cull footprint with zoom', () => {
    const region: PaintBounds[] = [{ x0: 40, y0: -6, x1: 45, y1: 6 }];
    const specs: TileSpec[] = [{ q: 0 }, { q: 1 }, { q: 2 }];
    const view = makeHexView(makeTiledMap(specs), { visibility: visibleMap('0,0', '1,0', '2,0') });

    const zoomedOut = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(zoomedOut, view, makeSizedCamera(1), undefined, region);
    const closer = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(closer, view, makeSizedCamera(2), undefined, region);

    // At zoom 2 the same tile footprint is twice as large, so q=1 comes into range.
    expect((zoomedOut as unknown as MockCanvasContext).fillCalls).toHaveLength(1);
    expect((closer as unknown as MockCanvasContext).fillCalls).toHaveLength(2);
  });

  it('interprets the region in CSS pixels, independent of devicePixelRatio', () => {
    const region: PaintBounds[] = [{ x0: 45, y0: -6, x1: 60, y1: 6 }];
    const run = (): number => {
      const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
      drawHexMap(
        ctx,
        makeHexView(makeTiledMap([{ q: 0 }, { q: 1 }, { q: 2 }, { q: 3 }]), { visibility: visibleMap('0,0', '1,0', '2,0', '3,0') }),
        makeSizedCamera(),
        undefined,
        region,
      );
      return (ctx as unknown as MockCanvasContext).fillCalls.length;
    };

    const dpr1 = run();
    const globals = globalThis as unknown as { window?: unknown };
    const previous = globals.window;
    globals.window = { devicePixelRatio: 3 };
    try {
      expect(run()).toBe(dpr1);
    } finally {
      globals.window = previous;
    }
  });

  it('skips an off-region improvement overlay and keeps an in-region one', () => {
    const specs: TileSpec[] = [{ q: 0, improvement: 'mine' }, { q: 1, terrain: 'desert' }];
    const view = makeHexView(makeTiledMap(specs), { visibility: visibleMap('0,0', '1,0') });
    // Region over q=1 only: q=0's mine rocks must not be drawn.
    const offRegion = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(offRegion, view, makeSizedCamera(), undefined, [{ x0: 20, y0: -6, x1: 40, y1: 6 }]);
    expect((offRegion as unknown as MockCanvasContext).strokeCalls).not.toContain('rgba(45,40,34,0.65)');
    expect(renderedLabels(offRegion)).toContain('Desert');

    // Region over q=0 only: the mine rocks are drawn.
    const inRegion = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawHexMap(inRegion, view, makeSizedCamera(), undefined, [{ x0: -25, y0: -6, x1: 0, y1: 6 }]);
    expect((inRegion as unknown as MockCanvasContext).strokeCalls).toContain('rgba(45,40,34,0.65)');
    expect(renderedLabels(inRegion)).not.toContain('Desert');
  });

  it('does not lose a bounded time-varying wonder mark when off-region terrain is culled', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const centerX = 2 * HEX_SIZE * Math.sqrt(3); // q=2 centre
    const region: PaintBounds[] = [{ x0: 35, y0: -6, x1: 45, y1: 6 }];
    beginPaintTracking();
    drawHexMap(
      ctx,
      makeHexView(
        makeTiledMap([{ q: 0, terrain: 'mountain' }, { q: 1, terrain: 'desert' }, { q: 2, wonder: 'great_volcano' }]),
        { visibility: visibleMap('0,0', '1,0', '2,0') },
      ),
      makeSizedCamera(),
      undefined,
      region,
    );

    // Only the wonder tile is drawn, but its animation still reports to the paint clock, with a
    // bounded region that keeps the next ambient frame alive.
    expect(renderedLabels(ctx)).not.toContain('Mtn');
    expect(paintWasTimeVarying()).toBe(true);
    const bounds = paintAmbientRegion();
    expect(bounds).not.toBeNull();
    expect(bounds![0]!.x0).toBeCloseTo(centerX - 2 * HEX_SIZE);
    expect(bounds![0]!.y0).toBeCloseTo(-2 * HEX_SIZE);
    expect(bounds![0]!.x1).toBeCloseTo(centerX + 2 * HEX_SIZE);
    expect(bounds![0]!.y1).toBeCloseTo(2 * HEX_SIZE);
  });

  it('treats the ambient region as an immutable descriptor', () => {
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const region: PaintBounds[] = [{ x0: 45, y0: -6, x1: 60, y1: 6 }];
    const snapshot = region.map(bounds => ({ ...bounds }));
    drawHexMap(ctx, makeHexView(makeTiledMap([{ q: 0 }, { q: 2 }]), { visibility: visibleMap('0,0', '2,0') }), makeSizedCamera(), undefined, region);
    expect(region).toEqual(snapshot);
  });
});

/**
 * #1439 phase 7 clip-aware road/rail culling. An ambient-only paint clips the canvas to the animated
 * region(s); a road/rail segment whose drawn footprint cannot touch any region can be skipped with no
 * pixel difference. Unlike a terrain tile (a point footprint), a segment can cross a region with
 * *both* endpoints outside it, so the cull is a conservative segment-vs-rect test, and the road
 * enumeration skips a tile only when none of its (possibly wrapped) copies could reach a region.
 * These tests pin the geometry contract, wrapping, fog, zoom, rail width/fallback and the full-paint
 * path that must stay unchanged. (Rivers are measured negligible in the ambient fixture -- ~0.2 ms
 * per idle second -- so this phase leaves their draw path untouched.)
 */
describe('ambient-region road culling (#1439 phase 7)', () => {
  const HEX_SIZE = 10;
  const ROAD_COLOR = '#8a6a3a';
  // Centre of tile q on r=0 sits at q·√3·size (pointy-top hexes).
  const centreX = (q: number, zoom = 1): number => q * Math.sqrt(3) * HEX_SIZE * zoom;

  /** Records each stroked line segment and each drawImage, so a test can count what actually drew. */
  class LineworkContext {
    strokeCalls: string[] = [];
    drawImageCalls = 0;
    segments: Array<{ from: { x: number; y: number }; to: { x: number; y: number } }> = [];
    strokeStyle = '';
    lineWidth = 0;
    lineCap: CanvasLineCap = 'butt';
    private cursor: { x: number; y: number } | null = null;

    save(): void {}
    restore(): void {}
    translate(): void {}
    rotate(): void {}
    beginPath(): void { this.cursor = null; }
    moveTo(x: number, y: number): void { this.cursor = { x, y }; }
    lineTo(x: number, y: number): void {
      if (this.cursor) this.segments.push({ from: this.cursor, to: { x, y } });
    }
    stroke(): void { this.strokeCalls.push(this.strokeStyle); }
    drawImage(): void { this.drawImageCalls += 1; }

    roadStrokes(): number { return this.strokeCalls.filter(colour => colour === ROAD_COLOR).length; }
  }

  function asCtx(context: LineworkContext): CanvasRenderingContext2D {
    return context as unknown as CanvasRenderingContext2D;
  }

  function makeCamera(zoom = 1): Camera {
    return {
      hexSize: HEX_SIZE,
      zoom,
      width: 0, // forces getHorizontalWrapRenderCoords to return the ±width copies deterministically
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;
  }

  interface TileSpec {
    q: number;
    r?: number;
    hasRoad?: boolean;
    owner?: string | null;
    terrain?: TerrainType;
  }

  function makeLineworkMap(options: {
    tiles: TileSpec[];
    width?: number;
    wrapsHorizontally?: boolean;
  }): Draft<GameMap> {
    const tiles: Draft<Record<string, HexTile>> = {};
    for (const spec of options.tiles) {
      const r = spec.r ?? 0;
      tiles[`${spec.q},${r}`] = draftOf({
        coord: { q: spec.q, r },
        terrain: spec.terrain ?? 'grassland',
        elevation: 'lowland',
        movementCost: 1,
        owner: spec.owner === undefined ? null : spec.owner,
        improvement: 'none',
        improvementTurnsLeft: 0,
        resource: null,
        hasRiver: false,
        hasRoad: spec.hasRoad ?? false,
        wonder: null,
      } as unknown as HexTile);
    }
    return draftOf({
      width: options.width ?? options.tiles.length,
      height: 1,
      wrapsHorizontally: options.wrapsHorizontally ?? false,
      rivers: [],
      tiles,
    } as unknown as GameMap);
  }

  const roadTiles = (...qs: number[]): TileSpec[] => qs.map(q => ({ q, hasRoad: true }));

  it('keeps visible wrapped road order while skipping offscreen road presentation', () => {
    const map = makeLineworkMap({ tiles: roadTiles(...Array.from({ length: 100 }, (_, q) => q)), wrapsHorizontally: true });
    const camera = new Camera();
    camera.setViewport(130, 120);
    camera.centerOn({ q: 100, r: 0 });
    const expected = new LineworkContext();
    const actual = new LineworkContext();
    const view = makeHexView(map);
    drawRoads(asCtx(expected), view, camera);
    const readKeys = new Set<string>();
    const trackedView = {
      ...view,
      tiles: new Proxy(view.tiles, {
        get: (target, prop) => {
          if (typeof prop === 'string') {
            readKeys.add(prop);
            return target[prop];
          }
          return Reflect.get(target, prop);
        },
      }),
    };
    const candidates = collectVisibleMapTiles(view.map, camera, undefined, camera.hexSize * camera.zoom * 2);
    drawRoads(asCtx(actual), trackedView, camera, undefined, candidates);
    expect(expected.roadStrokes()).toBeGreaterThan(0);
    expect(actual.segments).toEqual(expected.segments);
    expect(readKeys.size).toBeLessThan(100);
  });

  it('reports the conservative half-width from the widest stroke (the rail sprite)', () => {
    // Rail images draw 8·zoom wide, wider than the 3·zoom road stroke; the margin covers caps,
    // antialiasing and the clip's outward expansion.
    expect(roadAmbientHalfWidth(1)).toBeGreaterThanOrEqual(4);
    expect(roadAmbientHalfWidth(2)).toBe(roadAmbientHalfWidth(1) + 4);
  });

  it('intersects a region a segment crosses even when both endpoints are outside it', () => {
    const region: PaintBounds[] = [{ x0: 6, y0: -6, x1: 12, y1: 6 }];
    // Horizontal segment 0→20 passes through the region; neither endpoint is inside it.
    expect(segmentIntersectsAmbientRegions({ x: 0, y: 0 }, { x: 20, y: 0 }, 0, region)).toBe(true);
  });

  it('rejects a segment entirely outside every region', () => {
    const region: PaintBounds[] = [{ x0: 100, y0: -6, x1: 112, y1: 6 }];
    expect(segmentIntersectsAmbientRegions({ x: 0, y: 0 }, { x: 20, y: 0 }, 0, region)).toBe(false);
    // Separated on the y axis as well.
    expect(segmentIntersectsAmbientRegions({ x: 6, y: 0 }, { x: 12, y: 0 }, 0, [{ x0: 6, y0: 100, x1: 12, y1: 112 }])).toBe(false);
  });

  it('keeps a segment whose stroke or rail width overlaps the region boundary', () => {
    const region: PaintBounds[] = [{ x0: 11, y0: -1, x1: 13, y1: 1 }];
    expect(segmentIntersectsAmbientRegions({ x: 0, y: 0 }, { x: 10, y: 0 }, 0, region)).toBe(false);
    expect(segmentIntersectsAmbientRegions({ x: 0, y: 0 }, { x: 10, y: 0 }, 3, region)).toBe(true);
  });

  it('keeps a segment in any one of several disjoint regions', () => {
    const regions: PaintBounds[] = [
      { x0: 100, y0: -6, x1: 112, y1: 6 },
      { x0: 6, y0: -6, x1: 12, y1: 6 },
    ];
    expect(segmentIntersectsAmbientRegions({ x: 0, y: 0 }, { x: 20, y: 0 }, 0, regions)).toBe(true);
  });

  it('reaches a region through a wrapped copy of a seam tile', () => {
    const map = makeLineworkMap({ tiles: roadTiles(0, 3), width: 4, wrapsHorizontally: true });
    // Tile q=3 renders at q=-1 (x=-17.32), 3 and 7; only the seam ghost is in the region.
    const region: PaintBounds[] = [{ x0: -20, y0: -6, x1: -14, y1: 6 }];
    expect(tileMayTouchAmbientRegions(map, makeCamera(), { q: 3, r: 0 }, region)).toBe(true);
    expect(tileMayTouchAmbientRegions(map, makeCamera(), { q: 0, r: 0 }, region)).toBe(true);
    // Far from the seam, no copy reaches.
    expect(tileMayTouchAmbientRegions(map, makeCamera(), { q: 3, r: 0 }, [{ x0: 200, y0: -6, x1: 212, y1: 6 }])).toBe(false);
  });

  it('scales the road tile reach with zoom', () => {
    const map = makeLineworkMap({ tiles: roadTiles(0, 1, 2) });
    const region: PaintBounds[] = [{ x0: 48, y0: -6, x1: 55, y1: 6 }];
    // At zoom 2 an incident segment is twice as long, so q=1 comes into range.
    expect(tileMayTouchAmbientRegions(map, makeCamera(1), { q: 1, r: 0 }, region)).toBe(false);
    expect(tileMayTouchAmbientRegions(map, makeCamera(2), { q: 1, r: 0 }, region)).toBe(true);
  });

  it('draws every road segment when no ambient region is supplied (full paint path)', () => {
    const ctx = new LineworkContext();
    drawRoads(asCtx(ctx), makeHexView(makeLineworkMap({ tiles: roadTiles(0, 1, 2) })), makeCamera());
    expect(ctx.roadStrokes()).toBe(2);
  });

  it('draws a road segment that crosses the region with both endpoints outside it', () => {
    const ctx = new LineworkContext();
    // q=0 centre 0, q=1 centre 17.32; region [6,12] sits between them.
    drawRoads(
      asCtx(ctx), makeHexView(makeLineworkMap({ tiles: roadTiles(0, 1) })), makeCamera(),
      [{ x0: 6, y0: -6, x1: 12, y1: 6 }],
    );
    expect(ctx.roadStrokes()).toBe(1);
    expect(ctx.segments).toHaveLength(1);
    expect(ctx.segments[0]!.from.x).toBeCloseTo(0);
    expect(ctx.segments[0]!.to.x).toBeCloseTo(centreX(1));
  });

  it('culls road segments entirely outside the region', () => {
    const ctx = new LineworkContext();
    drawRoads(
      asCtx(ctx), makeHexView(makeLineworkMap({ tiles: roadTiles(0, 1) })), makeCamera(),
      [{ x0: 100, y0: -6, x1: 112, y1: 6 }],
    );
    expect(ctx.roadStrokes()).toBe(0);
  });

  it('keeps only the segments that reach one of several disjoint regions', () => {
    const view = makeHexView(makeLineworkMap({ tiles: roadTiles(0, 1, 10, 11), width: 12 }));
    const both = new LineworkContext();
    drawRoads(asCtx(both), view, makeCamera(), [
      { x0: -6, y0: -6, x1: 6, y1: 6 },
      { x0: 167, y0: -6, x1: 179, y1: 6 },
    ]);
    expect(both.roadStrokes()).toBe(2);

    const onlyFar = new LineworkContext();
    drawRoads(asCtx(onlyFar), view, makeCamera(), [{ x0: 167, y0: -6, x1: 179, y1: 6 }]);
    expect(onlyFar.roadStrokes()).toBe(1);
  });

  it('draws a seam-crossing road through the wrapped copy inside the region', () => {
    const view = makeHexView(makeLineworkMap({ tiles: roadTiles(0, 3), width: 4, wrapsHorizontally: true }));
    const inRegion = new LineworkContext();
    drawRoads(asCtx(inRegion), view, makeCamera(), [{ x0: -20, y0: -6, x1: -14, y1: 6 }]);
    expect(inRegion.roadStrokes()).toBe(1);
    expect(inRegion.segments.some(segment => Math.min(segment.from.x, segment.to.x) < -14 && Math.max(segment.from.x, segment.to.x) > -20)).toBe(true);

    const offRegion = new LineworkContext();
    drawRoads(asCtx(offRegion), view, makeCamera(), [{ x0: 200, y0: -6, x1: 212, y1: 6 }]);
    expect(offRegion.roadStrokes()).toBe(0);
  });

  it('keeps a city-connected road segment inside the region and culls it outside', () => {
    // q=0 has no road tile but is a city; q=1 has a road. The pair still connects.
    const view = makeHexView(makeLineworkMap({ tiles: [{ q: 0 }, { q: 1, hasRoad: true }] }), { cityTileKeys: new Set(['0,0']) });
    const inRegion = new LineworkContext();
    drawRoads(asCtx(inRegion), view, makeCamera(), [{ x0: 6, y0: -6, x1: 12, y1: 6 }]);
    expect(inRegion.roadStrokes()).toBe(1);

    const offRegion = new LineworkContext();
    drawRoads(asCtx(offRegion), view, makeCamera(), [{ x0: 100, y0: -6, x1: 112, y1: 6 }]);
    expect(offRegion.roadStrokes()).toBe(0);
  });

  it('culls by geometry alone, independent of fog, last-seen and unexplored visibility', () => {
    const map = makeLineworkMap({ tiles: roadTiles(0, 1) });
    const visibility: Draft<VisibilityMap> = {
      tiles: { '0,0': 'visible', '1,0': 'fog' },
      lastSeen: {
        '1,0': {
          coord: { q: 1, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
          improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, hasRoad: true, wonder: null,
        } as any,
      },
    };
    const view = makeHexView(map, { visibility });
    const inRegion = new LineworkContext();
    drawRoads(asCtx(inRegion), view, makeCamera(), [{ x0: 6, y0: -6, x1: 12, y1: 6 }]);
    expect(inRegion.roadStrokes()).toBe(1);

    const offRegion = new LineworkContext();
    drawRoads(asCtx(offRegion), view, makeCamera(), [{ x0: 100, y0: -6, x1: 112, y1: 6 }]);
    expect(offRegion.roadStrokes()).toBe(0);
  });

  it('draws rail inside the region once both endpoints have rail tech', () => {
    const map = makeLineworkMap({ tiles: [{ q: 0, hasRoad: true, owner: 'player' }, { q: 1, hasRoad: true, owner: 'player' }] });
    const view = makeHexView(map, { completedTechsByCiv: { player: ['railway-expansion'] } });
    const inRegion = new LineworkContext();
    drawRoads(asCtx(inRegion), view, makeCamera(), [{ x0: 6, y0: -6, x1: 12, y1: 6 }]);
    expect(inRegion.drawImageCalls).toBe(1);
    expect(inRegion.roadStrokes()).toBe(0);

    const offRegion = new LineworkContext();
    drawRoads(asCtx(offRegion), view, makeCamera(), [{ x0: 100, y0: -6, x1: 112, y1: 6 }]);
    expect(offRegion.drawImageCalls).toBe(0);
  });

  it('falls back to a road stroke (still culled by geometry) when the rail image is missing', () => {
    const map = makeLineworkMap({ tiles: [{ q: 0, hasRoad: true, owner: 'player' }, { q: 1, hasRoad: true, owner: 'player' }] });
    const view = makeHexView(map, { completedTechsByCiv: { player: ['railway-expansion'] } });
    vi.mocked(getRailSegmentImage).mockReturnValueOnce(null as unknown as HTMLImageElement);
    const inRegion = new LineworkContext();
    drawRoads(asCtx(inRegion), view, makeCamera(), [{ x0: 6, y0: -6, x1: 12, y1: 6 }]);
    expect(inRegion.roadStrokes()).toBe(1);

    vi.mocked(getRailSegmentImage).mockReturnValueOnce(null as unknown as HTMLImageElement);
    const offRegion = new LineworkContext();
    drawRoads(asCtx(offRegion), view, makeCamera(), [{ x0: 100, y0: -6, x1: 112, y1: 6 }]);
    expect(offRegion.roadStrokes()).toBe(0);
  });

  it('does not mutate the ambient region descriptor', () => {
    const region: PaintBounds[] = [{ x0: 6, y0: -6, x1: 12, y1: 6 }];
    const snapshot = region.map(bounds => ({ ...bounds }));
    const ctx = new LineworkContext();
    drawRoads(asCtx(ctx), makeHexView(makeLineworkMap({ tiles: roadTiles(0, 1) })), makeCamera(), region);
    expect(region).toEqual(snapshot);
  });
});

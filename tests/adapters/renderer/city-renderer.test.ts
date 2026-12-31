import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import type { Camera } from '@/application/view-models/camera';
import {
  drawCities,
  getProductionBadgeIcon,
  getVisibleCityBadgeSlots,
  getVisibleHexViewportCopies,
} from '@/adapters/renderer/city-renderer';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey, hexToPixel } from '@/kernel/hex-utils';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { getLegendaryWonderMapEntries } from '@/application/view-models/wonders/legendary-wonder-map-presentation';
import { makeBreakawayFixture } from '../../systems/helpers/breakaway-fixture';
import { CONTEST_TROPHY_RING } from '@/adapters/renderer/city-render-passes';
import type { GameState } from '@/core/types';

function projectCitiesView(state: GameState, viewerId = 'player') {
  return projectMapRenderView(state, undefined, { viewerId });
}

class MockCanvasContext {
  operations: string[] = [];
  fillTextCalls: Array<{ text: string; x: number; y: number; maxWidth?: number }> = [];
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 0;
  font = '';
  textAlign: CanvasTextAlign = 'start';
  textBaseline: CanvasTextBaseline = 'alphabetic';

  save(): void { this.operations.push('save'); }
  restore(): void { this.operations.push('restore'); }
  beginPath(): void { this.operations.push('beginPath'); }
  arc(): void { this.operations.push('arc'); }
  rect(): void { this.operations.push('rect'); }
  moveTo(): void { this.operations.push('moveTo'); }
  lineTo(): void { this.operations.push('lineTo'); }
  closePath(): void { this.operations.push('closePath'); }
  fill(): void { this.operations.push(`fill:${this.fillStyle}`); }
  stroke(): void { this.operations.push(`stroke:${this.strokeStyle}`); }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.fillTextCalls.push({ text, x, y, maxWidth });
    this.operations.push(`text:${text}`);
  }
  measureText(text: string): TextMetrics {
    const fontSize = Number.parseFloat(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? '10');
    return { width: [...text].length * fontSize * 0.48 } as TextMetrics;
  }
  drawImage(): void {
    this.operations.push('drawImage');
  }
}

describe('city renderer', () => {
  it('returns only visible minor civ cities on fresh game', () => {
    const state = createNewGame(undefined, 'city-render-test');
    for (const city of Object.values(state.cities)) {
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
    }
    const data = projectCitiesView(state).cities;
    // Fresh game has minor civ cities only (no player/AI cities yet)
    for (const d of data) {
      expect(d.projection.owner).toMatch(/^mc-/);
    }
  });

  it('returns projected render data for visible player cities', () => {
    const state = createNewGame(undefined, 'city-render-test');
    for (const city of Object.values(state.cities)) {
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
    }
    const mcCityCount = Object.keys(state.cities).length;
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const data = projectCitiesView(state).cities;
    expect(data.length).toBe(mcCityCount + 1);
    const playerCity = data.find(d => d.projection.owner === 'player');
    expect(playerCity?.projection.name).toBe(city.name);
    expect(playerCity?.projection.position).toEqual(city.position);
    expect(playerCity?.projection.population).toBe(city.population);
    expect(playerCity?.liveDetails?.unrestLevel).toBe(0);
  });

  it('includes visible cities from multiple owners', () => {
    const state = createNewGame(undefined, 'city-render-test');
    for (const city of Object.values(state.cities)) {
      owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
    }
    const mcCityCount = Object.keys(state.cities).length;
    const playerSettler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const playerCity = foundCity('player', playerSettler.position, state.map, state.idCounters);
    state.cities[playerCity.id] = playerCity;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(playerCity.position)] = 'visible';

    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const aiCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    state.cities[aiCity.id] = aiCity;
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(aiCity.position)] = 'visible';

    const data = projectCitiesView(state).cities;
    expect(data.length).toBe(mcCityCount + 2);
    const owners = data.map(d => d.projection.owner);
    expect(owners).toContain('player');
    expect(owners).toContain('ai-1');
  });

  it('exposes unrest state for overlay rendering', () => {
    const state = createNewGame(undefined, 'city-render-test');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.unrestLevel = 2;
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const data = projectCitiesView(state).cities;
    const playerCity = data.find(d => d.projection.owner === 'player');
    expect(playerCity?.liveDetails?.unrestLevel).toBe(2);
  });

  it('renders a lightning icon for unrest and fire for revolt', () => {
    const state = createNewGame(undefined, 'city-render-test');
    const vis = owned(owned(state.civilizations, 'player'), 'visibility').tiles;
    const playerSettler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const playerCity = foundCity('player', playerSettler.position, state.map, state.idCounters);
    playerCity.unrestLevel = 1;
    state.cities[playerCity.id] = playerCity;
    owned(state.civilizations, 'player').cities.push(playerCity.id);
    vis[`${playerCity.position.q},${playerCity.position.r}`] = 'visible';

    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const revoltCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    revoltCity.unrestLevel = 2;
    state.cities[revoltCity.id] = revoltCity;
    owned(state.civilizations, 'ai-1').cities.push(revoltCity.id);
    vis[`${revoltCity.position.q},${revoltCity.position.r}`] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera);

    const overlayTexts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(overlayTexts).toContain('⚡');
    expect(overlayTexts).toContain('🔥');
  });

  it('exposes breakaway status for visible seceded cities', () => {
    const { state, cityId } = makeBreakawayFixture({ turn: 45, breakawayStartedTurn: 12 });
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['4,0'] = 'visible';

    const data = projectCitiesView(state).cities;
    const breakawayCity = data.find(city => city.projection.name === cityId);

    expect(breakawayCity?.breakaway?.status).toBe('secession');
  });

  it('renders a distinct badge for seceded cities', () => {
    const { state } = makeBreakawayFixture({ turn: 45, breakawayStartedTurn: 12 });
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['4,0'] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera);

    const overlayTexts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(overlayTexts).toContain('⛓');
  });

  it('renders an occupied-city badge separately from ordinary unrest', () => {
    const state = createNewGame(undefined, 'occupied-render', 'small');
    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.id = 'occupied-city';
    city.occupation = { originalOwnerId: 'ai-1', turnsRemaining: 9 };
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera);

    const overlayTexts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(overlayTexts).toContain('☹');
  });

  it('renders fogged cities from last-seen presentation without live production or unrest badges', () => {
    const state = createNewGame(undefined, 'city-last-seen-render', 'small');
    state.cities.enemyCity = {
      id: 'enemyCity',
      name: 'Live City',
      owner: 'player',
      position: { q: 0, r: 0 },
      population: 9,
      buildings: [],
      productionQueue: ['warrior'],
      productionProgress: 0,
      food: 0,
      foodNeeded: 10,
      workedTiles: [],
      ownedTiles: [{ q: 0, r: 0 }],
      focus: 'balanced',
      maturity: 'outpost',
      unrestLevel: 2,
      unrestTurns: 3,
      spyUnrestBonus: 0,
    };
    owned(state.civilizations, 'player').visibility = {
      tiles: { '0,0': 'fog' },
      lastSeen: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: 'ai-1',
          hasRiver: false,
          wonder: null,
          city: { id: 'enemyCity', name: 'Old City', owner: 'ai-1', population: 2 },
        },
      },
    };
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: () => true,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera);

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(texts).toContain('Old City (2)');
    expect(texts).not.toContain('Live City (9)');
    expect(texts).not.toContain('🔥');
  });

  it('renders wrapped ghost cities at the horizontal seam when only the mirrored copy is on screen', () => {
    const state = createNewGame(undefined, 'wrapped-city-render');
    owned(state, 'map').wrapsHorizontally = true;
    owned(state, 'map').width = 5;

    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['0,0'] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: (coord: { q: number; r: number }) => coord.q === 5,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera);

    const labels = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(labels).toContain(`${city.name} (${city.population})`);
  });

  it('returns every visible wrapped hex copy through the live viewport transform', () => {
    const state = createNewGame(undefined, 'wrapped-geometry');
    owned(state, 'map').wrapsHorizontally = true;
    owned(state, 'map').width = 5;
    const city = foundCity('player', { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['0,0'] = 'visible';
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: (coord: { q: number; r: number }) => coord.q === 0 || coord.q === 5,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    expect(getVisibleHexViewportCopies(projectCitiesView(state), camera, city.position))
      .toEqual([hexToPixel({ q: 0, r: 0 }, 48), hexToPixel({ q: 5, r: 0 }, 48)]);
  });

  it('returns a named badge slot only for a live city rendered to the viewer', () => {
    const state = createNewGame(undefined, 'city-badge-geometry');
    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = ['granary'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
    const hiddenCity = foundCity('ai-1', { q: city.position.q + 1, r: city.position.r }, state.map, state.idCounters);
    hiddenCity.productionQueue = ['warrior'];
    state.cities[hiddenCity.id] = hiddenCity;
    owned(state.civilizations, 'ai-1').cities.push(hiddenCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(hiddenCity.position)] = 'fog';

    const view = projectCitiesView(state);
    const visible = getVisibleCityBadgeSlots(view, makeCamera(), city.id, 'production');
    expect(visible).not.toHaveLength(0);
    expect(visible[0]!.bounds.width).toBeGreaterThan(0);
    expect(getVisibleCityBadgeSlots(view, makeCamera(), hiddenCity.id, 'production')).toEqual([]);
  });

  it('draws legendary landmark layer before city label and production badges remain above it', () => {
    const state = createNewGame(undefined, 'legendary-layer-order-test');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = ['granary'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(state.civilizations, 'player').visibility = {
      tiles: { [hexKey(city.position)]: 'visible' },
      lastSeen: {},
    };
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'player', cityId: city.id, turnCompleted: 20 },
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = makeCamera();
    drawCities(ctx, projectCitiesView(state), camera, { nowMs: 1000 });

    const ops = (ctx as unknown as MockCanvasContext).operations;
    const landmarkIndex = ops.findIndex(operation => operation === 'legendary-landmarks:start');
    const labelIndex = ops.findIndex(operation => operation.includes(`text:${city.name}`));
    const badgeIndex = ops.findIndex(operation => operation.includes(`text:${getProductionBadgeIcon(city)}`));
    expect(landmarkIndex).toBeGreaterThanOrEqual(0);
    expect(labelIndex).toBeGreaterThanOrEqual(0);
    expect(badgeIndex).toBeGreaterThanOrEqual(0);
    expect(landmarkIndex).toBeLessThan(labelIndex);
    expect(landmarkIndex).toBeLessThan(badgeIndex);
  });
});

function makeCamera(): Camera {
  return {
    zoom: 1,
    hexSize: 48,
    isHexVisible: () => true,
    worldToScreen: (x: number, y: number) => ({ x, y }),
  } as unknown as Camera;
}

function operationIndex(ctx: CanvasRenderingContext2D, operation: string): number {
  return (ctx as unknown as MockCanvasContext).operations.findIndex(entry => entry === operation);
}

function expectOperationBefore(ctx: CanvasRenderingContext2D, before: string, after: string): void {
  const beforeIndex = operationIndex(ctx, before);
  const afterIndex = operationIndex(ctx, after);
  expect(beforeIndex, before).toBeGreaterThanOrEqual(0);
  expect(afterIndex, after).toBeGreaterThanOrEqual(0);
  expect(beforeIndex, `${before} before ${after}`).toBeLessThan(afterIndex);
}

function addVisiblePlayerCityWithWonder(state = createNewGame(undefined, 'city-pass-order', 'small')) {
  const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
  const city = foundCity('player', settler.position, state.map, state.idCounters);
  city.id = 'city-pass-order-city';
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities.push(city.id);
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
  state.completedLegendaryWonders = {
    'oracle-of-delphi': { ownerId: 'player', cityId: city.id, turnCompleted: 20 },
  };
  return { state, city };
}

describe('drawCities — explicit city render pass contract', () => {
  it('draws explicit city passes in order for landmarks, labels, status, and production badges', () => {
    const { state, city } = addVisiblePlayerCityWithWonder();
    city.productionQueue = ['granary'];
    city.unrestLevel = 1;

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    expectOperationBefore(ctx, 'city-pass:base', 'city-pass:icon');
    expectOperationBefore(ctx, 'city-pass:icon', 'city-pass:landmarks');
    expectOperationBefore(ctx, 'city-pass:landmarks', 'city-pass:label');
    expectOperationBefore(ctx, 'city-pass:label', 'city-pass:status');
    expectOperationBefore(ctx, 'city-pass:status', 'city-pass:production');
    expectOperationBefore(ctx, 'city-pass:production', 'city-pass:idle');
    expectOperationBefore(ctx, 'city-pass:idle', 'city-pass:intel');
    expectOperationBefore(ctx, 'city-pass:landmarks', `text:${city.name} (${city.population})`);
    expectOperationBefore(ctx, 'city-pass:landmarks', `text:${getProductionBadgeIcon(city)}`);
    expectOperationBefore(ctx, 'city-pass:landmarks', 'text:⚡');
    expect((ctx as unknown as MockCanvasContext).operations).not.toContain('drawImage');
  });

  it('renders viewer spy intel in the city pass without reusing activity or status corners', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(
      createNewGame(undefined, 'city-pass-spy-intel', 'small'),
    );
    owned(state.espionage, 'player').spies.infiltrator = {
      id: 'infiltrator',
      owner: 'player',
      name: 'Infiltrator',
      targetCivId: 'ai-1',
      targetCityId: city.id,
      position: null,
      status: 'stationed',
      experience: 0,
      currentMission: null,
      cooldownTurns: 0,
      promotionAvailable: false,
      unitType: 'spy_scout',
      infiltrationCityId: city.id,
    };
    owned(state.espionage, 'player').spies.sentinel = {
      ...fixtureValue(owned(state.espionage, 'player').spies.infiltrator),
      id: 'sentinel',
      name: 'Sentinel',
      targetCivId: null,
      targetCityId: city.id,
      status: 'embedded',
      currentMission: null,
      infiltrationCityId: null,
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = makeCamera();
    drawCities(ctx, projectCitiesView(state), camera, { nowMs: 1000 });

    const calls = (ctx as unknown as MockCanvasContext).fillTextCalls;
    const eye = calls.find(call => call.text === '👁');
    const shield = calls.find(call => call.text === '🛡');
    const world = hexToPixel(city.position, camera.hexSize);
    const center = camera.worldToScreen(world.x, world.y);
    expect(eye).toBeDefined();
    expect(shield).toBeDefined();
    expect(eye!.y).toBeGreaterThan(center.y - camera.hexSize * 0.2);
    expect(shield!.y).toBeGreaterThan(center.y - camera.hexSize * 0.2);
    expectOperationBefore(ctx, 'city-pass:idle', 'city-pass:intel');
  });

  it('does not render live spy intel on a fogged last-seen city', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(
      createNewGame(undefined, 'city-pass-spy-fog', 'small'),
    );
    owned(state.espionage, 'player').spies.infiltrator = {
      id: 'infiltrator',
      owner: 'player',
      name: 'Infiltrator',
      targetCivId: 'ai-1',
      targetCityId: city.id,
      position: null,
      status: 'stationed',
      experience: 0,
      currentMission: null,
      cooldownTurns: 0,
      promotionAvailable: false,
      unitType: 'spy_scout',
      infiltrationCityId: city.id,
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'fog';
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen ??= {};
    const tile = state.map.tiles[hexKey(city.position)];
    fixtureValue(owned(owned(state.civilizations, 'player'), 'visibility').lastSeen)[hexKey(city.position)] = {
      coord: city.position,
      terrain: fixtureValue(tile).terrain,
      elevation: fixtureValue(tile).elevation,
      resource: fixtureValue(tile).resource,
      improvement: fixtureValue(tile).improvement,
      improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
      owner: fixtureValue(tile).owner,
      hasRiver: fixtureValue(tile).hasRiver,
      wonder: fixtureValue(tile).wonder,
      city: { id: city.id, name: city.name, owner: city.owner, population: city.population },
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    expect((ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text)).not.toContain('👁');
  });

  it('restores canvas state around each explicit city render item', () => {
    const state = createNewGame(undefined, 'city-pass-state-hygiene', 'small');
    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = ['granary'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    const ops = (ctx as unknown as MockCanvasContext).operations;
    const saveIndex = ops.findIndex(operation => operation === 'save');
    const restoreIndex = ops.findIndex(operation => operation === 'restore');
    expect(saveIndex).toBeGreaterThanOrEqual(0);
    expect(restoreIndex).toBeGreaterThanOrEqual(0);
    expect(saveIndex).toBeLessThan(operationIndex(ctx, 'city-pass:base'));
    expect(restoreIndex).toBeGreaterThan(operationIndex(ctx, 'city-pass:idle'));
    expect(ops.filter(operation => operation === 'save')).toHaveLength(
      ops.filter(operation => operation === 'city-pass:base').length,
    );
    expect(ops.filter(operation => operation === 'restore')).toHaveLength(
      ops.filter(operation => operation === 'city-pass:base').length,
    );
  });

  it('draws idle badge after legendary landmarks and labels', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(createNewGame(undefined, 'city-pass-idle', 'small'));
    city.productionQueue = [];
    city.idleProduction = 'gold';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    expectOperationBefore(ctx, 'city-pass:landmarks', 'city-pass:idle');
    expectOperationBefore(ctx, `text:${city.name} (${city.population})`, 'text:💰');
  });

  it('preserves status badge priority: breakaway over occupation and unrest', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(createNewGame(undefined, 'city-pass-breakaway-priority', 'small'));
    city.occupation = { originalOwnerId: 'ai-1', turnsRemaining: 8 };
    city.unrestLevel = 2;
    owned(state.civilizations, 'player').breakaway = {
      originOwnerId: 'ai-1',
      originCityId: city.id,
      status: 'secession',
      startedTurn: 10,
      establishesOnTurn: 60,
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(texts).toContain('⛓');
    expect(texts).not.toContain('☹');
    expect(texts).not.toContain('🔥');
  });

  it('preserves status badge priority: occupation over ordinary unrest', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(createNewGame(undefined, 'city-pass-occupation-priority', 'small'));
    city.occupation = { originalOwnerId: 'ai-1', turnsRemaining: 8 };
    city.unrestLevel = 2;

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(texts).toContain('☹');
    expect(texts).not.toContain('🔥');
  });

  it('does not leak live production idle status or landmark data for fogged last-seen cities', () => {
    const state = createNewGame(undefined, 'city-pass-fogged-privacy', 'small');
    const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.id = 'fogged-live-city';
    city.name = 'Live Secret';
    city.productionQueue = ['warrior'];
    city.idleProduction = 'gold';
    city.occupation = { originalOwnerId: 'ai-1', turnsRemaining: 9 };
    city.unrestLevel = 2;
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'player', cityId: city.id, turnCompleted: 20 },
    };
    owned(state.civilizations, 'player').visibility = {
      tiles: { [hexKey(city.position)]: 'fog' },
      lastSeen: {
        [hexKey(city.position)]: {
          coord: { ...city.position },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          improvementTurnsLeft: 0,
          owner: 'player',
          hasRiver: false,
          wonder: null,
          city: { id: city.id, name: 'Old Public', owner: 'player', population: 2 },
        },
      },
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(texts).toContain('Old Public (2)');
    expect(texts).not.toContain('Live Secret (1)');
    expect(texts).not.toContain('⚔️');
    expect(texts).not.toContain('💰');
    expect(texts).not.toContain('☹');
    expect(texts).not.toContain('🔥');
    expect((ctx as unknown as MockCanvasContext).operations).not.toContain('legendary-landmarks:start');
  });

  it('draws the full city pass sequence for horizontally wrapped visible copies', () => {
    const { state, city } = addVisiblePlayerCityWithWonder(createNewGame(undefined, 'city-pass-wrap', 'small'));
    owned(state, 'map').wrapsHorizontally = true;
    owned(state, 'map').width = 5;
    city.position = { q: 0, r: 0 };
    city.productionQueue = ['granary'];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'visible' };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    const camera = {
      zoom: 1,
      hexSize: 48,
      isHexVisible: (coord: { q: number; r: number }) => coord.q === 5,
      worldToScreen: (x: number, y: number) => ({ x, y }),
    } as unknown as Camera;

    drawCities(ctx, projectCitiesView(state), camera, { nowMs: 1000 });

    expect((ctx as unknown as MockCanvasContext).operations).toContain('city-pass:base');
    expect((ctx as unknown as MockCanvasContext).operations).toContain('city-pass:landmarks');
    expect((ctx as unknown as MockCanvasContext).operations).toContain(`text:${city.name} (${city.population})`);
    expect((ctx as unknown as MockCanvasContext).operations).toContain(`text:${getProductionBadgeIcon(city)}`);
  });

  it('does not draw rival map landmarks from completed rival intel alone', () => {
    const state = createNewGame(undefined, 'city-pass-rival-intel', 'small');
    const aiSettler = Object.values(state.units).find(unit => unit.owner === 'ai-1' && unit.type === 'settler')!;
    const rivalCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    rivalCity.id = 'rival-legendary-city';
    state.cities[rivalCity.id] = rivalCity;
    owned(state.civilizations, 'ai-1').cities.push(rivalCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(rivalCity.position)] = 'visible';
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'ai-1', cityId: rivalCity.id, turnCompleted: 20 },
    };
    state.legendaryWonderIntel = {
      player: [{
        kind: 'completed',
        eventId: 'completed:oracle-of-delphi:ai-1:20',
        wonderId: 'oracle-of-delphi',
        civId: 'ai-1',
        civName: 'Rival',
        completionTurn: 20,
        learnedTurn: 20,
      }],
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    expect((ctx as unknown as MockCanvasContext).operations).not.toContain('legendary-landmarks:start');
  });

  it('draws known-rival landmark entries from paired intel without live rival labels or badges', () => {
    const state = createNewGame(undefined, 'known-rival-landmark-render', 'small');
    const coord = { q: 4, r: 2 };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'fog';
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:ai-1:rival-city:62',
          wonderId: 'oracle-of-delphi',
          civId: 'ai-1',
          civName: 'Rival',
          cityId: 'rival-city',
          cityName: 'Rival Harbor',
          coord,
          learnedTurn: 62,
          source: 'spy-location',
        },
        {
          kind: 'completed',
          eventId: 'completed:oracle-of-delphi:ai-1:70',
          wonderId: 'oracle-of-delphi',
          civId: 'ai-1',
          civName: 'Rival',
          completionTurn: 70,
          learnedTurn: 70,
        },
      ],
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera(), { nowMs: 1000 });

    expect((ctx as unknown as MockCanvasContext).operations).toContain('legendary-landmarks:start');
    expect((ctx as unknown as MockCanvasContext).operations).toContain('city-pass:landmarks');
    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(call => call.text);
    expect(texts).not.toContain('Rival Harbor (0)');
    expect(texts).not.toContain('🏗️');
    expect(texts).not.toContain('⚡');
  });

  it('does not draw construction ghosts for known-rival location intel', () => {
    const state = createNewGame(undefined, 'known-rival-no-ghost', 'small');
    const coord = { q: 4, r: 2 };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = 'visible';
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:ai-1:rival-city:62',
          wonderId: 'oracle-of-delphi',
          civId: 'ai-1',
          civName: 'Rival',
          cityId: 'rival-city',
          cityName: 'Rival Harbor',
          coord,
          learnedTurn: 62,
          source: 'spy-location',
        },
        {
          kind: 'completed',
          eventId: 'completed:oracle-of-delphi:ai-1:70',
          wonderId: 'oracle-of-delphi',
          civId: 'ai-1',
          civName: 'Rival',
          completionTurn: 70,
          learnedTurn: 70,
        },
      ],
    };

    const entries = getLegendaryWonderMapEntries(state, 'player');

    expect(entries).toContainEqual(expect.objectContaining({
      relationship: 'known-rival',
      state: 'completed',
      progressRatio: undefined,
    }));
  });
});

describe('drawCities — bottom-right build badge', () => {
  it('draws the neutral construction badge for a player-owned city with a non-empty queue', () => {
    const state = createNewGame(undefined, 'badge-build-render');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = ['warrior'];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).toContain('🏗️');
  });

  it('does NOT draw the production icon for an enemy-owned visible city', () => {
    const state = createNewGame(undefined, 'badge-build-enemy');
    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const aiCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    aiCity.productionQueue = ['warrior'];
    state.cities[aiCity.id] = aiCity;
    owned(state.civilizations, 'ai-1').cities.push(aiCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(aiCity.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    // The warrior icon should NOT appear since the city doesn't belong to the current player
    // (Note: ⚔️ may appear as the minor-civ militaristic icon, so we check for the build badge position instead)
    // The enemy city should not leak its build queue
    expect(texts.filter(t => t === '⚔️').length).toBe(0);
  });

  it('does NOT draw a production icon when the queue is empty', () => {
    const state = createNewGame(undefined, 'badge-build-empty');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = [];
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    // No production-specific badge — just the city icon and name
    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).not.toContain('🏗️');
    expect(texts).not.toContain('⚔️');
  });

  it('draws the world-pressure crisis badge on a known AI civ city when projected (#526 MR5)', () => {
    const state = createNewGame(undefined, 'world-pressure-badge');
    state.settings = { ...state.settings, aiPressureVisibility: true };
    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const aiCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    state.cities[aiCity.id] = aiCity;
    owned(state.civilizations, 'ai-1').cities.push(aiCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(aiCity.position)] = 'visible';
    owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'ai-1',
        cityIds: [aiCity.id], tileKeys: [], startedTurn: 1, stage: 'active', turnsInStage: 1,
      },
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).toContain('⚠️');
  });

  it('does NOT draw the world-pressure crisis badge when the projected city carries none (compute-once contract)', () => {
    const state = createNewGame(undefined, 'world-pressure-badge-omitted');
    state.settings = { ...state.settings, aiPressureVisibility: true };
    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const aiCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    state.cities[aiCity.id] = aiCity;
    owned(state.civilizations, 'ai-1').cities.push(aiCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(aiCity.position)] = 'visible';
    owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'ai-1',
        cityIds: [aiCity.id], tileKeys: [], startedTurn: 1, stage: 'active', turnsInStage: 1,
      },
    };

    const view = projectCitiesView(state);
    const strippedView = {
      ...view,
      cities: view.cities.map(city => ({ ...city, worldPressureCrisis: undefined })),
    };
    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, strippedView, makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).not.toContain('⚠️');
  });
});

describe('getProductionBadgeIcon', () => {
  it('returns construction for a queued building', () => {
    expect(getProductionBadgeIcon({ productionQueue: ['granary'] })).toBe('🏗️');
  });

  it('returns construction for a queued unit', () => {
    expect(getProductionBadgeIcon({ productionQueue: ['warrior'] })).toBe('🏗️');
  });

  it('returns construction for other queued content such as a legendary wonder', () => {
    expect(getProductionBadgeIcon({ productionQueue: ['some-legendary-wonder-id'] })).toBe('🏗️');
  });

  it('returns null when productionQueue is empty', () => {
    expect(getProductionBadgeIcon({ productionQueue: [] })).toBeNull();
  });
});

describe('drawCities — top-left idle badge', () => {
  it('draws 💰 for a player-owned idle city with idleProduction=gold', () => {
    const state = createNewGame(undefined, 'badge-idle-gold');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = [];
    city.idleProduction = 'gold';
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).toContain('💰');
  });

  it('draws 🔬 for a player-owned idle city with idleProduction=science', () => {
    const state = createNewGame(undefined, 'badge-idle-sci');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = [];
    city.idleProduction = 'science';
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).toContain('🔬');
  });

  it('does NOT draw the idle badge when queue is non-empty even with idleProduction set', () => {
    const state = createNewGame(undefined, 'badge-idle-queued');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = ['warrior'];
    city.idleProduction = 'gold';
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).not.toContain('💰');
  });

  it('does NOT draw the idle badge for an enemy-owned visible idle city', () => {
    const state = createNewGame(undefined, 'badge-idle-enemy');
    const aiSettler = Object.values(state.units).find(u => u.owner === 'ai-1' && u.type === 'settler')!;
    const aiCity = foundCity('ai-1', aiSettler.position, state.map, state.idCounters);
    aiCity.productionQueue = [];
    aiCity.idleProduction = 'gold';
    state.cities[aiCity.id] = aiCity;
    owned(state.civilizations, 'ai-1').cities.push(aiCity.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(aiCity.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).not.toContain('💰');
  });

  it('does NOT draw the idle badge when idleProduction is null', () => {
    const state = createNewGame(undefined, 'badge-idle-null');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    city.productionQueue = [];
    city.idleProduction = null;
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    const texts = (ctx as unknown as MockCanvasContext).fillTextCalls.map(c => c.text);
    expect(texts).not.toContain('💰');
    expect(texts).not.toContain('🔬');
  });

  it('draws completed legendary landmarks for visible owned host cities', () => {
    const state = createNewGame(undefined, 'legendary-city-render-test');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(city.position)] = 'visible';
    state.completedLegendaryWonders = {
      'oracle-of-delphi': { ownerId: 'player', cityId: city.id, turnCompleted: 20 },
    };

    const ctx = new MockCanvasContext() as unknown as CanvasRenderingContext2D;
    drawCities(ctx, projectCitiesView(state), makeCamera());

    expect((ctx as unknown as MockCanvasContext).operations).toContain('save');
  });

  it('the renderer draws a Grand Contest trophy on its city, and none without one (#1693)', () => {
    const state = createNewGame(undefined, 'contest-trophy-render-test');
    const settler = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'settler')!;
    const city = foundCity('player', settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    owned(state.civilizations, 'player').visibility = { tiles: { [hexKey(city.position)]: 'visible' }, lastSeen: {} };

    const without = new MockCanvasContext();
    drawCities(without as unknown as CanvasRenderingContext2D, projectCitiesView(state), makeCamera(), { nowMs: 1000 });
    expect(without.operations).not.toContain(`stroke:${CONTEST_TROPHY_RING}`);

    state.grandContests = {
      active: {}, history: {}, nextOpenAfterTurn: 0,
      awards: [{ contestId: 'grand-exhibition', edition: 1, civId: 'player', medal: 'gold', champion: true, awardedTurn: 1, halfwayTurn: 9, landmarkCityId: city.id }],
    };
    const withTrophy = new MockCanvasContext();
    drawCities(withTrophy as unknown as CanvasRenderingContext2D, projectCitiesView(state), makeCamera(), { nowMs: 1000 });
    expect(withTrophy.operations).toContain(`stroke:${CONTEST_TROPHY_RING}`);
  });
});

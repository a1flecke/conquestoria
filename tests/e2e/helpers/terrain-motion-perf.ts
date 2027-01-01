import { preloadGeoMapData } from '../../helpers/geo-map-data';
import { owned, withOwnedState } from '../../helpers/owned-state';
import { expect, type CDPSession, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createNewGame } from '../../../src/engine/setup/game-state';
import { Camera } from '../../../src/application/view-models/camera';
import type { HexCoord, HexTile } from '../../../src/core/types';
import { hexDistance } from '../../../src/kernel/deterministic-hex-plane';
import { hexKey, hexToPixel, mapDistance, mapNeighbors } from '../../../src/kernel/hex-utils';
import { createVisibilityMap, updateVisibility } from '@/domain/visibility/sight.commands';
import type { GeographicMapScript } from '@/domain/world/geo-map-data.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { applyWorkerAction } from '@/domain/units/worker-actions.commands';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { WorkerActionType } from '@/core/types/resources';
import { getMovementStepCost } from '@/domain/units/movement-cost.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { getTileYield } from '@/domain/cities/tile-yield.queries';
import { foundCity } from '@/domain/cities';
import { buildBattleForecastView } from '@/application/view-models/battle-forecast-projection';
import { clickVisibleHex } from './canvas-interaction';
import { rendererRssMb } from './campaign-start-perf';
import { continueCrowdedCampaign, installIdleCampaignFixture, readSpriteLoads } from './renderer-idle-perf';

interface PaintSample {
  timestamp: number;
  duration: number;
  inputToPaint?: number;
}

export type TerrainFixture = 'wrapped' | 'regional' | 'crossing' | 'new-world-shore' | 'geographic-river' | 'valley' | 'worked-landscape' | 'meadow' | 'woodland';
type GeographicReview = {
  script: GeographicMapScript;
  size: 'small' | 'medium' | 'large';
  situation?: 'move' | 'battle' | 'adjacent-battle' | 'fog';
  survey?: 'north' | 'south';
};
export type MovementFixture = {
  save: string;
  id: string;
  start: HexCoord;
  targets: readonly HexCoord[];
  wrapWidth: number;
  shore?: HexCoord;
  longRiver?: { from: HexCoord; to: HexCoord };
  landmarks?: readonly HexCoord[];
};

export async function buildMovementFixture(
  fixture: 'crossing' | 'new-world-shore', waterAccent = false, withWonder = false,
  fishReview?: { fog?: boolean; inspect?: boolean },
  seed = `terrain-${fixture}-2378`,
): Promise<MovementFixture> {
  const coastal = fixture === 'new-world-shore';
  if (coastal) await preloadGeoMapData('new-world');
  const state = createNewGame({
    civType: 'rome', seed, mapSize: 'large',
    mapScript: coastal ? 'new-world' : 'procedural', opponentCount: 2,
    gameTitle: `Terrain diagnostic: ${fixture}`,
  });
  const { map } = state;
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const tileAt = (coord: HexCoord) => map.tiles[hexKey(coord)];
  const available = (tile: HexTile | undefined) => tile && !occupied.has(hexKey(tile.coord))
    && (coastal ? tile.terrain === 'coast' : ['grassland', 'plains'].includes(tile.terrain));
  const rivers = map.rivers ?? [];
  const coastStarts = coastal ? Object.values(map.tiles).filter(tile => available(tile))
    .sort((a, b) => mapDistance(map, rivers[0]!.from, a.coord) - mapDistance(map, rivers[0]!.from, b.coord)) : [];
  const links = coastal
    ? coastStarts.flatMap(({ coord }) => mapNeighbors(map, coord).map(to => ({ from: coord, to })))
    : rivers;
  for (const { from, to } of links) {
    if (mapDistance(map, from, to) !== 1) continue;
    if (!available(tileAt(from)) || !available(tileAt(to))) continue;
    if (waterAccent && [tileAt(from), tileAt(to)].some(tile => tile?.hasRoad || tile?.wonder)) continue;
    const shoreEdges = coastal ? mapNeighbors(map, from).filter(coord => {
      const terrain = tileAt(coord)?.terrain;
      return terrain && terrain !== 'coast' && terrain !== 'ocean';
    }) : [];
    const shore = shoreEdges.find(coord => hexDistance(from, coord) === 1);
    if (coastal && !shore) continue;
    const secondSteps = mapNeighbors(map, to).filter(coord => mapDistance(map, from, coord) === 2 && available(tileAt(coord)));
    const end = fishReview ? secondSteps.find(coord => thirdStep(coord)) : secondSteps[0];
    if (!end) continue;
    const third = fishReview ? thirdStep(end) : undefined;

    function thirdStep(coord: HexCoord) {
      return mapNeighbors(map, coord).find(next => mapDistance(map, from, next) === 3 && available(tileAt(next))
        && (!fishReview?.fog || shoreEdges.every(land => mapDistance(map, next, land) > UNIT_DEFINITIONS.galley.visionRange)));
    }
    const { viewer, startingUnit, reserveSettler } = positionReviewUnit(state, coastal ? 'galley' : 'scout', from);
    if (!coastal && !waterAccent) {
      for (const coord of [from, to, end]) owned(state.map.tiles, hexKey(coord)).hasRoad = true;
    }
    if (withWonder) {
      const landmark = mapNeighbors(map, from)
        .map(tileAt).find(tile => tile && available(tile) && hexKey(tile.coord) !== hexKey(to) && hexKey(tile.coord) !== hexKey(end));
      if (!landmark) throw new Error('Expected land beside the river for the wonder');
      const wonderTile = owned(state.map.tiles, hexKey(landmark.coord));
      wonderTile.terrain = 'volcanic';
      wonderTile.wonder = 'great_volcano';
    }
    viewer.visibility = { tiles: { ...updateVisibility(createVisibilityMap(), [startingUnit], map).visibility.tiles } };
    if (coastal) {
      // The coastal review needs the geographic estuary and both sides of the shelf charted.
      for (const key of Object.keys(map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
    }
    if (third) {
      const move = resolveUnitMoveIntent(state, startingUnit.id, third, { actor: 'player', civId: viewer.id });
      expect(move.ok && move.command.path.length).toBe(4);
      if (fishReview?.fog) {
        // Move away from this shore so the arrival sight update does not
        // immediately reveal the bank that the control is meant to obscure.
        for (const coord of shoreEdges) owned(viewer, 'visibility').tiles[hexKey(coord)] = 'fog';
      }
      if (fishReview?.inspect && shore) {
        viewer.techState.completed = [...viewer.techState.completed, 'gathering'];
        // Spending the galley's last move selects the reserve settler. Keep its
        // camera jump on the same coastline for the two taps and inspections.
        reserveSettler.position = shore;
      }
    }
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return {
      save: JSON.stringify(state), id: startingUnit.id, start: from, targets: third ? [to, end, third] : [to, end], shore,
      wrapWidth: map.wrapsHorizontally ? map.width : 0,
    };
  }
  throw new Error(`No usable movement path for the ${fixture} fixture`);
}

function positionReviewUnit(state: ReturnType<typeof createNewGame>, type: 'scout' | 'galley' | 'warrior', from: HexCoord) {
  const viewer = owned(state.civilizations, state.currentPlayer);
  const unit = createUnit(type, viewer.id, from, state.idCounters);
  const settler = viewer.units.map(id => state.units[id]).find(piece => piece?.type === 'settler');
  if (!settler) throw new Error('A turn-one review save requires a surviving settler');
  for (const id of viewer.units) delete state.units[id];
  // Continue centers the first owned unit. Preserve the ID order across serialization.
  const startingUnit = { ...unit, id: settler.id };
  const reserveSettler = { ...settler, id: unit.id };
  state.units[startingUnit.id] = startingUnit;
  state.units[reserveSettler.id] = reserveSettler;
  viewer.units = [startingUnit.id, reserveSettler.id];
  return { viewer, startingUnit, reserveSettler };
}

export async function buildMeadowReview(withWonder = false): Promise<MovementFixture> {
  await preloadGeoMapData('old-world');
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-meadow-2385', mapSize: 'large', mapScript: 'old-world',
    opponentCount: 2, gameTitle: 'Terrain diagnostic: meadow gust',
  });
  const { map } = state;
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  for (const tile of Object.values(map.tiles)) {
    const start = tile.coord;
    const targets = [1, 2].map(offset => ({ q: start.q + offset, r: start.r }));
    const meadow = [start, ...targets].every(coord => {
      const entry = map.tiles[hexKey(coord)];
      return entry?.terrain === 'grassland' && !entry.hasRiver && !entry.wonder && !entry.owner
        && !occupied.has(hexKey(coord));
    });
    if (!meadow || start.q < 6 || start.q > map.width - 7 || start.r < 6 || start.r > map.height - 7) continue;
    const { viewer, startingUnit } = positionReviewUnit(state, 'scout', start);
    if (withWonder) {
      const landmark = owned(owned(state, 'map').tiles, hexKey({ q: start.q - 1, r: start.r }));
      landmark.terrain = 'volcanic';
      landmark.wonder = 'great_volcano';
    }
    viewer.visibility = { tiles: { ...updateVisibility(createVisibilityMap(), [startingUnit], map).visibility.tiles } };
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return { save: JSON.stringify(state), id: startingUnit.id, start, targets, landmarks: targets, wrapWidth: 0 };
  }
  throw new Error('No open three-tile meadow in Large Old World');
}

export async function buildWoodlandReview(remembered = false, portrait = false): Promise<MovementFixture> {
  await preloadGeoMapData('old-world');
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-woodland-2388', mapSize: 'large', mapScript: 'old-world',
    opponentCount: 2, gameTitle: 'Terrain diagnostic: woodland discovery',
  });
  const { map } = state;
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const open = (coord: HexCoord) => {
    const tile = map.tiles[hexKey(coord)];
    return tile && (tile.terrain === 'grassland' || tile.terrain === 'plains')
      && !tile.hasRiver && !tile.wonder && !tile.owner && !tile.resource && !occupied.has(hexKey(coord));
  };
  for (const { coord: start } of Object.values(map.tiles)) {
    if (start.q < 6 || start.q > map.width - 7 || start.r < 6 || start.r > map.height - 7) continue;
    const targets = [1, 2, 3].map(offset => portrait
      ? { q: start.q, r: start.r + offset } : { q: start.q + offset, r: start.r });
    const end = targets[2]!;
    if (![start, ...targets].every(open)) continue;
    const clearing = mapNeighbors(map, end).find(coord => open(coord) && hexDistance(start, coord) === 4 && (!portrait || coord.q === start.q)
      && mapNeighbors(map, coord).some(trees => map.tiles[hexKey(trees)]?.terrain === 'forest'
        && hexDistance(end, trees) <= 2));
    if (!clearing) continue;
    const { viewer, startingUnit, reserveSettler } = positionReviewUnit(state, 'scout', start);
    reserveSettler.position = { q: start.q - 1, r: start.r };
    viewer.visibility = { tiles: { ...updateVisibility(createVisibilityMap(), [startingUnit], map).visibility.tiles } };
    const after = updateVisibility(viewer.visibility, [{ ...startingUnit, position: end }], map);
    expect(after.newlyRevealed).toContainEqual(clearing);
    const move = resolveUnitMoveIntent(state, startingUnit.id, end, { actor: 'player', civId: viewer.id });
    expect(move.ok && move.command.path.length).toBe(4);
    if (remembered) {
      // Seed a first visit using the same visibility transition as returning
      // from the far end of this route. Continue must preserve that knowledge.
      viewer.visibility = { tiles: { ...updateVisibility(after.visibility, [startingUnit], map).visibility.tiles } };
    }
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return {
      save: JSON.stringify(state), id: startingUnit.id, start, targets,
      landmarks: [clearing], wrapWidth: 0,
    };
  }
  throw new Error('No open scout route with a newly revealed woodland clearing');
}

export async function buildGeographicReview({ script, size, situation, survey }: GeographicReview): Promise<MovementFixture> {
  await preloadGeoMapData(script);
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-geographic-river-2381', mapSize: size, mapScript: script,
    opponentCount: 2, gameTitle: `River endpoints: ${script} ${size}`,
  });
  const { map } = state;
  if (survey) {
    const start = survey === 'north' ? { q: 44, r: 21 } : { q: 63, r: 46 };
    const rivers = map.rivers.filter(({ from, to }) => survey === 'north' ? from.r < 30 && to.r < 30
      : from.r > 40 && to.r > 40);
    expect(rivers).toHaveLength(3);
    const { viewer, startingUnit } = positionReviewUnit(state, 'scout', start);
    for (const key of Object.keys(map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return {
      save: JSON.stringify(state), id: startingUnit.id, start, targets: [], wrapWidth: 0,
      landmarks: rivers.flatMap(({ from, to }) => [from, to]),
    };
  }
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  for (const river of map.rivers) {
    const { from, to } = river;
    const distance = mapDistance(map, from, to);
    if (distance <= 1 || distance > 4 || distance !== hexDistance(from, to)) continue;
    const midpointNeighbor = mapNeighbors(map, from).find(coord => {
      const tile = map.tiles[hexKey(coord)];
      return tile && ['grassland', 'plains', 'forest', 'hills', 'desert'].includes(tile.terrain)
        && !occupied.has(hexKey(coord)) && hexDistance(coord, to) < distance
        && hexDistance(coord, from) === 1;
    });
    if (!midpointNeighbor) continue;

    const battle = situation === 'battle' || situation === 'adjacent-battle';
    const { viewer, startingUnit } = positionReviewUnit(state, battle ? 'warrior' : 'scout', midpointNeighbor);
    for (const key of Object.keys(map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
    const targets: HexCoord[] = [];
    if (situation === 'fog') {
      owned(viewer, 'visibility').tiles[hexKey(to)] = 'fog';
    } else if (situation) {
      // This paired scene uses actual Large New World terrain. A test-only
      // adjacent edge adds the positive control on the same movement step.
      const target = { q: 70, r: 45 };
      expect(from).toEqual({ q: 68, r: 45 });
      expect(midpointNeighbor).toEqual({ q: 69, r: 45 });
      const tile = owned(map.tiles, hexKey(target));
      expect(tile.hasRiver).toBe(false);
      const unmarked = { ...map, rivers: [] };
      const openCost = getMovementStepCost(startingUnit, unmarked, midpointNeighbor, target);
      expect(getMovementStepCost(startingUnit, map, midpointNeighbor, target)).toBe(openCost);
      expect(getTileYield(tile, map, target)).toEqual(getTileYield(tile, unmarked, target));
      targets.push(target);
      if (situation === 'adjacent-battle') {
        map.rivers = [...map.rivers, { from: midpointNeighbor, to: target }];
        expect(getMovementStepCost(startingUnit, map, midpointNeighbor, target)).toBe(openCost + 1);
      }
      if (battle) {
        const foreign = Object.values(state.civilizations).find(civ => civ.id !== viewer.id);
        if (!foreign) throw new Error('The battle review requires an opponent');
        const defender = createUnit('warrior', foreign.id, target, state.idCounters);
        const forecast = buildBattleForecastView({
          state, viewerId: viewer.id, attacker: startingUnit, defender, ownerName: foreign.name,
        });
        expect(forecast.workingAgainstYou.some(detail => detail.includes('River crossing')))
          .toBe(situation === 'adjacent-battle');
      }
    }
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return {
      save: JSON.stringify(state), id: startingUnit.id, start: midpointNeighbor,
      targets, longRiver: river, wrapWidth: map.wrapsHorizontally ? map.width : 0,
    };
  }
  throw new Error(`No near-midpoint scout start for ${script} ${size}`);
}

const VALLEY_LANDMARKS = {
  hills: [{ q: 29, r: 18 }, { q: 29, r: 21 }, { q: 28, r: 18 }, { q: 28, r: 21 }],
  mountain: [{ q: 30, r: 20 }, { q: 29, r: 19 }, { q: 28, r: 20 }, { q: 28, r: 19 }],
  forest: [{ q: 28, r: 16 }, { q: 29, r: 16 }, { q: 30, r: 16 }, { q: 31, r: 16 }],
} as const;
const VALLEY_SHORE: HexCoord = { q: 30, r: 18 };

async function buildValleyReview(fog: boolean, seed = 'terrain-valley-2382'): Promise<MovementFixture> {
  await preloadGeoMapData('old-world');
  const state = createNewGame({
    civType: 'rome', seed, mapSize: 'large', mapScript: 'old-world',
    opponentCount: 2, gameTitle: 'Terrain diagnostic: coastal valley',
  });
  const start = { q: 30, r: 17 };
  const { viewer, startingUnit } = positionReviewUnit(state, 'scout', start);
  expect(state.map.tiles[hexKey(VALLEY_SHORE)]?.terrain).toBe('coast');
  expect(state.map.tiles[hexKey(start)]?.terrain).toBe('plains');
  for (const [terrain, variants] of Object.entries(VALLEY_LANDMARKS)) {
    for (const coord of variants) {
      expect(state.map.tiles[hexKey(coord)]?.terrain).toBe(terrain);
    }
  }
  const visibility = owned(viewer, 'visibility');
  for (const key of Object.keys(state.map.tiles)) visibility.tiles[key] = 'visible';
  if (fog) {
    // Keep a known woodland margin beside two uncharted woodland tiles.
    for (const key of ['30,16', '31,16']) {
      delete visibility.tiles[key];
      if (visibility.lastSeen) delete visibility.lastSeen[key];
    }
  }
  delete state.opponentChallenge;
  delete state.saveSchemaVersion;
  return {
    save: JSON.stringify(state), id: startingUnit.id, start, targets: [], wrapWidth: state.map.width,
    landmarks: [VALLEY_SHORE, { q: 29, r: 18 }, { q: 29, r: 19 }, { q: 29, r: 16 }],
  };
}

const WORKS = {
  mill: { q: 41, r: 14 },
  farm: { q: 42, r: 14 },
  ridge: { q: 41, r: 15 },
  roadEnd: { q: 42, r: 15 },
} as const;

export type WorksScene = 'wild' | 'completed' | 'fogged' | 'hidden-change' | 'revisited';

function completeReviewWork(state: WorkingState, coord: HexCoord, action: WorkerActionType): WorkingState {
  const worker = createUnit('worker', state.currentPlayer, coord, state.idCounters);
  state.units[worker.id] = worker;
  owned(state.civilizations, state.currentPlayer).units.push(worker.id);
  const started = applyWorkerAction(state, worker.id, action);
  if (!started.ok) throw new Error(`Expected ${action} to start at ${hexKey(coord)}: ${started.reason}`);
  let completed = withOwnedState(started).state;
  const tile = () => owned(completed.map.tiles, hexKey(coord));
  const turns = Math.max(tile().improvementTurnsLeft, tile().roadTurnsLeft ?? 0);
  for (let turn = 0; turn < turns; turn++) completed = withOwnedState(processImprovementTurns(completed)).state;
  delete completed.units[worker.id];
  const civ = owned(completed.civilizations, completed.currentPlayer);
  civ.units = civ.units.filter(id => id !== worker.id);
  return completed;
}

export async function buildWorksReview(scene: WorksScene, developed = false): Promise<MovementFixture> {
  await preloadGeoMapData('earth');
  let state = createNewGame({
    civType: 'rome', seed: 'terrain-works-2383', mapSize: 'large', mapScript: 'earth',
    opponentCount: 2, gameTitle: 'Terrain diagnostic: worked river valley',
  });
  const start = { q: 40, r: 15 };
  const { viewer, startingUnit } = positionReviewUnit(state, 'scout', start);
  viewer.techState.completed.push('road-building');
  for (const key of Object.keys(state.map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
  for (const coord of Object.values(WORKS)) owned(state.map.tiles, hexKey(coord)).owner = viewer.id;
  const tile = (coord: HexCoord) => owned(state.map.tiles, hexKey(coord));
  expect(tile(WORKS.mill)).toMatchObject({ terrain: 'forest', hasRiver: true });
  expect(tile(WORKS.farm).terrain).toBe('forest');
  expect(tile(WORKS.ridge).terrain).toBe('hills');
  expect(state.map.rivers).toContainEqual({ from: WORKS.ridge, to: WORKS.mill });

  if (scene !== 'wild') {
    for (const coord of [WORKS.mill, WORKS.ridge, WORKS.roadEnd]) state = completeReviewWork(state, coord, 'build_road');
    state = completeReviewWork(state, WORKS.mill, 'watermill');
    state = completeReviewWork(state, WORKS.farm, 'farm');
    expect(tile(WORKS.mill)).toMatchObject({ improvement: 'watermill', improvementTurnsLeft: 0, hasRoad: true });
    expect(tile(WORKS.farm)).toMatchObject({ terrain: 'plains', improvement: 'farm', improvementTurnsLeft: 0 });
    expect(tile(WORKS.ridge).hasRoad).toBe(true);
  }
  if (scene === 'fogged' || scene === 'hidden-change' || scene === 'revisited') {
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, viewer.id));
    const visibility = owned(owned(state.civilizations, viewer.id), 'visibility');
    const key = hexKey(WORKS.mill);
    if (scene !== 'revisited') visibility.tiles[key] = 'fog';
    if (scene !== 'fogged') {
      tile(WORKS.mill).improvement = 'lumber_camp';
      tile(WORKS.mill).hasRoad = false;
    }
  }
  if (developed) {
    const position = { q: 40, r: 14 };
    expect(tile(position).terrain).toBe("forest");
    const city = foundCity(viewer.id, position, state.map, state.idCounters, { civType: 'rome' });
    city.name = 'Millhaven';
    city.population = 5;
    city.maturity = 'town';
    city.buildings = ['granary'];
    state.cities[city.id] = city;
    owned(state.civilizations, viewer.id).cities.push(city.id);
    owned(state.map.tiles, hexKey(position)).owner = viewer.id;
  }
  delete state.opponentChallenge;
  delete state.saveSchemaVersion;
  return {
    save: JSON.stringify(state), id: startingUnit.id, start, targets: [], wrapWidth: state.map.width,
    landmarks: Object.values(WORKS),
  };
}

async function terrainMovementFixture(fixture: TerrainFixture, geographic?: GeographicReview) {
  if (fixture === 'meadow') return buildMeadowReview();
  if (fixture === 'woodland') return buildWoodlandReview();
  if (fixture === 'worked-landscape') return buildWorksReview('completed');
  if (fixture === 'valley') return buildValleyReview(false);
  if (fixture === 'geographic-river') return buildGeographicReview(geographic ?? { script: 'new-world', size: 'large' });
  if (fixture === 'crossing' || fixture === 'new-world-shore') return buildMovementFixture(fixture);
}

function largeWrappedCampaign(): string {
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-motion-1918', mapSize: 'large',
    opponentCount: 4, gameTitle: 'Wrapped terrain diagnostic',
  });
  const viewer = owned(state.civilizations, state.currentPlayer);
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const seam = Object.values(state.map.tiles).filter(tile => ['grassland', 'plains'].includes(tile.terrain)
    && !occupied.has(hexKey(tile.coord))
    && mapNeighbors(state.map, tile.coord).some(coord => state.map.tiles[hexKey(coord)]?.terrain === 'coast'))
    .sort((a, b) => a.coord.q - b.coord.q)[0];
  if (!seam || !viewer.units[0]) throw new Error('The wrapped review needs a coastal start on the seam');
  owned(state.units, viewer.units[0]).position = seam.coord;
  for (const key of Object.keys(state.map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
  delete state.opponentChallenge;
  delete state.saveSchemaVersion;
  return JSON.stringify(state);
}

export function buildWrappedMovementReview(): MovementFixture {
  const state = createNewGame({
    civType: 'rome', seed: 'terrain-motion-1918', mapSize: 'large',
    opponentCount: 4, gameTitle: 'Terrain diagnostic: wrapped crossing',
  });
  const { map } = state;
  expect(map.wrapsHorizontally).toBe(true);
  const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
  const open = (coord: HexCoord) => {
    const tile = map.tiles[hexKey(coord)];
    return tile && ['grassland', 'plains'].includes(tile.terrain) && !occupied.has(hexKey(coord));
  };
  for (const { coord: start } of Object.values(map.tiles)) {
    if (start.q !== 0 || !open(start)) continue;
    const target = mapNeighbors(map, start).find(next => next.q === map.width - 1 && open(next));
    if (!target) continue;
    const { viewer, startingUnit } = positionReviewUnit(state, 'scout', start);
    for (const key of Object.keys(map.tiles)) owned(viewer, 'visibility').tiles[key] = 'visible';
    delete state.opponentChallenge;
    delete state.saveSchemaVersion;
    return { save: JSON.stringify(state), id: startingUnit.id, start, targets: [target], wrapWidth: map.width };
  }
  throw new Error('Expected a walkable horizontal wrap seam');
}

async function verifyMovementStartInFrame(page: Page, fixture: MovementFixture) {
  const references = fixture.landmarks ?? (fixture.longRiver ? [fixture.longRiver.from, fixture.longRiver.to]
    : [fixture.shore ?? fixture.targets[0]!]);
  const { hexSize } = new Camera();
  const points = { start: hexToPixel(fixture.start, hexSize),
    landmarks: references.map(reference => {
      const width = fixture.wrapWidth;
      const q = width > 0 ? reference.q - Math.round((reference.q - fixture.start.q) / width) * width : reference.q;
      return hexToPixel({ ...reference, q }, hexSize);
    }) };
  await expect.poll(() => page.evaluate(({ points, id }) => {
    const overlay = document.querySelector<HTMLElement>('#sprite-overlay');
    const canvas = document.querySelector('#game-canvas')?.getBoundingClientRect();
    const sprite = document.querySelector(`#unit-sprites > [data-entity-id="${id}"]`);
    if (!canvas || !overlay || !sprite || getComputedStyle(overlay).display === 'none') return null;

    // The sprite layer publishes the live map camera transform in production builds.
    const transform = new DOMMatrixReadOnly(getComputedStyle(overlay).transform);
    const origin = overlay.getBoundingClientRect();
    const start = transform.transformPoint(points.start);
    const startX = start.x + origin.x - transform.e - canvas.left;
    const startY = start.y + origin.y - transform.f - canvas.top;
    const referencesInFrame = points.landmarks.every(point => {
      const landmark = transform.transformPoint(point);
      const x = startX + landmark.x - start.x;
      const y = startY + landmark.y - start.y;
      return x > 0 && x < canvas.width && y > 0 && y < canvas.height;
    });
    return {
      unitCentered: Math.abs(startX - canvas.width / 2) < 2 && Math.abs(startY - canvas.height / 2) < 2,
      referencesInFrame,
    };
  }, { points, id: fixture.id }), {
    message: `Expected unit at ${hexKey(fixture.start)} centered with landmarks ${references.map(hexKey).join(' and ')} in frame`,
  }).toEqual({ unitCentered: true, referencesInFrame: true });
}

async function driveMap(page: Page, cdp: CDPSession): Promise<void> {
  const canvas = page.locator('#game-canvas');
  const box = (await canvas.boundingBox())!;
  const x = Math.round(box.x + box.width * 0.52);
  const y = Math.round(box.y + box.height * 0.51);
  expect(await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.id, [x, y])).toBe('game-canvas');

  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Array<{ x: number; y: number; id: number }>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const frame = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
  await touch('touchStart', [{ x, y, id: 0 }]);
  const panDistance = Math.min(264, box.width * 0.42);
  for (let step = 1; step <= 24; step++) {
    await touch('touchMove', [{ x: x - step * panDistance / 24, y: y - step * 3, id: 0 }]);
  }
  await touch('touchEnd', []);
  for (let step = 0; step < 20; step++) await frame();

  const scale = Math.min(1, box.width / 360);
  const pinch = (radius: number) => [{ x: x - radius * scale, y, id: 0 }, { x: x + radius * scale, y, id: 1 }];
  await touch('touchStart', pinch(140));
  for (let step = 1; step <= 32; step++) {
    const radius = step <= 16 ? 140 - step * 6 : 44 + (step - 16) * 6;
    await touch('touchMove', pinch(radius));
  }
  await touch('touchEnd', []);
  await frame();
}

export async function captureTerrain(
  page: Page, directory: string, name: string, focus?: { x: number; y: number },
): Promise<void> {
  const canvas = page.locator('#game-canvas');
  const box = (await canvas.boundingBox())!;
  const { x, y } = focus ?? { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(x, y);
  const capture = async (suffix: string) => {
    await page.screenshot({
      path: join(directory, `${name}-${suffix}.png`),
      scale: 'css',
      // A welcome toast can expire between captures; it is outside the terrain comparison.
      style: focus ? '#notifications { visibility: hidden !important; }' : undefined,
    });
  };
  await capture('normal');
  for (let step = 0; step < 12; step++) await page.mouse.wheel(0, -100);
  await capture('close');
  for (let step = 0; step < 24; step++) await page.mouse.wheel(0, 100);
  await capture('overview');
}

export async function captureValley(
  page: Page, appUrl: string, directory: string, name: string, fog: boolean,
): Promise<void> {
  const fixture = await buildValleyReview(fog);
  await installIdleCampaignFixture(page, { fixtureText: fixture.save });
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: false });
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  await verifyMovementStartInFrame(page, fixture);
  const overlay = page.locator('#sprite-overlay');
  const scale = await overlay.evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a);
  expect(Math.sqrt(3) * new Camera().hexSize * scale).toBeCloseTo(55.4, 1);
  const screenshot = (suffix: string) => page.screenshot({ path: join(directory, `${name}-${suffix}.png`), scale: 'css' });
  await screenshot('normal');
  // The production build exposes the keyboard map cursor without the E2E coordinate hooks.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('status').filter({ hasText: /Scout/ })).toBeAttached();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  await screenshot('range');
  await page.addStyleTag({ content: 'html { filter: grayscale(1); }' });
  await screenshot('grayscale');
}

export async function captureRegionalTerrain(
  page: Page, appUrl: string, directory: string, name: string, seed: string, reopen: boolean,
): Promise<void> {
  const fixture = await buildValleyReview(false, seed);
  await installIdleCampaignFixture(page, { fixtureText: fixture.save, seedOnce: true });
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: false });
  await verifyMovementStartInFrame(page, fixture);
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  const focus = await workScreenPoint(page, fixture.start);
  const canvas = () => page.locator('canvas#game-canvas')
    .evaluate((element: HTMLCanvasElement) => element.toDataURL());
  const map = reopen ? await canvas() : undefined;
  await captureTerrain(page, directory, name, focus);
  if (!reopen) return;

  await page.getByRole('button', { name: 'Game', exact: true }).click();
  await page.getByRole('button', { name: 'Save Game', exact: true }).click();
  await page.getByRole('textbox', { name: 'Save name' }).fill('Regional review');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('#save-panel')).toHaveCount(0);
  await page.getByRole('button', { name: 'Return to Game' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await verifyMovementStartInFrame(page, fixture);
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  await expect.poll(async () => (await canvas()) === map, {
    message: 'the reopened map must match the initial normal-zoom canvas',
  }).toBe(true);
  await captureTerrain(page, directory, `${name}-reopened`, focus);
}

export async function workScreenPoint(page: Page, coord: HexCoord): Promise<{ x: number; y: number }> {
  return page.locator('#sprite-overlay').evaluate((overlay, world) => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(overlay).transform);
    const origin = overlay.getBoundingClientRect();
    const point = transform.transformPoint(world);
    return { x: point.x + origin.x - transform.e, y: point.y + origin.y - transform.f };
  }, hexToPixel(coord, new Camera().hexSize));
}

async function inspectWork(
  page: Page, coord: HexCoord, improvement: RegExp | null, hasRoad: boolean, fog: boolean, path?: string,
  resource?: { terrain: string; name: string | null },
): Promise<void> {
  const point = await workScreenPoint(page, coord);
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, point)).toBe('game-canvas');
  const panel = page.getByRole('region', { name: 'Territory inspection' });
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
    const input = await page.context().newCDPSession(page);
    try {
      // Hold the contact until the game's long-press timer opens the inspector.
      await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      try {
        await expect(panel).toBeVisible();
      } finally {
        await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      }
    } finally {
      await input.detach();
    }
  } else {
    await page.mouse.click(point.x, point.y, { button: 'right' });
  }
  await expect(panel.getByRole('heading')).toHaveText(`${fog ? 'Last seen territory' : 'Territory'} · ${hexKey(coord)}`);
  const row = panel.locator('[data-territory-inspection-line="improvement"]');
  if (improvement) await expect(row).toContainText(improvement);
  else await expect(row).toHaveCount(0);
  const road = panel.locator('[data-territory-inspection-line="road"]');
  if (hasRoad) await expect(road).toContainText('Built');
  else await expect(road).toHaveCount(0);
  if (fog) await expect(panel).toContainText('Last seen information only');
  if (resource) {
    await expect(panel.locator('[data-territory-inspection-line="terrain"]')).toHaveText(`Terrain: ${resource.terrain}`);
    const line = panel.locator('[data-territory-inspection-line="resource"]');
    if (resource.name) await expect(line).toContainText(resource.name);
    else await expect(line).toHaveCount(0);
  }
  if (path) await page.screenshot({ path, scale: 'css' });
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toHaveCount(0);
}

export async function reviewWorkedPlaytest(
  page: Page, appUrl: string, fixture: MovementFixture, capture?: { directory: string; name: string },
) {
  await installIdleCampaignFixture(page, { fixtureText: fixture.save });
  await installPaintSamples(page);
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: false });
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  const requiredChoices = page.locator("#required-choice-panel");
  await requiredChoices.getByRole("button", { name: "Back to map" }).click();
  await expect(requiredChoices).toBeHidden();
  await verifyMovementStartInFrame(page, fixture);
  const screenshot = (stage: string) => capture
    ? page.screenshot({ path: join(capture.directory, `${capture.name}-${stage}.png`), scale: 'css' })
    : undefined;
  await screenshot('range');
  await inspectWork(page, WORKS.mill, /watermill/i, true, false,
    capture && join(capture.directory, `${capture.name}-during.png`));
  await inspectWork(page, WORKS.mill, /watermill/i, true, false);
  await inspectWork(page, WORKS.farm, /farm/i, false, false);
  await screenshot('arrival');
  await page.waitForTimeout(500); // Let inspection close paints settle before measuring idle.
  const before = await readPaintCounts(page);
  await page.waitForTimeout(500);
  const after = await readPaintCounts(page);
  return {
    start: fixture.start, idlePaints: after.count - before.count,
    idleRaf: after.raf - before.raf, idleAmbient: after.ambient - before.ambient,
  };
}

export async function captureWorks(
  page: Page, appUrl: string, directory: string, name: string, scene: WorksScene,
): Promise<void> {
  const fixture = await buildWorksReview(scene);
  await installIdleCampaignFixture(page, { fixtureText: fixture.save, seedOnce: true });
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: false });
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  await verifyMovementStartInFrame(page, fixture);

  const fog = scene === 'fogged' || scene === 'hidden-change';
  const wild = scene === 'wild';
  const mill = wild ? null : scene === 'revisited' ? /lumber camp/i : /watermill/i;
  const millRoad = !wild && scene !== 'revisited';
  await inspectWork(page, WORKS.mill, mill, millRoad, fog, join(directory, `${name}-inspection.png`));
  await inspectWork(page, WORKS.mill, mill, millRoad, fog);
  if (scene === 'completed') {
    await inspectWork(page, WORKS.farm, /farm/i, false, false);
    await inspectWork(page, WORKS.ridge, null, true, false);
  }
  const focus = await workScreenPoint(page, { q: WORKS.mill.q + 0.80, r: WORKS.mill.r + 0.40 });
  await captureTerrain(page, directory, name, focus);

  if (scene === 'fogged') {
    await page.getByRole('button', { name: 'Game', exact: true }).click();
    await page.getByRole('button', { name: 'Save Game', exact: true }).click();
    await page.getByRole('textbox', { name: 'Save name' }).fill('Worked valley');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('#save-panel')).toHaveCount(0);
    await page.getByRole('button', { name: 'Return to Game' }).click();
    await page.reload();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('#game-canvas')).toBeVisible();
    await verifyMovementStartInFrame(page, fixture);
    await inspectWork(page, WORKS.mill, /watermill/i, true, true, join(directory, `${name}-reopened.png`));
  }
}

async function traceTerrainMotion(page: Page, input: CDPSession, path: string): Promise<void> {
  const browser = page.context().browser()!;
  const trace = await browser.newBrowserCDPSession();
  try {
    await trace.send('Tracing.start', {
      transferMode: 'ReturnAsStream',
      traceConfig: {
        includedCategories: [
          'devtools.timeline', 'blink.user_timing', 'cc', 'viz', 'gpu',
          'disabled-by-default-devtools.timeline.frame',
        ],
      },
    });
    try {
      await page.evaluate(() => performance.mark('terrain-gesture-start'));
      await driveMap(page, input);
      await page.evaluate(() => performance.mark('terrain-gesture-end'));
    } finally {
      const complete = new Promise<{ stream?: string }>(resolve => trace.once('Tracing.tracingComplete', resolve));
      await trace.send('Tracing.end');
      const { stream } = await complete;
      if (!stream) throw new Error('Chromium did not return a terrain trace');
      try {
        const chunks: Buffer[] = [];
        for (;;) {
          const chunk = await trace.send('IO.read', { handle: stream });
          chunks.push(Buffer.from(chunk.data, chunk.base64Encoded ? 'base64' : 'utf8'));
          if (chunk.eof) break;
        }
        writeFileSync(path, Buffer.concat(chunks));
      } finally {
        await trace.send('IO.close', { handle: stream });
      }
    }
  } finally {
    await trace.detach();
  }
}

async function installShelfFillProbe(page: Page, mode: 'skip' | 'draw'): Promise<void> {
  await page.addInitScript(mode => {
    // Match only the shelf palette from coastal-shelf.ts. Preserve the candidate's
    // edge cache, geometry construction, transforms and every other canvas call.
    const palette = new Set([
      'rgba(145, 193, 165, 0.43)', 'rgba(191, 168, 117, 0.68)',
      'rgba(117, 164, 133, 0.44)', 'rgba(114, 130, 77, 0.66)',
    ]);
    const counts = { matched: 0, drawn: 0 };
    Reflect.set(window, '__terrainShelfFills', counts);
    const fill = CanvasRenderingContext2D.prototype.fill;
    CanvasRenderingContext2D.prototype.fill = function (...args: unknown[]) {
      if (this.canvas.id === 'game-canvas' && args[0] instanceof Path2D && palette.has(String(this.fillStyle))) {
        counts.matched++;
        if (mode === 'skip') return;
        counts.drawn++;
      }
      Reflect.apply(fill, this, args);
    };
  }, mode);
}

async function installRiverFillProbe(page: Page, mode: 'skip' | 'draw'): Promise<void> {
  await page.addInitScript(mode => {
    const bankColors = new Set(['rgba(130, 173, 151, 0.55)', 'rgba(67, 92, 56, 0.72)',
      'rgba(68, 125, 132, 0.64)', 'rgba(88, 142, 149, 0.81)']);
    const counts = { matched: 0, drawn: 0 };
    Reflect.set(window, '__terrainRiverFills', counts);
    const fill = CanvasRenderingContext2D.prototype.fill;
    CanvasRenderingContext2D.prototype.fill = function (...args: unknown[]): void {
      if (this.canvas.id === 'game-canvas' && typeof this.fillStyle === 'string' && bankColors.has(this.fillStyle)) {
        counts.matched++;
        if (mode === 'skip') return;
        counts.drawn++;
      }
      Reflect.apply(fill, this, args);
    };
  }, mode);
}

export async function measureTerrainMotion(
  page: Page, appUrl: string, fixture: TerrainFixture, options: {
    tracePath?: string;
    shelfFill?: 'skip' | 'draw';
    riverFill?: 'skip' | 'draw';
  } = {},
) {
  const movement = await terrainMovementFixture(fixture);
  await installIdleCampaignFixture(page, {
    fixtureText: fixture === 'wrapped' ? largeWrappedCampaign() : movement?.save,
  });
  const { tracePath, shelfFill, riverFill } = options;
  await installPaintSamples(page, Boolean(tracePath));
  if (shelfFill) await installShelfFillProbe(page, shelfFill);
  if (riverFill) await installRiverFillProbe(page, riverFill);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  try {
    await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: fixture === 'regional' });
    const playableMs = await page.evaluate(() => performance.now());
    if (movement) await verifyMovementStartInFrame(page, movement);
    await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
    const idleBefore = await cdp.send('Performance.getMetrics');
    const redrawBefore = await readPaintCounts(page);
    await page.waitForTimeout(1_000);
    const idleAfter = await cdp.send('Performance.getMetrics');
    const redrawAfter = await readPaintCounts(page);
    await page.evaluate(() => {
      Reflect.get(window, '__terrainMotionSamples').length = 0;
      for (const key of ['__terrainShelfFills', '__terrainRiverFills']) {
        const fills = Reflect.get(window, key);
        if (fills) fills.matched = fills.drawn = 0;
      }
    });
    if (tracePath) await traceTerrainMotion(page, cdp, tracePath);
    else await driveMap(page, cdp);
    const { samples, shelfFills, riverFills } = await page.evaluate(() => ({
      samples: Reflect.get(window, '__terrainMotionSamples') as PaintSample[],
      shelfFills: Reflect.get(window, '__terrainShelfFills') as { matched: number; drawn: number } | undefined,
      riverFills: Reflect.get(window, '__terrainRiverFills') as { matched: number; drawn: number } | undefined,
    }));
    if (shelfFill) {
      expect(shelfFills?.matched, 'candidate shelf fills encountered during the measured gesture').toBeGreaterThan(0);
      expect(shelfFills?.drawn).toBe(shelfFill === 'skip' ? 0 : shelfFills?.matched);
    }
    if (riverFill) {
      expect(riverFills?.matched, 'endpoint fills encountered during the measured gesture').toBeGreaterThan(0);
      expect(riverFills?.drawn).toBe(riverFill === 'skip' ? 0 : riverFills?.matched);
    }
    expect(samples.length, 'map paints after gesture input').toBeGreaterThan(15);
    const slowFrames = samples.slice(1).filter((sample, i) => sample.timestamp - samples[i]!.timestamp > 33.4).length;
    const inputDelays = samples.flatMap(sample => sample.inputToPaint === undefined ? [] : [sample.inputToPaint]);
    expect(inputDelays.length, 'gesture events followed by a map paint').toBeGreaterThan(15);
    const metric = (sample: typeof idleAfter, name: string) => sample.metrics.find(value => value.name === name)!.value;
    const rendererRssMiB = rendererRssMb(process.pid);
    // Report retained JavaScript heap separately. The timed input probe and RSS
    // sample above must not include the forced collection.
    await cdp.send('HeapProfiler.collectGarbage');
    const retainedHeap = await cdp.send('Performance.getMetrics');
    return {
      fixture, shoreStart: movement?.shore && { galley: movement.start, shore: movement.shore },
      geographicStart: movement?.longRiver && { scout: movement.start, river: movement.longRiver },
      playableMs, paintCount: samples.length, slowFrames, shelfFills, riverFills,
      p95PaintMs: p95(samples.map(sample => sample.duration)),
      p95InputToPaintMs: p95(inputDelays),
      idlePaints: redrawAfter.count - redrawBefore.count,
      idleRafCallbacks: redrawAfter.raf - redrawBefore.raf,
      idleTaskMs: (metric(idleAfter, 'TaskDuration') - metric(idleBefore, 'TaskDuration')) * 1000,
      settledJsHeapMiB: metric(idleAfter, 'JSHeapUsedSize') / (1024 * 1024),
      retainedJsHeapMiB: metric(retainedHeap, 'JSHeapUsedSize') / (1024 * 1024),
      rendererRssMiB,
    };
  } finally {
    await cdp.detach();
  }
}

function p95(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
}

async function readPaintCounts(page: Page): Promise<{ count: number; ambient: number; raf: number }> {
  return page.evaluate(() => ({ ...window.__issue1439RendererRedraws!, raf: Reflect.get(window, '__terrainMotionRafCount') }));
}

async function installPaintSamples(page: Page, tracePaints = false): Promise<void> {
  await page.addInitScript(tracePaints => {
    const samples: PaintSample[] = [];
    let inputAt: number | undefined;
    let rafCount = 0;
    addEventListener('touchmove', event => { inputAt ??= event.timeStamp; }, { capture: true, passive: true });
    Reflect.set(window, '__terrainMotionRafCount', rafCount);
    const nativeRaf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => nativeRaf(timestamp => {
      Reflect.set(window, '__terrainMotionRafCount', ++rafCount);
      const before = window.__issue1439RendererRedraws?.count;
      const start = performance.now();
      callback(timestamp);
      if (window.__issue1439RendererRedraws?.count !== before) {
        const end = performance.now();
        if (tracePaints) performance.measure('terrain-map-paint', { start, end });
        samples.push({ timestamp, duration: end - start, inputToPaint: inputAt === undefined ? undefined : end - inputAt });
        inputAt = undefined;
      }
    });
    Reflect.set(window, '__terrainMotionSamples', samples);
  }, tracePaints);
}

export type MovementReview = 'meadow' | 'crossing' | 'new-world-shore' | 'fish-school' | 'woodland';
type ReviewSteps = 1 | 2 | 3;

function movementCursorKey(from: HexCoord, to: HexCoord, wrapWidth: number): string {
  const rawQ = to.q - from.q;
  const q = wrapWidth ? rawQ - Math.round(rawQ / wrapWidth) * wrapWidth : rawQ;
  const r = to.r - from.r;
  if (r < 0) return q === 0 ? 'Shift+ArrowUp' : 'ArrowUp';
  if (r > 0) return q === 0 ? 'Shift+ArrowDown' : 'ArrowDown';
  return q < 0 ? 'ArrowLeft' : 'ArrowRight';
}

async function selectTerrainMovement(page: Page, fixture: MovementFixture, steps: ReviewSteps, scene: MovementReview) {
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  // Production previews have no E2E map-coordinate hook. Use the game's keyboard
  // map controls in both desktop and phone-sized captures.
  const cursor = page.locator('#keyboard-cursor-status');
  await page.keyboard.press('ArrowRight');
  const unitName = scene === 'new-world-shore' || scene === 'fish-school' ? 'Galley' : 'Scout';
  await expect(cursor).toContainText(`your ${unitName}`);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  let previous = fixture.start;
  for (const next of fixture.targets.slice(0, steps)) {
    await page.keyboard.press(movementCursorKey(previous, next, fixture.wrapWidth));
    previous = next;
  }
  await expect(cursor).not.toContainText(unitName);
}

export async function stageRiverMoveBesideWonder(page: Page) {
  const fixture = await buildMovementFixture('crossing', true, true);
  await installIdleCampaignFixture(page, { fixtureText: fixture.save });
  await continueCrowdedCampaign(page, undefined, { hasRequiredChoice: false });
  await verifyMovementStartInFrame(page, fixture);
  await selectTerrainMovement(page, fixture, 1, 'crossing');
}

// The keyboard cursor covers the shared bank edge. Visual-only desktop
// captures can inspect the unobstructed map through the normal mouse input.
async function clickTerrainCapturePoint(page: Page, coord: HexCoord): Promise<void> {
  const point = await workScreenPoint(page, coord);
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, point);
  expect(hit, `map canvas should own the capture input at ${hexKey(coord)}`).toBe('game-canvas');
  await page.mouse.click(point.x, point.y);
}

async function reopenWoodlandSave(page: Page, fixture: MovementFixture, destination: HexCoord): Promise<void> {
  const name = 'Woodland after discovery';
  await page.getByRole('button', { name: 'Game', exact: true }).click();
  await page.getByRole('button', { name: 'Save Game', exact: true }).click();
  await page.getByRole('textbox', { name: 'Save name' }).fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('#save-panel')).toHaveCount(0);
  await page.getByRole('button', { name: 'Return to Game' }).click();
  await page.reload();
  const campaign = page.locator('[data-save-epic-card]').filter({ hasText: 'Terrain diagnostic: woodland discovery' });
  await campaign.getByRole('button', { name: 'Open', exact: true }).click();
  const slot = page.locator('[data-save-slot-card]').filter({ has: page.getByText(name, { exact: true }) });
  await slot.getByRole('button', { name: 'Load', exact: true }).click();
  await expect(page.locator('#game-canvas')).toBeVisible();
  await expectMovementArrival(page, fixture, destination);
  await inspectWork(page, fixture.landmarks![0]!, null, false, false);
}

export async function reviewTerrainMovement(
  page: Page, appUrl: string, steps: ReviewSteps,
  capture?: {
    directory: string; name: string; close: boolean; wonder: boolean; pointer?: boolean;
    reviewRange?: (page: Page) => Promise<void>;
    movementReferences?: readonly HexCoord[];
    closeSteps?: number;
  },
  scene: MovementReview = 'meadow',
  fishReview?: { fog?: boolean; inspect?: boolean; expected: boolean },
  deerReview?: { remembered?: boolean; expected: boolean; inspect?: boolean; reopen?: boolean },
  playtest?: { fixture: MovementFixture; inspectCoast?: boolean },
) {
  const fixture = playtest?.fixture ?? (scene === 'woodland' ? await buildWoodlandReview(deerReview?.remembered, (page.viewportSize()?.width ?? 0) < 480)
    : scene === 'meadow' ? await buildMeadowReview(capture?.wonder)
    : await buildMovementFixture(scene === 'fish-school' ? 'new-world-shore' : scene, true, false,
      scene === 'fish-school' ? fishReview ?? {} : undefined));
  if (scene === 'fish-school') fixture.landmarks = [fixture.shore!, fixture.targets[2]!];
  await installIdleCampaignFixture(page, { fixtureText: fixture.save, seedOnce: deerReview?.reopen });
  await installPaintSamples(page);
  if (fishReview || deerReview) {
    await page.addInitScript((color) => {
      const fill = CanvasRenderingContext2D.prototype.fill;
      Reflect.set(window, '__terrainWildlifePaints', 0);
      CanvasRenderingContext2D.prototype.fill = function (...args: unknown[]) {
        if (this.canvas.id === 'game-canvas' && this.fillStyle === color) {
          Reflect.set(window, '__terrainWildlifePaints', Reflect.get(window, '__terrainWildlifePaints') + 1);
        }
        Reflect.apply(fill, this, args);
      };
    }, deerReview ? '#8a5537' : '#174c59');
  }
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: false });
  await verifyMovementStartInFrame(page, fixture);
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  if (capture?.close) {
    const focus = await workScreenPoint(page, fixture.start);
    await page.mouse.move(focus.x, focus.y);
    // The canvas is narrower than the desktop viewport when the side panel
    // is open. Leave room for the entire four-hex approach and the deer.
    const zoomSteps = capture.closeSteps ?? (scene === 'woodland' ? 6 : 12);
    for (let i = 0; i < zoomSteps; i++) await page.mouse.wheel(0, -100);
    await verifyMovementStartInFrame(page, fixture);
  }
  const target = fixture.targets[steps - 1]!;
  if (capture?.pointer) {
    await clickTerrainCapturePoint(page, fixture.start);
    await expect(page.getByRole('button', { name: 'Move', exact: true })).toBeVisible();
  } else {
    await selectTerrainMovement(page, fixture, steps, scene);
  }
  await page.waitForTimeout(350); // Let selection and cursor paints settle before sampling the move.
  if (capture) {
    await capture.reviewRange?.(page);
    await page.screenshot({ path: join(capture.directory, `${capture.name}-range.png`), scale: 'css' });
    await page.evaluate(({ afterMs, reduced, references }) => {
      // A single readback in visual runs only. Capture the actual canvas after a
      // movement paint at the requested point in the existing frame chain.
      const schedule = window.requestAnimationFrame.bind(window);
      let firstPaint: number | undefined;
      let saved = false;
      window.requestAnimationFrame = callback => schedule(timestamp => {
        const paints = window.__issue1439RendererRedraws?.count;
        callback(timestamp);
        if (saved || window.__issue1439RendererRedraws?.count === paints) return;
        firstPaint ??= timestamp;
        if (!reduced && timestamp - firstPaint < afterMs) return;
        saved = true;
        window.requestAnimationFrame = schedule;
        const canvas = document.querySelector<HTMLCanvasElement>('#game-canvas');
        Reflect.set(window, '__terrainMovementFrame', canvas?.toDataURL());
        if (canvas && references.length) {
          const overlay = document.querySelector('#sprite-overlay')!;
          const origin = overlay.getBoundingClientRect();
          const bounds = canvas.getBoundingClientRect();
          const transform = new DOMMatrixReadOnly(getComputedStyle(overlay).transform);
          const points = references.map(world => {
            const point = transform.transformPoint(world);
            return {
              x: (point.x + origin.x - transform.e - bounds.x) / bounds.width,
              y: (point.y + origin.y - transform.f - bounds.y) / bounds.height,
            };
          });
          Reflect.set(window, '__terrainMovementReferences', points);
        }
      });
    }, { afterMs: scene === 'woodland' && steps === 3 ? 300 : scene === 'fish-school' && steps === 3 ? 210 : 105,
      reduced: await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
      references: (capture.movementReferences ?? []).map(coord => hexToPixel(coord, new Camera().hexSize)) });
  }
  const before = await readPaintCounts(page);
  await page.evaluate(() => { Reflect.get(window, '__terrainMotionSamples').length = 0; });
  const inputStarted = performance.now();
  if (capture?.pointer) await clickTerrainCapturePoint(page, target);
  else await page.keyboard.press('Enter');
  await expectMovementArrival(page, fixture, target);
  const inputToArrivalMs = performance.now() - inputStarted;
  if (capture) {
    const frame = await page.evaluate(() => Reflect.get(window, '__terrainMovementFrame') as string | undefined);
    if (!frame) throw new Error('No movement paint was captured');
    writeFileSync(join(capture.directory, `${capture.name}-during.png`),
      Buffer.from(frame.slice('data:image/png;base64,'.length), 'base64'));
    if (capture.movementReferences?.length) {
      const points = await page.evaluate(() => Reflect.get(window, '__terrainMovementReferences'));
      writeFileSync(join(capture.directory, `${capture.name}-references.json`), JSON.stringify(points));
    }
    await page.screenshot({ path: join(capture.directory, `${capture.name}-arrival.png`), scale: 'css' });
  }
  await page.waitForTimeout(900); // Cover the move's terminal paint and selection-controller follow-up.
  const after = await readPaintCounts(page);
  const timings = await page.evaluate(() => Reflect.get(window, '__terrainMotionSamples') as PaintSample[]);
  await page.waitForTimeout(500);
  const idle = await readPaintCounts(page);
  const idlePaints = idle.count - after.count;
  if (playtest?.inspectCoast) {
    await inspectWork(page, fixture.start, null, false, false, undefined, { terrain: 'Coast', name: null });
    await inspectWork(page, fixture.start, null, false, false, undefined, { terrain: 'Coast', name: null });
    await inspectWork(page, { q: 51, r: 47 }, null, false, false, undefined, { terrain: 'Mountain', name: 'Stone' });
  }
  if (deerReview) {
    const deerPaints = () => page.evaluate(() => Reflect.get(window, '__terrainWildlifePaints') as number);
    const count = await deerPaints();
    expect(count > 0).toBe(deerReview.expected);
    const clearing = fixture.landmarks![0]!;
    if (deerReview.inspect) {
      await inspectWork(page, clearing, null, false, false);
      await inspectWork(page, clearing, null, false, false);
    }
    const input = await page.context().newCDPSession(page);
    try {
      await driveMap(page, input);
      await driveMap(page, input);
    } finally {
      await input.detach();
    }
    expect(await deerPaints()).toBe(count);
    if (deerReview.reopen) {
      await reopenWoodlandSave(page, fixture, target);
      expect(await deerPaints()).toBe(0);
    }
  }
  if (fishReview) {
    const fishPaints = () => page.evaluate(() => Reflect.get(window, '__terrainWildlifePaints') as number);
    const count = await fishPaints();
    if (fishReview.expected) expect(count).toBeGreaterThan(0);
    else expect(count).toBe(0);
    if (fishReview.inspect) {
      for (let tap = 0; tap < 2; tap++) {
        await clickVisibleHex(page, fixture.start, 'tap');
        await expect(page.getByRole('region', { name: 'Territory inspection' })).toHaveCount(0);
        await expectMovementArrival(page, fixture, target);
      }
      for (const [coord, terrain, resource] of [
        [fixture.start, 'Coast', null],
        [{ q: 51, r: 47 }, 'Mountain', 'Stone'],
      ] as const) {
        const point = await workScreenPoint(page, coord);
        expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id, point)).toBe('game-canvas');
        const input = await page.context().newCDPSession(page);
        const panel = page.getByRole('region', { name: 'Territory inspection' });
        try {
          await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
          await expect(panel.locator('[data-territory-inspection-line="terrain"]')).toHaveText(`Terrain: ${terrain}`);
        } finally {
          await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await input.detach();
        }
        const row = panel.locator('[data-territory-inspection-line="resource"]');
        if (resource) await expect(row).toContainText(resource);
        else await expect(row).toHaveCount(0);
        if (capture) await page.screenshot({ path: join(capture.directory, `${terrain.toLowerCase()}-inspection.png`), scale: 'css' });
        await panel.getByRole('button', { name: 'Close', exact: true }).click();
      }
      const input = await page.context().newCDPSession(page);
      try {
        await driveMap(page, input);
        await driveMap(page, input);
      } finally {
        await input.detach();
      }
      expect(await fishPaints()).toBe(count);
    }
  }
  return {
    steps, start: fixture.start, target, inputToArrivalMs, paints: after.count - before.count, raf: after.raf - before.raf,
    idlePaints, idleRaf: idle.raf - after.raf, idleAmbient: idle.ambient - after.ambient,
    p95PaintMs: p95(timings.map(sample => sample.duration)),
    p95FrameGapMs: timings.length > 1
      ? p95(timings.slice(1).map((sample, i) => sample.timestamp - timings[i]!.timestamp))
      : null,
    paintOffsetsMs: timings.map(sample => sample.timestamp - (timings[0]?.timestamp ?? 0)),
  };
}

export async function reviewTerrainFixture(
  page: Page, appUrl: string, fixture: TerrainFixture, capture?: { directory: string; name: string },
  steps?: 1 | 2, geographic?: GeographicReview,
) {
  const movement = await terrainMovementFixture(fixture, geographic);
  // Forecasts are asserted by the fixture against the exact inputs used by the card.
  if (geographic?.situation === 'battle' || geographic?.situation === 'adjacent-battle') return;

  await installIdleCampaignFixture(page, {
    fixtureText: fixture === 'wrapped' ? largeWrappedCampaign() : movement?.save,
  });
  await installPaintSamples(page);
  await continueCrowdedCampaign(page, appUrl, { hasRequiredChoice: fixture === 'regional' });
  await expect.poll(async () => (await readSpriteLoads(page)).outstanding).toBe(0);
  if (movement) await verifyMovementStartInFrame(page, movement);
  if (geographic && movement?.longRiver) console.log(`[river-review] ${geographic.script} ${geographic.size}: ${hexKey(movement.longRiver.from)} to ${hexKey(movement.longRiver.to)}`);
  if (capture && !steps) await captureTerrain(page, capture.directory, capture.name);
  if (!movement || !steps) return;

  const sprite = page.locator(`#unit-sprites > [data-entity-id="${movement.id}"]`).first();
  await expect(sprite).toBeVisible();
  await clickVisibleHex(page, movement.start);
  await page.waitForTimeout(350); // exclude selection paints before the move
  if (capture) await page.screenshot({ path: join(capture.directory, `${capture.name}-range.png`), scale: 'css' });
  const before = await readPaintCounts(page);
  const target = movement.targets[steps - 1]!;
  await clickVisibleHex(page, target);
  await expectMovementArrival(page, movement, target);
  await page.waitForTimeout(900); // cover the whole movement window, including the terminal paint
  const after = await readPaintCounts(page);
  if (capture) await page.screenshot({ path: join(capture.directory, `${capture.name}-arrived.png`), scale: 'css' });
  return { fixture, start: movement.start, target, steps, paints: after.count - before.count, ambient: after.ambient - before.ambient };
}

async function expectMovementArrival(page: Page, movement: MovementFixture, target: HexCoord): Promise<void> {
  const sprite = page.locator(`#unit-sprites > [data-entity-id="${movement.id}"]`).first();
  const { hexSize } = new Camera();
  const expected = hexToPixel(target, hexSize);
  const wrapSpan = hexToPixel({ q: movement.wrapWidth, r: 0 }, hexSize).x;
  await expect.poll(async () => {
    const position = await sprite.evaluate(el => ({
      x: Number.parseFloat((el as HTMLElement).style.left),
      y: Number.parseFloat((el as HTMLElement).style.top),
    }));
    const dx = position.x - expected.x;
    // The first matching DOM sprite can be a horizontally wrapped copy of the unit.
    const wrappedDx = wrapSpan > 0 ? dx - Math.round(dx / wrapSpan) * wrapSpan : dx;
    return Math.hypot(wrappedDx, position.y - expected.y);
  }, { message: `Expected the movement unit to arrive at ${hexKey(target)}` }).toBeLessThan(2);
}

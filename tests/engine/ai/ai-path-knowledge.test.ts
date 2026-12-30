import type { KnownMap } from '@/domain/visibility/actor-perception.types';
import { fullyKnown } from '../../helpers/known-map';
import type { Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { buildKnownPathMap, findLandFrontier, findSeaFrontier, lastStepInSight, visibleForeignUnitKeys } from '@/engine/ai/ai-path-knowledge';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameMap, GameState, HexCoord } from '@/core/types';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { hexKey } from '@/kernel/hex-utils';
import { isTrustedObservedLastSeenTile } from '@/domain/visibility/last-seen.queries';
import { RESOURCE_DEFINITIONS } from '@/domain/resources/resource-definitions.catalog';

const AI = 'ai-1';

/** Reference `buildKnownPathMap` matching M3.2 `PlayerView` rules (revealed resources, trusted fog, authorized passages). */
function referenceKnownPathMap(state: Readonly<GameState>, civId: string): Draft<GameMap> {
  const actor = state.civilizations[civId];
  const knownMap: Draft<GameMap> = { ...owned(state, 'map'), tiles: {}, rivers: [] };
  if (!actor) return knownMap;
  const completedTechs = new Set(actor.techState.completed);
  const revealedResource = (resource: string | null) => {
    if (!resource) return null;
    const def = RESOURCE_DEFINITIONS.find(definition => definition.id === resource);
    return def && completedTechs.has(def.tech) ? def.id : null;
  };
  knownMap.rivers = state.map.rivers.filter(edge =>
    getVisibility(actor.visibility, edge.from) === 'visible'
    || getVisibility(actor.visibility, edge.to) === 'visible');
  const keys = Object.keys(actor.visibility.tiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of keys) {
    const tile = state.map.tiles[key];
    if (!tile) continue;
    const visibility = actor.visibility.tiles[key];
    if (visibility === 'visible') {
      const passage = tile.freightPassage;
      const visiblePassage = passage
        && (passage.ownerId === civId
          || (Array.isArray(passage.allowedOperatorIds) && passage.allowedOperatorIds.includes(civId)))
        && Array.isArray(passage.approaches)
        && passage.approaches.length === 2
        ? {
            id: passage.id,
            ownerId: passage.ownerId,
            open: passage.open,
            allowedOperatorIds: [...passage.allowedOperatorIds],
            approaches: [
              { q: passage.approaches[0].q, r: passage.approaches[0].r },
              { q: passage.approaches[1].q, r: passage.approaches[1].r },
            ] as [HexCoord, HexCoord],
          }
        : undefined;
      knownMap.tiles[key] = {
        coord: { q: tile.coord.q, r: tile.coord.r },
        terrain: tile.terrain,
        elevation: tile.elevation,
        resource: revealedResource(tile.resource),
        improvement: tile.improvement,
        improvementTurnsLeft: tile.improvementTurnsLeft,
        owner: tile.owner,
        hasRiver: tile.hasRiver,
        wonder: tile.wonder,
        hasRoad: Boolean(tile.hasRoad),
        ...(tile.roadTurnsLeft && tile.roadTurnsLeft > 0 ? { roadTurnsLeft: tile.roadTurnsLeft } : {}),
        ...(tile.regionKey !== undefined ? { regionKey: tile.regionKey } : {}),
        ...(visiblePassage ? { freightPassage: visiblePassage } : {}),
      };
      continue;
    }
    const snapshot = actor.visibility.lastSeen?.[key];
    if (visibility !== 'fog' || !isTrustedObservedLastSeenTile(snapshot)) continue;
    knownMap.tiles[key] = {
      coord: { q: snapshot.coord.q, r: snapshot.coord.r },
      terrain: snapshot.terrain,
      elevation: snapshot.elevation,
      resource: revealedResource(snapshot.resource),
      improvement: snapshot.improvement,
      improvementTurnsLeft: snapshot.improvementTurnsLeft,
      owner: snapshot.owner,
      hasRiver: snapshot.hasRiver,
      wonder: snapshot.wonder,
      hasRoad: Boolean(snapshot.hasRoad),
      ...(tile.regionKey !== undefined ? { regionKey: tile.regionKey } : {}),
    };
  }
  return knownMap;
}

/** Every kind of tile the build distinguishes: visible, fog with a trusted or a legacy snapshot, never seen. */
function mixedKnowledgeState(): GameState {
  const state = structuredClone(createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Known map', seed: 'path-knowledge',
  }));
  const visibility = owned(owned(state.civilizations, AI), 'visibility');
  visibility.lastSeen = {};
  const keys = Object.keys(state.map.tiles);
  keys.forEach((key, index) => {
    const tile = state.map.tiles[key];
    const kind = index % 5;
    if (kind === 0) visibility.tiles[key] = 'visible';
    else if (kind === 1 || kind === 2) {
      visibility.tiles[key] = 'fog';
      visibility.lastSeen![key] = {
        coord: { ...fixtureValue(tile).coord }, terrain: fixtureValue(tile).terrain, elevation: fixtureValue(tile).elevation, resource: fixtureValue(tile).resource,
        improvement: fixtureValue(tile).improvement, improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft, owner: 'someone-earlier',
        hasRiver: fixtureValue(tile).hasRiver, wonder: fixtureValue(tile).wonder, hasRoad: index % 2 === 0,
        observedTurn: 3, source: kind === 1 ? 'observed' : 'legacy-reconstructed',
      };
    } else if (kind === 3) visibility.tiles[key] = 'fog';
    else delete visibility.tiles[key];
  });
  // A visible tile with an authorized freight passage and another with an unauthorized passage.
  const visibleKey = keys[0];
  owned(state, 'map').tiles[fixtureValue(visibleKey)] = {
    ...fixtureValue(state.map.tiles[fixtureValue(visibleKey)]),
    freightPassage: {
      id: 'canal-1',
      ownerId: AI,
      open: true,
      allowedOperatorIds: [AI],
      approaches: [{ q: 1, r: 2 }, { q: 2, r: 2 }],
    },
  };
  return state;
}

describe('buildKnownPathMap (#1934 / #2469)', () => {
  it('builds exactly what the PlayerView-backed reference builds', () => {
    const state = mixedKnowledgeState();
    const built = buildKnownPathMap(state, AI);
    const reference = referenceKnownPathMap(state, AI);

    expect(built).toStrictEqual(reference);
    expect(JSON.stringify(built)).toBe(JSON.stringify(reference));
    expect(Object.keys(built.tiles)).toEqual(Object.keys(reference.tiles));
    // The fixture really reaches every branch.
    const kinds = new Set(Object.keys(state.map.tiles).map(key => fixtureValue(state.civilizations[AI]).visibility.tiles[key] ?? 'unexplored'));
    expect([...kinds].sort()).toEqual(['fog', 'unexplored', 'visible']);
    expect(Object.keys(built.tiles).length).toBeLessThan(Object.keys(state.map.tiles).length);
  });

  it('shares no object with the live map and masks unrevealed resources', () => {
    const state = mixedKnowledgeState();
    const visibleKey = Object.keys(state.map.tiles)[0]!;
    fixtureValue(owned(state, 'map').tiles[visibleKey]).resource = 'uranium';
    const built = buildKnownPathMap(state, AI);
    const copy = built.tiles[visibleKey]!;

    // Era 1 AI has not researched nuclear physics -> uranium must be masked to null.
    expect(copy.resource).toBeNull();
    // Mutating the copied coord and freightPassage does not mutate the live map.
    (copy.coord as { q: number }).q = 999;
    (copy.freightPassage!.approaches[0] as { q: number }).q = 999;

    expect(fixtureValue(state.map.tiles[visibleKey]).coord.q).not.toBe(999);
    expect(fixtureValue(state.map.tiles[visibleKey]).freightPassage!.approaches[0].q).toBe(1);
  });

  it('knows nothing for a civilization that does not exist', () => {
    const state = mixedKnowledgeState();
    expect(buildKnownPathMap(state, 'nobody')).toStrictEqual(referenceKnownPathMap(state, 'nobody'));
  });
});

/** A known map from rows of terrain letters: g grassland, o ocean, . unknown (absent). Row r, column q. */
function knownMap(rows: string[], wraps = false): { map: KnownMap; unexplored: (coord: HexCoord) => boolean } {
    const tiles: Draft<GameMap['tiles']> = {};
    const width = rows[0]!.length;
    rows.forEach((row, r) => [...row].forEach((cell, q) => {
      if (cell === '.') return;
      tiles[hexKey({ q, r })] = {
        coord: { q, r }, terrain: cell === 'o' ? 'ocean' : 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }));
    const map = { width, height: rows.length, wrapsHorizontally: wraps, tiles, rivers: [] } as unknown as GameMap;
    return { map: fullyKnown(map), unexplored: coord => tiles[hexKey(coord)] === undefined };
}

describe('findLandFrontier (#1866)', () => {
  it('returns null when every land tile reachable from the origins has only explored neighbours', () => {
    const { map, unexplored } = knownMap(['oooo', 'oggo', 'oooo']);
    expect(findLandFrontier(map, [{ q: 1, r: 1 }], unexplored)).toBeNull();
  });

  it('returns the nearest known land tile with an unexplored neighbour', () => {
    const { map, unexplored } = knownMap(['gggg.', 'ooooo']);
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored)).toEqual({ q: 3, r: 0 });
  });

  it('ignores a frontier across water', () => {
    const { map, unexplored } = knownMap(['ggoog.', 'ggoogg', 'ggoogg']);
    expect(findLandFrontier(map, [{ q: 0, r: 1 }], unexplored)).toBeNull();
  });

  it('follows horizontal wrap', () => {
    // (0,1)'s western neighbour wraps to the unexplored (4,1); without wrap nothing on column 0 borders it.
    const { map, unexplored } = knownMap(['gooog', 'gooo.', 'goooo'], true);
    expect(findLandFrontier(map, [{ q: 0, r: 2 }], unexplored)).toEqual({ q: 0, r: 1 });
    const flat = knownMap(['gooog', 'gooo.', 'goooo'], false);
    expect(findLandFrontier(flat.map, [{ q: 0, r: 2 }], flat.unexplored)).toBeNull();
  });

  it('ignores a frontier only reachable through a tile the scout may not enter (#1934)', () => {
    // lh-veteran-medium: ai-4's scout stood beside ai-1's city on a land bridge. The unexplored land lay past the city,
    // which a scout may not enter; the frontier search walked through it, so the planner left the scout to auto-explore,
    // which had no move, and it stood there.
    const { map, unexplored } = knownMap(['gggg.', 'ooooo']);
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored, key => key === '2,0')).toBeNull();
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored, key => key === '9,9')).toEqual({ q: 3, r: 0 });
  });

  it('returns an origin that is itself a frontier', () => {
    const { map, unexplored } = knownMap(['g.', 'gg']);
    expect(findLandFrontier(map, [{ q: 0, r: 0 }], unexplored)).toEqual({ q: 0, r: 0 });
  });
});

describe('findSeaFrontier (#1934)', () => {
  it('sails out of a port on land to the nearest known water bordering unexplored tiles', () => {
    const { map, unexplored } = knownMap(['goooo.', 'gooooo']);
    expect(findSeaFrontier(map, [{ q: 0, r: 0 }], unexplored, 'trireme')).toEqual({ q: 4, r: 0 });
  });

  it('ignores unexplored tiles reachable only across land', () => {
    const { map, unexplored } = knownMap(['goog.', 'googg', 'googg']);
    expect(findSeaFrontier(map, [{ q: 0, r: 1 }], unexplored, 'trireme')).toBeNull();
  });

  it('never answers with the port itself, though it borders unexplored land', () => {
    const { map, unexplored } = knownMap(['g.', 'oo']);
    expect(findSeaFrontier(map, [{ q: 0, r: 0 }], unexplored, 'trireme')).toEqual({ q: 0, r: 1 });
  });

  it('keeps a coast-only hull off open ocean', () => {
    const { map, unexplored } = knownMap(['goooo.', 'gooooo']);
    expect(findSeaFrontier(map, [{ q: 0, r: 0 }], unexplored, 'galley')).toBeNull();
  });
});

describe('lastStepInSight (#1934)', () => {
  const route = [{ q: 0, r: 0 }, { q: 1, r: 0 }, { q: 2, r: 0 }, { q: 3, r: 0 }];
  it('stops at the last step before the first one out of sight', () => {
    expect(lastStepInSight(route, coord => coord.q <= 1)).toEqual({ q: 1, r: 0 });
    expect(lastStepInSight(route, coord => coord.q !== 2)).toEqual({ q: 1, r: 0 });
  });
  it('is the route\'s end when all of it is in sight', () => {
    expect(lastStepInSight(route, () => true)).toEqual({ q: 3, r: 0 });
  });
  it('never stops on a tile it may not stop on, such as one another civ\'s unit stands on', () => {
    expect(lastStepInSight(route, () => true, coord => coord.q !== 3)).toEqual({ q: 2, r: 0 });
    expect(lastStepInSight(route, coord => coord.q <= 2, coord => coord.q !== 2)).toEqual({ q: 1, r: 0 });
  });
  it('is null with no route or no step in sight', () => {
    expect(lastStepInSight(null, () => true)).toBeNull();
    expect(lastStepInSight(route, coord => coord.q === 0)).toBeNull();
    expect(lastStepInSight([{ q: 0, r: 0 }], () => true)).toBeNull();
  });
});

describe('visibleForeignUnitKeys (#1934)', () => {
  it('names a seen unit of another civ, but not a concealed one on a tile in sight', () => {
    const state = createNewGame({ civType: 'rome', opponentCount: 1, mapSize: 'small', seed: 'seen-foreign-units', gameTitle: 'seen-foreign-units' });
    const ocean = Object.values(state.map.tiles).find(tile => tile.terrain === 'ocean')!.coord;
    const land = Object.values(state.map.tiles).find(tile => tile.terrain === 'grassland')!.coord;
    const ai = owned(state.civilizations, AI);
    owned(ai, 'visibility').tiles[hexKey(ocean)] = 'visible';
    owned(ai, 'visibility').tiles[hexKey(land)] = 'visible';
    for (const id of ai.units) delete state.units[id];
    ai.units = [];
    const base = { owner: 'player', health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false, movementPointsLeft: 1 };
    state.units.sub = { ...base, id: 'sub', type: 'submarine', position: ocean };
    state.units.walker = { ...base, id: 'walker', type: 'warrior', position: land };
    const keys = visibleForeignUnitKeys(state, AI);
    expect(keys.has(hexKey(land))).toBe(true);
    expect(keys.has(hexKey(ocean))).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  carryKnownPathMaps,
  createOperationalRouting,
  getKnownMoves,
  getKnownOperationalRange,
  getKnownPathMap,
  knownBlockedHexKeys,
  liveBlockingEntityHexKeys,
  withKnownMapSession,
} from '@/engine/ai/ai-operational-routing';
import { buildKnownPathMap } from '@/engine/ai/ai-path-knowledge';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, HexCoord } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { createEmptyPirateState } from '@/core/pirate-state';
import { ownedPirates } from '../../helpers/owned-state';
import { at, piece, scene, type Piece } from './puzzles/puzzle-harness';

const AI = 'ai-1';

function makeState(): GameState {
  return createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Routing', seed: 'operational-routing',
  });
}

// #1934: a lookahead step that only replaced unit records keeps `map` and `civilizations`, the only inputs of a
// known map, so it is handed the step before's maps instead of rebuilding them.
describe('carryKnownPathMaps (#1934)', () => {
  it('hands a unit-only step the known map of the step before, equal to a fresh build', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    const before = getKnownPathMap(state, AI, routing);
    const next: GameState = { ...state, units: { ...state.units } };

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).toBe(before);
    expect(getKnownPathMap(next, AI, routing)).toEqual(buildKnownPathMap(next, AI));
  });

  it.each([
    ['map', (state: GameState): GameState => ({ ...state, map: { ...state.map } })],
    ['civilizations', (state: GameState): GameState => ({ ...state, civilizations: { ...state.civilizations } })],
  ])('rebuilds when the step replaced %s', (_, step) => {
    const state = makeState();
    const routing = createOperationalRouting();
    const before = getKnownPathMap(state, AI, routing);
    const next = step(state);

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).not.toBe(before);
  });

  it('never replaces maps a state already has', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    getKnownPathMap(state, AI, routing);
    const next: GameState = { ...state, units: { ...state.units } };
    const own = getKnownPathMap(next, AI, routing);

    carryKnownPathMaps(routing, state, next);

    expect(getKnownPathMap(next, AI, routing)).toBe(own);
  });
});

// #1934: one ranking call builds one known map per state, whether the shipping question or the routing cache asks
// first, and a map the routing cache held before the call never reaches the call's own source.
describe('withKnownMapSession (#1934)', () => {
  it('shares one fresh map between the source and the routing cache, whichever asks first', () => {
    const sourceFirst = makeState();
    const routingFirst = makeState();
    const routing = createOperationalRouting();

    withKnownMapSession(routing, AI, source => {
      const fromSource = source(sourceFirst);
      expect(getKnownPathMap(sourceFirst, AI, routing)).toBe(fromSource);
      const fromRouting = getKnownPathMap(routingFirst, AI, routing);
      expect(source(routingFirst)).toBe(fromRouting);
      expect(fromSource).toEqual(buildKnownPathMap(sourceFirst, AI));
    });
  });

  it('never hands the source a map the routing cache held before the call', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    const earlier = getKnownPathMap(state, AI, routing);

    withKnownMapSession(routing, AI, source => {
      expect(source(state)).not.toBe(earlier);
      expect(source(state)).toEqual(earlier);
    });
  });

  it('serves only its own owner and closes when the call returns or throws', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    withKnownMapSession(routing, 'someone-else', source => {
      const own = getKnownPathMap(state, AI, routing);
      expect(source(state)).not.toBe(own);
    });
    expect(routing.session).toBeUndefined();

    expect(() => withKnownMapSession(routing, AI, () => {
      throw new Error('ranking failed');
    })).toThrow('ranking failed');
    expect(routing.session).toBeUndefined();
  });
});

describe('carryKnownPathMaps incremental lookahead carry (#2252)', () => {
  it('carries knownBlockedHexKeys and updates getKnownOperationalRange occupancy in O(1) for friendly unit moves', () => {
    const state = makeState();
    const routing = createOperationalRouting();
    const aiUnitIds = state.civilizations[AI]?.units ?? [];
    const mover = state.units[aiUnitIds[0]!];
    const peer = state.units[aiUnitIds[1]!];
    expect(mover).toBeDefined();
    expect(peer).toBeDefined();

    const rangeBefore = getKnownOperationalRange(state, peer!, routing);
    const blockersBefore = knownBlockedHexKeys(state, peer!, routing);
    const step = rangeBefore[0];
    if (step) {
      const movedState: GameState = {
        ...state,
        units: {
          ...state.units,
          [mover!.id]: {
            ...mover!,
            position: { ...step },
            hasMoved: true,
            movementPointsLeft: 0,
          },
        },
      };
      carryKnownPathMaps(routing, state, movedState, { kind: 'move', unitId: mover!.id });

      const freshRouting = createOperationalRouting();
      expect(knownBlockedHexKeys(movedState, peer!, routing)).toBe(blockersBefore);
      expect(knownBlockedHexKeys(movedState, peer!, routing).sorted).toEqual(
        knownBlockedHexKeys(movedState, peer!, freshRouting).sorted,
      );
      expect(getKnownOperationalRange(movedState, peer!, routing)).toEqual(
        getKnownOperationalRange(movedState, peer!, freshRouting),
      );
      expect(liveBlockingEntityHexKeys(movedState, peer!, routing)).toEqual(
        liveBlockingEntityHexKeys(movedState, peer!, freshRouting),
      );
    }
  });
});


describe('getKnownMoves (#2308)', () => {
  const board = (pieces: Piece[]) => scene({
    player: { cities: [at(0, 0)], atWarWith: [AI] }, ai: { cities: [at(9, 9)] },
    pieces: [piece('mine', 'warrior', AI, at(5, 5)), ...pieces],
  });
  const moves = (state: GameState) => {
    const { reachable, actable } = getKnownMoves(state, state.units['mine']!, createOperationalRouting());
    const keys = (tiles: readonly HexCoord[]) => new Set(tiles.map(hexKey));
    return { reachable: keys(reachable), actable: keys(actable) };
  };

  it('lets a unit stop where another of its owner stands, and never where anybody else does', () => {
    const held = moves(board([piece('mate', 'warrior', AI, at(4, 5)), piece('foe', 'warrior', 'player', at(6, 5))]));
    expect(held.reachable.has('4,5')).toBe(true);
    expect(held.actable.has('4,5')).toBe(true);
    expect(held.reachable.has('6,5')).toBe(false);
  });

  it('keeps apart the tiles where the unit arrives with movement left', () => {
    const { reachable, actable } = moves(board([]));
    expect(actable.has('4,5')).toBe(true);
    // Its last point of movement gets it here, and leaves none to act with.
    const spent = [...reachable].filter(key => !actable.has(key));
    expect(spent.length).toBeGreaterThan(0);
    // Beside an enemy it stops.
    const beside = moves(board([piece('foe', 'warrior', 'player', at(3, 5))]));
    expect(beside.reachable.has('4,5')).toBe(true);
    expect(beside.actable.has('4,5')).toBe(false);
  });

  it('answers as if an enemy the unit cannot see were not there', () => {
    const state = board([piece('foe', 'warrior', 'player', at(3, 5))]);
    const civ = state.civilizations[AI]!;
    state.civilizations[AI] = { ...civ, visibility: { ...civ.visibility, tiles: { ...civ.visibility.tiles, '3,5': 'fog' } } };
    expect(moves(state)).toEqual(moves(board([])));
  });

  it('never offers the tile of a city or camp it knows of', () => {
    const state = scene({
      player: { cities: [at(4, 5)], atWarWith: [AI] }, ai: { cities: [at(9, 9)] }, camps: [{ at: at(6, 4) }],
      pieces: [piece('mine', 'warrior', AI, at(5, 5))],
    });
    const { reachable } = moves(state);
    expect(reachable.has('4,5')).toBe(false);
    expect(reachable.has('6,4')).toBe(false);
  });

  // lh-veteran-small round 151: an expedition walked at a stronghold it had lost sight of the same turn (#2310).
  it('remembers a pirate stronghold it lost sight of, and knows nothing of one it never saw', () => {
    const foggy = (seen: boolean) => {
      const state = board([]);
      const civ = state.civilizations[AI]!;
      state.civilizations[AI] = { ...civ, visibility: { ...civ.visibility, tiles: { ...civ.visibility.tiles, '4,5': 'fog' } } };
      state.pirates = createEmptyPirateState();
      if (seen) {
        ownedPirates(state).intelByCiv[AI] = { 'pirate-1': {
          factionId: 'pirate-1', level: 'sighted', discoveredRound: 1, lastUpdatedRound: 1,
          lastKnownHeadquarters: { kind: 'coastal-enclave', position: at(4, 5), observedRound: 1 },
        } };
      }
      return moves(state).reachable.has('4,5');
    };
    expect(foggy(true)).toBe(false);
    expect(foggy(false)).toBe(true);
  });

  // lh-veteran-large round 168: an expedition walked at a city its civilization had lost out of sight (#2310).
  it('knows that a city it remembers as its own and no longer holds has been taken', () => {
    const foggy = (held: boolean) => {
      const state = board([]);
      const civ = state.civilizations[AI]!;
      const tile = state.map.tiles['4,5']!;
      state.civilizations[AI] = {
        ...civ,
        cities: held ? [...civ.cities, 'old-home'] : civ.cities,
        visibility: {
          tiles: { ...civ.visibility.tiles, '4,5': 'fog' },
          lastSeen: { ...civ.visibility.lastSeen, '4,5': {
            coord: tile.coord, terrain: tile.terrain, elevation: tile.elevation, resource: null, improvement: 'none',
            improvementTurnsLeft: 0, owner: AI, hasRiver: false, wonder: null, hasRail: false, observedTurn: 1, source: 'observed',
            city: { id: 'old-home', name: 'Old Home', owner: AI, population: 3, defense: 'open', hpBand: 'healthy' },
          } },
        },
      };
      return moves(state).reachable.has('4,5');
    };
    expect(foggy(true)).toBe(true);
    expect(foggy(false)).toBe(false);
  });
});

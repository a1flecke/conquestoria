import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
/**
 * #1025 — the movement family's canonical validation/execution contract.
 *
 * `resolveUnitMoveIntent` is the single legality+cost check that previews, AI and
 * the executor share; `executeValidatedUnitMove` is the only executor and it
 * accepts only a `ValidatedUnitMove` the resolver produced.
 */
import { describe, it, expect, vi } from 'vitest';
import type { GameMap, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import type { VisibilityState } from '@/domain/visibility/visibility.types';
import { hexKey } from '@/kernel/hex-utils';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { type ExecuteUnitMoveOptions, resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { executeUnitMove, executeValidatedUnitMove } from '@/domain/units/movement.commands';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import * as pathfinding from '@/domain/units/pathfinding.queries';
import { canSpendUnitAction } from '@/domain/units/order-state.queries';
import { at, piece, scene, type Piece, type SceneOptions } from '../engine/ai/puzzles/puzzle-harness';
import { owned } from '../helpers/owned-state';

function grasslandMap(w: number, h: number): Draft<GameMap> {
  const tiles: Draft<GameMap['tiles']> = {};
  for (let q = 0; q < w; q++) {
    for (let r = 0; r < h; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, hasRoad: false, wonder: null,
      };
    }
  }
  return { width: w, height: h, wrapsHorizontally: false, tiles, rivers: [] };
}

function makeState(opts: { movementPointsLeft?: number } = {}): { state: WorkingState; unitId: string } {
  const map = grasslandMap(6, 4);
  const unit: Unit = {
    id: 'unit-w1', type: 'warrior', owner: 'player', position: { q: 0, r: 0 },
    movementPointsLeft: opts.movementPointsLeft ?? 3, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false,
  };
  const visibility = { tiles: Object.fromEntries(Object.keys(map.tiles).map(k => [k, 'visible' as const])) };
  const state = {
    turn: 1, era: 1, gameId: 'movement-resolver', currentPlayer: 'player',
    gameOver: false, winner: null, map,
    units: { [unit.id]: unit },
    cities: {},
    civilizations: {
      player: {
        id: 'player', name: 'Player', color: '#4a90d9', isHuman: true, civType: 'generic',
        cities: [], units: [unit.id],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} },
        gold: 0, visibility, knownCivilizations: [], score: 0,
        diplomacy: createDiplomacyState(['player'], 'player'),
      },
    },
    barbarianCamps: {}, minorCivs: {}, tribalVillages: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
  } as unknown as WorkingState;
  return { state, unitId: unit.id };
}

function clone(state: GameState): GameState {
  return structuredClone(state);
}

const asPlayer = { actor: 'player', civId: 'player' } as const;

describe('#1025 resolveUnitMoveIntent — the canonical movement resolver', () => {
  it('a resolved command executes to the identical result as the one-call executor', () => {
    const a = makeState();
    const b = makeState();

    const viaWrapper = executeUnitMove(a.state, a.unitId, { q: 3, r: 0 }, asPlayer);

    const resolution = resolveUnitMoveIntent(b.state, b.unitId, { q: 3, r: 0 }, asPlayer);
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    const viaCommand = executeValidatedUnitMove(b.state, resolution.command);

    expect(viaCommand).toEqual(viaWrapper);
    expect(a.state.units[a.unitId]!.position).toEqual(b.state.units[b.unitId]!.position);
  });

  it('the resolved command carries the validated path and cost', () => {
    const { state, unitId } = makeState();
    const resolution = resolveUnitMoveIntent(state, unitId, { q: 3, r: 0 }, asPlayer);
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.command.unitId).toBe(unitId);
    expect(resolution.command.path[0]).toEqual({ q: 0, r: 0 });
    expect(resolution.command.path.at(-1)).toEqual({ q: 3, r: 0 });
    expect(resolution.command.cost).toBe(3);
  });

  it('an illegal move resolves to a typed rejection with player-facing copy — and yields no command', () => {
    const { state, unitId } = makeState({ movementPointsLeft: 1 });
    const resolution = resolveUnitMoveIntent(state, unitId, { q: 3, r: 0 }, asPlayer);
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reason).toBe('insufficient-movement');
    expect(resolution.message).toMatch(/movement/i);
    expect(resolution).not.toHaveProperty('command');
  });

  it('a rejected move mutates nothing when pushed through the one-call executor', () => {
    const { state, unitId } = makeState({ movementPointsLeft: 1 });
    const before = clone(state);
    const result = executeUnitMove(state, unitId, { q: 3, r: 0 }, asPlayer);
    expect(result.ok).toBe(false);
    expect(state).toEqual(before);
  });

  it('is deterministic — identical inputs give an identical command', () => {
    const a = makeState();
    const b = makeState();
    const ra = resolveUnitMoveIntent(a.state, a.unitId, { q: 3, r: 0 }, asPlayer);
    const rb = resolveUnitMoveIntent(b.state, b.unitId, { q: 3, r: 0 }, asPlayer);
    expect(ra).toEqual(rb);
  });

  it('legality is owner-scoped, not viewer-scoped — a different currentPlayer does not change the resolution', () => {
    const a = makeState();
    const b = makeState();
    b.state.currentPlayer = 'someone-else';
    const ra = resolveUnitMoveIntent(a.state, a.unitId, { q: 3, r: 0 }, asPlayer);
    const rb = resolveUnitMoveIntent(b.state, b.unitId, { q: 3, r: 0 }, asPlayer);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    if (!ra.ok || !rb.ok) return;
    expect(rb.command.path).toEqual(ra.command.path);
    expect(rb.command.cost).toEqual(ra.command.cost);
  });
});

describe('#1025 MR4 — impassable-terrain copy', () => {
  it('a naval unit onto land gets the naval-specific message, not the generic one', () => {
    const map = grasslandMap(4, 3);
    map.tiles[hexKey({ q: 0, r: 0 })]!.terrain = 'coast';
    const c = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const galley = createUnit('galley', 'player', { q: 0, r: 0 }, c);
    const visibility = { tiles: Object.fromEntries(Object.keys(map.tiles).map(k => [k, 'visible' as const])) };
    const state = {
      turn: 1, era: 1, gameId: 'naval-copy', currentPlayer: 'player', gameOver: false, winner: null, map,
      units: { [galley.id]: galley }, cities: {}, barbarianCamps: {}, tribalVillages: {},
      civilizations: {
        player: {
          id: 'player', name: 'Player', color: '#4a90d9', isHuman: true, civType: 'generic',
          cities: [], units: [galley.id],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} },
          gold: 0, visibility, knownCivilizations: [], score: 0,
          diplomacy: createDiplomacyState(['player'], 'player'),
        },
      },
    } as unknown as WorkingState;

    const res = resolveUnitMoveIntent(state, galley.id, { q: 1, r: 0 }, asPlayer);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toBe('impassable-terrain');
    expect(res.message).toBe('Naval units cannot move on land.');
  });
});

describe('a unit that has acted cannot also walk (aadd00d61)', () => {
  // An executor that marks the action spent but leaves movement points (propagandist Rally/Undermine, every heroic
  // command) used to leave live movement behind, because legality read movementPointsLeft alone.
  function actedUnitState(patch: Partial<Unit> = {}) {
    const { state, unitId } = makeState({ movementPointsLeft: 3 });
    state.units[unitId] = { ...state.units[unitId]!, hasActed: true, ...patch };
    return { state, unitId };
  }

  it('the resolver refuses with a typed reason and copy, however many points remain', () => {
    const { state, unitId } = actedUnitState();
    const resolution = resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer);
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reason).toBe('already-acted');
    expect(resolution.message).toMatch(/already acted/i);
  });

  it('the range preview offers nothing, so a highlight is never an illegal move', () => {
    const { state, unitId } = actedUnitState();
    expect(getMovementRangeDetails(state, unitId)).toMatchObject({ reachable: [], zocLimited: [], actable: [] });
  });

  it('an unacted unit with the same points still walks (the rule is not a blanket refusal)', () => {
    const { state, unitId } = makeState({ movementPointsLeft: 3 });
    expect(resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer).ok).toBe(true);
    expect(getMovementRangeDetails(state, unitId).reachable.length).toBeGreaterThan(0);
  });

  it('a trader committed to a route is the named exception: its route runner walks it', () => {
    const { state, unitId } = actedUnitState({ committedToRouteId: 'route-1' });
    expect(resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer).ok).toBe(true);
  });
});

describe('a Seize the Moment grant is the second named walking exception (#1807)', () => {
  function grantedState(patch: Partial<Unit> = {}) {
    const { state, unitId } = makeState({ movementPointsLeft: 1 });
    state.units[unitId] = {
      ...state.units[unitId]!,
      hasActed: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
      ...patch,
    };
    return { state, unitId };
  }

  it('a granted unit repositions with the granted budget, in both resolver and preview', () => {
    const { state, unitId } = grantedState();
    expect(resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer).ok).toBe(true);
    expect(getMovementRangeDetails(state, unitId).reachable.length).toBeGreaterThan(0);
  });

  it('a stale grant does not reopen walking', () => {
    const { state, unitId } = grantedState({ seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: 0 } });
    const resolution = resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer);
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.reason).toBe('already-acted');
  });

  it('the granted reposition marks the grant spent, so the budget can never also buy an attack', () => {
    const { state, unitId } = grantedState();
    const moved = executeUnitMove(state, unitId, { q: 1, r: 0 }, asPlayer);
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.state.units[unitId]!.seizeGrantedBy).toMatchObject({ turn: state.turn, spent: true });
  });

  it('a spent grant still walks out its remaining budget — reposition OR attack, and the points are movement money (roads decision)', () => {
    const { state, unitId } = grantedState({
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: 1, spent: true },
    });
    expect(resolveUnitMoveIntent(state, unitId, { q: 1, r: 0 }, asPlayer).ok).toBe(true);
  });

  it('two half-cost road steps are one granted budget spent as movement, and no attack follows it', () => {
    const { state, unitId } = makeState({ movementPointsLeft: 1 });
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['military-logistics'];
    for (const key of ['1,0', '2,0']) {
      owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), hasRoad: true };
    }
    state.units[unitId] = {
      ...state.units[unitId]!,
      hasActed: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
    };

    const first = executeUnitMove(state, unitId, { q: 1, r: 0 }, asPlayer);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.state.units[unitId]!.seizeGrantedBy!.spent).toBe(true);
    // The remaining half point still walks the second road tile (the budget is movement
    // money, exactly like a fresh 1-point unit)...
    const second = resolveUnitMoveIntent(first.state, unitId, { q: 2, r: 0 }, asPlayer);
    expect(second.ok).toBe(true);
    // ...but the spent permission buys no attack afterward.
    expect(canSpendUnitAction(first.state.units[unitId]!, first.state.turn)).toBe(false);
  });
});

describe('a route keeps clear of the zones of control its owner can see', () => {
  // Flat grassland. (4,4) is two steps from (3,3): by (3,4), which the plain route search takes, or by (4,3). An enemy
  // at (2,5) holds (3,4) and leaves (4,3) open. The range counts zones, so it offers (4,4).
  const START = at(3, 3);
  const HELD = at(3, 4);
  const OPEN = at(4, 3);
  const TARGET = at(4, 4);
  const ENEMY = at(2, 5);
  const foe = piece('foe', 'warrior', 'ai-1', ENEMY);

  function facing(mover: UnitType, enemies: readonly Piece[] = [foe], options: SceneOptions = {}): WorkingState {
    return scene({
      ...options,
      player: { atWarWith: ['ai-1'], ...options.player },
      pieces: [piece('mine', mover, 'player', START), ...enemies],
    });
  }

  function setSight(state: WorkingState, coord: HexCoord, sight: VisibilityState): void {
    owned(owned(state.civilizations, 'player'), 'visibility').tiles[hexKey(coord)] = sight;
  }

  /** What became of the unit: the tiles it walked, what it has left and what stopped it. */
  function march(state: GameState, to: HexCoord = TARGET, options: ExecuteUnitMoveOptions = asPlayer) {
    const result = executeUnitMove(state, 'mine', to, options);
    if (!result.ok) return { refused: result.reason };
    return { walked: result.path, left: result.state.units.mine!.movementPointsLeft, stop: result.stopReason };
  }

  function plannedRoute(state: GameState): HexCoord[] | undefined {
    const resolution = resolveUnitMoveIntent(state, 'mine', TARGET, asPlayer);
    return resolution.ok ? resolution.command.path : undefined;
  }

  it.each([['cavalry', 2], ['swordsman', 0]] as const)(
    'a %s reaches the tile its range offers, with %i movement left',
    (mover, left) => {
      const state = facing(mover);
      const range = getMovementRangeDetails(state, 'mine');
      expect(range.reachable).toContainEqual(TARGET);
      expect(range.zocLimited).not.toContainEqual(TARGET);
      expect(range.zocLimited).toContainEqual(HELD);

      expect(march(state)).toEqual({ walked: [START, OPEN, TARGET], left, stop: undefined });
    },
  );

  it("an AI civilization's unit takes the open way too", () => {
    const state = scene({
      player: { atWarWith: ['ai-1'] },
      pieces: [piece('mine', 'cavalry', 'ai-1', START), piece('foe', 'warrior', 'player', ENEMY)],
    });
    expect(march(state, TARGET, { actor: 'ai', civId: 'ai-1' }))
      .toEqual({ walked: [START, OPEN, TARGET], left: 2, stop: undefined });
  });

  it.each<[string, () => WorkingState]>([
    ['on a tile in fog', () => {
      const state = facing('cavalry');
      setSight(state, ENEMY, 'fog');
      return state;
    }],
    ['concealed on a tile in view', () => {
      const state = facing('cavalry', [foe], { ai: { civType: 'lothlorien' }, tiles: { '2,5': { terrain: 'forest' } } });
      expect(getVisibility(state.civilizations.player!.visibility, ENEMY)).toBe('visible');
      expect(isUnitConcealedFrom(state, state.units.foe!, 'player')).toBe(true);
      return state;
    }],
  ])('an enemy %s stops the unit without changing its route', (_where, build) => {
    const state = build();
    expect(plannedRoute(state)).toEqual([START, HELD, TARGET]);
    expect(plannedRoute(facing('cavalry', []))).toEqual([START, HELD, TARGET]);
    expect(march(state)).toEqual({ walked: [START, HELD], left: 0, stop: 'zone-of-control' });
  });

  it('with no open way the unit walks its plain route and is stopped on it', () => {
    const state = facing('cavalry', [foe, piece('foe-2', 'warrior', 'ai-1', at(5, 2))]);
    expect(getMovementRangeDetails(state, 'mine').reachable).not.toContainEqual(TARGET);
    expect(march(state)).toEqual({ walked: [START, HELD], left: 0, stop: 'zone-of-control' });
  });

  it('takes a longer way round when the unit can pay for all of it, and not otherwise', () => {
    // Water on (4,3) leaves one way round, of four points.
    const state = facing('cavalry', [foe], { tiles: { '4,3': { terrain: 'coast' } } });
    expect(march(state)).toEqual({ walked: [START, at(4, 2), at(5, 2), at(5, 3), TARGET], left: 0, stop: undefined });

    owned(state.units, 'mine').movementPointsLeft = 3;
    expect(march(state)).toEqual({ walked: [START, HELD], left: 0, stop: 'zone-of-control' });
  });

  it('a zone on the target alone does not change the route: the unit arrives and is held there', () => {
    const state = facing('cavalry', [piece('foe', 'warrior', 'ai-1', at(5, 4))]);
    expect(getMovementRangeDetails(state, 'mine').zocLimited).toContainEqual(TARGET);
    expect(march(state)).toEqual({ walked: [START, HELD, TARGET], left: 0, stop: 'zone-of-control' });
  });

  it("leads a player's unit round over explored tiles only, and never turns the move into a refusal", () => {
    const state = facing('cavalry');
    setSight(state, OPEN, 'unexplored');
    expect(march(state)).toEqual({ walked: [START, at(4, 2), at(5, 2), at(5, 3), TARGET], left: 0, stop: undefined });
    // Automation and the AI may walk into the unexplored, so they keep the short way.
    expect(march(state, TARGET, { actor: 'automation', civId: 'player' })).toMatchObject({ walked: [START, OPEN, TARGET] });

    owned(state.units, 'mine').movementPointsLeft = 2;
    expect(march(state)).toEqual({ walked: [START, HELD], left: 0, stop: 'zone-of-control' });
  });

  it('a unit nobody sees stops the move on the way round, and does not matter on the route given up', () => {
    const lurkingOn = (coord: HexCoord): WorkingState => {
      const state = facing('swordsman', [foe, piece('lurker', 'settler', 'ai-1', coord)]);
      setSight(state, coord, 'fog');
      return state;
    };
    expect(march(lurkingOn(OPEN))).toEqual({ refused: 'occupied' });
    expect(march(lurkingOn(HELD))).toMatchObject({ walked: [START, OPEN, TARGET] });
  });

  it('makes the forced march to a neighbour when a zone stops the cheaper way there', () => {
    // Half-cost roads on both tiles and a river before (3,4): the step costs 1.5 points, the way by (4,3) one.
    const state = facing('swordsman', [piece('foe', 'warrior', 'ai-1', at(5, 2))], {
      player: { atWarWith: ['ai-1'], techs: ['military-logistics'] },
      tiles: { '3,4': { hasRoad: true }, '4,3': { hasRoad: true } },
      rivers: [{ from: START, to: HELD }],
    });
    owned(state.units, 'mine').movementPointsLeft = 1;
    expect(getMovementRangeDetails(state, 'mine').reachable).toContainEqual(HELD);
    expect(march(state, HELD)).toEqual({ walked: [START, HELD], left: 0, stop: undefined });
  });

  it('a world actor, which has no sight of its own, walks its plain route', () => {
    const state = scene({
      pieces: [piece('mine', 'warrior', 'barbarian', START), piece('foe', 'warrior', 'player', ENEMY)],
    });
    expect(march(state, TARGET, { actor: 'world' })).toEqual({ walked: [START, HELD], left: 0, stop: 'zone-of-control' });
  });

  it('searches a second time only when a seen zone is in the way', () => {
    const searches = (state: GameState): number => {
      const spy = vi.spyOn(pathfinding, 'findPath');
      try {
        resolveUnitMoveIntent(state, 'mine', TARGET, asPlayer);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const unseen = facing('cavalry');
    setSight(unseen, ENEMY, 'fog');
    expect(searches(facing('cavalry', []))).toBe(1);
    expect(searches(unseen)).toBe(1);
    expect(searches(facing('cavalry', [piece('foe', 'warrior', 'ai-1', at(5, 4))]))).toBe(1);
    expect(searches(facing('cavalry'))).toBe(2);
  });
});

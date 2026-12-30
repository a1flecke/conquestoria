import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { owned, ownedAll, ownedDiplomacy } from '../../helpers/owned-state';
import { chooseAutoExploreMove } from '@/domain/units/auto-explore.queries';
import { applyAutoExploreOrder } from '@/domain/units/auto-explore.commands';
import { makeAutoExploreFixture } from '../../systems/helpers/auto-explore-fixture';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import type { GameState, HexCoord } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getMovementCostForUnitInContext } from '@/domain/units/movement-cost.queries';

describe('auto-explore-system', () => {
  it('prefers unexplored safe tiles and avoids visible hostile attack range when alternatives exist', () => {
    const { state, unitId } = makeAutoExploreFixture({ visibleHostileNearEast: true, safeFogNorth: true });

    const order = chooseAutoExploreMove(state, unitId);

    expect(order?.to).toEqual({ q: 1, r: 0 });
  });

  it('advances a player ocean hull across water on its standing order', () => {
    const { state, unitId } = makeAutoExploreFixture();
    const unit = owned(state.units, unitId);
    unit.type = 'galleon';
    unit.movementPointsLeft = 1;
    owned(state, 'map').tiles['1,1']!.terrain = 'coast';
    owned(state, 'map').tiles['2,1']!.terrain = 'ocean';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,1'] = 'unexplored';

    const result = applyAutoExploreOrder(state, unitId);

    expect(result?.ok).toBe(true);
    if (!result?.ok) return;
    expect(result.state.units[unitId]?.position).toEqual({ q: 2, r: 1 });
    expect(fixtureValue(result.state.civilizations.player).visibility.tiles['2,1']).toBe('visible');
    expect(result.events.map(event => event.type)).toEqual(['unit:move', 'fog:revealed']);
  });

  it('moves toward the charted frontier regardless of the unseen tile terrain', () => {
    const { state, unitId } = makeAutoExploreFixture();
    const unit = owned(state.units, unitId);
    unit.type = 'galleon';
    unit.automation = undefined;
    owned(state.civilizations, 'player').isHuman = false;
    owned(state, 'map').tiles['1,1']!.terrain = 'coast';
    owned(state, 'map').tiles['2,1']!.terrain = 'coast';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['2,1'] = 'fog';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['3,1'] = 'unexplored';
    const leash = { anchor: unit.position, maxDistance: 4, frontierOnly: true };
    const unseenHex = owned(state, 'map').tiles['3,1']!;

    unseenHex.terrain = 'ocean';
    expect(chooseAutoExploreMove(state, unitId, leash)?.to).toEqual({ q: 2, r: 1 });

    unseenHex.terrain = 'plains';
    expect(chooseAutoExploreMove(state, unitId, leash)?.to).toEqual({ q: 2, r: 1 });
  });

  // #843: the tile that would otherwise be the clear best pick (see the test above) is an
  // undefended, unallied foreign city. Auto-explore must never nominate a blocking map
  // entity's own tile as an ordinary move destination -- entering it requires the explicit
  // assault action, which auto-explore does not perform, so the naive best-scoring tile
  // would previously get chosen and then silently fail at execution (validateUnitMove's
  // 'foreign-city' rejection), stalling the unit's auto-explore indefinitely.
  it('does not nominate an undefended enemy city as its own auto-explore destination', () => {
    const { state, unitId } = makeAutoExploreFixture({ visibleHostileNearEast: true, safeFogNorth: true });
    const cityCoord = { q: 1, r: 0 };
    const city = foundCity('raiders', cityCoord, state.map, state.idCounters);
    city.id = 'undefended-raider-city';
    state.cities[city.id] = city;
    owned(state.civilizations, 'raiders').cities.push(city.id);

    const order = chooseAutoExploreMove(state, unitId);

    expect(order === null || hexKey(order.to) !== hexKey(cityCoord)).toBe(true);
  });

  // #845: the same fix, but for an undefended barbarian camp -- arguably the more common
  // real-world case for a wandering scout, since camps sit on open land far more often than
  // undefended enemy cities are encountered mid-explore. Uses the same shared
  // getBlockingMapEntityKeys() the city case above exercises, so this mainly proves the fix
  // generalizes rather than needing a second, camp-specific filter.
  it('does not nominate an undefended barbarian camp as its own auto-explore destination', () => {
    const { state, unitId } = makeAutoExploreFixture({ visibleHostileNearEast: true, safeFogNorth: true });
    const campCoord = { q: 1, r: 0 };
    state.barbarianCamps['camp-1'] = { id: 'camp-1', position: campCoord, strength: 5, spawnCooldown: 3 };

    const order = chooseAutoExploreMove(state, unitId);

    expect(order === null || hexKey(order.to) !== hexKey(campCoord)).toBe(true);
  });

  it('supports wrapped maps without oscillating between seam columns', () => {
    const { state, unitId } = makeAutoExploreFixture({ onWrappedEdge: true });

    const order = chooseAutoExploreMove(state, unitId);

    expect(fixtureValue(order ?? undefined).to).not.toEqual({ q: 3, r: 1 });
  });

  // #1693: the chooser checked each destination against the land-only cost table, where ocean and coast cost
  // Infinity, so it never found a move for a ship: the Auto-explore button on a player's ship cleared itself at once,
  // and no AI ship ever explored the sea.
  it('finds a move for a ship at sea', () => {
    const state = createNewGame(undefined, 'auto-explore-ship', 'small');
    const civ = owned(state.civilizations, 'player');
    const sea = Object.values(state.map.tiles)
      .filter(tile => tile.terrain === 'ocean')
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    const ship = createUnit('destroyer', fixtureValue(civ).id, sea.coord, state.idCounters);
    ship.automation = { mode: 'auto-explore', startedTurn: state.turn, lastTargets: [] };
    state.units[ship.id] = ship;
    fixtureValue(civ).units.push(ship.id);
    owned(civ, 'visibility').tiles = { [hexKey(sea.coord)]: 'visible' };

    const order = chooseAutoExploreMove(state, ship.id);

    const destination = state.map.tiles[hexKey(order!.to)]!;
    expect(Number.isFinite(getMovementCostForUnitInContext(ship, destination.terrain, { completedTechs: [] }))).toBe(true);
    expect(applyAutoExploreOrder(state, ship.id)?.ok).toBe(true);
  });

  it('clears auto-explore when the player is trapped and no safe path remains', () => {
    const { state, unitId } = makeAutoExploreFixture({ trappedByVisibleHostiles: true });

    Object.freeze(state);
    const result = applyAutoExploreOrder(state, unitId);

    expect(state.units[unitId]?.automation?.mode).toBe('auto-explore');
    expect(result).toMatchObject({ ok: false, reason: 'no-target' });
    expect(result?.state.units[unitId]?.id).toBe(unitId);
    expect(result?.state.units[unitId]?.automation).toBeUndefined();
  });

  // #1066: a small local pocket of already-`fog` tiles with no frontier signal (mirrors
  // a city's own initial vision radius) can permanently trap a unit in a position cycle.
  // `recencyPenalty`'s fixed 4-slot memory alone cannot prevent this -- empirically
  // confirmed to still cycle (at a larger period) even at window sizes 8 and 12; see
  // docs/superpowers/specs/2026-09-17-issue-1066-auto-explore-recency-trap-design.md
  // Section 7.1. This fixture reproduces that exact shape: a uniform fog disk bounded by
  // ocean on two sides (defeating the scoring's static positional tie-breaker), with
  // genuinely unexplored land only reachable by walking multiple consistent steps around
  // the obstacle.
  function makeOceanCornerPocket() {
    const { state, unitId } = makeAutoExploreFixture({});
    const width = 30;
    const height = 20;
    owned(state, 'map').width = width;
    owned(state, 'map').height = height;
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        owned(state, 'map').tiles[`${q},${r}`] = {
          coord: { q, r }, terrain: 'plains', elevation: 'lowland', resource: null,
          improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        };
      }
    }
    const start: HexCoord = { q: width - 2, r: 2 };
    for (let q = 0; q < width; q++) fixtureValue(owned(state, 'map').tiles[`${q},0`]).terrain = 'ocean';
    for (let r = 0; r < height; r++) fixtureValue(owned(state, 'map').tiles[`${width - 1},${r}`]).terrain = 'ocean';

    owned(state.units, unitId).position = start;
    owned(state.units, unitId).movementPointsLeft = 1;
    owned(state.units, unitId).automation = { mode: 'auto-explore', lastTargets: [], startedTurn: 1 };

    const player = owned(state.civilizations, 'player');
    owned(player, 'visibility').tiles = {};
    for (let q = 0; q < width; q++) {
      for (let r = 0; r < height; r++) {
        const dist = hexDistance({ q, r }, start);
        owned(player, 'visibility').tiles[`${q},${r}`] = dist <= 4 ? 'fog' : 'unexplored';
      }
    }
    return { state, unitId, start };
  }

  // Drives chooseAutoExploreMove/applyAutoExploreOrder (the real, full execution path,
  // including its own real-fog-of-war reveal via executeUnitMove) for `turns` rounds,
  // resetting movement each round the same way turn-processing does, and returns the
  // full position trajectory.
  function driveAutoExplore(state: GameState, unitId: string, turns: number): string[] {
    const trajectory: string[] = [hexKey(fixtureValue(state.units[unitId]).position)];
    for (let turn = 0; turn < turns; turn++) {
      owned(state.units, unitId).movementPointsLeft = 1;
      if (!chooseAutoExploreMove(state, unitId)) break;
      // #1199: applyAutoExploreOrder is a pure transition; adopt its returned state.
      const explored = applyAutoExploreOrder(state, unitId);
      if (explored?.ok) state = explored.state;
      trajectory.push(hexKey(fixtureValue(state.units[unitId]).position));
    }
    return trajectory;
  }

  it('#1066: escapes a fully-explored local pocket instead of cycling forever', () => {
    const { state, unitId } = makeOceanCornerPocket();

    const trajectory = driveAutoExplore(state, unitId, 60);

    // Under the pre-#1066-fix recency-only scoring, this settles into an exact,
    // indefinite repeating position cycle (empirically confirmed at every tested
    // recency-window size -- 4, 8, and 12 -- just at a larger period each time; see
    // docs/superpowers/specs/2026-09-17-issue-1066-auto-explore-recency-trap-design.md
    // Section 7.1). A working chooser must never repeat a position within its last 20
    // moves this late in a 60-turn run against a pocket this size -- it should still be
    // making continuous forward progress toward genuinely new territory.
    const tail = trajectory.slice(-20);
    expect(new Set(tail).size).toBe(tail.length);
  });

  describe('walks to unexplored land instead of facing it across water (#2210)', () => {
    /** Explored plains everywhere on a wide map, a scout at (10,4), and nothing unexplored yet. */
    function chartedPlain(): { state: WorkingState; unitId: string } {
      const state = createNewGame({
        civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Cape', seed: 'auto-explore-cape', opponentChallenge: 'standard',
      });
      state.units = {};
      state.cities = {};
      state.barbarianCamps = {};
      state.minorCivs = {};
      owned(state, 'map').wrapsHorizontally = false;
      owned(state, 'map').rivers = [];
      for (const tile of Object.values(state.map.tiles)) {
        Object.assign(tile, { terrain: 'plains', elevation: 'lowland', owner: null, improvement: 'none', resource: null, hasRiver: false });
      }
      for (const civ of ownedAll(state.civilizations)) { civ.units = []; civ.cities = []; }
      const player = owned(state.civilizations, 'player');
      owned(player, 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'fog' as const]));
      const scout = { ...createUnit('scout', 'player', { q: 10, r: 4 }, state.idCounters), id: 'scout' };
      state.units.scout = { ...scout, automation: { mode: 'auto-explore', startedTurn: 0, lastTargets: [] } };
      player.units = ['scout'];
      return { state, unitId: 'scout' };
    }

    /** Runs the standing order round by round until the scout has seen `target`, and says where it stood each round. */
    function exploreUntilSeen(initial: GameState, unitId: string, target: string, maxRounds: number): string[] {
      let state = initial;
      const stops: string[] = [];
      for (let round = 0; round < maxRounds; round++) {
        if (fixtureValue(state.civilizations.player).visibility.tiles[target] !== 'unexplored') return stops;
        const unit = fixtureValue(state.units[unitId]);
        state = { ...state, turn: state.turn + 1, units: { ...state.units, [unitId]: { ...unit, movementPointsLeft: 3, hasActed: false } } };
        const result = applyAutoExploreOrder(state, unitId);
        if (result) state = result.state;
        stops.push(hexKey(fixtureValue(state.units[unitId]).position));
      }
      return stops;
    }

    it('goes round a bay to the unexplored shore on its far side', () => {
      const { state, unitId } = chartedPlain();
      // A bay five tiles wide east of the scout, open to the south and closed by land in the north (r <= 1).
      for (const tile of Object.values(owned(state, 'map').tiles)) {
        if (tile.coord.r >= 2 && tile.coord.q >= 11 && tile.coord.q <= 15) tile.terrain = 'coast';
      }
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['16,4'] = 'unexplored';
      const stops = exploreUntilSeen(state, unitId, '16,4', 12);
      expect(stops.length, stops.join(' ')).toBeLessThan(12);
    });

    it('goes to look at a fogged sea edge when no unexplored land is left in reach', () => {
      const { state, unitId } = chartedPlain();
      for (const tile of Object.values(owned(state, 'map').tiles)) {
        if (tile.coord.r >= 13) tile.terrain = 'ocean';
      }
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['10,13'] = 'unexplored';
      const stops = exploreUntilSeen(state, unitId, '10,13', 8);
      expect(stops.length, stops.join(' ')).toBeLessThan(8);
    });

    it('ends the turn on the tile it chose when a zone of control lies on the way', () => {
      // The deep fuzzer's corpus-rome campaign: a pikeman set out for a tile two steps off and was held after one. The
      // range it chose from knew nothing of zones of control, which stop the walk itself.
      const { state, unitId } = chartedPlain();
      const scout = fixtureValue(state.units[unitId]);
      state.units[unitId] = { ...scout, type: 'warrior', movementPointsLeft: 2 };
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      // Two foes hold every first step south of the unit; fogged, so nothing else keeps it from going that way.
      for (const [id, position] of [['foe-west', { q: 8, r: 6 }], ['foe-east', { q: 11, r: 5 }]] as const) {
        state.units[id] = { ...createUnit('warrior', 'ai-1', position, state.idCounters), id };
        owned(state.civilizations, 'ai-1').units.push(id);
      }
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['10,9'] = 'unexplored';
      const order = chooseAutoExploreMove(state, unitId);
      const result = applyAutoExploreOrder(state, unitId);
      expect(result?.ok).toBe(true);
      expect(hexKey(fixtureValue(result?.state.units[unitId]).position)).toBe(order && hexKey(order.to));
    });

    it('does not aim for land it could only reach through a border closed to it', () => {
      const { state, unitId } = chartedPlain();
      // An armed land unit may not enter the rival's strip; the land behind it is out of reach, the open land west is not.
      const guard = fixtureValue(state.units[unitId]);
      state.units[unitId] = { ...guard, type: 'warrior' };
      for (const tile of Object.values(owned(state, 'map').tiles)) {
        if (tile.coord.q >= 12 && tile.coord.q <= 14) tile.owner = 'ai-1';
      }
      const visibility = owned(owned(state.civilizations, 'player'), 'visibility').tiles;
      visibility['15,4'] = 'unexplored';
      visibility['4,4'] = 'unexplored';
      const stops = exploreUntilSeen(state, unitId, '4,4', 10);
      expect(stops.length, stops.join(' ')).toBeLessThan(10);
    });
  });
});

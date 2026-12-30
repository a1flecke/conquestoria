import { isWholeState } from '../../helpers/whole-state';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { owned, ownedFirst } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus, published } from '@/kernel/event-bus';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { hexKey } from '@/kernel/hex-utils';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';

describe('processImprovementTurns', () => {
  it('completes improvements immutably, clears worker work, logs, and emits once', () => {
    const state = createNewGame(undefined, 'improvement-round', 'small');
    const worker = ownedFirst(state.units);
    worker.type = 'worker';
    const tile = owned(state, 'map').tiles[hexKey(worker.position)]!;
    tile.improvement = 'farm';
    tile.improvementTurnsLeft = 1;
    tile.improvementOwner = 'player';
    worker.workerTask = { action: 'farm', coord: { ...tile.coord } };
    const before = structuredClone(state);
    const bus = new EventBus();
    const completed = vi.fn();
    bus.on('improvement:completed', completed);

    const next = published(bus, processImprovementTurns(state));

    expect(next).not.toBe(state);
    expect(state).toEqual(before);
    expect(next.map.tiles[hexKey(tile.coord)]?.improvementTurnsLeft).toBe(0);
    expect(next.map.tiles[hexKey(tile.coord)]?.improvementOwner).toBeUndefined();
    expect(next.units[worker.id]?.workerTask).toBeUndefined();
    expect(fixtureValue(next.notificationLog?.player).at(-1)?.message).toBe('Farm completed!');
    expect(completed).toHaveBeenCalledOnce();
  });

  it('works on a frozen input without writing it or copying the whole state (#1934, #1976)', () => {
    const state = createNewGame(undefined, 'improvement-round-owned', 'small');
    const worker = ownedFirst(state.units);
    worker.type = 'worker';
    const tile = owned(state, 'map').tiles[hexKey(worker.position)]!;
    tile.improvement = 'fort';
    tile.improvementTurnsLeft = 1;
    tile.improvementOwner = worker.owner;
    tile.roadTurnsLeft = 1;
    tile.roadOwner = worker.owner;
    worker.workerTask = { action: 'fort', coord: { ...tile.coord } };
    const before = structuredClone(state);
    deepFreeze(state);

    const clone = vi.spyOn(globalThis, 'structuredClone');
    const next = processImprovementTurns(state).state;
    const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
    clone.mockRestore();

    expect(wholeStateCopies).toBe(0);
    assertSimulationEquivalent(state, before, 'input untouched');
    expect(next.map.tiles[hexKey(tile.coord)]?.hasRoad).toBe(true);
  });

  it('delivers Fort completion only to its owner during a hot-seat turn', () => {
    const state = createNewGame(undefined, 'fort-hot-seat-completion', 'small');
    const worker = ownedFirst(state.units);
    const tile = owned(state, 'map').tiles[hexKey(worker.position)]!;
    state.currentPlayer = 'player';
    tile.improvement = 'fort';
    tile.improvementTurnsLeft = 1;
    tile.improvementOwner = worker.owner;
    worker.workerTask = { action: 'fort', coord: { ...tile.coord } };

    const next = processImprovementTurns(state).state;

    expect(next.notificationLog?.[worker.owner]?.at(-1)?.message).toBe('Fort completed!');
    expect(next.notificationLog?.player ?? []).toHaveLength(worker.owner === 'player' ? 1 : 0);
  });

  it('records a completed Fort against the territory that owned it at the completion transition', () => {
    const state = createNewGame(undefined, 'fort-history-completion', 'small');
    const city = Object.values(state.cities)[0]!;
    const worker = Object.values(state.units).find(unit => unit.owner === city.owner)!;
    const tile = owned(state, 'map').tiles[hexKey(city.ownedTiles[1] ?? city.ownedTiles[0]!)]!;
    tile.improvement = 'fort';
    tile.improvementTurnsLeft = 1;
    tile.improvementOwner = worker.owner;

    const next = processImprovementTurns(state).state;

    expect(next.legendaryWonderHistory?.militaryFacts).toContainEqual({
      id: `fort-completed:${state.turn}:${worker.owner}:${tile.coord.q},${tile.coord.r}`,
      kind: 'fort-completed', civId: worker.owner, cityId: city.id, position: tile.coord, turn: state.turn,
    });
  });

  it('clears owner tags without notifying or recording fort facts for eliminated civilizations', () => {
    const state = createNewGame(undefined, 'fort-elim-completion', 'small');
    const city = ownedFirst(state.cities);
    city.owner = 'player';
    const owner = 'player';
    owned(state.civilizations, owner).isEliminated = true;
    const tile = owned(state, 'map').tiles[hexKey(city.ownedTiles[1] ?? city.ownedTiles[0]!)]!;
    tile.improvement = 'fort';
    tile.improvementTurnsLeft = 1;
    tile.improvementOwner = owner;
    tile.roadTurnsLeft = 1;
    tile.roadOwner = owner;

    const next = processImprovementTurns(state).state;

    expect(next.map.tiles[hexKey(tile.coord)]?.improvementOwner).toBeUndefined();
    expect(next.map.tiles[hexKey(tile.coord)]?.roadOwner).toBeUndefined();
    expect(next.notificationLog?.[owner] ?? []).toHaveLength(0);
    expect(next.legendaryWonderHistory?.militaryFacts ?? []).toHaveLength(0);
  });

  it('ignores non-finite improvementTurnsLeft and roadTurnsLeft without cloning map state', () => {
    const state = createNewGame(undefined, 'improvement-turn-infinite', 'small');
    const firstTile = Object.values(owned(state, 'map').tiles)[0]!;
    firstTile.improvementTurnsLeft = Number.POSITIVE_INFINITY;
    firstTile.roadTurnsLeft = Number.POSITIVE_INFINITY;

    const next = processImprovementTurns(state);
    expect(next.state).toBe(state);
    expect(next.events).toEqual([]);
  });
});

import { because } from '@/engine/ai/ai-decision-why';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { beginCoordinatedTurn } from '@/engine/ai/ai-coordinated-turn';
import { createOperationalRouting, getKnownMoves } from '@/engine/ai/ai-operational-routing';
import { EventBus } from '@/kernel/event-bus';
import { hexKey } from '@/kernel/hex-utils';
import { fixtureValue } from '../../helpers/fixture-value';
import { at, piece, scene } from './puzzles/puzzle-harness';

const ME = 'ai-1';

function board(): GameState {
  const state = scene({
    player: { atWarWith: [ME] },
    pieces: [piece('mine', 'swordsman', ME, at(5, 5)), piece('foe', 'warrior', 'player', at(3, 5), 5)],
  });
  state.units['mine'] = { ...fixtureValue(state.units['mine']), automation: { mode: 'auto-explore', startedTurn: 1, lastTargets: [] } };
  return state;
}

describe('a coordinated turn under way (#2308)', () => {
  it('carries out an order, remembers the board before and after it, and claims the unit', () => {
    const start = board();
    const turn = beginCoordinatedTurn(start, ME, new EventBus(), createOperationalRouting());
    expect(turn.order({ kind: 'move', unitId: 'mine', destination: at(6, 5) }, because({ 'a test': 1 }))).toBe(true);
    expect(fixtureValue(turn.state.units['mine']).position).toEqual(at(6, 5));
    expect([...turn.unitIds]).toEqual(['mine']);
    expect(turn.steps).toHaveLength(1);
    const step = fixtureValue(turn.steps[0]);
    expect(step.before).toBe(start);
    expect(fixtureValue(step.after.units['mine']).position).toEqual(at(6, 5));
    // The board it was given is left as it was.
    expect(fixtureValue(start.units['mine']).position).toEqual(at(5, 5));
  });

  it('changes nothing when the rules refuse an order', () => {
    const start = board();
    const turn = beginCoordinatedTurn(start, ME, new EventBus(), createOperationalRouting());
    expect(turn.order({ kind: 'move', unitId: 'mine', destination: at(0, 0) }, because({ 'a test': 1 }))).toBe(false);
    expect(turn.order({ kind: 'attack', unitId: 'mine', targetUnitId: 'foe' }, because({ 'a test': 1 }))).toBe(false);
    expect(turn.state).toBe(start);
    expect(turn.steps).toEqual([]);
    expect(turn.unitIds.size).toBe(0);
  });

  it('sends nobody else this turn to a tile it was refused', () => {
    const start = board();
    const routing = createOperationalRouting();
    const turn = beginCoordinatedTurn(start, ME, new EventBus(), routing);
    const unit = fixtureValue(start.units['mine']);
    const reach = (): string[] => getKnownMoves(start, unit, routing).reachable.map(hexKey);
    const before = reach();
    expect(before).toContain('6,5');
    // Somebody the civilization does not see stands on the tile: the board it knows stays the same.
    turn.advance({ ...start, units: { ...start.units, lurker: { ...fixtureValue(start.units['foe']), id: 'lurker', position: at(6, 5) } } });
    expect(turn.order({ kind: 'move', unitId: 'mine', destination: at(6, 5) }, because({ 'a test': 1 }))).toBe(false);
    expect(reach()).toEqual(before.filter(key => key !== '6,5'));
  });

  it('ends the standing order of a unit it claims', () => {
    const start = board();
    const turn = beginCoordinatedTurn(start, ME, new EventBus(), createOperationalRouting());
    turn.claim('mine');
    expect(fixtureValue(turn.state.units['mine']).automation).toBeUndefined();
    expect(fixtureValue(start.units['mine']).automation).toBeDefined();
    expect(turn.steps).toEqual([]);
  });

  it('plays the next order on the board it was handed in between', () => {
    const turn = beginCoordinatedTurn(board(), ME, new EventBus(), createOperationalRouting());
    const { foe: _gone, ...units } = turn.state.units;
    turn.advance({ ...turn.state, units });
    turn.order({ kind: 'move', unitId: 'mine', destination: at(4, 5) }, because({ 'a test': 1 }));
    expect(turn.state.units['foe']).toBeUndefined();
    expect(fixtureValue(turn.state.units['mine']).position).toEqual(at(4, 5));
  });
});

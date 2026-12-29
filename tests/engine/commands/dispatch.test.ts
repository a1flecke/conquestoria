import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, HotSeatConfig } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { createMoveUnitCommand, dispatchCommand, type GameCommand } from '@/engine/commands';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { resolveUnitMoveIntent } from '@/systems/unit-movement-system';

function findLegalHumanMove(state: GameState, civId: string): { readonly unitId: string; readonly to: HexCoord } {
  const units = Object.values(state.units)
    .filter(u => u.owner === civId && u.movementPointsLeft > 0 && !u.transportId && !u.airBase)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const unit of units) {
    for (const neighbor of mapNeighbors(state.map, unit.position)) {
      const check = resolveUnitMoveIntent(state, unit.id, neighbor, { actor: 'player', civId });
      if (check.ok) {
        return { unitId: unit.id, to: neighbor };
      }
    }
  }
  throw new Error(`No legal human move found for ${civId}`);
}

function findIllegalMoveTarget(state: GameState, unitId: string, civId: string): HexCoord {
  const unit = state.units[unitId]!;
  for (const tile of Object.values(state.map.tiles)) {
    const check = resolveUnitMoveIntent(state, unitId, tile.coord, { actor: 'player', civId });
    if (!check.ok && hexKey(tile.coord) !== hexKey(unit.position)) {
      return tile.coord;
    }
  }
  throw new Error('Expected at least one illegal target tile');
}

describe('#2460 (M2.1) — pure GameCommand reducer (dispatchCommand)', () => {
  it('executes a legal human unit:move synchronously, increments commandSequence once, and returns serializable plain events', () => {
    const initial = freezePublishedState(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 2,
      seed: 'm21-legal-move',
      gameTitle: 'M2.1 Legal Move',
    }));
    const { unitId, to } = findLegalHumanMove(initial, initial.currentPlayer);
    const command = createMoveUnitCommand({
      actor: { kind: 'human', civId: initial.currentPlayer },
      expectedRevision: { turn: initial.turn, commandSequence: initial.commandSequence ?? 0 },
      unitId,
      to,
    });

    // Command itself must round-trip cleanly through JSON
    const wireCommand = JSON.parse(JSON.stringify(command)) as GameCommand;
    const result = dispatchCommand(initial, wireCommand);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.state).not.toBe(initial);
    expect(result.commandSequence).toBe((initial.commandSequence ?? 0) + 1);
    expect(result.state.commandSequence).toBe((initial.commandSequence ?? 0) + 1);
    expect(result.state.units[unitId]?.position).toEqual(to);
    expect(result.outcome.kind).toBe('unit:move');
    expect(result.outcome.unitId).toBe(unitId);
    expect(result.outcome.to).toEqual(to);
    expect(result.outcome.path.length).toBeGreaterThanOrEqual(2);
    expect(result.events.some(event => event.type === 'unit:move')).toBe(true);

    // Events and outcomes are plain JSON-serializable objects
    expect(JSON.parse(JSON.stringify(result.events))).toEqual(result.events);
    expect(JSON.parse(JSON.stringify(result.outcome))).toEqual(result.outcome);
  });

  it('replays deterministically against a deeply frozen input without subscribers, DOM, timers, or audio', () => {
    const frozen = freezePublishedState(createNewGame({
      civType: 'england',
      mapSize: 'small',
      opponentCount: 2,
      seed: 'm21-frozen-replay',
      gameTitle: 'M2.1 Frozen Replay',
    }));
    const beforeHash = canonicalHash(frozen);
    const { unitId, to } = findLegalHumanMove(frozen, frozen.currentPlayer);
    const command = createMoveUnitCommand({
      actor: { kind: 'human', civId: frozen.currentPlayer },
      expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
      unitId,
      to,
    });

    const first = dispatchCommand(frozen, command);
    const second = dispatchCommand(frozen, command);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(canonicalHash(frozen)).toBe(beforeHash);
    expect(canonicalHash(second.state)).toBe(canonicalHash(first.state));
    expect(second.commandSequence).toBe(first.commandSequence);
    expect(second.events).toEqual(first.events);
    expect(second.outcome).toEqual(first.outcome);
    expect(second.state.rngState).toEqual(first.state.rngState);
  });

  it('rejects malformed, stale, wrong-seat, unauthorized, unknown-unit, not-owner, game-over, and illegal intents with original state and zero events', () => {
    const hotSeatConfig: HotSeatConfig = {
      playerCount: 2,
      mapSize: 'small',
      mapScript: 'procedural',
      players: [
        { slotId: 'player-1', name: 'Seat One', civType: 'rome', isHuman: true },
        { slotId: 'player-2', name: 'Seat Two', civType: 'greece', isHuman: true },
      ],
    };
    const state = freezePublishedState(createHotSeatGame(hotSeatConfig, 'm21-rejections', 'M2.1 Rejections', 'standard'));
    const activeSeat = state.currentPlayer;
    const otherSeat = Object.keys(state.civilizations).find(id => id !== activeSeat)!;
    const { unitId: ownUnitId, to: legalTo } = findLegalHumanMove(state, activeSeat);
    const otherSeatUnitId = Object.values(state.units).find(u => u.owner === otherSeat)!.id;
    const illegalTo = findIllegalMoveTarget(state, ownUnitId, activeSeat);

    const assertRejected = (
      candidateState: GameState,
      rawCommand: unknown,
      expectedReason: string,
    ) => {
      const res = dispatchCommand(candidateState, rawCommand as GameCommand);
      expect(res.ok, expectedReason).toBe(false);
      if (res.ok) return;
      expect(res.reason).toBe(expectedReason);
      expect(res.state).toBe(candidateState);
      expect(res.commandSequence).toBe(candidateState.commandSequence ?? 0);
      expect(res.state.commandSequence).toBe(candidateState.commandSequence ?? 0);
      expect(res.state.rngState).toEqual(candidateState.rngState);
      expect(res.events).toEqual([]);
      return res;
    };

    // 1. Malformed payloads
    assertRejected(state, null, 'malformed-command');
    assertRejected(state, { type: 'unit:teleport' }, 'malformed-command');
    assertRejected(state, {
      type: 'unit:move',
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: -1 },
      unitId: ownUnitId,
      to: legalTo,
    }, 'malformed-command');
    assertRejected(state, {
      type: 'unit:move',
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: 0 },
      unitId: ownUnitId,
      to: { q: 1.5, r: 0 },
    }, 'malformed-command');

    // 2. Stale revision (wrong turn or wrong commandSequence)
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn + 1, commandSequence: state.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: legalTo,
    }), 'stale-revision');
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: (state.commandSequence ?? 0) + 1 },
      unitId: ownUnitId,
      to: legalTo,
    }), 'stale-revision');

    // 3. Replaying an already-accepted command against the resulting state fails as stale-revision
    const accepted = dispatchCommand(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: legalTo,
    }));
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      assertRejected(accepted.state, createMoveUnitCommand({
        actor: { kind: 'human', civId: activeSeat },
        expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
        unitId: ownUnitId,
        to: legalTo,
      }), 'stale-revision');
    }

    // 4. Wrong seat (valid human seat, but not state.currentPlayer)
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: otherSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: otherSeatUnitId,
      to: legalTo,
    }), 'wrong-seat');

    // 5. Unauthorized actor (human civ posing as AI; world moving major civ unit)
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'ai', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: legalTo,
    }), 'unauthorized-actor');
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'world' },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: legalTo,
    }), 'unauthorized-actor');

    // 6. Unknown unit
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: 'unit-does-not-exist',
      to: legalTo,
    }), 'unknown-unit');

    // 7. Not unit owner (active human trying to move another seat's unit)
    assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: otherSeatUnitId,
      to: legalTo,
    }), 'not-unit-owner');

    // 8. Illegal move (out of range / impassable) — includes typed movementRejection
    const illegalRes = assertRejected(state, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: illegalTo,
    }), 'illegal-move');
    expect(illegalRes?.movementRejection?.ok).toBe(false);

    // 9. Game over
    const endedState = freezePublishedState({ ...state, gameOver: true });
    assertRejected(endedState, createMoveUnitCommand({
      actor: { kind: 'human', civId: activeSeat },
      expectedRevision: { turn: endedState.turn, commandSequence: endedState.commandSequence ?? 0 },
      unitId: ownUnitId,
      to: legalTo,
    }), 'game-over');
  });
});

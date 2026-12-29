import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, HotSeatConfig } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import {
  createBeastMoveCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createMoveUnitCommand,
  createPirateArmadaRelocateCommand,
  dispatchCommand,
  dispatchEnginePirateArmadaRelocate,
  engineMovementCommandPort,
  type GameCommand,
} from '@/engine/commands';
import { EventBus } from '@/kernel/event-bus';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { resolveUnitMoveIntent } from '@/systems/unit-movement-system';
import { explainMovementFailureForViewer } from '@/application/view-models/unit-movement-explainer';
import { advanceJourney } from '@/systems/unit-journey';
import { applyAutoExploreOrder } from '@/systems/auto-explore-system';
import { walkNpcRoute } from '@/systems/npc-world-actions';
import { processMinorCivTurn } from '@/systems/minor-civ-system';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { workingStateOf } from '@/core/working-state';
import { createUnit } from '@/systems/unit-lifecycle';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';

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
    if (result.outcome.kind !== 'unit:move') return;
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

describe('#2461 (M2.2) — mirrored human/AI/world movement, embarkation, disembarkation, and standing orders', () => {
  type ActorMode = 'human' | 'ai';

  const localCounters = { nextUnitId: 1000, nextCityId: 1000, nextCampId: 1000, nextQuestId: 1000 };

  function makeMapFixture() {
    const state = workingStateOf(createNewGame(undefined, 'm22-mirrored-board', 'small'));
    state.currentPlayer = 'player';
    state.units = {};
    for (const civId of Object.keys(state.civilizations)) {
      owned(state.civilizations, civId).units = [];
    }
    return state;
  }

  function placePlayerUnit(
    state: ReturnType<typeof makeMapFixture>,
    id: string,
    overrides: Partial<GameState['units'][string]> = {},
  ): void {
    const owner = overrides.owner ?? 'player';
    const template = createUnit(overrides.type ?? 'warrior', owner, overrides.position ?? { q: 0, r: 0 }, localCounters);
    state.units[id] = { ...template, id, owner, ...overrides };
    if (state.civilizations[owner] && !owned(state.civilizations, owner).units.includes(id)) {
      owned(state.civilizations, owner).units.push(id);
    }
  }

  function makeVisible(state: ReturnType<typeof makeMapFixture>, coord: HexCoord, civId: string = 'player'): void {
    owned(owned(state.civilizations, civId), 'visibility').tiles[hexKey(coord)] = 'visible';
  }

  function buildMirroredBoard(mode: ActorMode): {
    state: ReturnType<typeof makeMapFixture>;
    actorCivId: string;
    otherCivId: string;
    actor: { readonly kind: 'human' | 'ai'; readonly civId: string };
  } {
    const state = makeMapFixture();
    const actorCivId = mode === 'human' ? 'player' : 'ai-1';
    const otherCivId = mode === 'human' ? 'ai-1' : 'player';
    state.currentPlayer = 'player';
    const map = owned(state, 'map');
    map.wrapsHorizontally = true;
    for (let r = 1; r <= 5; r++) {
      for (let q = 0; q < map.width; q++) {
        const key = `${q},${r}`;
        const existing = map.tiles[key];
        if (existing) {
          map.tiles[key] = { ...existing, terrain: 'plains', owner: null, wonder: null };
        }
      }
    }
    // Reset contacts/visibility cleanly
    for (const civId of Object.keys(state.civilizations)) {
      const civ = owned(state.civilizations, civId);
      civ.units = civ.units.filter(id => Boolean(state.units[id]));
      civ.knownCivilizations = [];
      civ.visibility = { tiles: {} };
    }
    // Keep cities clear of rows 1..5
    for (const [cityId, city] of Object.entries(state.cities)) {
      if (city.position.r >= 1 && city.position.r <= 5) {
        delete state.cities[cityId];
        for (const civId of Object.keys(state.civilizations)) {
          const civ = owned(state.civilizations, civId);
          civ.cities = civ.cities.filter(id => id !== cityId);
        }
      }
    }
    return {
      state,
      actorCivId,
      otherCivId,
      actor: mode === 'human' ? { kind: 'human', civId: actorCivId } : { kind: 'ai', civId: actorCivId },
    };
  }

  function addOwnedUnit(
    state: ReturnType<typeof makeMapFixture>,
    civId: string,
    id: string,
    overrides: Partial<GameState['units'][string]>,
  ): void {
    placePlayerUnit(state, id, { owner: civId, ...overrides });
  }

  it.each(['human', 'ai'] as const)(
    '%s: legal move, insufficient points, hidden blocker (no info leak), wrap seam, and hostile ZOC',
    mode => {
      // 1. Legal move: position, points, vision, first contact, sequence, events, replay
      {
        const { state, actorCivId, otherCivId, actor } = buildMirroredBoard(mode);
        addOwnedUnit(state, actorCivId, 'walker-1', { type: 'scout', position: { q: 2, r: 2 }, movementPointsLeft: 3 });
        addOwnedUnit(state, otherCivId, 'distant-1', { type: 'warrior', position: { q: 5, r: 2 }, movementPointsLeft: 2 });
        makeVisible(state, { q: 2, r: 2 }, actorCivId);
        makeVisible(state, { q: 3, r: 2 }, actorCivId);

        const frozen = freezePublishedState(state);
        const cmd = createMoveUnitCommand({
          actor,
          expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
          unitId: 'walker-1',
          to: { q: 3, r: 2 },
        });
        const res = dispatchCommand(frozen, cmd);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.state.units['walker-1']?.position).toEqual({ q: 3, r: 2 });
        expect(res.state.units['walker-1']?.movementPointsLeft).toBe(2);
        expect(res.commandSequence).toBe((frozen.commandSequence ?? 0) + 1);
        expect(res.state.civilizations[actorCivId]?.visibility.tiles['5,2']).toBe('visible');
        expect(res.state.civilizations[actorCivId]?.knownCivilizations).toContain(otherCivId);
        expect(res.events.some(e => e.type === 'unit:move')).toBe(true);
        expect(res.events.some(e => e.type === 'fog:revealed')).toBe(true);
        expect(res.events.some(e => e.type === 'civilization:first-contact')).toBe(true);

        // Replay produces identical canonical hash
        const replay = dispatchCommand(frozen, JSON.parse(JSON.stringify(cmd)) as GameCommand);
        expect(replay.ok).toBe(true);
        if (replay.ok) {
          expect(canonicalHash(replay.state)).toBe(canonicalHash(res.state));
        }
      }

      // 2. Insufficient movement points: refused, unchanged state/sequence, 0 events
      {
        const { state, actorCivId, actor } = buildMirroredBoard(mode);
        addOwnedUnit(state, actorCivId, 'tired-1', { type: 'warrior', position: { q: 2, r: 2 }, movementPointsLeft: 0 });
        makeVisible(state, { q: 2, r: 2 }, actorCivId);
        makeVisible(state, { q: 3, r: 2 }, actorCivId);
        const frozen = freezePublishedState(state);
        const res = dispatchCommand(frozen, createMoveUnitCommand({
          actor,
          expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
          unitId: 'tired-1',
          to: { q: 3, r: 2 },
        }));
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.reason).toBe('illegal-move');
        expect(res.movementRejection?.reason).toBe('insufficient-movement');
        expect(res.state).toBe(frozen);
        expect(res.commandSequence).toBe(frozen.commandSequence ?? 0);
        expect(res.events).toEqual([]);
      }

      // 3. Hidden blocker: enemy sitting on unexplored/fogged tile blocks move without leaking enemy presence in viewer copy
      {
        const { state, actorCivId, otherCivId, actor } = buildMirroredBoard(mode);
        addOwnedUnit(state, actorCivId, 'scout-hid', { type: 'scout', position: { q: 2, r: 2 }, movementPointsLeft: 3 });
        addOwnedUnit(state, otherCivId, 'hidden-foe', { type: 'warrior', position: { q: 3, r: 2 }, movementPointsLeft: 2 });
        makeVisible(state, { q: 2, r: 2 }, actorCivId);
        // Mark (3,2) as fog (explored, NOT visible) so enemy unit is concealed in fog
        owned(state.civilizations, actorCivId).visibility.tiles['3,2'] = 'fog';

        const frozen = freezePublishedState(state);
        const res = dispatchCommand(frozen, createMoveUnitCommand({
          actor,
          expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
          unitId: 'scout-hid',
          to: { q: 3, r: 2 },
        }));
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.reason).toBe('illegal-move');
        expect(res.movementRejection?.reason).toBe('occupied');
        expect(res.state).toBe(frozen);
        expect(res.commandSequence).toBe(frozen.commandSequence ?? 0);
        expect(res.events).toEqual([]);

        const viewerCopy = explainMovementFailureForViewer(frozen, 'scout-hid', fixtureValue(res.movementRejection));
        expect(viewerCopy).toBe('Something out of sight is in the way.');
        expect(viewerCopy.toLowerCase()).not.toContain('warrior');
        expect(viewerCopy.toLowerCase()).not.toContain('occupied');
      }

      // 4. Horizontal wrap seam: moving from q=0 across seam to q=width-1 succeeds with canonical coord
      {
        const { state, actorCivId, actor } = buildMirroredBoard(mode);
        const seamWest = state.map.width - 1;
        addOwnedUnit(state, actorCivId, 'seam-walker', { type: 'scout', position: { q: 0, r: 2 }, movementPointsLeft: 2 });
        makeVisible(state, { q: 0, r: 2 }, actorCivId);
        makeVisible(state, { q: seamWest, r: 2 }, actorCivId);

        const frozen = freezePublishedState(state);
        const res = dispatchCommand(frozen, createMoveUnitCommand({
          actor,
          expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
          unitId: 'seam-walker',
          to: { q: seamWest, r: 2 },
        }));
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.state.units['seam-walker']?.position).toEqual({ q: seamWest, r: 2 });
        expect(res.state.units['seam-walker']?.movementPointsLeft).toBe(1);
        expect(res.commandSequence).toBe((frozen.commandSequence ?? 0) + 1);
      }

      // 5. Hostile ZOC: entering tile adjacent to hostile unit stops movement and drains remaining MP
      {
        const { state, actorCivId, otherCivId, actor } = buildMirroredBoard(mode);
        const actorCiv = owned(state.civilizations, actorCivId);
        const otherCiv = owned(state.civilizations, otherCivId);
        actorCiv.diplomacy = { ...actorCiv.diplomacy, atWarWith: [...actorCiv.diplomacy.atWarWith, otherCivId] };
        otherCiv.diplomacy = { ...otherCiv.diplomacy, atWarWith: [...otherCiv.diplomacy.atWarWith, actorCivId] };
        // 5. Hostile ZOC: entering tile adjacent to hostile combat unit stops movement and drains remaining MP
        const zocMap = owned(state, 'map');
        zocMap.tiles['2,1'] = { ...fixtureValue(zocMap.tiles['2,1']), terrain: 'ocean' };
        addOwnedUnit(state, actorCivId, 'zoc-runner', { type: 'horseman', position: { q: 1, r: 2 }, movementPointsLeft: 3 });
        addOwnedUnit(state, otherCivId, 'zoc-guard', { type: 'warrior', position: { q: 2, r: 3 }, movementPointsLeft: 2 });
        makeVisible(state, { q: 1, r: 2 }, actorCivId);
        makeVisible(state, { q: 2, r: 2 }, actorCivId);
        makeVisible(state, { q: 3, r: 2 }, actorCivId);
        makeVisible(state, { q: 2, r: 3 }, actorCivId);

        const frozen = freezePublishedState(state);
        const res = dispatchCommand(frozen, createMoveUnitCommand({
          actor,
          expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
          unitId: 'zoc-runner',
          to: { q: 3, r: 2 },
        }));
        expect(res.ok).toBe(true);
        if (!res.ok || res.outcome.kind !== 'unit:move') return;
        expect(res.outcome.stopReason).toBe('zone-of-control');
        expect(res.state.units['zoc-runner']?.position).toEqual({ q: 2, r: 2 });
        expect(res.state.units['zoc-runner']?.movementPointsLeft).toBe(0);
        expect(res.commandSequence).toBe((frozen.commandSequence ?? 0) + 1);
      }
    },
  );

  it.each(['human', 'ai'] as const)(
    '%s: stranded transport refusal and embark -> sail -> unload with cargo reciprocity, vision, contacts, and replay',
    mode => {
      const { state, actorCivId, otherCivId, actor } = buildMirroredBoard(mode);
      const map = owned(state, 'map');
      // Coastline at (2,2) land, (3,2) coast, (4,2) coast, (5,2) land, and deep ocean pocket at (4,4) surrounded by ocean
      map.tiles['2,2'] = { ...fixtureValue(map.tiles['2,2']), terrain: 'plains' };
      map.tiles['3,2'] = { ...fixtureValue(map.tiles['3,2']), terrain: 'coast' };
      map.tiles['4,2'] = { ...fixtureValue(map.tiles['4,2']), terrain: 'coast' };
      map.tiles['5,2'] = { ...fixtureValue(map.tiles['5,2']), terrain: 'plains' };
      for (const coord of [{ q: 4, r: 4 }, ...mapNeighbors(map, { q: 4, r: 4 })]) {
        const key = hexKey(coord);
        if (map.tiles[key]) map.tiles[key] = { ...fixtureValue(map.tiles[key]), terrain: 'ocean' };
      }

      addOwnedUnit(state, actorCivId, 'marine-1', { type: 'warrior', position: { q: 2, r: 2 }, movementPointsLeft: 2 });
      addOwnedUnit(state, actorCivId, 'ship-1', { type: 'transport', position: { q: 3, r: 2 }, movementPointsLeft: 4 });
      addOwnedUnit(state, actorCivId, 'stranded-ship', {
        type: 'transport',
        position: { q: 4, r: 4 },
        movementPointsLeft: 4,
        cargoUnitIds: ['stranded-cargo'],
      });
      addOwnedUnit(state, actorCivId, 'stranded-cargo', {
        type: 'warrior',
        position: { q: 4, r: 4 },
        movementPointsLeft: 2,
        transportId: 'stranded-ship',
      });
      addOwnedUnit(state, otherCivId, 'shore-contact', { type: 'warrior', position: { q: 7, r: 2 }, movementPointsLeft: 2 });
      makeVisible(state, { q: 2, r: 2 }, actorCivId);
      makeVisible(state, { q: 3, r: 2 }, actorCivId);
      makeVisible(state, { q: 4, r: 2 }, actorCivId);
      makeVisible(state, { q: 5, r: 2 }, actorCivId);

      // 1. Stranded transport in open ocean refuses disembark onto water with cargo reciprocity preserved
      const strandedFrozen = freezePublishedState(state);
      const strandedRes = dispatchCommand(strandedFrozen, createDisembarkUnitCommand({
        actor,
        expectedRevision: { turn: strandedFrozen.turn, commandSequence: strandedFrozen.commandSequence ?? 0 },
        transportId: 'stranded-ship',
        unitId: 'stranded-cargo',
        to: { q: 5, r: 4 },
      }));
      expect(strandedRes.ok).toBe(false);
      if (!strandedRes.ok) {
        expect(strandedRes.reason).toBe('illegal-disembark');
        expect(strandedRes.transportRejection?.reason).toBe('destination-not-land');
        expect(strandedRes.state).toBe(strandedFrozen);
        expect(strandedRes.events).toEqual([]);
      }
      assertCargoReciprocity(strandedFrozen);

      // 2. Embark marine-1 onto ship-1
      const embarkCmd = createEmbarkUnitCommand({
        actor,
        expectedRevision: { turn: strandedFrozen.turn, commandSequence: strandedFrozen.commandSequence ?? 0 },
        unitId: 'marine-1',
        transportId: 'ship-1',
      });
      const embarked = dispatchCommand(strandedFrozen, embarkCmd);
      expect(embarked.ok).toBe(true);
      if (!embarked.ok || embarked.outcome.kind !== 'unit:embark') return;
      expect(embarked.state.units['marine-1']?.transportId).toBe('ship-1');
      expect(embarked.state.units['ship-1']?.cargoUnitIds).toContain('marine-1');
      expect(embarked.commandSequence).toBe((strandedFrozen.commandSequence ?? 0) + 1);
      assertCargoReciprocity(embarked.state);

      // 3. Sail ship-1 from (3,2) to (4,2) — cargo position stays synced
      const sailCmd = createMoveUnitCommand({
        actor,
        expectedRevision: { turn: embarked.state.turn, commandSequence: embarked.commandSequence },
        unitId: 'ship-1',
        to: { q: 4, r: 2 },
      });
      const sailed = dispatchCommand(embarked.state, sailCmd);
      expect(sailed.ok).toBe(true);
      if (!sailed.ok) return;
      expect(sailed.state.units['ship-1']?.position).toEqual({ q: 4, r: 2 });
      expect(sailed.state.units['marine-1']?.position).toEqual({ q: 4, r: 2 });
      expect(sailed.commandSequence).toBe(embarked.commandSequence + 1);
      assertCargoReciprocity(sailed.state);

      // 4. Refresh cargo MP (simulating next turn) and disembark onto (5,2) -> reveals (7,2) & makes first contact!
      const nextTurnReady: GameState = {
        ...sailed.state,
        units: {
          ...sailed.state.units,
          'marine-1': {
            ...fixtureValue(sailed.state.units['marine-1']),
            movementPointsLeft: 2,
            hasActed: false,
            hasMoved: false,
          },
        },
      };
      const disembarkCmd = createDisembarkUnitCommand({
        actor,
        expectedRevision: { turn: nextTurnReady.turn, commandSequence: nextTurnReady.commandSequence ?? 0 },
        transportId: 'ship-1',
        unitId: 'marine-1',
        to: { q: 5, r: 2 },
      });
      const unloaded = dispatchCommand(nextTurnReady, disembarkCmd);
      expect(unloaded.ok).toBe(true);
      if (!unloaded.ok || unloaded.outcome.kind !== 'unit:disembark') return;
      expect(unloaded.state.units['marine-1']?.transportId).toBeUndefined();
      expect(unloaded.state.units['marine-1']?.position).toEqual({ q: 5, r: 2 });
      expect(unloaded.state.units['ship-1']?.cargoUnitIds ?? []).not.toContain('marine-1');
      expect(unloaded.commandSequence).toBe((nextTurnReady.commandSequence ?? 0) + 1);
      expect(unloaded.state.civilizations[actorCivId]?.visibility.tiles['7,2']).toBe('visible');
      expect(unloaded.state.civilizations[actorCivId]?.knownCivilizations).toContain(otherCivId);
      expect(unloaded.events.some(e => e.type === 'fog:revealed')).toBe(true);
      expect(unloaded.events.some(e => e.type === 'civilization:first-contact')).toBe(true);
      assertCargoReciprocity(unloaded.state);

      // Deterministic replay of disembark command
      const replayedUnload = dispatchCommand(nextTurnReady, JSON.parse(JSON.stringify(disembarkCmd)) as GameCommand);
      expect(replayedUnload.ok).toBe(true);
      if (replayedUnload.ok) {
        expect(canonicalHash(replayedUnload.state)).toBe(canonicalHash(unloaded.state));
      }
    },
  );

  it('revalidates standing orders step-by-step via MovementCommandPort and clears stale/blocked orders without bypass', () => {
    const { state, actorCivId, otherCivId } = buildMirroredBoard('human');
    addOwnedUnit(state, actorCivId, 'journey-scout', {
      type: 'scout',
      position: { q: 2, r: 2 },
      movementPointsLeft: 3,
      automation: { mode: 'journey', destination: { q: 4, r: 2 } },
    });
    // Place an enemy on (4,2) in fog so step 1 to (3,2) succeeds and step 2 revalidates and stops!
    addOwnedUnit(state, otherCivId, 'blocker-end', { type: 'warrior', position: { q: 4, r: 2 }, movementPointsLeft: 2 });
    makeVisible(state, { q: 2, r: 2 }, actorCivId);
    makeVisible(state, { q: 3, r: 2 }, actorCivId);
    owned(state.civilizations, actorCivId).visibility.tiles['4,2'] = 'fog';

    const bus = new EventBus();
    const startSeq = state.commandSequence ?? 0;
    const afterJourney = advanceJourney(
      state,
      'journey-scout',
      { q: 4, r: 2 },
      actorCivId,
      [],
      bus,
      engineMovementCommandPort,
    );
    expect(afterJourney.units['journey-scout']?.position).toEqual({ q: 3, r: 2 });
    expect(afterJourney.commandSequence).toBe(startSeq + 1);

    // Stale standing order onto impassable ocean clears cleanly with 0 sequence increments
    const { state: staleState } = buildMirroredBoard('human');
    const staleMap = owned(staleState, 'map');
    staleMap.tiles['3,2'] = { ...fixtureValue(staleMap.tiles['3,2']), terrain: 'ocean' };
    addOwnedUnit(staleState, actorCivId, 'stale-walker', {
      type: 'warrior',
      position: { q: 2, r: 2 },
      movementPointsLeft: 2,
      automation: { mode: 'journey', destination: { q: 3, r: 2 } },
    });
    makeVisible(staleState, { q: 2, r: 2 }, actorCivId);
    makeVisible(staleState, { q: 3, r: 2 }, actorCivId);
    const staleStartSeq = staleState.commandSequence ?? 0;
    const blockedEvents: string[] = [];
    bus.on('unit:journey-blocked', ev => blockedEvents.push(ev.unitId));
    const afterStale = advanceJourney(staleState, 'stale-walker', { q: 3, r: 2 }, actorCivId, [], bus, engineMovementCommandPort);
    expect(afterStale.units['stale-walker']?.automation).toBeUndefined();
    expect(afterStale.commandSequence ?? 0).toBe(staleStartSeq);
    expect(blockedEvents).toContain('stale-walker');

    // Auto-explore routes through engineMovementCommandPort and increments commandSequence
    const { state: exploreState } = buildMirroredBoard('human');
    addOwnedUnit(exploreState, 'player', 'auto-scout', {
      type: 'scout',
      position: { q: 2, r: 2 },
      movementPointsLeft: 2,
      automation: { mode: 'auto-explore', startedTurn: exploreState.turn, lastTargets: [] },
    });
    makeVisible(exploreState, { q: 2, r: 2 }, 'player');
    const explored = applyAutoExploreOrder(exploreState, 'auto-scout', {
      bus: new EventBus(),
      movementPort: engineMovementCommandPort,
    });
    expect(explored?.ok).toBe(true);
    expect(explored?.state.commandSequence).toBe((exploreState.commandSequence ?? 0) + 1);
  });

  it('routes world actors (barbarian, minor civ, beast, pirate ship & armada relocation) through commands with actor-specific rules', () => {
    // 1. Barbarian world move via walkNpcRoute + engineMovementCommandPort
    {
      const { state } = buildMirroredBoard('human');
      placePlayerUnit(state, 'barb-1', { owner: 'barbarian', type: 'warrior', position: { q: 2, r: 2 }, movementPointsLeft: 2 });
      owned(state.civilizations, 'player').units = owned(state.civilizations, 'player').units.filter(id => id !== 'barb-1');
      const startSeq = state.commandSequence ?? 0;
      const moved = walkNpcRoute(state, 'barb-1', [{ q: 3, r: 2 }], new EventBus(), engineMovementCommandPort);
      expect(moved.units['barb-1']?.position).toEqual({ q: 3, r: 2 });
      expect(moved.commandSequence).toBe(startSeq + 1);
    }

    // 2. Beast move via unit:beast-move command (valid move succeeds, blocked tile or non-beast rejects)
    {
      const { state } = buildMirroredBoard('human');
      placePlayerUnit(state, 'beast-1', { owner: 'beasts', type: 'beast_wolf', position: { q: 2, r: 2 }, movementPointsLeft: 3 });
      owned(state.civilizations, 'player').units = owned(state.civilizations, 'player').units.filter(id => id !== 'beast-1');
      addOwnedUnit(state, 'player', 'occupied-target', { type: 'warrior', position: { q: 4, r: 2 }, movementPointsLeft: 2 });
      const frozen = freezePublishedState(state);

      // Refused: occupied tile
      const refusedOccupied = dispatchCommand(frozen, createBeastMoveCommand({
        expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
        unitId: 'beast-1',
        to: { q: 4, r: 2 },
        movementCost: 1,
        stoppedByZoneOfControl: false,
      }));
      expect(refusedOccupied.ok).toBe(false);
      if (!refusedOccupied.ok) {
        expect(refusedOccupied.reason).toBe('illegal-beast-move');
        expect(refusedOccupied.state).toBe(frozen);
      }

      // Refused: non-beast unit
      const refusedNonBeast = dispatchCommand(frozen, createBeastMoveCommand({
        expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
        unitId: 'occupied-target',
        to: { q: 3, r: 2 },
        movementCost: 1,
        stoppedByZoneOfControl: false,
      }));
      expect(refusedNonBeast.ok).toBe(false);
      if (!refusedNonBeast.ok) {
        expect(refusedNonBeast.reason).toBe('unauthorized-actor');
      }

      // Accepted: legal beast step with ZOC stop
      const movedBeast = dispatchCommand(frozen, createBeastMoveCommand({
        expectedRevision: { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 },
        unitId: 'beast-1',
        to: { q: 3, r: 2 },
        movementCost: 1,
        stoppedByZoneOfControl: true,
      }));
      expect(movedBeast.ok).toBe(true);
      if (movedBeast.ok && movedBeast.outcome.kind === 'unit:beast-move') {
        expect(movedBeast.state.units['beast-1']?.position).toEqual({ q: 3, r: 2 });
        expect(movedBeast.state.units['beast-1']?.movementPointsLeft).toBe(0);
        expect(movedBeast.commandSequence).toBe((frozen.commandSequence ?? 0) + 1);
      }
    }

    // 3. Minor civ turn injects engineMovementCommandPort cleanly
    {
      const state = createNewGame({ civType: 'england', mapSize: 'small', opponentCount: 2, seed: 'm22-world-actors', gameTitle: 'M2.2 World' });
      const minorNext = processMinorCivTurn(state, new EventBus(), engineMovementCommandPort);
      expect(minorNext.turn).toBe(state.turn);
      const pirateNext = processPiratesForCompletedRound(minorNext, new EventBus(), {
        movementPort: engineMovementCommandPort,
        relocateArmada: dispatchEnginePirateArmadaRelocate,
      });
      expect(pirateNext.state.turn).toBe(state.turn);

      // Non-existent pirate faction armada relocation rejects cleanly without advancing sequence
      const badArmada = dispatchCommand(state, createPirateArmadaRelocateCommand({
        expectedRevision: { turn: state.turn, commandSequence: state.commandSequence ?? 0 },
        factionId: 'pirate-nonexistent',
      }));
      expect(badArmada.ok).toBe(false);
      if (!badArmada.ok) {
        expect(badArmada.reason).toBe('unauthorized-actor');
        expect(badArmada.state).toBe(state);
      }
    }
  });
});

import { describe, expect, it } from 'vitest';
import type { GameState, HexCoord, HotSeatConfig } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import {
  createAttackTargetCommand,
  createBeastMoveCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createMoveUnitCommand,
  createPirateArmadaRelocateCommand,
  dispatchCommand,
  dispatchEnginePirateArmadaRelocate,
  engineCombatCommandPort,
  engineMovementCommandPort,
  type GameCommand,
} from '@/engine/commands';
import { dispatchPlayerAttackCommand, getAcceptedCommandsForSession } from '@/application/controllers/command-move-dispatch';
import { createGameSession } from '@/application/game-session';
import { handleCombatResolvedEvent } from '@/application/notifications/combat-resolved-presentation';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { executeAIUnitAttack } from '@/engine/ai/ai-unit-attack-execution';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { EventBus } from '@/kernel/event-bus';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { resolveUnitMoveIntent } from '@/systems/unit-movement-system';
import { explainMovementFailureForViewer } from '@/application/view-models/unit-movement-explainer';
import { advanceJourney } from '@/systems/unit-journey';
import { applyAutoExploreOrder } from '@/systems/auto-explore-system';
import { resolveWorldActorAttack, walkNpcRoute } from '@/systems/npc-world-actions';
import { createDiplomacyState } from '@/systems/diplomacy-state';
import { processMinorCivTurn } from '@/systems/minor-civ-system';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { assertBilateralWar, assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { workingStateOf } from '@/core/working-state';
import { createUnit } from '@/systems/unit-lifecycle';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';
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

describe('#2462 (M2.3) — unified unit:attack-target command across human, AI, and world actors', () => {
  const attackCounters = { nextUnitId: 5000, nextCityId: 5000, nextCampId: 5000, nextQuestId: 5000 };

  function buildCombatArena(options: {
    atWar?: boolean;
    visibleToPlayer?: boolean;
    visibleToAi?: boolean;
    seaAt?: readonly HexCoord[];
  } = {}) {
    const state = workingStateOf(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm23-combat-arena',
      gameTitle: 'M2.3 Combat Arena',
    }));
    state.gameId = 'm23-combat-arena-game';
    state.turn = 10;
    state.currentPlayer = 'player';
    state.units = {};
    const map = owned(state, 'map');
    map.wrapsHorizontally = false;
    map.rivers = [];
    for (const tile of Object.values(map.tiles)) {
      map.tiles[hexKey(tile.coord)] = {
        ...tile,
        terrain: 'grassland',
        elevation: 'lowland',
        owner: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        resource: null,
        hasRiver: false,
        wonder: null,
      };
    }
    for (const coord of options.seaAt ?? []) {
      const existing = map.tiles[hexKey(coord)];
      if (existing) map.tiles[hexKey(coord)] = { ...existing, terrain: 'coast' };
    }
    // Keep one distant city per civ so neither civ is eliminated during combat tests
    state.cities = {};
    for (const civId of Object.keys(state.civilizations)) {
      const civ = owned(state.civilizations, civId);
      civ.units = [];
      civ.cities = [];
      civ.visibility = { tiles: {} };
      civ.knownCivilizations = Object.keys(state.civilizations).filter(id => id !== civId);
      ownedDiplomacy(civ).atWarWith = [];
    }
    const playerCapital = foundCity('player', { q: 0, r: 0 }, state.map, attackCounters);
    const aiCapital = foundCity('ai-1', { q: 9, r: 9 }, state.map, attackCounters);
    state.cities[playerCapital.id] = playerCapital;
    state.cities[aiCapital.id] = aiCapital;
    owned(state.civilizations, 'player').cities.push(playerCapital.id);
    owned(state.civilizations, 'ai-1').cities.push(aiCapital.id);
    if (options.atWar) {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    }
    const setVisible = (civId: string) => {
      owned(owned(state.civilizations, civId), 'visibility').tiles = Object.fromEntries(
        Object.keys(state.map.tiles).map(k => [k, 'visible' as const]),
      );
    };
    if (options.visibleToPlayer !== false) setVisible('player');
    if (options.visibleToAi !== false) setVisible('ai-1');
    return state;
  }

  function spawnUnit(
    state: ReturnType<typeof buildCombatArena>,
    id: string,
    owner: string,
    type: GameState['units'][string]['type'],
    position: HexCoord,
    overrides: Partial<GameState['units'][string]> = {},
  ): void {
    const unit = createUnit(type, owner, position, attackCounters);
    state.units[id] = { ...unit, id, owner, ...overrides };
    if (state.civilizations[owner] && !owned(state.civilizations, owner).units.includes(id)) {
      owned(state.civilizations, owner).units.push(id);
    }
  }

  it('produces identical combat rolls, damage, costs, XP/rewards, and ordered events for equivalent human and AI entry points', () => {
    // 1. Survivable fight parity (human vs AI with mirrored units & identical seed/context)
    const humanArena = buildCombatArena({ atWar: true });
    spawnUnit(humanArena, 'atk', 'player', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(humanArena, 'def', 'ai-1', 'swordsman', { q: 4, r: 3 }, { health: 100 });

    const aiArena = buildCombatArena({ atWar: true });
    spawnUnit(aiArena, 'atk', 'ai-1', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(aiArena, 'def', 'player', 'swordsman', { q: 4, r: 3 }, { health: 100 });

    const humanRes = dispatchCommand(freezePublishedState(humanArena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanArena.turn, commandSequence: humanArena.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    const aiRes = dispatchCommand(freezePublishedState(aiArena), createAttackTargetCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiArena.turn, commandSequence: aiArena.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));

    expect(humanRes.ok).toBe(true);
    expect(aiRes.ok).toBe(true);
    if (!humanRes.ok || !aiRes.ok) return;
    if (humanRes.outcome.kind !== 'unit:attack-target' || aiRes.outcome.kind !== 'unit:attack-target') return;

    expect(humanRes.outcome.combatResult.attackerDamage).toBe(aiRes.outcome.combatResult.attackerDamage);
    expect(humanRes.outcome.combatResult.defenderDamage).toBe(aiRes.outcome.combatResult.defenderDamage);
    expect(humanRes.outcome.combatResult.attackerSurvived).toBe(true);
    expect(humanRes.outcome.combatResult.defenderSurvived).toBe(true);
    expect(humanRes.state.units.atk?.health).toBe(aiRes.state.units.atk?.health);
    expect(humanRes.state.units.def?.health).toBe(aiRes.state.units.def?.health);
    expect(humanRes.state.units.atk?.hasActed).toBe(true);
    expect(aiRes.state.units.atk?.hasActed).toBe(true);
    expect(humanRes.state.units.atk?.movementPointsLeft).toBe(0);
    expect(aiRes.state.units.atk?.movementPointsLeft).toBe(0);
    expect(humanRes.commandSequence).toBe(aiRes.commandSequence);
    expect(humanRes.state.rngState).toEqual(aiRes.state.rngState);
    expect(humanRes.events.map(e => e.type)).toEqual(aiRes.events.map(e => e.type));
    expect(humanRes.events.some(e => e.type === 'combat:resolved')).toBe(true);

    // 2. Kill fight parity (including XP, gold reward, defender removal, and deterministic replay)
    const humanKill = buildCombatArena({ atWar: true });
    spawnUnit(humanKill, 'atk', 'player', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(humanKill, 'def', 'ai-1', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(humanKill, 'spare-ai', 'ai-1', 'warrior', { q: 8, r: 8 });
    spawnUnit(humanKill, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });

    const aiKill = buildCombatArena({ atWar: true });
    spawnUnit(aiKill, 'atk', 'ai-1', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(aiKill, 'def', 'player', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(aiKill, 'spare-ai', 'ai-1', 'warrior', { q: 8, r: 8 });
    spawnUnit(aiKill, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });

    const hKillCmd = createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanKill.turn, commandSequence: humanKill.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    });
    const aKillCmd = createAttackTargetCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiKill.turn, commandSequence: aiKill.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    });
    const hKillRes = dispatchCommand(freezePublishedState(humanKill), hKillCmd);
    const hKillReplay = dispatchCommand(freezePublishedState(humanKill), JSON.parse(JSON.stringify(hKillCmd)) as GameCommand);
    const aKillRes = dispatchCommand(freezePublishedState(aiKill), aKillCmd);

    expect(hKillRes.ok).toBe(true);
    expect(hKillReplay.ok).toBe(true);
    expect(aKillRes.ok).toBe(true);
    if (!hKillRes.ok || !hKillReplay.ok || !aKillRes.ok) return;
    if (hKillRes.outcome.kind !== 'unit:attack-target' || aKillRes.outcome.kind !== 'unit:attack-target') return;

    expect(canonicalHash(hKillReplay.state)).toBe(canonicalHash(hKillRes.state));
    expect(hKillRes.outcome.defenderDefeated).toBe(true);
    expect(aKillRes.outcome.defenderDefeated).toBe(true);
    expect(hKillRes.state.units.def).toBeUndefined();
    expect(aKillRes.state.units.def).toBeUndefined();
    expect(hKillRes.state.units.atk?.experience).toBe(aKillRes.state.units.atk?.experience);
    expect(hKillRes.outcome.rewards[0]?.experienceAwarded).toBe(aKillRes.outcome.rewards[0]?.experienceAwarded);
    expect(hKillRes.outcome.rewards[0]?.goldAwarded).toBe(aKillRes.outcome.rewards[0]?.goldAwarded);
    expect(hKillRes.events.map(e => e.type)).toEqual(aKillRes.events.map(e => e.type));
    expect(hKillRes.events.map(e => e.type)).toEqual(['combat:resolved', 'combat:reward-earned']);

    // 3. Counter-kill parity (weak attacker dies on retaliation; defender earns reward)
    const humanCounter = buildCombatArena({ atWar: true });
    spawnUnit(humanCounter, 'atk', 'player', 'warrior', { q: 3, r: 3 }, { health: 1 });
    spawnUnit(humanCounter, 'def', 'ai-1', 'swordsman', { q: 4, r: 3 }, { health: 100 });
    spawnUnit(humanCounter, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });

    const aiCounter = buildCombatArena({ atWar: true });
    spawnUnit(aiCounter, 'atk', 'ai-1', 'warrior', { q: 3, r: 3 }, { health: 1 });
    spawnUnit(aiCounter, 'def', 'player', 'swordsman', { q: 4, r: 3 }, { health: 100 });
    spawnUnit(aiCounter, 'spare-ai', 'ai-1', 'warrior', { q: 8, r: 8 });

    const hCounterRes = dispatchCommand(freezePublishedState(humanCounter), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanCounter.turn, commandSequence: humanCounter.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    const aCounterRes = dispatchCommand(freezePublishedState(aiCounter), createAttackTargetCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiCounter.turn, commandSequence: aiCounter.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    expect(hCounterRes.ok).toBe(true);
    expect(aCounterRes.ok).toBe(true);
    if (!hCounterRes.ok || !aCounterRes.ok) return;
    if (hCounterRes.outcome.kind !== 'unit:attack-target' || aCounterRes.outcome.kind !== 'unit:attack-target') return;

    expect(hCounterRes.outcome.attackerDefeated).toBe(true);
    expect(aCounterRes.outcome.attackerDefeated).toBe(true);
    expect(hCounterRes.state.units.atk).toBeUndefined();
    expect(aCounterRes.state.units.atk).toBeUndefined();
    expect(hCounterRes.state.units.def?.experience).toBe(aCounterRes.state.units.def?.experience);
  });

  it('rejects hidden targets, stale/repeat inputs, neutral attacks without war authorization, and atomically rolls back failed war-authorized attacks', () => {
    // 1. Hidden target (tile not visible)
    const hidden = buildCombatArena({ atWar: true, visibleToPlayer: false, visibleToAi: false });
    spawnUnit(hidden, 'atk', 'player', 'swordsman', { q: 3, r: 3 });
    spawnUnit(hidden, 'def', 'ai-1', 'warrior', { q: 4, r: 3 });
    const hiddenFrozen = freezePublishedState(hidden);
    const hiddenRes = dispatchCommand(hiddenFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hiddenFrozen.turn, commandSequence: hiddenFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    expect(hiddenRes.ok).toBe(false);
    if (!hiddenRes.ok) {
      expect(hiddenRes.reason).toBe('illegal-attack');
      expect(hiddenRes.attackRejection?.reason).toBe('not-visible');
      expect(hiddenRes.state).toBe(hiddenFrozen);
      expect(hiddenRes.events).toEqual([]);
    }

    // 2. Neutral denial without explicit war authorization (human and AI both refused; no war declared)
    const neutral = buildCombatArena({ atWar: false });
    spawnUnit(neutral, 'atk', 'player', 'swordsman', { q: 3, r: 3 });
    spawnUnit(neutral, 'def', 'ai-1', 'warrior', { q: 4, r: 3 });
    const neutralFrozen = freezePublishedState(neutral);
    const refusedNeutral = dispatchCommand(neutralFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: neutralFrozen.turn, commandSequence: neutralFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    expect(refusedNeutral.ok).toBe(false);
    if (!refusedNeutral.ok) {
      expect(refusedNeutral.reason).toBe('illegal-attack');
      expect(refusedNeutral.attackRejection?.reason).toBe('not-hostile');
      expect(refusedNeutral.state).toBe(neutralFrozen);
      expect(refusedNeutral.events).toEqual([]);
    }
    assertBilateralWar(neutralFrozen);

    // 3. AI cannot pass authorizeWarDeclaration: true
    const aiAuthRefused = dispatchCommand(neutralFrozen, createAttackTargetCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: neutralFrozen.turn, commandSequence: neutralFrozen.commandSequence ?? 0 },
      attackerId: 'def',
      targetUnitId: 'atk',
      authorizeWarDeclaration: true,
    }));
    expect(aiAuthRefused.ok).toBe(false);
    if (!aiAuthRefused.ok) {
      expect(aiAuthRefused.reason).toBe('unauthorized-actor');
      expect(aiAuthRefused.state).toBe(neutralFrozen);
    }

    // 4. Atomic rollback: authorizeWarDeclaration on an out-of-range neutral target leaves NO war declared
    const outOfRangeNeutral = buildCombatArena({ atWar: false });
    spawnUnit(outOfRangeNeutral, 'atk', 'player', 'swordsman', { q: 2, r: 2 });
    spawnUnit(outOfRangeNeutral, 'def', 'ai-1', 'warrior', { q: 6, r: 6 });
    const oorFrozen = freezePublishedState(outOfRangeNeutral);
    const oorRes = dispatchCommand(oorFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: oorFrozen.turn, commandSequence: oorFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
      authorizeWarDeclaration: true,
    }));
    expect(oorRes.ok).toBe(false);
    if (!oorRes.ok) {
      expect(oorRes.reason).toBe('illegal-attack');
      expect(oorRes.attackRejection?.reason).toBe('out-of-range');
      expect(oorRes.state).toBe(oorFrozen);
      expect(oorRes.state.civilizations.player?.diplomacy.atWarWith).toEqual([]);
      expect(oorRes.events).toEqual([]);
    }

    // 5. Explicit human war authorization on legal adjacent neutral target atomically declares bilateral war + fights
    const authWarRes = dispatchCommand(neutralFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: neutralFrozen.turn, commandSequence: neutralFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
      authorizeWarDeclaration: true,
    }));
    expect(authWarRes.ok).toBe(true);
    if (!authWarRes.ok) return;
    expect(authWarRes.state.civilizations.player?.diplomacy.atWarWith).toContain('ai-1');
    expect(authWarRes.state.civilizations['ai-1']?.diplomacy.atWarWith).toContain('player');
    assertBilateralWar(authWarRes.state);
    expect(authWarRes.events.some(e => e.type === 'diplomacy:war-declared')).toBe(true);
    expect(authWarRes.events.some(e => e.type === 'combat:resolved')).toBe(true);

    // 6. Repeat input (same revision -> stale-revision; refreshed revision on acted unit -> no-action-points; dead target -> unknown-unit)
    const staleRepeat = dispatchCommand(authWarRes.state, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: neutralFrozen.turn, commandSequence: neutralFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    expect(staleRepeat.ok).toBe(false);
    if (!staleRepeat.ok) expect(staleRepeat.reason).toBe('stale-revision');

    const actedRepeat = dispatchCommand(authWarRes.state, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: authWarRes.state.turn, commandSequence: authWarRes.commandSequence },
      attackerId: 'atk',
      targetUnitId: 'def',
    }));
    expect(actedRepeat.ok).toBe(false);
    if (!actedRepeat.ok) {
      expect(actedRepeat.reason).toBe('illegal-attack');
      expect(actedRepeat.attackRejection?.reason).toBe('no-action-points');
    }

    const unknownTarget = dispatchCommand(neutralFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: neutralFrozen.turn, commandSequence: neutralFrozen.commandSequence ?? 0 },
      attackerId: 'atk',
      targetUnitId: 'unit-gone',
    }));
    expect(unknownTarget.ok).toBe(false);
    if (!unknownTarget.ok) expect(unknownTarget.reason).toBe('unknown-unit');
  });

  it('executes embarked assaults atomically with cargo detachment for human and AI, preserving cargo on rejection', () => {
    const seaCoord = { q: 3, r: 3 };
    const shoreCoord = { q: 4, r: 3 };

    const arena = buildCombatArena({ atWar: true, seaAt: [seaCoord] });
    spawnUnit(arena, 'ship-1', 'player', 'transport', seaCoord, { cargoUnitIds: ['marine-1'] });
    spawnUnit(arena, 'marine-1', 'player', 'swordsman', seaCoord, { transportId: 'ship-1', health: 100 });
    spawnUnit(arena, 'shore-def', 'ai-1', 'warrior', shoreCoord, { health: 10 });
    spawnUnit(arena, 'spare-ai', 'ai-1', 'warrior', { q: 8, r: 8 });
    assertCargoReciprocity(arena);

    // Rejected embarked assault (target out of range) leaves cargo still aboard ship-1
    const badEmbarked = dispatchCommand(freezePublishedState(arena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: arena.turn, commandSequence: arena.commandSequence ?? 0 },
      attackerId: 'marine-1',
      targetUnitId: 'spare-ai',
      embarkedAssault: true,
    }));
    expect(badEmbarked.ok).toBe(false);
    if (!badEmbarked.ok) {
      expect(badEmbarked.state.units['marine-1']?.transportId).toBe('ship-1');
      expect(badEmbarked.state.units['ship-1']?.cargoUnitIds).toEqual(['marine-1']);
      assertCargoReciprocity(badEmbarked.state);
    }

    // Accepted embarked assault detaches cargo and fights in one atomic step
    const okEmbarked = dispatchCommand(freezePublishedState(arena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: arena.turn, commandSequence: arena.commandSequence ?? 0 },
      attackerId: 'marine-1',
      targetUnitId: 'shore-def',
      embarkedAssault: true,
    }));
    expect(okEmbarked.ok).toBe(true);
    if (!okEmbarked.ok) return;
    expect(okEmbarked.state.units['marine-1']?.transportId).toBeUndefined();
    expect(okEmbarked.state.units['ship-1']?.cargoUnitIds ?? []).toEqual([]);
    expect(okEmbarked.state.units['shore-def']).toBeUndefined();
    assertCargoReciprocity(okEmbarked.state);
  });

  it('routes world actors (barbarian, beast, stampede trample, minor-civ scuffle) through unit:attack-target and rejects unauthorized world rules', () => {
    // 1. Barbarian world actor via resolveWorldActorAttack + engineCombatCommandPort (survivable + kill)
    const barbArena = buildCombatArena();
    spawnUnit(barbArena, 'barb-1', 'barbarian', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(barbArena, 'victim-1', 'player', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(barbArena, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });
    const barbBus = new EventBus();
    const barbEvents: string[] = [];
    barbBus.on('combat:resolved', () => barbEvents.push('combat:resolved'));
    const afterBarb = resolveWorldActorAttack(barbArena, 'barb-1', 'victim-1', barbBus, engineCombatCommandPort);
    expect(afterBarb.units['victim-1']).toBeUndefined();
    expect(afterBarb.commandSequence).toBe((barbArena.commandSequence ?? 0) + 1);
    expect(barbEvents).toEqual(['combat:resolved']);

    // 2. Beast world actor (survivable fight & kill; non-world actor rejected)
    const beastArena = buildCombatArena();
    spawnUnit(beastArena, 'beast-1', 'beasts', 'beast_wolf', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(beastArena, 'target-1', 'player', 'swordsman', { q: 4, r: 3 }, { health: 100 });
    const badWorldRule = dispatchCommand(freezePublishedState(beastArena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: beastArena.turn, commandSequence: beastArena.commandSequence ?? 0 },
      attackerId: 'target-1',
      targetUnitId: 'beast-1',
      worldRule: 'beast',
    }));
    expect(badWorldRule.ok).toBe(false);
    if (!badWorldRule.ok) expect(badWorldRule.reason).toBe('unauthorized-actor');

    const beastHit = dispatchCommand(freezePublishedState(beastArena), createAttackTargetCommand({
      actor: { kind: 'world' },
      expectedRevision: { turn: beastArena.turn, commandSequence: beastArena.commandSequence ?? 0 },
      attackerId: 'beast-1',
      targetUnitId: 'target-1',
      worldRule: 'beast',
    }));
    expect(beastHit.ok).toBe(true);
    if (beastHit.ok) {
      expect(beastHit.commandSequence).toBe((beastArena.commandSequence ?? 0) + 1);
      expect(beastHit.events.some(e => e.type === 'combat:resolved')).toBe(true);
    }

    // 3. Stampede trample world rule
    const stampedeArena = buildCombatArena();
    spawnUnit(stampedeArena, 'herd-1', CRISIS_FORCE_OWNER, 'warrior', { q: 3, r: 3 }, { health: 100, combatStrengthOverride: 30 });
    stampedeArena.crisisForces = {
      'stampede-test': {
        id: 'stampede-test',
        targetCivId: 'player',
        unitIds: ['herd-1'],
        createdTurn: stampedeArena.turn,
        severity: 'standard',
      },
    };
    spawnUnit(stampedeArena, 'blocker-1', 'player', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(stampedeArena, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });
    const trampleRes = dispatchCommand(freezePublishedState(stampedeArena), createAttackTargetCommand({
      actor: { kind: 'world' },
      expectedRevision: { turn: stampedeArena.turn, commandSequence: stampedeArena.commandSequence ?? 0 },
      attackerId: 'herd-1',
      targetUnitId: 'blocker-1',
      worldRule: 'stampede-trample',
      stampedeTargetCivId: 'player',
    }));
    expect(trampleRes.ok).toBe(true);
    if (trampleRes.ok) {
      expect(trampleRes.state.units['blocker-1']).toBeUndefined();
      expect(trampleRes.commandSequence).toBe((stampedeArena.commandSequence ?? 0) + 1);
    }

    // 4. Minor-civ scuffle world rule (non-lethal >= 1 HP clamp + minor-civ:scuffle event)
    const scuffleArena = buildCombatArena();
    const mcCityA = foundCity('mc-alpha', { q: 2, r: 2 }, scuffleArena.map, attackCounters);
    const mcCityB = foundCity('mc-beta', { q: 5, r: 2 }, scuffleArena.map, attackCounters);
    scuffleArena.cities[mcCityA.id] = mcCityA;
    scuffleArena.cities[mcCityB.id] = mcCityB;
    spawnUnit(scuffleArena, 'mc-unit-a', 'mc-alpha', 'swordsman', { q: 3, r: 2 }, { health: 100 });
    spawnUnit(scuffleArena, 'mc-unit-b', 'mc-beta', 'warrior', { q: 4, r: 2 }, { health: 1 });
    scuffleArena.minorCivs = {
      'mc-alpha': {
        id: 'mc-alpha', definitionId: 'sparta', cityId: mcCityA.id, units: ['mc-unit-a'],
        diplomacy: createDiplomacyState(['player', 'ai-1'], 'mc-alpha', 0),
        activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
        regionalGrievanceByCiv: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1, foundedTurn: 1,
      },
      'mc-beta': {
        id: 'mc-beta', definitionId: 'syracuse', cityId: mcCityB.id, units: ['mc-unit-b'],
        diplomacy: createDiplomacyState(['player', 'ai-1'], 'mc-beta', 0),
        activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
        regionalGrievanceByCiv: {}, isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1, foundedTurn: 1,
      },
    };
    const scuffleRes = dispatchCommand(freezePublishedState(scuffleArena), createAttackTargetCommand({
      actor: { kind: 'world' },
      expectedRevision: { turn: scuffleArena.turn, commandSequence: scuffleArena.commandSequence ?? 0 },
      attackerId: 'mc-unit-a',
      targetUnitId: 'mc-unit-b',
      worldRule: 'minor-civ-scuffle',
    }));
    expect(scuffleRes.ok).toBe(true);
    if (scuffleRes.ok) {
      expect(scuffleRes.state.units['mc-unit-b']?.health).toBe(1);
      expect(scuffleRes.events.some(e => e.type === 'minor-civ:scuffle')).toBe(true);
      expect(scuffleRes.commandSequence).toBe((scuffleArena.commandSequence ?? 0) + 1);
    }
  });

  it('connects accepted attacks to presentation only after commit, isolates observer failures, and exposes zero transient events on a discarded round', () => {
    const arena = buildCombatArena({ atWar: true });
    spawnUnit(arena, 'atk', 'player', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(arena, 'def', 'ai-1', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(arena, 'spare-ai', 'ai-1', 'warrior', { q: 8, r: 8 });
    spawnUnit(arena, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });

    const bus = new EventBus();
    const session = createGameSession(freezePublishedState(arena));
    const visualCalls: string[] = [];
    const notifications: string[] = [];

    // Throwing observer BEFORE healthy presentation observer must not prevent healthy observer or corrupt state
    bus.on('combat:resolved', () => {
      throw new Error('simulated broken observer');
    });
    bus.on('combat:resolved', event => {
      handleCombatResolvedEvent(session.getState(), event, {
        isPresentationSuppressed: () => false,
        applyVisual: result => visualCalls.push(`${result.attackerId}->${result.defenderId}`),
        appendNotification: (_civId, message) => notifications.push(message),
      });
    });

    // Rejected attack fires ZERO visuals/notifications and records ZERO commands
    const rejected = dispatchPlayerAttackCommand({ session, bus }, {
      attackerId: 'atk',
      targetUnitId: 'spare-ai', // out of range
    });
    expect(rejected.ok).toBe(false);
    expect(visualCalls).toEqual([]);
    expect(notifications).toEqual([]);
    expect(getAcceptedCommandsForSession(session)).toHaveLength(0);

    // Accepted attack commits state, records replayable command, and runs healthy observer despite throwing sibling
    const accepted = dispatchPlayerAttackCommand({ session, bus }, {
      attackerId: 'atk',
      targetUnitId: 'def',
    });
    expect(accepted.ok).toBe(true);
    expect(session.getState().units.def).toBeUndefined();
    expect(getAcceptedCommandsForSession(session)).toHaveLength(1);
    expect(visualCalls).toEqual(['atk->def']);
    expect(notifications.length).toBeGreaterThan(0);

    // Discarded round: an AI attack executes during `majors`, then `world` throws — live bus receives ZERO combat events
    const roundArena = buildCombatArena({ atWar: true });
    spawnUnit(roundArena, 'ai-atk', 'ai-1', 'swordsman', { q: 3, r: 3 }, { health: 100 });
    spawnUnit(roundArena, 'pl-def', 'player', 'warrior', { q: 4, r: 3 }, { health: 5 });
    spawnUnit(roundArena, 'spare-pl', 'player', 'warrior', { q: 9, r: 9 });
    const roundBus = new EventBus();
    const leakedEvents: string[] = [];
    roundBus.on('combat:resolved', () => leakedEvents.push('combat:resolved'));
    roundBus.on('combat:reward-earned', () => leakedEvents.push('combat:reward-earned'));

    const discarded = runCompletedRound(roundArena, roundBus, {
      improvements: s => s,
      majors: (s, eb) => executeAIUnitAttack(s, 'ai-atk', 'pl-def', 'ai-1', eb).state,
      world: () => {
        throw new Error('simulated round failure');
      },
    });
    expect(discarded.ok).toBe(false);
    expect(discarded.state.units['pl-def']).toBeDefined();
    expect(leakedEvents).toEqual([]);
  });
});

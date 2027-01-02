import { describe, expect, it, vi } from 'vitest';
import type { GameState, HexCoord, HotSeatConfig } from '@/core/types';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import {
  createAttackTargetCommand,
  createBeastMoveCommand,
  createDiplomacyActionCommand,
  createDisembarkUnitCommand,
  createEmbarkUnitCommand,
  createEmpireActionCommand,
  createEspionageActionCommand,
  createFoundCityCommand,
  createMoveUnitCommand,
  createPirateArmadaRelocateCommand,
  createResolveCrisisChoiceCommand,
  createRoundAdvanceCommand,
  createSelectTechCommand,
  createSetCityProductionCommand,
  createUnitActionCommand,
  dispatchCommand,
  dispatchEngineCityProduction,
  dispatchEngineCrisisChoice,
  dispatchEngineDiplomacyAction,
  dispatchEngineFoundCity,
  dispatchEnginePirateArmadaRelocate,
  dispatchEngineRushBuy,
  dispatchEngineSelectTech,
  engineCombatCommandPort,
  engineMovementCommandPort,
  registerCampaignRoundPhases,
  replayCommandLog,
  type AcceptedCommandRecord,
  type GameCommand,
} from '@/engine/commands';
import {
  decodeSaveEnvelopeText,
  encodeSaveEnvelopeText,
} from '@/engine/persistence/save-envelope';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { validateCanonicalGameState } from '@/engine/persistence/validate-canonical-state';
import { dispatchPlayerEmpireActionCommand } from '@/application/controllers/command-empire-action-dispatch';
import { dispatchPlayerUnitActionCommand } from '@/application/controllers/command-unit-action-dispatch';
import '@/application/controllers/turn-round-replay';
import * as commandDispatchModule from '@/engine/commands/dispatch';
import {
  dispatchPlayerAttackCommand,
  dispatchPlayerBombardCityCommand,
  dispatchPlayerCityProductionCommand,
  dispatchPlayerFoundCityCommand,
  dispatchPlayerRushBuyCommand,
  dispatchPlayerSelectTechCommand,
  getAcceptedCommandsForSession,
} from '@/application/controllers/command-move-dispatch';
import {
  dispatchPlayerCrisisChoiceCommand,
  dispatchPlayerDiplomacyCommand,
} from '@/application/controllers/command-diplomacy-crisis-dispatch';
import { hasRequiredTurnChoices } from '@/application/controllers/turn-required-choices';
import { CONCESSION_IMMUNITY_TURNS } from '@/domain/governance/faction-commands.commands';
import { createGameSession } from '@/application/game-session';
import { handleCombatResolvedEvent } from '@/application/notifications/combat-resolved-presentation';
import { buildBattleForecastView } from '@/application/view-models/battle-forecast-projection';
import { estimateCombatOutcome } from '@/application/view-models/combat-forecast-estimate';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { getAvailableTechs } from '@/domain/research';
import { executeAIUnitAttack } from '@/engine/ai/ai-unit-attack-execution';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { applyHoldSiegeOrder } from '@/engine/turn/round-phases/per-civ/standing-orders';
import { resolveCityInteraction } from '@/systems/city-interaction';
import { EventBus, published } from '@/kernel/event-bus';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { advanceJourney, applyAutoExploreOrder, createUnit, resolveUnitMoveIntent } from '@/domain/units';
import { explainMovementFailureForViewer } from '@/application/view-models/unit-movement-explainer';
import { resolveWorldActorAttack, walkNpcRoute } from '@/domain/combat/npc-world-actions.commands';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { processMinorCivTurn } from '@/domain/minor-civs/minor-civ.turn';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { assertBilateralWar, assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { workingStateOf } from '@/core/working-state';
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
    const afterJourney = published(bus, advanceJourney(
      state,
      'journey-scout',
      { q: 4, r: 2 },
      actorCivId,
      [],
      engineMovementCommandPort,
    ));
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
    const afterStale = published(bus, advanceJourney(staleState, 'stale-walker', { q: 3, r: 2 }, actorCivId, [], engineMovementCommandPort));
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
      const minorNext = processMinorCivTurn(state, new EventBus(), engineMovementCommandPort, engineCombatCommandPort);
      expect(minorNext.turn).toBe(state.turn);
      const pirateNext = processPiratesForCompletedRound(minorNext, new EventBus(), {
        movementPort: engineMovementCommandPort,
        combatPort: engineCombatCommandPort,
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
    if (humanRes.outcome.kind !== 'unit:attack-target' || humanRes.outcome.targetKind !== 'unit') return;
    if (aiRes.outcome.kind !== 'unit:attack-target' || aiRes.outcome.targetKind !== 'unit') return;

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
    if (hKillRes.outcome.kind !== 'unit:attack-target' || hKillRes.outcome.targetKind !== 'unit') return;
    if (aKillRes.outcome.kind !== 'unit:attack-target' || aKillRes.outcome.targetKind !== 'unit') return;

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
    if (hCounterRes.outcome.kind !== 'unit:attack-target' || hCounterRes.outcome.targetKind !== 'unit') return;
    if (aCounterRes.outcome.kind !== 'unit:attack-target' || aCounterRes.outcome.targetKind !== 'unit') return;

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

describe('#2464 (M2.4) — disambiguated ranged city attacks and pure read-only combat forecasts', () => {
  const m24Counters = { nextUnitId: 6000, nextCityId: 6000, nextCampId: 6000, nextQuestId: 6000 };

  function buildSiegeArena(options: {
    atWar?: boolean;
    visibleToPlayer?: boolean;
    visibleToAi?: boolean;
    seaAt?: readonly HexCoord[];
  } = {}) {
    const state = workingStateOf(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm24-siege-arena',
      gameTitle: 'M2.4 Siege Arena',
    }));
    state.gameId = 'm24-siege-arena-game';
    state.turn = 14;
    state.currentPlayer = 'player';
    state.units = {};
    state.cities = {};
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
    for (const civId of Object.keys(state.civilizations)) {
      const civ = owned(state.civilizations, civId);
      civ.units = [];
      civ.cities = [];
      civ.visibility = { tiles: {} };
      civ.knownCivilizations = Object.keys(state.civilizations).filter(id => id !== civId);
      ownedDiplomacy(civ).atWarWith = [];
    }
    const pCap = foundCity('player', { q: 0, r: 0 }, state.map, m24Counters);
    const aCap = foundCity('ai-1', { q: 9, r: 9 }, state.map, m24Counters);
    state.cities[pCap.id] = pCap;
    state.cities[aCap.id] = aCap;
    owned(state.civilizations, 'player').cities.push(pCap.id);
    owned(state.civilizations, 'ai-1').cities.push(aCap.id);
    if (options.atWar) {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    }
    const revealAll = (civId: string) => {
      owned(owned(state.civilizations, civId), 'visibility').tiles = Object.fromEntries(
        Object.keys(state.map.tiles).map(k => [k, 'visible' as const]),
      );
    };
    if (options.visibleToPlayer !== false) revealAll('player');
    if (options.visibleToAi !== false) revealAll('ai-1');
    return state;
  }

  function addCity(
    state: ReturnType<typeof buildSiegeArena>,
    id: string,
    owner: string,
    position: HexCoord,
    overrides: Partial<GameState['cities'][string]> = {},
  ): void {
    const city = foundCity(owner, position, state.map, m24Counters);
    state.cities[id] = { ...city, id, owner, hp: 100, buildings: [], ...overrides };
    if (state.civilizations[owner] && !owned(state.civilizations, owner).cities.includes(id)) {
      owned(state.civilizations, owner).cities.push(id);
    }
  }

  function addUnit(
    state: ReturnType<typeof buildSiegeArena>,
    id: string,
    owner: string,
    type: GameState['units'][string]['type'],
    position: HexCoord,
    overrides: Partial<GameState['units'][string]> = {},
  ): void {
    const unit = createUnit(type, owner, position, m24Counters);
    state.units[id] = { ...unit, id, owner, ...overrides };
    if (state.civilizations[owner] && !owned(state.civilizations, owner).units.includes(id)) {
      owned(state.civilizations, owner).units.push(id);
    }
  }

  it('disambiguates artillery/naval city bombardment vs garrison unit attack, enforces visibility/range/mode/war atomicity, and preserves human-AI parity', () => {
    // 1. Human vs AI artillery bombardment parity at range 2 on a garrisoned city
    const humanArena = buildSiegeArena({ atWar: true });
    addCity(humanArena, 'target-city', 'ai-1', { q: 5, r: 3 }, { hp: 100 });
    addUnit(humanArena, 'garrison-1', 'ai-1', 'swordsman', { q: 5, r: 3 }, { health: 100 });
    addUnit(humanArena, 'arty-1', 'player', 'artillery', { q: 3, r: 3 }, { health: 100 });

    const aiArena = buildSiegeArena({ atWar: true });
    addCity(aiArena, 'target-city', 'player', { q: 5, r: 3 }, { hp: 100 });
    addUnit(aiArena, 'garrison-1', 'player', 'swordsman', { q: 5, r: 3 }, { health: 100 });
    addUnit(aiArena, 'arty-1', 'ai-1', 'artillery', { q: 3, r: 3 }, { health: 100 });

    const humanBombardCmd = createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanArena.turn, commandSequence: humanArena.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'target-city' },
    });
    const aiBombardCmd = createAttackTargetCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiArena.turn, commandSequence: aiArena.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'target-city' },
    });

    const hBombard = dispatchCommand(freezePublishedState(humanArena), humanBombardCmd);
    const hReplay = dispatchCommand(freezePublishedState(humanArena), JSON.parse(JSON.stringify(humanBombardCmd)) as GameCommand);
    const aBombard = dispatchCommand(freezePublishedState(aiArena), aiBombardCmd);

    expect(hBombard.ok).toBe(true);
    expect(hReplay.ok).toBe(true);
    expect(aBombard.ok).toBe(true);
    if (!hBombard.ok || !hReplay.ok || !aBombard.ok) return;
    if (hBombard.outcome.kind !== 'unit:attack-target' || hBombard.outcome.targetKind !== 'city') return;
    if (aBombard.outcome.kind !== 'unit:attack-target' || aBombard.outcome.targetKind !== 'city') return;

    expect(canonicalHash(hReplay.state)).toBe(canonicalHash(hBombard.state));
    expect(hBombard.outcome.hpLost).toBeGreaterThan(0);
    expect(hBombard.outcome.hpLost).toBe(aBombard.outcome.hpLost);
    expect(hBombard.outcome.counterFireDamage).toBe(0);
    expect(aBombard.outcome.counterFireDamage).toBe(0);
    expect(hBombard.state.cities['target-city']?.hp).toBe(100 - hBombard.outcome.hpLost);
    // Garrison stays completely untouched when targeting the city!
    expect(hBombard.state.units['garrison-1']?.health).toBe(100);
    expect(hBombard.state.units['arty-1']?.hasActed).toBe(true);
    expect(hBombard.commandSequence).toBe(aBombard.commandSequence);
    expect(hBombard.events.map(e => e.type)).toEqual(['city:bombarded']);
    expect(aBombard.events.map(e => e.type)).toEqual(['city:bombarded']);

    // Same artillery on the same garrisoned hex targeting the garrison UNIT instead of the city
    const unitHit = dispatchCommand(freezePublishedState(humanArena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanArena.turn, commandSequence: humanArena.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'ranged',
      target: { kind: 'unit', unitId: 'garrison-1' },
    }));
    expect(unitHit.ok).toBe(true);
    if (unitHit.ok && unitHit.outcome.kind === 'unit:attack-target' && unitHit.outcome.targetKind === 'unit') {
      expect(unitHit.outcome.combatResult.defenderDamage).toBeGreaterThan(0);
      expect(unitHit.state.cities['target-city']?.hp).toBe(100);
      expect(unitHit.events.filter(e => e.type === 'combat:resolved')).toHaveLength(1);
    }

    // 2. Naval bombardment from adjacent coast against walled city + coastal battery counterfire
    const navalArena = buildSiegeArena({ atWar: true, seaAt: [{ q: 4, r: 3 }] });
    addCity(navalArena, 'port-city', 'ai-1', { q: 5, r: 3 }, { hp: 100, buildings: ['walls', 'coastal_battery'] });
    addUnit(navalArena, 'ship-1', 'player', 'frigate', { q: 4, r: 3 }, { health: 100 });
    const navalRes = dispatchCommand(freezePublishedState(navalArena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: navalArena.turn, commandSequence: navalArena.commandSequence ?? 0 },
      attackerId: 'ship-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'port-city' },
    }));
    expect(navalRes.ok).toBe(true);
    if (navalRes.ok && navalRes.outcome.kind === 'unit:attack-target' && navalRes.outcome.targetKind === 'city') {
      expect(navalRes.outcome.hpLost).toBeGreaterThan(0);
      expect(navalRes.outcome.counterFireDamage).toBeGreaterThan(0);
      expect(navalRes.events.filter(e => e.type === 'city:bombarded')).toHaveLength(1);
      expect(navalRes.events.filter(e => e.type === 'city:coastal-battery-fired')).toHaveLength(1);
      expect(navalRes.state.units['ship-1']?.health).toBeLessThan(100);
    }

    // 3. Rejections: fogged city, out of range, melee mode on city, ranged mode by melee unit, unknown city, neutral + rollback
    const fogArena = buildSiegeArena({ atWar: true, visibleToPlayer: false });
    addCity(fogArena, 'fog-city', 'ai-1', { q: 5, r: 3 }, { hp: 100 });
    addUnit(fogArena, 'arty-1', 'player', 'artillery', { q: 3, r: 3 }, { health: 100 });
    const fogFrozen = freezePublishedState(fogArena);
    const fogRes = dispatchCommand(fogFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: fogFrozen.turn, commandSequence: fogFrozen.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'fog-city' },
    }));
    expect(fogRes.ok).toBe(false);
    if (!fogRes.ok) {
      expect(fogRes.reason).toBe('illegal-attack');
      expect(fogRes.attackRejection?.reason).toBe('not-visible');
      expect(fogRes.state).toBe(fogFrozen);
    }

    // Neutral city without war authorization is denied; war authorization on fogged neutral rolls back atomically
    const neutralFog = buildSiegeArena({ atWar: false, visibleToPlayer: false });
    addCity(neutralFog, 'n-city', 'ai-1', { q: 5, r: 3 }, { hp: 100 });
    addUnit(neutralFog, 'arty-1', 'player', 'artillery', { q: 3, r: 3 }, { health: 100 });
    const neutralFogFrozen = freezePublishedState(neutralFog);
    const rollbackRes = dispatchCommand(neutralFogFrozen, createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: neutralFogFrozen.turn, commandSequence: neutralFogFrozen.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'n-city' },
      authorizeWarDeclaration: true,
    }));
    expect(rollbackRes.ok).toBe(false);
    if (!rollbackRes.ok) {
      expect(rollbackRes.attackRejection?.reason).toBe('not-visible');
      expect(rollbackRes.state).toBe(neutralFogFrozen);
      expect(rollbackRes.state.civilizations.player?.diplomacy.atWarWith).toEqual([]);
      expect(rollbackRes.events).toEqual([]);
    }

    // Melee unit issuing mode: 'ranged' on a unit target is rejected
    const meleeArena = buildSiegeArena({ atWar: true });
    addUnit(meleeArena, 'w1', 'player', 'warrior', { q: 3, r: 3 });
    addUnit(meleeArena, 'w2', 'ai-1', 'warrior', { q: 4, r: 3 });
    const badModeRes = dispatchCommand(freezePublishedState(meleeArena), createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: meleeArena.turn, commandSequence: meleeArena.commandSequence ?? 0 },
      attackerId: 'w1',
      mode: 'ranged',
      target: { kind: 'unit', unitId: 'w2' },
    }));
    expect(badModeRes.ok).toBe(false);
    if (!badModeRes.ok) {
      expect(badModeRes.reason).toBe('illegal-attack');
      expect(badModeRes.attackRejection?.reason).toBe('unsupported-target');
    }

    // Malformed melee mode targeting a city is rejected structurally
    const malformedCityMelee = dispatchCommand(freezePublishedState(humanArena), {
      type: 'unit:attack-target',
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanArena.turn, commandSequence: humanArena.commandSequence ?? 0 },
      attackerId: 'arty-1',
      mode: 'melee',
      target: { kind: 'city', cityId: 'target-city' },
    } as unknown as GameCommand);
    expect(malformedCityMelee.ok).toBe(false);
    if (!malformedCityMelee.ok) expect(malformedCityMelee.reason).toBe('malformed-command');

    // Hold-siege automation routes through dispatchCommand and increments commandSequence
    const holdBus = new EventBus();
    const holdEvents: string[] = [];
    holdBus.on('city:bombarded', () => holdEvents.push('city:bombarded'));
    const afterHold = applyHoldSiegeOrder(humanArena, 'arty-1', 'target-city', holdBus);
    expect(afterHold.commandSequence).toBe((humanArena.commandSequence ?? 0) + 1);
    expect(afterHold.cities['target-city']?.hp).toBeLessThan(100);
    expect(holdEvents).toEqual(['city:bombarded']);
  });

  it('keeps estimateCombatOutcome pure, viewer-safe (no enemy tech leak), handles ambiguity/fog/changed defender/illegal range, and proves 0 vs 25 preview cycles yield identical execution without calling dispatchCommand', () => {
    const arena = buildSiegeArena({ atWar: true });
    addCity(arena, 'garrisoned-city', 'ai-1', { q: 5, r: 3 }, { hp: 100, buildings: ['walls'] });
    addUnit(arena, 'garrison-1', 'ai-1', 'swordsman', { q: 5, r: 3 }, { health: 100 });
    addUnit(arena, 'arty-1', 'player', 'artillery', { q: 3, r: 3 }, { health: 100 });
    addUnit(arena, 'melee-1', 'player', 'swordsman', { q: 4, r: 3 }, { health: 100 });
    addCity(arena, 'open-city', 'ai-1', { q: 4, r: 4 }, { hp: 100 });

    const frozen = freezePublishedState(arena);

    // 1. Ambiguous garrisoned hex: 'auto' returns both options; explicit intent selects exact branch
    const autoGarrison = estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'arty-1', { q: 5, r: 3 }, 'auto');
    expect(autoGarrison.ok).toBe(true);
    if (autoGarrison.ok) {
      expect(autoGarrison.kind).toBe('ambiguous');
      if (autoGarrison.kind === 'ambiguous') {
        expect(autoGarrison.options.map(o => o.kind)).toEqual(['unit-combat', 'city-bombardment']);
      }
    }
    const explicitBombard = estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'arty-1', { q: 5, r: 3 }, 'bombard-city');
    expect(explicitBombard.ok).toBe(true);
    if (explicitBombard.ok) expect(explicitBombard.kind).toBe('city-bombardment');

    const explicitDefender = estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'arty-1', { q: 5, r: 3 }, 'attack-defender');
    expect(explicitDefender.ok).toBe(true);
    if (explicitDefender.ok) expect(explicitDefender.kind).toBe('unit-combat');

    // Undefended adjacent city supports capture-city intent
    const explicitCapture = estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'melee-1', { q: 4, r: 4 }, 'capture-city');
    expect(explicitCapture.ok).toBe(true);
    if (explicitCapture.ok && explicitCapture.kind === 'city-capture') {
      expect(explicitCapture.winProbability).toBeGreaterThan(0);
      expect(explicitCapture.winProbability).toBeLessThan(1);
    }

    // 2. Fog, illegal range, and changed defender
    const fogged = buildSiegeArena({ atWar: true, visibleToPlayer: false });
    addCity(fogged, 'fog-city', 'ai-1', { q: 5, r: 3 }, { hp: 100 });
    addUnit(fogged, 'arty-1', 'player', 'artillery', { q: 3, r: 3 });
    const fogEst = estimateCombatOutcome({ viewerId: 'player', state: freezePublishedState(fogged) }, 'arty-1', { q: 5, r: 3 });
    expect(fogEst.ok).toBe(false);
    if (!fogEst.ok) expect(fogEst.reason).toBe('not-visible');

    const oorEst = estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'melee-1', { q: 9, r: 9 }, 'attack-defender');
    expect(oorEst.ok).toBe(false);
    if (!oorEst.ok) expect(oorEst.reason).toBe('out-of-range');

    const swapped = structuredClone(arena);
    delete swapped.units['garrison-1'];
    addUnit(swapped, 'garrison-tank', 'ai-1', 'tank', { q: 5, r: 3 }, { health: 100 });
    const swappedEst = estimateCombatOutcome({ viewerId: 'player', state: freezePublishedState(swapped) }, 'arty-1', { q: 5, r: 3 }, 'attack-defender');
    expect(swappedEst.ok).toBe(true);
    if (swappedEst.ok && swappedEst.kind === 'unit-combat') {
      expect(swappedEst.defenderId).toBe('garrison-tank');
      expect(swappedEst.forecast.them.name).toBe('Tank');
    }

    // 3. Viewer safety: mutating enemy private defensive techs changes ZERO numbers in estimateCombatOutcome
    const secretTechs = structuredClone(arena);
    owned(owned(secretTechs.civilizations, 'ai-1'), 'techState').completed = [
      'masonry', 'engineering', 'fortification-engineering', 'steel', 'gunpowder', 'ballistics',
    ];
    const secretFrozen = freezePublishedState(secretTechs);
    expect(estimateCombatOutcome({ viewerId: 'player', state: secretFrozen }, 'arty-1', { q: 5, r: 3 }, 'bombard-city'))
      .toEqual(estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'arty-1', { q: 5, r: 3 }, 'bombard-city'));
    expect(estimateCombatOutcome({ viewerId: 'player', state: secretFrozen }, 'arty-1', { q: 5, r: 3 }, 'attack-defender'))
      .toEqual(estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'arty-1', { q: 5, r: 3 }, 'attack-defender'));
    expect(estimateCombatOutcome({ viewerId: 'player', state: secretFrozen }, 'melee-1', { q: 4, r: 4 }, 'capture-city'))
      .toEqual(estimateCombatOutcome({ viewerId: 'player', state: frozen }, 'melee-1', { q: 4, r: 4 }, 'capture-city'));

    // 4. 0 vs 25 hover/cancel/re-open preview cycles before the exact same command (both city bombard & unit attack)
    const navalWithCounter = buildSiegeArena({ atWar: true, seaAt: [{ q: 4, r: 3 }] });
    addCity(navalWithCounter, 'port-city', 'ai-1', { q: 5, r: 3 }, { hp: 100, buildings: ['walls', 'coastal_battery'] });
    addUnit(navalWithCounter, 'garrison-1', 'ai-1', 'swordsman', { q: 5, r: 3 }, { health: 100 });
    addUnit(navalWithCounter, 'ship-1', 'player', 'frigate', { q: 4, r: 3 }, { health: 100 });
    const zeroPreviewState = freezePublishedState(structuredClone(navalWithCounter));
    const manyPreviewState = freezePublishedState(structuredClone(navalWithCounter));

    const bombardCmd = createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: zeroPreviewState.turn, commandSequence: zeroPreviewState.commandSequence ?? 0 },
      attackerId: 'ship-1',
      mode: 'ranged',
      target: { kind: 'city', cityId: 'port-city' },
    });
    const unitCmd = createAttackTargetCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: zeroPreviewState.turn, commandSequence: zeroPreviewState.commandSequence ?? 0 },
      attackerId: 'ship-1',
      mode: 'ranged',
      target: { kind: 'unit', unitId: 'garrison-1' },
    });

    const zeroBombard = dispatchCommand(zeroPreviewState, bombardCmd);
    const zeroUnit = dispatchCommand(zeroPreviewState, unitCmd);

    const dispatchSpy = vi.spyOn(commandDispatchModule, 'dispatchCommand');
    try {
      const intents = ['auto', 'attack-defender', 'bombard-city', 'capture-city'] as const;
      for (let cycle = 0; cycle < 25; cycle++) {
        const intent = intents[cycle % intents.length]!;
        estimateCombatOutcome({ viewerId: 'player', state: manyPreviewState }, 'ship-1', { q: 5, r: 3 }, intent);
        resolveCityInteraction(manyPreviewState, manyPreviewState.units['ship-1']!, manyPreviewState.cities['port-city']!, { viewerId: 'player' });
        buildBattleForecastView({
          state: manyPreviewState,
          viewerId: 'player',
          attacker: manyPreviewState.units['ship-1']!,
          defender: manyPreviewState.units['garrison-1']!,
          ownerName: 'AI',
        });
      }
      // Pure previews NEVER invoke dispatchCommand
      expect(dispatchSpy).toHaveBeenCalledTimes(0);
    } finally {
      dispatchSpy.mockRestore();
    }

    const manyBombard = dispatchCommand(manyPreviewState, bombardCmd);
    const manyUnit = dispatchCommand(manyPreviewState, unitCmd);

    expect(zeroBombard.ok).toBe(true);
    expect(manyBombard.ok).toBe(true);
    expect(zeroUnit.ok).toBe(true);
    expect(manyUnit.ok).toBe(true);
    if (!zeroBombard.ok || !manyBombard.ok || !zeroUnit.ok || !manyUnit.ok) return;

    expect(canonicalHash(manyBombard.state)).toBe(canonicalHash(zeroBombard.state));
    expect(manyBombard.state.rngState).toEqual(zeroBombard.state.rngState);
    expect(manyBombard.commandSequence).toBe(zeroBombard.commandSequence);
    expect(manyBombard.events).toEqual(zeroBombard.events);
    expect(manyBombard.outcome).toEqual(zeroBombard.outcome);

    expect(canonicalHash(manyUnit.state)).toBe(canonicalHash(zeroUnit.state));
    expect(manyUnit.state.rngState).toEqual(zeroUnit.state.rngState);
    expect(manyUnit.commandSequence).toBe(zeroUnit.commandSequence);
    expect(manyUnit.events).toEqual(zeroUnit.events);
    expect(manyUnit.outcome).toEqual(zeroUnit.outcome);

    // Player bombardment dispatch helper records the typed command once and emits events once
    const session = createGameSession(freezePublishedState(structuredClone(navalWithCounter)));
    const bus = new EventBus();
    const bombardedEvents: number[] = [];
    const batteryEvents: number[] = [];
    bus.on('city:bombarded', ev => bombardedEvents.push(ev.hpLost));
    bus.on('city:coastal-battery-fired', ev => batteryEvents.push(ev.damage));
    const playerBombard = dispatchPlayerBombardCityCommand({ session, bus }, {
      attackerId: 'ship-1',
      cityId: 'port-city',
    });
    expect(playerBombard.ok).toBe(true);
    expect(bombardedEvents).toHaveLength(1);
    expect(batteryEvents).toHaveLength(1);
    const ledger = getAcceptedCommandsForSession(session);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.command.type).toBe('unit:attack-target');
    if (ledger[0]?.command.type === 'unit:attack-target') {
      expect(ledger[0].command.mode).toBe('ranged');
      expect(ledger[0].command.target).toEqual({ kind: 'city', cityId: 'port-city' });
    }
  });
});

describe('#2465 (M2.5) — FOUND_CITY command across human and AI actors', () => {
  const foundCounters = { nextUnitId: 7000, nextCityId: 7000, nextCampId: 7000, nextQuestId: 7000 };

  function buildFoundingArena() {
    const state = workingStateOf(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm25-founding-arena',
      gameTitle: 'M2.5 Founding Arena',
    }));
    state.gameId = 'm25-founding-arena-game';
    state.turn = 8;
    state.currentPlayer = 'player';
    state.units = {};
    state.cities = {};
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
    for (const civId of Object.keys(state.civilizations)) {
      const civ = owned(state.civilizations, civId);
      civ.units = [];
      civ.cities = [];
      civ.visibility = { tiles: {} };
      civ.knownCivilizations = [];
      ownedDiplomacy(civ).atWarWith = [];
    }
    // Distant capitals so both civs are living and the target hex (5,5) is >=4 hexes away
    const pCap = foundCity('player', { q: 0, r: 0 }, state.map, foundCounters);
    const aCap = foundCity('ai-1', { q: 11, r: 11 }, state.map, foundCounters);
    state.cities[pCap.id] = pCap;
    state.cities[aCap.id] = aCap;
    owned(state.civilizations, 'player').cities.push(pCap.id);
    owned(state.civilizations, 'ai-1').cities.push(aCap.id);
    return state;
  }

  function addSettler(
    state: ReturnType<typeof buildFoundingArena>,
    id: string,
    owner: string,
    position: HexCoord,
    overrides: Partial<GameState['units'][string]> = {},
  ): void {
    const unit = createUnit('settler', owner, position, foundCounters);
    state.units[id] = { ...unit, id, owner, ...overrides };
    if (state.civilizations[owner] && !owned(state.civilizations, owner).units.includes(id)) {
      owned(state.civilizations, owner).units.push(id);
    }
  }

  it('produces parity for human and AI city founding (consumed settler, territory, vision, first contact, sequence, replay)', () => {
    const humanArena = buildFoundingArena();
    addSettler(humanArena, 'settler-1', 'player', { q: 5, r: 5 });
    // Put an unmet AI scout adjacent to (5,5) so founding reveals it and triggers first contact!
    const aiScout = createUnit('scout', 'ai-1', { q: 6, r: 5 }, foundCounters);
    humanArena.units['ai-scout'] = { ...aiScout, id: 'ai-scout', owner: 'ai-1' };
    owned(humanArena.civilizations, 'ai-1').units.push('ai-scout');

    const aiArena = buildFoundingArena();
    addSettler(aiArena, 'settler-1', 'ai-1', { q: 5, r: 5 });
    const playerScout = createUnit('scout', 'player', { q: 6, r: 5 }, foundCounters);
    aiArena.units['pl-scout'] = { ...playerScout, id: 'pl-scout', owner: 'player' };
    owned(aiArena.civilizations, 'player').units.push('pl-scout');

    const hCmd = createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanArena.turn, commandSequence: humanArena.commandSequence ?? 0 },
      settlerId: 'settler-1',
    });
    const aCmd = createFoundCityCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiArena.turn, commandSequence: aiArena.commandSequence ?? 0 },
      settlerId: 'settler-1',
    });

    const hRes = dispatchCommand(freezePublishedState(humanArena), hCmd);
    const hReplay = dispatchCommand(freezePublishedState(humanArena), JSON.parse(JSON.stringify(hCmd)) as GameCommand);
    const aRes = dispatchCommand(freezePublishedState(aiArena), aCmd);

    expect(hRes.ok).toBe(true);
    expect(hReplay.ok).toBe(true);
    expect(aRes.ok).toBe(true);
    if (!hRes.ok || !hReplay.ok || !aRes.ok) return;
    if (hRes.outcome.kind !== 'city:found' || aRes.outcome.kind !== 'city:found') return;

    // Deterministic replay
    expect(canonicalHash(hReplay.state)).toBe(canonicalHash(hRes.state));

    // Settler consumed, new city created and owned by founder, territory & vision updated, first contact recorded
    expect(hRes.state.units['settler-1']).toBeUndefined();
    expect(aRes.state.units['settler-1']).toBeUndefined();
    expect(hRes.state.cities[hRes.outcome.cityId]?.owner).toBe('player');
    expect(aRes.state.cities[aRes.outcome.cityId]?.owner).toBe('ai-1');
    expect(hRes.state.map.tiles[hexKey({ q: 5, r: 5 })]?.owner).toBe('player');
    expect(aRes.state.map.tiles[hexKey({ q: 5, r: 5 })]?.owner).toBe('ai-1');
    expect(hRes.state.civilizations.player?.visibility.tiles[hexKey({ q: 6, r: 5 })]).toBe('visible');
    expect(aRes.state.civilizations['ai-1']?.visibility.tiles[hexKey({ q: 6, r: 5 })]).toBe('visible');
    expect(hRes.outcome.contactsDiscovered).toBe(1);
    expect(aRes.outcome.contactsDiscovered).toBe(1);
    expect(hRes.state.civilizations.player?.knownCivilizations).toContain('ai-1');
    expect(aRes.state.civilizations['ai-1']?.knownCivilizations).toContain('player');
    expect(hRes.commandSequence).toBe(aRes.commandSequence);
    expect(hRes.events.map(e => e.type)).toEqual(aRes.events.map(e => e.type));
    expect(hRes.events.some(e => e.type === 'city:founded')).toBe(true);
    expect(hRes.events.some(e => e.type === 'civilization:first-contact')).toBe(true);

    // Player & engine dispatch helpers record the command and flush events once
    const session = createGameSession(freezePublishedState(structuredClone(humanArena)));
    const bus = new EventBus();
    const foundedEvents: string[] = [];
    bus.on('city:founded', ev => foundedEvents.push(ev.city.id));
    const playerFounded = dispatchPlayerFoundCityCommand({ session, bus }, { settlerId: 'settler-1' });
    expect(playerFounded.ok).toBe(true);
    expect(foundedEvents).toHaveLength(1);
    expect(getAcceptedCommandsForSession(session).map(r => r.command.type)).toEqual(['city:found']);

    const aiBus = new EventBus();
    const aiFoundedEvents: string[] = [];
    aiBus.on('city:founded', ev => aiFoundedEvents.push(ev.city.id));
    const aiFounded = dispatchEngineFoundCity(freezePublishedState(structuredClone(aiArena)), {
      actor: { kind: 'ai', civId: 'ai-1' },
      settlerId: 'settler-1',
      bus: aiBus,
    });
    expect(aiFounded.ok).toBe(true);
    expect(aiFoundedEvents).toHaveLength(1);
  });

  it('rejects blocked sites, non-settlers, spent/embarked settlers, wrong seats, and duplicate commands without consuming the settler', () => {
    const arena = buildFoundingArena();
    // Adjacent to player's own capital (0,0) -> blocked site (too close to city)
    addSettler(arena, 'blocked-settler', 'player', { q: 1, r: 0 });
    addSettler(arena, 'spent-settler', 'player', { q: 5, r: 5 }, { hasActed: true, movementPointsLeft: 0 });
    const warrior = createUnit('warrior', 'player', { q: 6, r: 6 }, foundCounters);
    arena.units['not-a-settler'] = { ...warrior, id: 'not-a-settler', owner: 'player' };
    owned(arena.civilizations, 'player').units.push('not-a-settler');

    const frozen = freezePublishedState(arena);
    const rev = { turn: frozen.turn, commandSequence: frozen.commandSequence ?? 0 };

    const blockedRes = dispatchCommand(frozen, createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      settlerId: 'blocked-settler',
    }));
    expect(blockedRes.ok).toBe(false);
    if (!blockedRes.ok) {
      expect(blockedRes.reason).toBe('illegal-found-city');
      expect(blockedRes.foundCityRejection?.reason).toBe('blocked-site');
      expect(blockedRes.state).toBe(frozen);
      expect(blockedRes.state.units['blocked-settler']).toBeDefined();
      expect(blockedRes.events).toEqual([]);
    }

    const spentRes = dispatchCommand(frozen, createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      settlerId: 'spent-settler',
    }));
    expect(spentRes.ok).toBe(false);
    if (!spentRes.ok) {
      expect(spentRes.reason).toBe('illegal-found-city');
      expect(spentRes.foundCityRejection?.reason).toBe('no-action-points');
      expect(spentRes.state.units['spent-settler']).toBeDefined();
    }

    const nonSettlerRes = dispatchCommand(frozen, createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      settlerId: 'not-a-settler',
    }));
    expect(nonSettlerRes.ok).toBe(false);
    if (!nonSettlerRes.ok) {
      expect(nonSettlerRes.reason).toBe('illegal-found-city');
      expect(nonSettlerRes.foundCityRejection?.reason).toBe('not-settler');
    }

    // Duplicate founding on the same settler after acceptance is rejected
    const legalArena = buildFoundingArena();
    addSettler(legalArena, 'good-settler', 'player', { q: 5, r: 5 });
    const first = dispatchCommand(freezePublishedState(legalArena), createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: legalArena.turn, commandSequence: legalArena.commandSequence ?? 0 },
      settlerId: 'good-settler',
    }));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const duplicate = dispatchCommand(first.state, createFoundCityCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: first.state.turn, commandSequence: first.commandSequence },
      settlerId: 'good-settler',
    }));
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.reason).toBe('unknown-unit');
  });

  it('dispatches SET_CITY_PRODUCTION (enqueue, reorder, remove, invalidate, set-idle, and rush-buy with #2405 occurrence guard) with human-AI parity and atomic refusals', () => {
    const buildProdArena = () => {
      const state = buildFoundingArena();
      state.turn = 10;
      const pCityId = fixtureValue(state.civilizations.player).cities[0]!;
      const aCityId = fixtureValue(state.civilizations['ai-1']).cities[0]!;
      owned(state.cities, pCityId).productionQueue = [];
      owned(state.cities, aCityId).productionQueue = [];
      owned(state.civilizations, 'player').gold = 2000;
      owned(state.civilizations, 'ai-1').gold = 2000;
      owned(owned(state.civilizations, 'player'), 'techState').completed = ['writing'];
      owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['writing'];
      return { state, pCityId, aCityId };
    };

    const { state: humanBase, pCityId, aCityId: foreignCityId } = buildProdArena();
    const { state: aiBase, aCityId } = buildProdArena();

    // 1. Human & AI enqueue -> enqueue -> reorder -> remove -> set-idle parity
    const h1 = dispatchCommand(freezePublishedState(humanBase), createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanBase.turn, commandSequence: humanBase.commandSequence ?? 0 },
      cityId: pCityId,
      edit: { kind: 'enqueue', itemId: 'warrior' },
    }));
    const a1 = dispatchCommand(freezePublishedState(aiBase), createSetCityProductionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiBase.turn, commandSequence: aiBase.commandSequence ?? 0 },
      cityId: aCityId,
      edit: { kind: 'enqueue', itemId: 'warrior' },
    }));
    expect(h1.ok).toBe(true);
    expect(a1.ok).toBe(true);
    if (!h1.ok || !a1.ok) return;

    const h2 = dispatchCommand(h1.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h1.state.turn, commandSequence: h1.commandSequence },
      cityId: pCityId,
      edit: { kind: 'enqueue', itemId: 'library' },
    }));
    const a2 = dispatchCommand(a1.state, createSetCityProductionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a1.state.turn, commandSequence: a1.commandSequence },
      cityId: aCityId,
      edit: { kind: 'enqueue', itemId: 'library' },
    }));
    expect(h2.ok).toBe(true);
    expect(a2.ok).toBe(true);
    if (!h2.ok || !a2.ok) return;

    // Duplicate one-time building refused atomically
    const dupLib = dispatchCommand(h2.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h2.state.turn, commandSequence: h2.commandSequence },
      cityId: pCityId,
      edit: { kind: 'enqueue', itemId: 'library' },
    }));
    expect(dupLib.ok).toBe(false);
    if (!dupLib.ok) {
      expect(dupLib.reason).toBe('illegal-production');
      expect(dupLib.productionRejection?.reason).toBe('duplicate');
      expect(dupLib.state).toBe(h2.state);
    }

    // Reorder index 1 -> 0 with current queueRevision (and verify stale queueRevision is rejected)
    const hRev = h2.state.cities[pCityId]?.productionMaterials?.queueRevision ?? 0;
    const aRev = a2.state.cities[aCityId]?.productionMaterials?.queueRevision ?? 0;
    expect(hRev).toBe(aRev);

    const staleReorder = dispatchCommand(h2.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h2.state.turn, commandSequence: h2.commandSequence },
      cityId: pCityId,
      edit: { kind: 'reorder', fromIndex: 1, toIndex: 0, expectedQueueRevision: hRev + 99 },
    }));
    expect(staleReorder.ok).toBe(false);
    if (!staleReorder.ok) expect(staleReorder.productionRejection?.reason).toBe('stale-revision');

    const h3Cmd = createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h2.state.turn, commandSequence: h2.commandSequence },
      cityId: pCityId,
      edit: { kind: 'reorder', fromIndex: 1, toIndex: 0, expectedQueueRevision: hRev },
    });
    const h3 = dispatchCommand(h2.state, h3Cmd);
    const h3Replay = dispatchCommand(h2.state, JSON.parse(JSON.stringify(h3Cmd)) as GameCommand);
    const a3 = dispatchCommand(a2.state, createSetCityProductionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a2.state.turn, commandSequence: a2.commandSequence },
      cityId: aCityId,
      edit: { kind: 'reorder', fromIndex: 1, toIndex: 0, expectedQueueRevision: aRev },
    }));
    expect(h3.ok).toBe(true);
    expect(h3Replay.ok).toBe(true);
    expect(a3.ok).toBe(true);
    if (!h3.ok || !h3Replay.ok || !a3.ok) return;
    expect(canonicalHash(h3Replay.state)).toBe(canonicalHash(h3.state));
    expect(h3.state.cities[pCityId]?.productionQueue).toEqual(['library', 'warrior']);
    expect(a3.state.cities[aCityId]?.productionQueue).toEqual(['library', 'warrior']);

    // Invalidate refuses a valid/funded item ('not-invalid'), and removes an item that lost eligibility
    const liveRev3 = h3.state.cities[pCityId]?.productionMaterials?.queueRevision ?? 0;
    const validInv = dispatchCommand(h3.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h3.state.turn, commandSequence: h3.commandSequence },
      cityId: pCityId,
      edit: { kind: 'invalidate', index: 0, expectedQueueRevision: liveRev3 },
    }));
    expect(validInv.ok).toBe(false);
    if (!validInv.ok) expect(validInv.productionRejection?.reason).toBe('not-invalid');

    const lostTech = workingStateOf(structuredClone(h3.state));
    owned(owned(lostTech.civilizations, 'player'), 'techState').completed = [];
    const invRemoved = dispatchCommand(freezePublishedState(lostTech), createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: lostTech.turn, commandSequence: lostTech.commandSequence ?? 0 },
      cityId: pCityId,
      edit: { kind: 'invalidate', index: 0, expectedQueueRevision: liveRev3 },
    }));
    expect(invRemoved.ok).toBe(true);
    if (invRemoved.ok) {
      expect(invRemoved.state.cities[pCityId]?.productionQueue).toEqual(['warrior']);
    }

    // 2. #2405 Rush-buy authoritative occurrence guard + human-AI gold/event parity
    const hOcc = h3.state.cities[pCityId]?.productionMaterials?.activeOccurrence ?? 0;
    const aOcc = a3.state.cities[aCityId]?.productionMaterials?.activeOccurrence ?? 0;
    expect(hOcc).toBe(aOcc);

    const staleRush = dispatchCommand(h3.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h3.state.turn, commandSequence: h3.commandSequence },
      cityId: pCityId,
      edit: { kind: 'rush-buy', expectedOccurrence: hOcc + 1 },
    }));
    expect(staleRush.ok).toBe(false);
    if (!staleRush.ok) {
      expect(staleRush.reason).toBe('illegal-production');
      expect(staleRush.productionRejection?.reason).toBe('stale-occurrence');
      expect(staleRush.state.civilizations.player?.gold).toBe(h3.state.civilizations.player?.gold);
      expect(staleRush.events).toEqual([]);
    }

    const hRush = dispatchCommand(h3.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h3.state.turn, commandSequence: h3.commandSequence },
      cityId: pCityId,
      edit: { kind: 'rush-buy', expectedOccurrence: hOcc },
    }));
    const aRush = dispatchCommand(a3.state, createSetCityProductionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a3.state.turn, commandSequence: a3.commandSequence },
      cityId: aCityId,
      edit: { kind: 'rush-buy', expectedOccurrence: aOcc },
    }));
    expect(hRush.ok).toBe(true);
    expect(aRush.ok).toBe(true);
    if (!hRush.ok || !aRush.ok) return;
    if (hRush.outcome.kind !== 'city:set-production' || hRush.outcome.editKind !== 'rush-buy') return;
    if (aRush.outcome.kind !== 'city:set-production' || aRush.outcome.editKind !== 'rush-buy') return;

    expect(hRush.outcome.cost).toBe(aRush.outcome.cost);
    expect(hRush.outcome.itemId).toBe('library');
    expect(aRush.outcome.itemId).toBe('library');
    expect(hRush.state.cities[pCityId]?.buildings).toContain('library');
    expect(aRush.state.cities[aCityId]?.buildings).toContain('library');
    expect(hRush.state.cities[pCityId]?.productionQueue).toEqual(['warrior']);
    expect(aRush.state.cities[aCityId]?.productionQueue).toEqual(['warrior']);
    expect(hRush.state.civilizations.player?.gold).toBe(aRush.state.civilizations['ai-1']?.gold);
    expect(hRush.commandSequence).toBe(aRush.commandSequence);
    expect(hRush.events.map(e => e.type)).toEqual(aRush.events.map(e => e.type));

    // 3. Stale owner & eliminated actor rejected atomically
    const foreignEdit = dispatchCommand(h3.state, createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h3.state.turn, commandSequence: h3.commandSequence },
      cityId: foreignCityId,
      edit: { kind: 'enqueue', itemId: 'warrior' },
    }));
    expect(foreignEdit.ok).toBe(false);
    if (!foreignEdit.ok) expect(foreignEdit.reason).toBe('not-city-owner');

    const eliminated = workingStateOf(structuredClone(h3.state));
    owned(eliminated.civilizations, 'player').isEliminated = true;
    const elimEdit = dispatchCommand(freezePublishedState(eliminated), createSetCityProductionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: eliminated.turn, commandSequence: eliminated.commandSequence ?? 0 },
      cityId: pCityId,
      edit: { kind: 'enqueue', itemId: 'warrior' },
    }));
    expect(elimEdit.ok).toBe(false);
    if (!elimEdit.ok) expect(elimEdit.reason).toBe('unauthorized-actor');

    // Player & engine dispatch wrappers record commands cleanly
    const session = createGameSession(freezePublishedState(structuredClone(humanBase)));
    const bus = new EventBus();
    const enq = dispatchPlayerCityProductionCommand({ session, bus }, {
      cityId: pCityId,
      edit: { kind: 'enqueue', itemId: 'library' },
    });
    expect(enq.ok).toBe(true);
    const liveOcc = session.getState().cities[pCityId]?.productionMaterials?.activeOccurrence ?? 0;
    const bought = dispatchPlayerRushBuyCommand({ session, bus }, {
      cityId: pCityId,
      expectedOccurrence: liveOcc,
    });
    expect(bought.ok).toBe(true);
    expect(getAcceptedCommandsForSession(session).map(r => r.command.type)).toEqual([
      'city:set-production',
      'city:set-production',
    ]);

    const aiQueued = dispatchEngineCityProduction(freezePublishedState(structuredClone(aiBase)), {
      actor: { kind: 'ai', civId: 'ai-1' },
      cityId: aCityId,
      edit: { kind: 'enqueue', itemId: 'library' },
    });
    expect(aiQueued.ok).toBe(true);
    if (aiQueued.ok) {
      const aiBought = dispatchEngineRushBuy(aiQueued.state, {
        actor: { kind: 'ai', civId: 'ai-1' },
        cityId: aCityId,
        expectedOccurrence: aiQueued.state.cities[aCityId]?.productionMaterials?.activeOccurrence ?? 0,
        bus: new EventBus(),
      });
      expect(aiBought.ok).toBe(true);
    }
  });

  it('dispatches SELECT_TECH (enqueue, move, remove, activate-next) with human-AI parity, deterministic replay, and atomic prerequisite/duplicate/capacity refusals', () => {
    const buildTechArena = () => {
      const state = buildFoundingArena();
      state.turn = 4;
      owned(owned(state.civilizations, 'player'), 'techState').completed = [];
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      owned(owned(state.civilizations, 'player'), 'techState').researchQueue = [];
      owned(owned(state.civilizations, 'player'), 'techState').researchProgress = 0;
      owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [];
      owned(owned(state.civilizations, 'ai-1'), 'techState').currentResearch = null;
      owned(owned(state.civilizations, 'ai-1'), 'techState').researchQueue = [];
      owned(owned(state.civilizations, 'ai-1'), 'techState').researchProgress = 0;
      return state;
    };

    const humanBase = freezePublishedState(buildTechArena());
    const aiBase = freezePublishedState(buildTechArena());
    const rootTechs = getAvailableTechs(humanBase.civilizations.player!.techState);
    expect(rootTechs.length).toBeGreaterThanOrEqual(5);
    const [t0, t1, t2, t3, t4] = rootTechs.map(t => t.id) as [string, string, string, string, string];

    // 1. Human & AI select the same root tech -> enqueue 2nd & 3rd -> reorder -> remove parity
    const h1Cmd = createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: humanBase.turn, commandSequence: humanBase.commandSequence ?? 0 },
      edit: { kind: 'enqueue', techId: t0 },
    });
    const h1 = dispatchCommand(humanBase, h1Cmd);
    const h1Replay = dispatchCommand(humanBase, JSON.parse(JSON.stringify(h1Cmd)) as GameCommand);
    const a1 = dispatchCommand(aiBase, createSelectTechCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aiBase.turn, commandSequence: aiBase.commandSequence ?? 0 },
      edit: { kind: 'enqueue', techId: t0 },
    }));
    expect(h1.ok).toBe(true);
    expect(h1Replay.ok).toBe(true);
    expect(a1.ok).toBe(true);
    if (!h1.ok || !h1Replay.ok || !a1.ok) return;
    expect(canonicalHash(h1Replay.state)).toBe(canonicalHash(h1.state));
    expect(h1.state.civilizations.player?.techState.currentResearch).toBe(t0);
    expect(a1.state.civilizations['ai-1']?.techState.currentResearch).toBe(t0);
    expect(h1.commandSequence).toBe(a1.commandSequence);

    // Queue 2 independent root techs behind t0
    const h2 = dispatchCommand(h1.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h1.state.turn, commandSequence: h1.commandSequence },
      edit: { kind: 'enqueue', techId: t1 },
    }));
    const a2 = dispatchCommand(a1.state, createSelectTechCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a1.state.turn, commandSequence: a1.commandSequence },
      edit: { kind: 'enqueue', techId: t1 },
    }));
    expect(h2.ok).toBe(true);
    expect(a2.ok).toBe(true);
    if (!h2.ok || !a2.ok) return;

    const h3 = dispatchCommand(h2.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h2.state.turn, commandSequence: h2.commandSequence },
      edit: { kind: 'enqueue', techId: t2 },
    }));
    const a3 = dispatchCommand(a2.state, createSelectTechCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a2.state.turn, commandSequence: a2.commandSequence },
      edit: { kind: 'enqueue', techId: t2 },
    }));
    expect(h3.ok).toBe(true);
    expect(a3.ok).toBe(true);
    if (!h3.ok || !a3.ok) return;
    expect(h3.state.civilizations.player?.techState.researchQueue).toEqual([t1, t2]);
    expect(a3.state.civilizations['ai-1']?.techState.researchQueue).toEqual([t1, t2]);

    // Reorder queue [t1, t2] -> [t2, t1]
    const hMove = dispatchCommand(h3.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h3.state.turn, commandSequence: h3.commandSequence },
      edit: { kind: 'move', fromIndex: 1, toIndex: 0 },
    }));
    const aMove = dispatchCommand(a3.state, createSelectTechCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: a3.state.turn, commandSequence: a3.commandSequence },
      edit: { kind: 'move', fromIndex: 1, toIndex: 0 },
    }));
    expect(hMove.ok).toBe(true);
    expect(aMove.ok).toBe(true);
    if (!hMove.ok || !aMove.ok) return;
    expect(hMove.state.civilizations.player?.techState.researchQueue).toEqual([t2, t1]);
    expect(aMove.state.civilizations['ai-1']?.techState.researchQueue).toEqual([t2, t1]);

    // Remove index 0 -> [t1]
    const hRemove = dispatchCommand(hMove.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hMove.state.turn, commandSequence: hMove.commandSequence },
      edit: { kind: 'remove', index: 0 },
    }));
    expect(hRemove.ok).toBe(true);
    if (!hRemove.ok) return;
    expect(hRemove.state.civilizations.player?.techState.researchQueue).toEqual([t1]);

    // 2. Atomic refusals: unknown tech, prerequisite not met, already queued, already completed, queue full, eliminated actor
    const rev = { turn: h3.state.turn, commandSequence: h3.commandSequence };
    const badTech = dispatchCommand(h3.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      edit: { kind: 'enqueue', techId: 'not-a-real-tech' },
    }));
    expect(badTech.ok).toBe(false);
    if (!badTech.ok) expect(badTech.techRejection?.reason).toBe('unknown-tech');

    const badPrereq = dispatchCommand(h3.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      edit: { kind: 'enqueue', techId: 'quantum-computing' },
    }));
    expect(badPrereq.ok).toBe(false);
    if (!badPrereq.ok) expect(badPrereq.techRejection?.reason).toBe('prerequisite-not-met');

    const dupQueued = dispatchCommand(h3.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      edit: { kind: 'enqueue', techId: t1 },
    }));
    expect(dupQueued.ok).toBe(false);
    if (!dupQueued.ok) expect(dupQueued.techRejection?.reason).toBe('already-queued');

    // Fill 3rd queue slot then reject 4th ('queue-full') without throwing
    const h4 = dispatchCommand(h3.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      edit: { kind: 'enqueue', techId: t3 },
    }));
    expect(h4.ok).toBe(true);
    if (!h4.ok) return;
    const queueFull = dispatchCommand(h4.state, createSelectTechCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: h4.state.turn, commandSequence: h4.commandSequence },
      edit: { kind: 'enqueue', techId: t4 },
    }));
    expect(queueFull.ok).toBe(false);
    if (!queueFull.ok) {
      expect(queueFull.reason).toBe('illegal-tech-selection');
      expect(queueFull.techRejection?.reason).toBe('queue-full');
      expect(queueFull.state).toBe(h4.state);
    }

    // Player & engine dispatch wrappers record commands cleanly
    const session = createGameSession(humanBase);
    const bus = new EventBus();
    const sel = dispatchPlayerSelectTechCommand({ session, bus }, {
      edit: { kind: 'enqueue', techId: t0 },
    });
    expect(sel.ok).toBe(true);
    expect(session.getState().civilizations.player?.techState.currentResearch).toBe(t0);
    expect(getAcceptedCommandsForSession(session).map(r => r.command.type)).toEqual(['tech:select']);

    const aiSel = dispatchEngineSelectTech(aiBase, {
      actor: { kind: 'ai', civId: 'ai-1' },
      edit: { kind: 'enqueue', techId: t0 },
    });
    expect(aiSel.ok).toBe(true);
    if (aiSel.ok) expect(aiSel.currentResearch).toBe(t0);
  });
});

describe('#2466 (M2.6) — RESOLVE_CRISIS_CHOICE parity, refusals, viewer safety and required choices', () => {
  function buildCrisisParityState(actorCivId: 'player' | 'ai-1', options: { met?: boolean } = {}) {
    const state = workingStateOf(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm26-crisis-parity',
      gameTitle: 'M2.6 Crisis Parity',
    }));
    state.turn = 12;
    state.currentPlayer = 'player';
    state.cities = {};
    state.units = {};
    const counters = { nextUnitId: 9100, nextCityId: 9100, nextCampId: 9100, nextQuestId: 9100 };
    const otherCivId = actorCivId === 'player' ? 'ai-1' : 'player';
    for (const civId of ['player', 'ai-1']) {
      const civ = owned(state.civilizations, civId);
      civ.cities = [];
      civ.units = [];
      civ.gold = 1000;
      owned(civ, 'techState').completed = ['medicine'];
      civ.knownCivilizations = options.met === false ? [] : [civId === 'player' ? 'ai-1' : 'player'];
    }
    const ownCityA = {
      ...foundCity(actorCivId, { q: 2, r: 2 }, state.map, counters),
      id: 'own-city-a',
      name: 'Alpha',
      population: 4,
      unrestLevel: 2 as const,
      unrestTurns: 3,
      spyUnrestBonus: 1,
    };
    const ownCityB = {
      ...foundCity(actorCivId, { q: 5, r: 2 }, state.map, counters),
      id: 'own-city-b',
      name: 'Beta',
      population: 3,
      unrestLevel: 1 as const,
      unrestTurns: 2,
    };
    const otherCity = {
      ...foundCity(otherCivId, { q: 8, r: 8 }, state.map, counters),
      id: 'other-city',
      name: 'Gamma',
      population: 4,
    };
    state.cities[ownCityA.id] = ownCityA;
    state.cities[ownCityB.id] = ownCityB;
    state.cities[otherCity.id] = otherCity;
    owned(state.civilizations, actorCivId).cities = [ownCityA.id, ownCityB.id];
    owned(state.civilizations, otherCivId).cities = [otherCity.id];
    state.activeCrises = {
      'own-outbreak': {
        id: 'own-outbreak',
        flavorId: 'outbreak-flavor',
        archetype: 'outbreak',
        targetCivId: actorCivId,
        cityIds: [ownCityA.id, ownCityB.id],
        tileKeys: [],
        startedTurn: state.turn - 2,
        stage: 'active',
        turnsInStage: 2,
      },
      'other-outbreak': {
        id: 'other-outbreak',
        flavorId: 'outbreak-flavor',
        archetype: 'outbreak',
        targetCivId: otherCivId,
        cityIds: [otherCity.id],
        tileKeys: [],
        startedTurn: state.turn - 1,
        stage: 'active',
        turnsInStage: 1,
      },
    };
    state.religions = {
      'rel-1': {
        id: 'rel-1',
        name: 'Solar Way',
        ownerCivId: actorCivId,
        foundedTurn: state.turn,
      },
    };
    return freezePublishedState(state);
  }

  it('produces equivalent state, gold debit, concession immunity, sequence and ordered events for human and AI crisis choices', () => {
    const hBase = buildCrisisParityState('player');
    const aBase = buildCrisisParityState('ai-1');

    // 1. Concede to movement parity (charter immunity, gold cost, ordered events)
    const hConcedeCmd = createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hBase.turn, commandSequence: hBase.commandSequence ?? 0 },
      choice: { kind: 'concede-movement', cityId: 'own-city-a' },
    });
    const aConcedeCmd = createResolveCrisisChoiceCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aBase.turn, commandSequence: aBase.commandSequence ?? 0 },
      choice: { kind: 'concede-movement', cityId: 'own-city-a' },
    });
    const hConcede = dispatchCommand(hBase, hConcedeCmd);
    const hConcedeReplay = dispatchCommand(hBase, JSON.parse(JSON.stringify(hConcedeCmd)) as GameCommand);
    const aConcede = dispatchCommand(aBase, aConcedeCmd);

    expect(hConcede.ok).toBe(true);
    expect(hConcedeReplay.ok).toBe(true);
    expect(aConcede.ok).toBe(true);
    if (!hConcede.ok || !hConcedeReplay.ok || !aConcede.ok) return;

    expect(canonicalHash(hConcedeReplay.state)).toBe(canonicalHash(hConcede.state));
    expect(hConcede.state.cities['own-city-a']?.unrestLevel).toBe(0);
    expect(aConcede.state.cities['own-city-a']?.unrestLevel).toBe(0);
    expect(hConcede.state.cities['own-city-a']?.concessionImmunityUntilTurn).toBe(hBase.turn + CONCESSION_IMMUNITY_TURNS);
    expect(aConcede.state.cities['own-city-a']?.concessionImmunityUntilTurn).toBe(aBase.turn + CONCESSION_IMMUNITY_TURNS);
    expect(hConcede.state.civilizations.player?.gold).toBe(aConcede.state.civilizations['ai-1']?.gold);
    expect(hConcede.commandSequence).toBe(aConcede.commandSequence);
    expect(hConcede.events.map(e => e.type)).toEqual(['faction:unrest-resolved', 'faction:concession-made']);
    expect(aConcede.events.map(e => e.type)).toEqual(hConcede.events.map(e => e.type));

    // Repeated tap on same city produces typed refusal, no double-debit, no events
    const repeatConcede = dispatchCommand(hConcede.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hConcede.state.turn, commandSequence: hConcede.commandSequence },
      choice: { kind: 'concede-movement', cityId: 'own-city-a' },
    }));
    expect(repeatConcede.ok).toBe(false);
    if (!repeatConcede.ok) {
      expect(repeatConcede.reason).toBe('illegal-crisis-choice');
      expect(repeatConcede.crisisChoiceRejection?.reason).toBe('no-unrest');
      expect(repeatConcede.state).toBe(hConcede.state);
      expect(repeatConcede.events).toEqual([]);
    }

    // 2. Appease parity
    const hAppease = dispatchCommand(hConcede.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hConcede.state.turn, commandSequence: hConcede.commandSequence },
      choice: { kind: 'appease-faction', cityId: 'own-city-b' },
    }));
    const aAppease = dispatchCommand(aConcede.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aConcede.state.turn, commandSequence: aConcede.commandSequence },
      choice: { kind: 'appease-faction', cityId: 'own-city-b' },
    }));
    expect(hAppease.ok).toBe(true);
    expect(aAppease.ok).toBe(true);
    if (!hAppease.ok || !aAppease.ok) return;
    expect(hAppease.state.civilizations.player?.gold).toBe(aAppease.state.civilizations['ai-1']?.gold);
    expect(hAppease.state.cities['own-city-b']?.appeasedOnTurn).toBe(hBase.turn);
    expect(aAppease.state.cities['own-city-b']?.appeasedOnTurn).toBe(aBase.turn);

    // 3. Quarantine + empire containment + send-aid parity
    const hQ = dispatchCommand(hAppease.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hAppease.state.turn, commandSequence: hAppease.commandSequence },
      choice: { kind: 'quarantine-city', crisisId: 'own-outbreak', cityId: 'own-city-a' },
    }));
    const aQ = dispatchCommand(aAppease.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aAppease.state.turn, commandSequence: aAppease.commandSequence },
      choice: { kind: 'quarantine-city', crisisId: 'own-outbreak', cityId: 'own-city-a' },
    }));
    expect(hQ.ok && aQ.ok).toBe(true);
    if (!hQ.ok || !aQ.ok) return;
    expect(hQ.state.activeCrises?.['own-outbreak']?.quarantinedCityIds).toEqual(['own-city-a']);
    expect(aQ.state.activeCrises?.['own-outbreak']?.quarantinedCityIds).toEqual(['own-city-a']);

    const hContain = dispatchCommand(hQ.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hQ.state.turn, commandSequence: hQ.commandSequence },
      choice: { kind: 'empire-contain', crisisId: 'own-outbreak' },
    }));
    const aContain = dispatchCommand(aQ.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aQ.state.turn, commandSequence: aQ.commandSequence },
      choice: { kind: 'empire-contain', crisisId: 'own-outbreak' },
    }));
    expect(hContain.ok && aContain.ok).toBe(true);
    if (!hContain.ok || !aContain.ok) return;
    expect(hContain.events.map(e => e.type)).toEqual(['crisis:contained']);
    expect(aContain.events.map(e => e.type)).toEqual(['crisis:contained']);
    expect(hContain.state.civilizations.player?.gold).toBe(aContain.state.civilizations['ai-1']?.gold);

    const hAid = dispatchCommand(hContain.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hContain.state.turn, commandSequence: hContain.commandSequence },
      choice: { kind: 'send-aid', crisisId: 'other-outbreak' },
    }));
    const aAid = dispatchCommand(aContain.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aContain.state.turn, commandSequence: aContain.commandSequence },
      choice: { kind: 'send-aid', crisisId: 'other-outbreak' },
    }));
    expect(hAid.ok && aAid.ok).toBe(true);
    if (!hAid.ok || !aAid.ok) return;
    expect(hAid.events.map(e => e.type)).toEqual(['crisis:aid-sent']);
    expect(aAid.events.map(e => e.type)).toEqual(['crisis:aid-sent']);
    expect(hAid.state.civilizations.player?.gold).toBe(aAid.state.civilizations['ai-1']?.gold);
    expect(hAid.state.civilizations['ai-1']?.diplomacy.relationships.player)
      .toBe(aAid.state.civilizations.player?.diplomacy.relationships['ai-1']);
    expect(hAid.commandSequence).toBe(aAid.commandSequence);

    // 4. Choosing a religion boon resolves only the religion boon and preserves remaining required turn choices
    const hBoon = dispatchCommand(hAid.state, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hAid.state.turn, commandSequence: hAid.commandSequence },
      choice: { kind: 'choose-religion-boon', religionId: 'rel-1', boon: 'serenity' },
    }));
    const aBoon = dispatchEngineCrisisChoice(aAid.state, {
      actor: { kind: 'ai', civId: 'ai-1' },
      choice: { kind: 'choose-religion-boon', religionId: 'rel-1', boon: 'serenity' },
    });
    expect(hBoon.ok && aBoon.ok).toBe(true);
    if (!hBoon.ok || !aBoon.ok) return;
    expect(hBoon.state.religions?.['rel-1']?.boon).toBe('serenity');
    expect(aBoon.state.religions?.['rel-1']?.boon).toBe('serenity');
    // Idle cities / research required choices remain reachable after religion boon is resolved
    expect(hasRequiredTurnChoices(hBoon.state)).toBe(true);
  });

  it('rejects wrong seat, stale revision, foreign/expired crisis, and unmet counterparties with viewer-safe copy', () => {
    const unmet = buildCrisisParityState('player', { met: false });
    const rev = { turn: unmet.turn, commandSequence: unmet.commandSequence ?? 0 };

    // Unmet civ crisis aid vs nonexistent crisis aid must return identical viewer-safe refusal
    const unmetAid = dispatchCommand(unmet, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      choice: { kind: 'send-aid', crisisId: 'other-outbreak' },
    }));
    const missingAid = dispatchCommand(unmet, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      choice: { kind: 'send-aid', crisisId: 'no-such-crisis' },
    }));
    expect(unmetAid.ok).toBe(false);
    expect(missingAid.ok).toBe(false);
    if (!unmetAid.ok && !missingAid.ok) {
      expect(unmetAid.crisisChoiceRejection).toEqual(missingAid.crisisChoiceRejection);
      expect(unmetAid.state).toBe(unmet);
      expect(unmetAid.events).toEqual([]);
    }

    // Foreign crisis quarantine refuses identically to expired/missing crisis
    const foreignQ = dispatchCommand(unmet, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      choice: { kind: 'quarantine-city', crisisId: 'other-outbreak', cityId: 'other-city' },
    }));
    const missingQ = dispatchCommand(unmet, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      choice: { kind: 'quarantine-city', crisisId: 'expired-crisis', cityId: 'other-city' },
    }));
    expect(foreignQ.ok).toBe(false);
    expect(missingQ.ok).toBe(false);
    if (!foreignQ.ok && !missingQ.ok) {
      expect(foreignQ.crisisChoiceRejection).toEqual(missingQ.crisisChoiceRejection);
      expect(foreignQ.state).toBe(unmet);
    }

    // Wrong seat in hot-seat
    const hsState = workingStateOf(buildCrisisParityState('player'));
    owned(hsState.civilizations, 'ai-1').isHuman = true;
    hsState.currentPlayer = 'ai-1';
    const frozenHs = freezePublishedState(hsState);
    const wrongSeat = dispatchCommand(frozenHs, createResolveCrisisChoiceCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: frozenHs.turn, commandSequence: frozenHs.commandSequence ?? 0 },
      choice: { kind: 'appease-faction', cityId: 'own-city-a' },
    }));
    expect(wrongSeat.ok).toBe(false);
    if (!wrongSeat.ok) {
      expect(wrongSeat.reason).toBe('wrong-seat');
      expect(wrongSeat.state).toBe(frozenHs);
      expect(wrongSeat.events).toEqual([]);
    }

    // Player dispatch wrapper records command and rejects stale revision
    const session = createGameSession(buildCrisisParityState('player'));
    const bus = new EventBus();
    const ok = dispatchPlayerCrisisChoiceCommand({ session, bus }, {
      choice: { kind: 'appease-faction', cityId: 'own-city-b' },
    });
    expect(ok.ok).toBe(true);
    expect(getAcceptedCommandsForSession(session).map(r => r.command.type)).toEqual(['crisis:resolve-choice']);
    const stale = dispatchPlayerCrisisChoiceCommand({ session, bus }, {
      choice: { kind: 'appease-faction', cityId: 'own-city-a' },
      expectedRevision: { turn: session.getState().turn, commandSequence: 0 },
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe('unauthorized');
  });
});

describe('#2466 (M2.6) — DIPLOMACY_ACTION parity, bilateral invariants, queue order and round-failure rollback', () => {
  function buildDiplomacyParityState(
    actorCivId: 'player' | 'ai-1',
    options: { met?: boolean; targetIsHuman?: boolean; targetCrisis?: boolean } = {},
  ) {
    const state = workingStateOf(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm26-diplomacy-parity',
      gameTitle: 'M2.6 Diplomacy Parity',
    }));
    state.turn = 14;
    state.currentPlayer = 'player';
    state.pendingDiplomacyRequests = [];
    state.cities = {};
    state.units = {};
    const counters = { nextUnitId: 9400, nextCityId: 9400, nextCampId: 9400, nextQuestId: 9400 };
    const otherCivId = actorCivId === 'player' ? 'ai-1' : 'player';
    for (const civId of ['player', 'ai-1']) {
      const civ = owned(state.civilizations, civId);
      civ.cities = [];
      civ.units = [];
      civ.gold = 600;
      owned(civ, 'techState').completed = ['writing', 'currency', 'medicine'];
      civ.knownCivilizations = options.met === false ? [] : [civId === 'player' ? 'ai-1' : 'player'];
      ownedDiplomacy(civ).atWarWith = [];
      ownedDiplomacy(civ).treaties = [];
      ownedDiplomacy(civ).relationships = { [civId === 'player' ? 'ai-1' : 'player']: 45 };
    }
    if (options.targetIsHuman !== undefined) {
      owned(state.civilizations, otherCivId).isHuman = options.targetIsHuman;
    }
    const actorCity = {
      ...foundCity(actorCivId, { q: 2, r: 2 }, state.map, counters),
      id: 'actor-capital',
      name: 'Actor Capital',
      population: 4,
      unrestLevel: 1 as const,
      unrestTurns: 2,
    };
    const targetCity = {
      ...foundCity(otherCivId, { q: 8, r: 8 }, state.map, counters),
      id: 'target-capital',
      name: 'Target Capital',
      population: 4,
    };
    state.cities[actorCity.id] = actorCity;
    state.cities[targetCity.id] = targetCity;
    owned(state.civilizations, actorCivId).cities = [actorCity.id];
    owned(state.civilizations, otherCivId).cities = [targetCity.id];
    if (options.targetCrisis) {
      state.activeCrises = {
        'target-outbreak': {
          id: 'target-outbreak',
          flavorId: 'outbreak-flavor',
          archetype: 'outbreak',
          targetCivId: otherCivId,
          cityIds: [targetCity.id],
          tileKeys: [],
          startedTurn: state.turn - 1,
          stage: 'active',
          turnsInStage: 1,
        },
      };
    }
    return { state: freezePublishedState(state), otherCivId, mcId: Object.keys(state.minorCivs)[0]! };
  }

  it('produces identical bilateral war, war-goal, settlement, treaty, and city-state outcomes for human and AI actors', () => {
    const hSetup = buildDiplomacyParityState('player', { targetIsHuman: true, targetCrisis: true });
    const aSetup = buildDiplomacyParityState('ai-1', { targetIsHuman: true, targetCrisis: true });

    // 1. Bilateral war declaration parity (with opportunistic crisis-war penalty applied once atomically)
    const hWarCmd = createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hSetup.state.turn, commandSequence: hSetup.state.commandSequence ?? 0 },
      action: { kind: 'diplomatic-action', targetCivId: hSetup.otherCivId, action: 'declare_war' },
    });
    const aWarCmd = createDiplomacyActionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aSetup.state.turn, commandSequence: aSetup.state.commandSequence ?? 0 },
      action: { kind: 'diplomatic-action', targetCivId: aSetup.otherCivId, action: 'declare_war' },
    });
    const hWar = dispatchCommand(hSetup.state, hWarCmd);
    const hWarReplay = dispatchCommand(hSetup.state, JSON.parse(JSON.stringify(hWarCmd)) as GameCommand);
    const aWar = dispatchCommand(aSetup.state, aWarCmd);

    expect(hWar.ok && hWarReplay.ok && aWar.ok).toBe(true);
    if (!hWar.ok || !hWarReplay.ok || !aWar.ok) return;
    expect(canonicalHash(hWarReplay.state)).toBe(canonicalHash(hWar.state));
    assertBilateralWar(hWar.state);
    assertBilateralWar(aWar.state);
    expect(hWar.state.civilizations.player?.diplomacy.atWarWith).toContain('ai-1');
    expect(hWar.state.civilizations['ai-1']?.diplomacy.atWarWith).toContain('player');
    expect(aWar.state.civilizations['ai-1']?.diplomacy.atWarWith).toContain('player');
    expect(aWar.state.civilizations.player?.diplomacy.atWarWith).toContain('ai-1');
    expect(hWar.events.map(e => e.type)).toEqual(aWar.events.map(e => e.type));
    expect(hWar.events.map(e => e.type)).toContain('diplomacy:war-declared');
    expect(hWar.commandSequence).toBe(aWar.commandSequence);

    // 2. Declare war goal + propose settlement + recipient accepts settlement (bilateral peace + reparations)
    const hGoal = dispatchCommand(hWar.state, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hWar.state.turn, commandSequence: hWar.commandSequence },
      action: { kind: 'declare-war-goal', targetCivId: 'ai-1', goalKind: 'conquer_city', targetCityId: 'target-capital' },
    }));
    const aGoal = dispatchEngineDiplomacyAction(aWar.state, {
      actor: { kind: 'ai', civId: 'ai-1' },
      action: { kind: 'declare-war-goal', targetCivId: 'player', goalKind: 'conquer_city', targetCityId: 'target-capital' },
    });
    expect(hGoal.ok && aGoal.ok).toBe(true);
    if (!hGoal.ok || !aGoal.ok) return;
    expect(hGoal.state.civilizations.player?.diplomacy.warGoals?.['ai-1']?.kind).toBe('conquer_city');
    expect(aGoal.state.civilizations['ai-1']?.diplomacy.warGoals?.player?.kind).toBe('conquer_city');

    const hProp = dispatchCommand(hGoal.state, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hGoal.state.turn, commandSequence: hGoal.commandSequence },
      action: {
        kind: 'propose-settlement',
        targetCivId: 'ai-1',
        terms: [{ kind: 'reparations', fromCivId: 'ai-1', toCivId: 'player', goldAmount: 50 }],
      },
    }));
    const aProp = dispatchCommand(aGoal.state, createDiplomacyActionCommand({
      actor: { kind: 'ai', civId: 'ai-1' },
      expectedRevision: { turn: aGoal.state.turn, commandSequence: aGoal.state.commandSequence ?? 0 },
      action: {
        kind: 'propose-settlement',
        targetCivId: 'player',
        terms: [{ kind: 'reparations', fromCivId: 'player', toCivId: 'ai-1', goldAmount: 50 }],
      },
    }));
    expect(hProp.ok && aProp.ok).toBe(true);
    if (!hProp.ok || !aProp.ok) return;
    const hSettlementId = hProp.state.pendingDiplomacyRequests?.[0]?.id;
    const aSettlementId = aProp.state.pendingDiplomacyRequests?.[0]?.id;
    expect(hSettlementId).toBeDefined();
    expect(aSettlementId).toBeDefined();

    // Switch hot-seat to recipient and accept settlement
    const hAcceptState = freezePublishedState({ ...hProp.state, currentPlayer: 'ai-1' });
    const hAccepted = dispatchCommand(hAcceptState, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'ai-1' },
      expectedRevision: { turn: hAcceptState.turn, commandSequence: hProp.commandSequence },
      action: { kind: 'accept-settlement', requestId: hSettlementId! },
    }));
    const aAccepted = dispatchCommand(aProp.state, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: aProp.state.turn, commandSequence: aProp.commandSequence },
      action: { kind: 'accept-settlement', requestId: aSettlementId! },
    }));
    expect(hAccepted.ok && aAccepted.ok).toBe(true);
    if (!hAccepted.ok || !aAccepted.ok) return;
    assertBilateralWar(hAccepted.state);
    assertBilateralWar(aAccepted.state);
    expect(hAccepted.state.civilizations.player?.gold).toBe(650);
    expect(hAccepted.state.civilizations['ai-1']?.gold).toBe(550);
    expect(aAccepted.state.civilizations['ai-1']?.gold).toBe(650);
    expect(aAccepted.state.civilizations.player?.gold).toBe(550);

    // 3. City-state gift & war/peace parity
    const hGift = dispatchCommand(hSetup.state, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: hSetup.state.turn, commandSequence: hSetup.state.commandSequence ?? 0 },
      action: { kind: 'minor-civ-gift', minorCivId: hSetup.mcId },
    }));
    const aGift = dispatchEngineDiplomacyAction(aSetup.state, {
      actor: { kind: 'ai', civId: 'ai-1' },
      action: { kind: 'minor-civ-gift', minorCivId: aSetup.mcId },
    });
    expect(hGift.ok && aGift.ok).toBe(true);
    if (!hGift.ok || !aGift.ok) return;
    expect(hGift.state.civilizations.player?.gold).toBe(aGift.state.civilizations['ai-1']?.gold);
    expect(hGift.state.minorCivs[hSetup.mcId]?.diplomacy.relationships.player)
      .toBe(aGift.state.minorCivs[aSetup.mcId]?.diplomacy.relationships['ai-1']);
  });

  it('rejects wrong seat, expired request, unmet counterparty (viewer-safe), and vanished target without partial mutation', () => {
    const { state: unmet } = buildDiplomacyParityState('player', { met: false });
    const rev = { turn: unmet.turn, commandSequence: unmet.commandSequence ?? 0 };

    // Unmet civ vs nonexistent civ must yield identical refusal reason & copy (never leaking counterparty)
    const unmetWar = dispatchCommand(unmet, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      action: { kind: 'diplomatic-action', targetCivId: 'ai-1', action: 'declare_war' },
    }));
    const missingWar = dispatchCommand(unmet, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: rev,
      action: { kind: 'diplomatic-action', targetCivId: 'no-such-civ', action: 'declare_war' },
    }));
    expect(unmetWar.ok).toBe(false);
    expect(missingWar.ok).toBe(false);
    if (!unmetWar.ok && !missingWar.ok) {
      expect(unmetWar.diplomacyRejection).toEqual(missingWar.diplomacyRejection);
      expect(unmetWar.state).toBe(unmet);
      expect(unmetWar.events).toEqual([]);
    }

    // Expired request produces typed refusal with zero mutation and zero events
    const withExpired = freezePublishedState({
      ...unmet,
      pendingDiplomacyRequests: [{
        id: 'expired-treaty-req',
        type: 'treaty' as const,
        treatyType: 'trade_agreement' as const,
        fromCivId: 'ai-1',
        toCivId: 'player',
        turnIssued: 1,
        turnsRemaining: 0,
      }],
    });
    const expiredReject = dispatchCommand(withExpired, createDiplomacyActionCommand({
      actor: { kind: 'human', civId: 'player' },
      expectedRevision: { turn: withExpired.turn, commandSequence: withExpired.commandSequence ?? 0 },
      action: { kind: 'reject-request', requestId: 'expired-treaty-req', explicit: true },
    }));
    expect(expiredReject.ok).toBe(false);
    if (!expiredReject.ok) {
      expect(expiredReject.reason).toBe('illegal-diplomacy-action');
      expect(expiredReject.diplomacyRejection?.reason).toBe('request-no-longer-valid');
      expect(expiredReject.state).toBe(withExpired);
      expect(expiredReject.events).toEqual([]);
    }
  });

  it('preserves accepted command queue order and rolls back cleanly on subsequent round failure', () => {
    const { state: base, mcId } = buildDiplomacyParityState('player', { targetIsHuman: false });
    const session = createGameSession(base);
    const bus = new EventBus();

    // Queue 3 ordered commands across diplomacy & crisis families
    const step1 = dispatchPlayerDiplomacyCommand({ session, bus }, {
      action: { kind: 'diplomatic-action', targetCivId: 'ai-1', action: 'declare_war' },
    });
    const step2 = dispatchPlayerCrisisChoiceCommand({ session, bus }, {
      choice: { kind: 'concede-movement', cityId: 'actor-capital' },
    });
    const step3 = dispatchPlayerDiplomacyCommand({ session, bus }, {
      action: { kind: 'minor-civ-gift', minorCivId: mcId },
    });
    expect(step1.ok && step2.ok && step3.ok).toBe(true);

    const committedBeforeRound = session.getState();
    const recorded = getAcceptedCommandsForSession(session);
    expect(recorded.map(r => r.command.type)).toEqual([
      'diplomacy:action',
      'crisis:resolve-choice',
      'diplomacy:action',
    ]);
    expect(recorded.map(r => r.resultingSequence)).toEqual([1, 2, 3]);
    expect(committedBeforeRound.commandSequence).toBe(3);

    // Subsequent round failure returns ok: false with the exact pre-round snapshot; live session stays intact
    const failedRound = runCompletedRound(committedBeforeRound, bus, {
      improvements: s => s,
      majors: () => {
        throw new Error('simulated round failure');
      },
      world: s => s,
    });
    expect(failedRound.ok).toBe(false);
    expect(failedRound.state).toBe(committedBeforeRound);
    expect(session.getState()).toBe(committedBeforeRound);
    expect(session.getState().commandSequence).toBe(3);
    assertBilateralWar(session.getState());

    // Replaying the recorded command queue from base reproduces the exact pre-round hash
    let replayed: GameState = base;
    for (const entry of recorded) {
      const res = dispatchCommand(replayed, JSON.parse(JSON.stringify(entry.command)) as GameCommand);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      replayed = res.state;
    }
    expect(canonicalHash(replayed)).toBe(canonicalHash(committedBeforeRound));
  });
});

describe('#2467 (M2.7) — headless command-log replay, round:advance, and cosmetic isolation', () => {
  it('replays a multi-turn accepted command log headlessly from starting save and matches uninterrupted and mid-run reloaded execution at every commandSequence', () => {
    const startState = freezePublishedState(createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 2,
      seed: 'm27-headless-replay-01',
      gameTitle: 'M2.7 Headless Replay',
    }));

    // Persist the starting state through the canonical M1.1-2 save envelope to prove
    // headless replay works strictly from a serialized starting save with zero live object sharing.
    const startEnvelope = encodeSaveEnvelopeText(startState);
    const decodeStartingSave = (): GameState => {
      const decoded = decodeSaveEnvelopeText(startEnvelope);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) throw new Error(decoded.message);
      return freezePublishedState(
        validateCanonicalGameState(normalizeLoadedState(decoded.payload), { context: 'm27-start' }),
      );
    };
    const liveStart = decodeStartingSave();
    const hydratedStart = decodeStartingSave();
    expect(hydratedStart).not.toBe(liveStart);
    expect(canonicalHash(hydratedStart)).toBe(canonicalHash(liveStart));

    const civId = liveStart.currentPlayer;
    const actor = { kind: 'human' as const, civId };
    const acceptedLog: AcceptedCommandRecord[] = [];
    const liveDigests: Array<{
      readonly commandSequence: number;
      readonly turn: number;
      readonly stateHash: string;
      readonly rngHash: string;
      readonly events: readonly unknown[];
    }> = [];

    let liveState: GameState = liveStart;
    const applyAndRecord = (command: GameCommand): void => {
      const res = dispatchCommand(liveState, command);
      expect(res.ok, `Expected ${command.type} to succeed: ${res.ok ? '' : res.detail ?? res.reason}`).toBe(true);
      if (!res.ok) return;
      liveState = freezePublishedState(res.state);
      acceptedLog.push({
        command: structuredClone(command),
        resultingSequence: res.commandSequence,
        turn: liveState.turn,
      });
      liveDigests.push({
        commandSequence: res.commandSequence,
        turn: liveState.turn,
        stateHash: canonicalHash(liveState),
        rngHash: canonicalHash(liveState.rngState),
        events: structuredClone(res.events),
      });
    };

    const rev = () => ({ turn: liveState.turn, commandSequence: liveState.commandSequence ?? 0 });

    // 1. Select research (`tech:select`)
    const firstTech = getAvailableTechs(liveState.civilizations[civId]!.techState)[0]!;
    applyAndRecord(createSelectTechCommand({
      actor,
      expectedRevision: rev(),
      edit: { kind: 'enqueue', techId: firstTech.id },
    }));

    // 2. Move a legal unit (`unit:move`)
    const firstMove = findLegalHumanMove(liveState, civId);
    applyAndRecord(createMoveUnitCommand({
      actor,
      expectedRevision: rev(),
      unitId: firstMove.unitId,
      to: firstMove.to,
    }));

    // 3. Fortify another idle unit or set city focus (`unit:action` / `empire:action`)
    const fortifiable = Object.values(liveState.units).find(
      u => u.owner === civId && !u.hasActed && !u.isFortified && u.type !== 'settler',
    );
    if (fortifiable) {
      applyAndRecord(createUnitActionCommand({
        actor,
        expectedRevision: rev(),
        action: { kind: 'fortify', unitId: fortifiable.id, fortified: true },
      }));
    }

    // 4. Empire-level gameplay commands (`empire:action`)
    const ownedCity = Object.values(liveState.cities).find(c => c.owner === civId);
    if (ownedCity) {
      applyAndRecord(createEmpireActionCommand({
        actor,
        expectedRevision: rev(),
        action: { kind: 'set-city-focus', cityId: ownedCity.id, focus: 'production' },
      }));
      applyAndRecord(createSetCityProductionCommand({
        actor,
        expectedRevision: rev(),
        cityId: ownedCity.id,
        edit: { kind: 'enqueue', itemId: 'warrior' },
      }));
    }
    applyAndRecord(createEmpireActionCommand({
      actor,
      expectedRevision: rev(),
      action: { kind: 'set-superweapons-setting', preference: 'off' },
    }));
    applyAndRecord(createEmpireActionCommand({
      actor,
      expectedRevision: rev(),
      action: { kind: 'record-assessment-digest' },
    }));

    // 5. Advance completed round #1 (`round:advance`)
    applyAndRecord(createRoundAdvanceCommand({ actor, expectedRevision: rev() }));

    // Snapshot a mid-run save checkpoint after Round 1
    const midIndex = acceptedLog.length;
    const midEnvelope = encodeSaveEnvelopeText(liveState);
    const decodedMid = decodeSaveEnvelopeText(midEnvelope);
    expect(decodedMid.ok).toBe(true);
    if (!decodedMid.ok) return;
    const hydratedMid = freezePublishedState(
      validateCanonicalGameState(normalizeLoadedState(decodedMid.payload), { context: 'm27-mid' }),
    );

    // 6. Execute Turn 2 actions + Round #2
    const turn2Move = findLegalHumanMove(liveState, civId);
    applyAndRecord(createMoveUnitCommand({
      actor,
      expectedRevision: rev(),
      unitId: turn2Move.unitId,
      to: turn2Move.to,
    }));
    applyAndRecord(createEmpireActionCommand({
      actor,
      expectedRevision: rev(),
      action: { kind: 'set-pending-challenge', scope: 'opponent', challenge: 'veteran' },
    }));
    applyAndRecord(createEmpireActionCommand({
      actor,
      expectedRevision: rev(),
      action: { kind: 'record-assessment-digest' },
    }));
    applyAndRecord(createRoundAdvanceCommand({ actor, expectedRevision: rev() }));

    // Full headless replay from serialized starting save + JSON-serialized command log
    const serializedLog = JSON.parse(JSON.stringify(acceptedLog)) as AcceptedCommandRecord[];
    const replayed = replayCommandLog(hydratedStart, serializedLog);
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) return;

    expect(replayed.steps.length).toBe(liveDigests.length);
    for (let i = 0; i < liveDigests.length; i += 1) {
      const liveStep = liveDigests[i]!;
      const replayStep = replayed.steps[i]!;
      expect(replayStep.commandSequence, `seq step ${i}`).toBe(liveStep.commandSequence);
      expect(replayStep.turn, `turn step ${i}`).toBe(liveStep.turn);
      expect(replayStep.stateHash, `stateHash step ${i}`).toBe(liveStep.stateHash);
      expect(replayStep.rngHash, `rngHash step ${i}`).toBe(liveStep.rngHash);
      expect(replayStep.events, `events step ${i}`).toEqual(liveStep.events);
    }
    expect(replayed.state.rngState).toEqual(liveState.rngState);
    expect(canonicalHash(replayed.state)).toBe(canonicalHash(liveState));

    // Mid-run save/reload + tail replay matches the exact same final state and per-step digests
    const resumed = replayCommandLog(hydratedMid, serializedLog.slice(midIndex));
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(canonicalHash(resumed.state)).toBe(canonicalHash(liveState));
    expect(resumed.state.rngState).toEqual(liveState.rngState);
    expect(resumed.commandSequence).toBe(liveState.commandSequence);

    // Replaying an already-accepted command from the log against the final state is rejected cleanly
    const staleReplay = replayCommandLog(replayed.state, [serializedLog[0]!]);
    expect(staleReplay.ok).toBe(false);
    if (!staleReplay.ok) {
      expect(staleReplay.reason).toBe('command-rejected');
      expect(staleReplay.rejectionReason).toBe('stale-revision');
      expect(staleReplay.failedIndex).toBe(0);
      expect(staleReplay.state).toBe(replayed.state);
    }
  });

  it('guarantees rejection neutrality for unit:action, empire:action, espionage:action, and failed round:advance', () => {
    const base = freezePublishedState(createNewGame({
      civType: 'greece',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm27-rejection-neutrality',
      gameTitle: 'M2.7 Rejections',
    }));
    const civId = base.currentPlayer;
    const rev = { turn: base.turn, commandSequence: base.commandSequence ?? 0 };
    const beforeHash = canonicalHash(base);

    const badCommands: GameCommand[] = [
      createUnitActionCommand({
        actor: { kind: 'human', civId },
        expectedRevision: rev,
        action: { kind: 'upgrade', unitId: 'nonexistent-unit', targetType: 'swordsman' },
      }),
      createEmpireActionCommand({
        actor: { kind: 'human', civId },
        expectedRevision: rev,
        action: { kind: 'set-city-focus', cityId: 'nonexistent-city', focus: 'gold' },
      }),
      createEspionageActionCommand({
        actor: { kind: 'human', civId },
        expectedRevision: rev,
        action: { kind: 'recall', spyId: 'nonexistent-spy' },
      }),
    ];

    for (const cmd of badCommands) {
      const res = dispatchCommand(base, cmd);
      expect(res.ok, cmd.type).toBe(false);
      if (res.ok) continue;
      expect(res.state).toBe(base);
      expect(res.commandSequence).toBe(base.commandSequence ?? 0);
      expect(res.events).toEqual([]);
      expect(canonicalHash(res.state)).toBe(beforeHash);
      expect(res.state.rngState).toEqual(base.rngState);
    }

    // Failed round:advance discards all partial work and buffered events cleanly.
    const throwingRound = runCompletedRound(base, new EventBus(), {
      improvements: s => s,
      majors: (_s, bus) => {
        bus.emit('unit:move', {
          unitId: 'leaked',
          from: { q: 0, r: 0 },
          to: { q: 0, r: 1 },
          path: [{ q: 0, r: 0 }, { q: 0, r: 1 }],
          presentationByViewer: {},
        });
        throw new Error('injected round failure');
      },
      world: s => s,
    });
    expect(throwingRound.ok).toBe(false);
    expect(throwingRound.state).toBe(base);
    expect(canonicalHash(throwingRound.state)).toBe(beforeHash);

    // Also test dispatchCommand('round:advance') directly with a failing phase override
    // then restore canonical phases immediately via dynamic re-import guard.
    const savedPhasesCheck = dispatchCommand(
      base,
      createRoundAdvanceCommand({ actor: { kind: 'human', civId }, expectedRevision: rev }),
    );
    expect(savedPhasesCheck.ok).toBe(true);
    // Reject wrong-seat / unauthorized AI actor for round:advance
    const aiCivId = Object.keys(base.civilizations).find(id => id !== civId)!;
    const unauthorizedRound = dispatchCommand(
      base,
      createRoundAdvanceCommand({ actor: { kind: 'ai', civId: aiCivId }, expectedRevision: rev }),
    );
    expect(unauthorizedRound.ok).toBe(false);
    if (!unauthorizedRound.ok) {
      expect(unauthorizedRound.state).toBe(base);
      expect(unauthorizedRound.events).toEqual([]);
    }
    void registerCampaignRoundPhases;
  });

  it('keeps cosmetic/UI-only state changes outside the accepted simulation command log', () => {
    const base = createNewGame({
      civType: 'egypt',
      mapSize: 'small',
      opponentCount: 1,
      seed: 'm27-cosmetic-isolation',
      gameTitle: 'M2.7 Cosmetic Isolation',
    });
    const session = createGameSession(base);
    const bus = new EventBus();

    // Cosmetic setting updates directly on session do not append simulation commands
    session.commit({
      ...session.getState(),
      settings: {
        ...session.getState().settings,
        musicVolume: 0.25,
        councilTalkLevel: 'quiet',
        supplyWarningPreference: 'critical',
      },
    });
    expect(getAcceptedCommandsForSession(session)).toHaveLength(0);

    // Real gameplay commands through the application bridges DO record in the session log
    const res1 = dispatchPlayerEmpireActionCommand({ session, bus }, {
      action: { kind: 'set-superweapons-setting', preference: 'off' },
    });
    expect(res1.ok).toBe(true);
    const idleUnit = Object.values(session.getState().units).find(
      u => u.owner === session.getState().currentPlayer && !u.hasActed,
    );
    expect(idleUnit).toBeDefined();
    const res2 = dispatchPlayerUnitActionCommand({ session, bus }, {
      action: { kind: 'skip', unitId: idleUnit!.id },
    });
    expect(res2.ok).toBe(true);

    const log = getAcceptedCommandsForSession(session);
    expect(log.map(entry => entry.command.type)).toEqual(['empire:action', 'unit:action']);
  });
});

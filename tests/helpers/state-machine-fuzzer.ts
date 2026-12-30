import { publish, published, announced } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from './fixture-value';
import type { DiplomaticAction, GameState, HexCoord } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { runCampaignRound } from '@/application/controllers/turn-round-replay';
import { createSimulationRng } from '@/kernel/simulation-rng';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { applyPillageToState } from '@/domain/logistics/pillage.commands';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { sanitizeResearchQueue, startResearch } from '@/domain/research/research.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { enqueueResearch } from '@/domain/cities/research-queue.commands';
import { moveQueuedId, removeQueuedId } from '@/domain/cities/queue-order.queries';
import { getQueueableProductionForCity } from '@/domain/cities/queueable-production.queries';
import {
  getAvailableDiplomaticActions,
  applyDiplomaticAction,
  acceptDiplomaticRequest,
  rejectDiplomaticRequest,
} from '@/domain/diplomacy/diplomacy.commands';
import { getTransportCargo, getUnloadDestinations, isNavalTransportUnit } from '@/domain/units/transport.queries';
import { loadUnitOntoTransport, unloadUnitFromTransport } from '@/domain/units/transport.commands';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { migrateSaveToCurrent } from '@/engine/persistence/save-migrations';
import { assertGameStateInvariants } from './game-state-invariants';
import { assertSimulationEquivalent } from './deterministic-state';

/**
 * #1957 — Deterministic seeded state-machine fuzzer & delta-debugging shrinker.
 *
 * Uses `createSimulationRng` (never `Math.random()`) to generate reproducible
 * sequences of legal and boundary-illegal player/AI actions, asserting
 * `assertGameStateInvariants(state)` after every transition. When a failure is
 * found, `shrinkActionSequence` reduces the failing action trace to a minimal
 * reproducible counterexample.
 */

export type FuzzAction =
  | { kind: 'move_unit'; civId: string; unitId: string; to: HexCoord; boundaryIllegal?: boolean }
  | { kind: 'pillage'; civId: string; unitId: string }
  | { kind: 'research_select'; civId: string; techId: string; mode: 'start' | 'enqueue' }
  | { kind: 'production_queue'; civId: string; cityId: string; op: 'enqueue' | 'reorder' | 'remove'; itemId?: string }
  | { kind: 'diplomacy_action'; civId: string; targetCivId: string; action: DiplomaticAction }
  | { kind: 'diplomacy_request'; civId: string; requestId: string; accept: boolean }
  | { kind: 'transport_load'; transportId: string; cargoUnitId: string }
  | { kind: 'transport_unload'; transportId: string; cargoUnitId: string; to: HexCoord }
  | { kind: 'end_turn' }
  | { kind: 'save_load_roundtrip' };

export interface FuzzRunOptions {
  /** Number of actions to generate and execute. Default: 20. */
  steps?: number;
  /** Optional custom invariant checker (defaults to `assertGameStateInvariants`). */
  checkInvariants?: (state: WorkingState, context: string) => void;
  /** Whether to automatically shrink any failing sequence. Default: true. */
  shrinkOnFailure?: boolean;
}

export interface FuzzRunResult {
  finalState: GameState;
  actionsExecuted: FuzzAction[];
  turnsAdvanced: number;
}

function pick<T>(items: readonly T[], rng: () => number): T | undefined {
  if (items.length === 0) return undefined;
  const idx = Math.floor(rng() * items.length);
  return items[Math.min(idx, items.length - 1)];
}

/**
 * Execute a single `FuzzAction` against `state`. Legal actions advance state;
 * boundary-illegal actions must reject cleanly without corrupting invariants.
 */
function applyFuzzAction(state: GameState, action: FuzzAction, bus: EventBus): GameState {
  if (state.gameOver && action.kind !== 'save_load_roundtrip') {
    return state;
  }

  switch (action.kind) {
    case 'move_unit': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== action.civId) return state;
      const res = executeUnitMove(state, action.unitId, action.to, {
        actor: 'player',
        civId: action.civId,
      });
      if (res.ok) publish(bus, res.events);
      return res.ok ? res.state : state;
    }

    case 'pillage': {
      const unit = state.units[action.unitId];
      if (!unit || unit.owner !== action.civId) return state;
      const res = applyPillageToState(state, action.unitId);
      publish(bus, res.events);
      return res.ok ? res.state : state;
    }

    case 'research_select': {
      const civ = state.civilizations[action.civId];
      if (!civ || civ.isEliminated) return state;
      if (action.mode === 'start') {
        // Only start if legal; boundary-illegal calls test sanitizeResearchQueue stability
        const available = getAvailableTechs(civ.techState);
        if (!available.some(t => t.id === action.techId)) {
          const sanitized = sanitizeResearchQueue(
            civ.techState.completed,
            civ.techState.currentResearch,
            [...civ.techState.researchQueue, action.techId],
          );
          return {
            ...state,
            civilizations: {
              ...state.civilizations,
              [action.civId]: {
                ...civ,
                techState: { ...civ.techState, researchQueue: sanitized },
              },
            },
          };
        }
        const nextTech = startResearch(civ.techState, action.techId);
        const sanitizedQueue = sanitizeResearchQueue(
          nextTech.completed,
          nextTech.currentResearch,
          nextTech.researchQueue,
        );
        return {
          ...state,
          civilizations: {
            ...state.civilizations,
            [action.civId]: {
              ...civ,
              techState: { ...nextTech, researchQueue: sanitizedQueue },
            },
          },
        };
      }
      try {
        const enqueued = enqueueResearch(civ.techState, action.techId);
        return {
          ...state,
          civilizations: {
            ...state.civilizations,
            [action.civId]: { ...civ, techState: enqueued },
          },
        };
      } catch {
        // Expected validation rejection (e.g. queue limit reached, missing prereq, already completed)
        return state;
      }
    }

    case 'production_queue': {
      const city = state.cities[action.cityId];
      if (!city || city.owner !== action.civId) return state;
      let nextQueue = [...city.productionQueue];
      if (action.op === 'enqueue' && action.itemId) {
        const eligible = getQueueableProductionForCity(state, action.cityId);
        if (!eligible) return state;
        const allowed = new Set<string>([
          ...eligible.units.map(u => u.type),
          ...eligible.buildings.map(b => b.id),
        ]);
        if (!allowed.has(action.itemId)) return state;
        nextQueue.push(action.itemId);
      } else if (action.op === 'reorder' && nextQueue.length >= 2) {
        nextQueue = moveQueuedId(nextQueue, nextQueue.length - 1, 0);
      } else if (action.op === 'remove' && nextQueue.length >= 1) {
        nextQueue = removeQueuedId(nextQueue, nextQueue.length - 1);
      } else {
        return state;
      }
      return {
        ...state,
        cities: {
          ...state.cities,
          [action.cityId]: { ...city, productionQueue: nextQueue },
        },
      };
    }

    case 'diplomacy_action': {
      const fromCiv = state.civilizations[action.civId];
      const toCiv = state.civilizations[action.targetCivId];
      if (!fromCiv || !toCiv || fromCiv.isEliminated || toCiv.isEliminated) return state;
      const available = getAvailableDiplomaticActions(state, action.civId, action.targetCivId);
      if (!available.includes(action.action)) return state;
      const res = announced(bus, applyDiplomaticAction(state, action.civId, action.targetCivId, action.action));
      return res.ok ? res.state : state;
    }

    case 'diplomacy_request': {
      const exists = (state.pendingDiplomacyRequests ?? []).some(r => r.id === action.requestId);
      if (!exists) return state;
      if (action.accept) {
        const res = announced(bus, acceptDiplomaticRequest(state, action.civId, action.requestId));
        return res.ok ? res.state : state;
      }
      return published(bus, rejectDiplomaticRequest(state, action.civId, action.requestId, true));
    }

    case 'transport_load': {
      const transport = state.units[action.transportId];
      const cargo = state.units[action.cargoUnitId];
      if (!transport || !cargo) return state;
      const res = loadUnitOntoTransport(state, action.cargoUnitId, action.transportId);
      return res.ok ? res.state : state;
    }

    case 'transport_unload': {
      const transport = state.units[action.transportId];
      const cargo = state.units[action.cargoUnitId];
      if (!transport || !cargo || cargo.transportId !== action.transportId) return state;
      const res = unloadUnitFromTransport(state, action.transportId, action.cargoUnitId, action.to);
      return res.ok ? res.state : state;
    }

    case 'end_turn': {
      const hasNonHumanMajor = Object.values(state.civilizations).some(c => !c.isHuman && !c.isEliminated);
      if (hasNonHumanMajor) {
        const round = runCampaignRound(state, bus);
        if (!round.ok) throw round.error;
        return round.state;
      }
      return processTurn(state, bus);
    }

    case 'save_load_roundtrip': {
      const serialized = JSON.parse(JSON.stringify(state)) as GameState;
      const reloaded = migrateSaveToCurrent(serialized);
      assertSimulationEquivalent(state, reloaded, `fuzz save/load at turn ${state.turn}`);
      return reloaded;
    }
  }
}

/**
 * Generate one deterministic legal or boundary-illegal action from `state`
 * using `createSimulationRng`.
 */
function generateFuzzAction(state: GameState, step: number): FuzzAction {
  const rng = createSimulationRng(state, { domain: 'state-machine-fuzzer', ordinal: step });
  const roll = rng();

  // Periodically exercise save/load round-trip and turn advancement
  if (step > 0 && step % 9 === 0) return { kind: 'save_load_roundtrip' };
  if (roll < 0.24) return { kind: 'end_turn' };

  const civId = state.currentPlayer;
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated) return { kind: 'end_turn' };

  // Handle pending diplomacy requests when present
  const pendingForCiv = (state.pendingDiplomacyRequests ?? []).filter(r => r.toCivId === civId);
  if (pendingForCiv.length > 0 && roll < 0.40) {
    const req = pick(pendingForCiv, rng)!;
    return { kind: 'diplomacy_request', civId, requestId: req.id, accept: rng() < 0.5 };
  }

  // Unit movement (legal neighbor OR boundary-illegal off-map/random step)
  if (roll < 0.54) {
    const movableUnits = civ.units
      .map(id => state.units[id])
      .filter((u): u is NonNullable<typeof u> => Boolean(u && !u.transportId && u.movementPointsLeft > 0));
    const unit = pick(movableUnits, rng);
    if (unit) {
      const tryBoundaryIllegal = rng() < 0.2;
      if (tryBoundaryIllegal) {
        return {
          kind: 'move_unit',
          civId,
          unitId: unit.id,
          to: { q: -99, r: -99 },
          boundaryIllegal: true,
        };
      }
      const neighbor = pick(hexNeighbors(unit.position), rng);
      if (neighbor) {
        return { kind: 'move_unit', civId, unitId: unit.id, to: neighbor };
      }
    }
  }

  // Naval transport load / unload
  if (roll < 0.62) {
    const transports = civ.units
      .map(id => state.units[id])
      .filter((u): u is NonNullable<typeof u> => Boolean(u && isNavalTransportUnit(u)));
    const transport = pick(transports, rng);
    if (transport) {
      const cargo = getTransportCargo(state, transport.id);
      if (cargo.length > 0 && rng() < 0.5) {
        const cargoUnit = pick(cargo, rng)!;
        const dests = getUnloadDestinations(state, transport.id, cargoUnit.id);
        const to = pick(dests, rng) ?? { q: transport.position.q, r: transport.position.r };
        return { kind: 'transport_unload', transportId: transport.id, cargoUnitId: cargoUnit.id, to };
      }
      const landUnit = civ.units
        .map(id => state.units[id])
        .find(u => u && !u.transportId && !isNavalTransportUnit(u));
      if (landUnit) {
        return { kind: 'transport_load', transportId: transport.id, cargoUnitId: landUnit.id };
      }
    }
  }

  // Pillage attempt (legal or boundary-illegal)
  if (roll < 0.68) {
    const unit = pick(
      civ.units.map(id => state.units[id]).filter((u): u is NonNullable<typeof u> => Boolean(u && !u.transportId)),
      rng,
    );
    if (unit) {
      return { kind: 'pillage', civId, unitId: unit.id };
    }
  }

  // Research selection / queue (including boundary-illegal prerequisite-locked tech)
  if (roll < 0.78) {
    const available = getAvailableTechs(civ.techState);
    if (rng() < 0.25) {
      // Boundary-illegal tech from late tree to exercise prerequisite sanitization (#1755)
      const locked = pick(TECH_TREE, rng);
      if (locked) {
        return { kind: 'research_select', civId, techId: locked.id, mode: rng() < 0.5 ? 'start' : 'enqueue' };
      }
    }
    const chosen = pick(available, rng);
    if (chosen) {
      return {
        kind: 'research_select',
        civId,
        techId: chosen.id,
        mode: civ.techState.currentResearch === null || rng() < 0.5 ? 'start' : 'enqueue',
      };
    }
  }

  // City production queue
  if (roll < 0.89) {
    const cityId = pick(civ.cities, rng);
    if (cityId) {
      const eligible = getQueueableProductionForCity(state, cityId);
      const pool: string[] = eligible
        ? [...eligible.units.map(u => u.type), ...eligible.buildings.map(b => b.id)]
        : [];
      const opRoll = rng();
      if (opRoll < 0.6 && pool.length > 0) {
        return { kind: 'production_queue', civId, cityId, op: 'enqueue', itemId: pick(pool, rng) };
      }
      if (opRoll < 0.8) {
        return { kind: 'production_queue', civId, cityId, op: 'reorder' };
      }
      return { kind: 'production_queue', civId, cityId, op: 'remove' };
    }
  }

  // Diplomacy action with another living major civ
  const otherMajors = Object.keys(state.civilizations).filter(
    id => id !== civId && !fixtureValue(state.civilizations[id]).isEliminated,
  );
  const targetCivId = pick(otherMajors, rng);
  if (targetCivId) {
    const actions = getAvailableDiplomaticActions(state, civId, targetCivId);
    const chosen = pick(actions, rng);
    if (chosen) {
      return { kind: 'diplomacy_action', civId, targetCivId, action: chosen };
    }
  }

  return { kind: 'end_turn' };
}

/**
 * Replays an action list from `initialState`, returning the first thrown error
 * (or `null` if all actions pass `checkInvariants`).
 */
function replayActionSequence(
  initialState: GameState,
  actions: readonly FuzzAction[],
  checkInvariants: (state: WorkingState, context: string) => void = (s, ctx) => assertGameStateInvariants(s, ctx),
): { error: Error | null; failedAtIndex: number; finalState: GameState } {
  const bus = new EventBus();
  let state = workingStateOf(initialState);
  for (let i = 0; i < actions.length; i += 1) {
    try {
      state = workingStateOf(applyFuzzAction(state, fixtureValue(actions[i]), bus));
      checkInvariants(state, `replay step ${i} (${fixtureValue(actions[i]).kind})`);
    } catch (err) {
      return {
        error: err instanceof Error ? err : new Error(String(err)),
        failedAtIndex: i,
        finalState: state,
      };
    }
  }
  return { error: null, failedAtIndex: -1, finalState: state };
}

/**
 * Delta-debugging shrinker: reduces a failing `FuzzAction[]` sequence to a minimal
 * failing subsequence while preserving failure reproducibility.
 */
export function shrinkActionSequence(
  initialState: GameState,
  failingActions: readonly FuzzAction[],
  checkInvariants: (state: WorkingState, context: string) => void = (s, ctx) => assertGameStateInvariants(s, ctx),
): { minimalActions: FuzzAction[]; error: Error } {
  const initialReplay = replayActionSequence(initialState, failingActions, checkInvariants);
  if (!initialReplay.error) {
    throw new Error('shrinkActionSequence called with an action sequence that does not fail');
  }

  // Step 1: truncate to the exact failing prefix
  let current = failingActions.slice(0, initialReplay.failedAtIndex + 1);
  let lastError = initialReplay.error;

  // Step 2: iteratively try deleting individual actions from the prefix while keeping failure
  let improved = true;
  while (improved && current.length > 1) {
    improved = false;
    for (let i = 0; i < current.length; i += 1) {
      const candidate = [...current.slice(0, i), ...current.slice(i + 1)];
      const replay = replayActionSequence(initialState, candidate, checkInvariants);
      if (replay.error) {
        current = candidate.slice(0, replay.failedAtIndex + 1);
        lastError = replay.error;
        improved = true;
        break;
      }
    }
  }

  return { minimalActions: current, error: lastError };
}

/**
 * Run a deterministic seeded fuzz session from `initialState`, asserting
 * invariants after every step and shrinking any discovered counterexample.
 */
export function runFuzzSession(
  initialState: GameState,
  label: string,
  options: FuzzRunOptions = {},
): FuzzRunResult {
  const steps = options.steps ?? 20;
  const check = options.checkInvariants ?? ((s, ctx) => assertGameStateInvariants(s, ctx));
  const shrinkOnFailure = options.shrinkOnFailure ?? true;

  const bus = new EventBus();
  let state = workingStateOf(initialState);
  const executed: FuzzAction[] = [];
  let turnsAdvanced = 0;

  check(state, `${label} initial`);

  for (let step = 0; step < steps; step += 1) {
    const action = generateFuzzAction(state, step);
    executed.push(action);
    try {
      state = workingStateOf(applyFuzzAction(state, action, bus));
      if (action.kind === 'end_turn') turnsAdvanced += 1;
      check(state, `${label} step=${step} action=${action.kind}`);
    } catch (err) {
      if (shrinkOnFailure) {
        const shrunk = shrinkActionSequence(initialState, executed, check);
        throw new Error(
          `Fuzz failure in ${label} (shrunk ${executed.length} → ${shrunk.minimalActions.length} actions):\n`
            + `Minimal sequence: ${JSON.stringify(shrunk.minimalActions)}\n`
            + `Cause: ${shrunk.error.message}`,
        );
      }
      throw err;
    }
  }

  return { finalState: state, actionsExecuted: executed, turnsAdvanced };
}

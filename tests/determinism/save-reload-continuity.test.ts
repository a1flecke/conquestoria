import { describe, expect, it } from 'vitest';
import type { GameEvents, GameState, HotSeatConfig, SoloSetupConfig } from '@/core/types';
import { EventBus, publish } from '@/kernel/event-bus';
import { canonicalHash } from '@/kernel/canonical-serialization';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import { drawFromSimulationRngState } from '@/kernel/simulation-rng';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { runCampaignRound } from '@/application/controllers/turn-round-replay';
import {
  computeSimulationIdentityHash,
  decodeSaveEnvelopeText,
  encodeSaveEnvelopeText,
  wrapSaveEnvelope,
} from '@/engine/persistence/save-envelope';
import {
  decodeEmergencySaveCapsule,
  encodeEmergencySaveCapsule,
} from '@/engine/persistence/emergency-save-capsule';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { validateCanonicalGameState } from '@/engine/persistence/validate-canonical-state';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { getQueueableProductionForCity } from '@/domain/cities/queueable-production.queries';
import {
  createMoveUnitCommand,
  createSelectTechCommand,
  createSetCityProductionCommand,
  createUnitActionCommand,
  dispatchCommand,
} from '@/engine/commands';
import { simTimeout } from '../helpers/sim-timeout';

/**
 * #2459 (M1.5) — Five full 80-turn save/reload continuity proofs gated in CI.
 *
 * Uses the real production round driver (`runCampaignRound`), M1.1-2 canonical
 * save envelope (`encodeSaveEnvelopeText`/`decodeSaveEnvelopeText`), M1.4
 * compressed emergency capsule (`encodeEmergencySaveCapsule`/`decodeEmergencySaveCapsule`),
 * and canonical hydration (`normalizeLoadedState` + `validateCanonicalGameState`).
 *
 * For each of five distinct seeds and configurations:
 *   - Run A advances continuously from Turn 1 to completed Turn 80.
 *   - Run B runs the identical playthroughId, initial state, and legal deterministic
 *     decisions, checkpoints at completed Turn 40 via full M1.1-2 envelope serialization
 *     (freezing and discarding the original graph), checkpoints again mid-Turn 63
 *     immediately after a real accepted action while pending turn work + buffered
 *     events + resumable RNG cursor remain, compresses/rehydrates via M1.4, proves
 *     neither replay nor skip of that action on resume, and continues to Turn 80.
 *   - Compares Run A and Run B WITHOUT normalizing away differences: exact deep state
 *     equality, separate exact `rngState` equality, matching canonical hashes and
 *     envelope checksums, and exact ordered event streams.
 */

const CHECKPOINT_COMPLETED_TURN = 40;
const CHECKPOINT_MID_TURN = 63;
const TARGET_COMPLETED_TURN = 80;
// Measured solo: 6.8s–17.7s per 80-turn pair, 26.8s for 4x80-turn negative control;
// simTimeout(60_000) = 360_000 ms provides >3x headroom under loaded CI shard contention (#2459).
const PAIR_TIMEOUT_MS = simTimeout(60_000);

interface RecordedEvent {
  readonly turn: number;
  readonly commandSequence: number;
  readonly type: string;
  readonly payload: unknown;
}

class RecordingEventBus extends EventBus {
  private readonly events: RecordedEvent[] = [];
  private activeTurn = 1;
  private activeCommandSequence = 0;

  setContext(turn: number, commandSequence: number): void {
    this.activeTurn = turn;
    this.activeCommandSequence = commandSequence;
  }

  override emit<K extends keyof GameEvents>(event: K, data: GameEvents[K]): void {
    this.events.push({
      turn: this.activeTurn,
      commandSequence: this.activeCommandSequence,
      type: String(event),
      payload: structuredClone(data),
    });
  }

  snapshot(): readonly RecordedEvent[] {
    return this.events;
  }
}

interface CorpusActivitySummary {
  landActivity: number;
  navalOrPirateActivity: number;
  minorCivActivity: number;
  crisisOrUnrestActivity: number;
  worldEraAdvances: number;
  civEraAdvances: number;
  eraTransitions: number;
  techCompletions: number;
}

interface ContinuityScenario {
  readonly seed: string;
  readonly label: string;
  readonly createInitial: () => GameState;
}

function soloScenario(
  seed: string,
  label: string,
  config: Omit<SoloSetupConfig, 'seed' | 'gameTitle'>,
): ContinuityScenario {
  return {
    seed,
    label,
    createInitial: () => createNewGame({ ...config, seed, gameTitle: `M1.5 ${label}` }),
  };
}

const HOT_SEAT_CONFIG: HotSeatConfig = {
  playerCount: 3,
  mapSize: 'small',
  mapScript: 'procedural',
  players: [
    { slotId: 'player-1', name: 'Rome Seat', civType: 'rome', isHuman: true },
    { slotId: 'player-2', name: 'Greece Seat', civType: 'greece', isHuman: true },
    { slotId: 'player-3', name: 'Persia AI', civType: 'persia', isHuman: false },
  ],
};

/**
 * Configures a Classical-cusp starting state (still World Age 1, with Era 1
 * completed plus 8 of the 11 Era 2 advancement techs) so a majority of
 * civilizations naturally cross the Era 1 -> Era 2 threshold and trigger
 * World Age advancement (`era:advanced`) within 80 turns.
 */
function seedClassicalCusp(base: GameState): GameState {
  const era1Ids = TECH_TREE.filter(t => t.era === 1).map(t => t.id);
  const cuspEra2Ids = [
    'bronze-working',
    'animal-husbandry',
    'wheel',
    'early-empire',
    'sailing',
    'granary-design',
    'irrigation',
    'mathematics',
  ];
  const initialCompleted = [...new Set([...era1Ids, ...cuspEra2Ids])];
  const civilizations = Object.fromEntries(
    Object.entries(base.civilizations).map(([civId, civ]) => [
      civId,
      {
        ...civ,
        techState: {
          ...civ.techState,
          completed: [...initialCompleted],
          currentResearch: null,
          researchQueue: [],
          researchProgress: 0,
        },
      },
    ]),
  );
  return { ...base, civilizations };
}

const CONTINUITY_SCENARIOS: readonly ContinuityScenario[] = [
  soloScenario('m15-maritime-pirates', 'England procedural maritime & pirates', {
    civType: 'england',
    mapSize: 'small',
    mapScript: 'procedural',
    opponentCount: 2,
    opponentChallenge: 'standard',
    settingsOverrides: { beastsMode: 'wild' },
  }),
  {
    seed: 'm15-continental-babylon',
    label: 'Babylon single-continent land, minor civs & era progression',
    createInitial: () => seedClassicalCusp(createNewGame({
      civType: 'babylon',
      mapSize: 'small',
      mapScript: 'single-continent',
      opponentCount: 2,
      opponentChallenge: 'standard',
      seed: 'm15-continental-babylon',
      gameTitle: 'M1.5 Babylon single-continent era progression',
    })),
  },
  soloScenario('m15-veteran-crisis', 'Egypt balanced veteran crisis & unrest', {
    civType: 'egypt',
    mapSize: 'small',
    mapScript: 'balanced',
    opponentCount: 2,
    opponentChallenge: 'veteran',
    settingsOverrides: { beastsMode: 'wild' },
  }),
  {
    seed: 'm15-hotseat-two-seat',
    label: 'Hot-seat 2-human + 1-AI procedural',
    createInitial: () => createHotSeatGame(HOT_SEAT_CONFIG, 'm15-hotseat-two-seat', 'M1.5 Hot Seat', 'standard'),
  },
  soloScenario('m15-explorer-leagues', 'Viking procedural naval & city-state leagues', {
    civType: 'viking',
    mapSize: 'small',
    mapScript: 'procedural',
    opponentCount: 2,
    opponentChallenge: 'explorer',
    settingsOverrides: { cityStateGraduation: 'on' },
  }),
];

type PendingTurnWork =
  | { readonly kind: 'research'; readonly civId: string; readonly techId: string }
  | { readonly kind: 'city-production'; readonly civId: string; readonly cityId: string; readonly itemId: string }
  | { readonly kind: 'unit-move'; readonly civId: string; readonly unitId: string; readonly to: { readonly q: number; readonly r: number } }
  | { readonly kind: 'unit-fortify'; readonly civId: string; readonly unitId: string }
  | { readonly kind: 'rng-decision-step'; readonly civId: string; readonly label: string };

interface MidTurnCheckpointPayload {
  readonly turn: number;
  readonly activeActorId: string;
  readonly nextWorkIndex: number;
  readonly pendingWork: readonly PendingTurnWork[];
  readonly bufferedEvents: readonly RecordedEvent[];
  readonly capsule: string;
}

interface TurnBoundaryDigest {
  readonly turn: number;
  readonly commandSequence: number;
  readonly stateHash: string;
  readonly rngHash: string;
  readonly eventCount: number;
}

interface ContinuityRunResult {
  readonly seed: string;
  readonly finalState: GameState;
  readonly events: readonly RecordedEvent[];
  readonly turnDigests: readonly TurnBoundaryDigest[];
  readonly midTurn63AfterAction1?: {
    readonly commandSequence: number;
    readonly stateHash: string;
    readonly rngState: GameState['rngState'];
  };
  readonly midTurn63AfterResume?: {
    readonly commandSequence: number;
    readonly stateHash: string;
    readonly rngState: GameState['rngState'];
  };
  readonly activity: CorpusActivitySummary;
  readonly durationMs: number;
}

interface ContinuityDivergence {
  readonly seed: string;
  readonly firstDivergentTurn: number;
  readonly commandSequence: number;
  readonly field: string;
  readonly detail: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Exact zero-normalization deep structural diff returning the first divergent dotted field path.
 * Never strips `playthroughId`, `saveSchemaVersion`, `rngState`, `lastSeen`, or any bookkeeping key.
 */
function findFirstExactFieldDivergence(a: unknown, b: unknown, path: string = ''): { readonly path: string; readonly a: unknown; readonly b: unknown } | null {
  if (Object.is(a, b)) return null;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path: path || '(root)', a, b };
    if (a.length !== b.length) return { path: `${path}.length`, a: a.length, b: b.length };
    for (let i = 0; i < a.length; i++) {
      const inner = findFirstExactFieldDivergence(a[i], b[i], `${path}[${i}]`);
      if (inner) return inner;
    }
    return null;
  }
  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) return { path: path || '(root)', a, b };
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      const aHas = Object.prototype.hasOwnProperty.call(a, key) && a[key] !== undefined;
      const bHas = Object.prototype.hasOwnProperty.call(b, key) && b[key] !== undefined;
      const nextPath = path ? `${path}.${key}` : key;
      if (aHas !== bHas) {
        return { path: nextPath, a: aHas ? a[key] : '<absent>', b: bHas ? b[key] : '<absent>' };
      }
      if (!aHas) continue;
      const inner = findFirstExactFieldDivergence(a[key], b[key], nextPath);
      if (inner) return inner;
    }
    return null;
  }
  return { path: path || '(root)', a, b };
}

function previewValue(value: unknown): string {
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined) return String(value);
    return raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
  } catch {
    return String(value);
  }
}

function compareContinuityRuns(runA: ContinuityRunResult, runB: ContinuityRunResult): ContinuityDivergence | null {
  // 1. Identify first divergent turn boundary first for pinpointed diagnostics
  const minTurns = Math.min(runA.turnDigests.length, runB.turnDigests.length);
  let firstTurn = runA.finalState.turn;
  let firstSeq = runA.finalState.commandSequence ?? 0;
  for (let i = 0; i < minTurns; i++) {
    const dA = runA.turnDigests[i]!;
    const dB = runB.turnDigests[i]!;
    if (
      dA.turn !== dB.turn
      || dA.commandSequence !== dB.commandSequence
      || dA.stateHash !== dB.stateHash
      || dA.rngHash !== dB.rngHash
      || dA.eventCount !== dB.eventCount
    ) {
      firstTurn = dA.turn;
      firstSeq = dA.commandSequence;
      break;
    }
  }

  // 2. Separate exact rngState comparison
  const rngDiff = findFirstExactFieldDivergence(runA.finalState.rngState, runB.finalState.rngState, 'rngState');
  if (rngDiff) {
    return {
      seed: runA.seed,
      firstDivergentTurn: firstTurn,
      commandSequence: firstSeq,
      field: rngDiff.path,
      detail: `A=${previewValue(rngDiff.a)} vs B=${previewValue(rngDiff.b)}`,
    };
  }

  // 3. Exact deep GameState comparison (zero normalization)
  const stateDiff = findFirstExactFieldDivergence(runA.finalState, runB.finalState);
  if (stateDiff) {
    return {
      seed: runA.seed,
      firstDivergentTurn: firstTurn,
      commandSequence: firstSeq,
      field: stateDiff.path,
      detail: `A=${previewValue(stateDiff.a)} vs B=${previewValue(stateDiff.b)}`,
    };
  }

  // 4. Exact ordered event stream comparison
  const eventDiff = findFirstExactFieldDivergence(runA.events, runB.events, 'events');
  if (eventDiff) {
    return {
      seed: runA.seed,
      firstDivergentTurn: firstTurn,
      commandSequence: firstSeq,
      field: eventDiff.path,
      detail: `A=${previewValue(eventDiff.a)} vs B=${previewValue(eventDiff.b)}`,
    };
  }

  return null;
}

function advanceSequence(state: GameState): GameState {
  return { ...state, commandSequence: (state.commandSequence ?? 0) + 1 };
}

/**
 * Deterministic legal player work planner for the active seat on a turn.
 * Always produces at least two distinct legal actions at Turn 63 (a real gameplay
 * action plus a second distinct pending action) so the mid-Turn 63 checkpoint
 * always occurs immediately after an accepted action while work remains pending.
 */
function planTurnWorkForSeat(state: GameState, civId: string, requireMidTurnPair: boolean): PendingTurnWork[] {
  const work: PendingTurnWork[] = [];
  const civ = state.civilizations[civId];
  if (!civ || civ.isEliminated || state.gameOver) return work;

  // 1. Pick legal research if idle (prefer higher-era and lower-cost techs so corpus advances eras)
  if (!civ.techState.currentResearch) {
    const available = [...getAvailableTechs(civ.techState)].sort(
      (a, b) => b.era - a.era || a.cost - b.cost || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const firstTech = available[0];
    if (firstTech) {
      work.push({ kind: 'research', civId, techId: firstTech.id });
    }
  }

  // 2. Pick legal city production for an idle city owned by this seat via canonical queueable production
  const ownedCities = Object.values(state.cities)
    .filter(city => city.owner === civId && city.productionQueue.length === 0)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const preferredBuildings = ['library', 'academy', 'granary', 'shrine', 'monument', 'workshop', 'market', 'walls'];
  for (const city of ownedCities.slice(0, 1)) {
    const queueable = getQueueableProductionForCity(state, city.id);
    if (!queueable) continue;
    const preferred = preferredBuildings.find(id => queueable.buildings.some(b => b.id === id));
    const firstItem = preferred ?? queueable.buildings[0]?.id ?? queueable.units[0]?.type;
    if (firstItem) {
      work.push({ kind: 'city-production', civId, cityId: city.id, itemId: firstItem });
    }
  }

  // 3. Move or fortify one eligible unit owned by this seat (keep city garrisons fortified)
  const ownedUnits = Object.values(state.units)
    .filter(u => u.owner === civId && !u.hasActed && !u.transportId && !u.airBase)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const unit of ownedUnits.slice(0, 2)) {
    const isCityGarrison = Object.values(state.cities).some(
      c => c.owner === civId && c.position.q === unit.position.q && c.position.r === unit.position.r,
    );
    if (isCityGarrison) {
      if (!unit.isFortified) {
        work.push({ kind: 'unit-fortify', civId, unitId: unit.id });
      }
      if (work.length >= 2) break;
      continue;
    }
    const neighbors = hexNeighbors(unit.position);
    let foundMove = false;
    for (const to of neighbors) {
      const tile = state.map.tiles[`${to.q},${to.r}`];
      if (!tile) continue;
      if (tile.terrain === 'ocean' || tile.terrain === 'coast' || tile.terrain === 'mountain') continue;
      const occupied = Object.values(state.units).some(
        other => other.id !== unit.id && other.position.q === to.q && other.position.r === to.r,
      );
      if (occupied) continue;
      work.push({ kind: 'unit-move', civId, unitId: unit.id, to: { q: to.q, r: to.r } });
      foundMove = true;
      break;
    }
    if (!foundMove && !unit.isFortified) {
      work.push({ kind: 'unit-fortify', civId, unitId: unit.id });
    }
    if (work.length >= 2) break;
  }

  // Always include a deterministic resumable-RNG decision step on Turn 63 (and ensure >= 2 actions)
  // so `state.rngState.streams` is live across the mid-turn checkpoint with pending work after Action 1.
  if (requireMidTurnPair) {
    if (work.length === 0) {
      work.push({ kind: 'rng-decision-step', civId, label: 'turn63-action-1' });
    }
    work.push({ kind: 'rng-decision-step', civId, label: 'turn63-pending-work-2' });
  }

  return work;
}

function executePendingWorkItem(
  state: GameState,
  item: PendingTurnWork,
  bus: EventBus,
): { readonly state: GameState; readonly accepted: boolean } {
  const expectedRevision = {
    turn: state.turn,
    commandSequence: state.commandSequence ?? 0,
  };
  const actor = { kind: 'human' as const, civId: item.civId };

  switch (item.kind) {
    case 'research': {
      const dispatched = dispatchCommand(
        state,
        createSelectTechCommand({
          actor,
          expectedRevision,
          edit: { kind: 'enqueue', techId: item.techId },
        }),
      );
      if (!dispatched.ok) return { state, accepted: false };
      publish(bus, dispatched.events);
      return { state: dispatched.state, accepted: true };
    }
    case 'city-production': {
      const city = state.cities[item.cityId];
      if (!city || city.owner !== item.civId || city.productionQueue.length > 0) return { state, accepted: false };
      const dispatched = dispatchCommand(
        state,
        createSetCityProductionCommand({
          actor,
          expectedRevision,
          cityId: item.cityId,
          edit: { kind: 'enqueue', itemId: item.itemId },
        }),
      );
      if (!dispatched.ok) return { state, accepted: false };
      publish(bus, dispatched.events);
      return { state: dispatched.state, accepted: true };
    }
    case 'unit-move': {
      const dispatched = dispatchCommand(
        state,
        createMoveUnitCommand({
          actor,
          expectedRevision,
          unitId: item.unitId,
          to: item.to,
        }),
      );
      if (!dispatched.ok) return { state, accepted: false };
      publish(bus, dispatched.events);
      return { state: dispatched.state, accepted: true };
    }
    case 'unit-fortify': {
      const unit = state.units[item.unitId];
      if (!unit || unit.owner !== item.civId || unit.hasActed || unit.isFortified) {
        return { state, accepted: false };
      }
      const dispatched = dispatchCommand(
        state,
        createUnitActionCommand({
          actor,
          expectedRevision,
          action: { kind: 'fortify', unitId: item.unitId, fortified: true },
        }),
      );
      if (!dispatched.ok) return { state, accepted: false };
      publish(bus, dispatched.events);
      return { state: dispatched.state, accepted: true };
    }
    case 'rng-decision-step': {
      const drawn = drawFromSimulationRngState(state, {
        domain: 'm15-midturn-continuation',
        actorId: item.civId,
      });
      const nextState: GameState = advanceSequence({
        ...state,
        rngState: drawn.rngState,
      });
      return { state: nextState, accepted: true };
    }
  }
}

function hydrateStrict(state: GameState, context: string): GameState {
  return validateCanonicalGameState(normalizeLoadedState(state), { context });
}

function checkpointTurn40Envelope(state: GameState): GameState {
  const originalRef = freezePublishedState(state);
  const encodedText = encodeSaveEnvelopeText(originalRef);
  const decoded = decodeSaveEnvelopeText(encodedText);
  if (!decoded.ok || !decoded.envelope) {
    throw new Error(`Turn 40 envelope decode failed: ${decoded.ok ? 'missing envelope' : decoded.message}`);
  }
  const hydrated = hydrateStrict(decoded.payload, 'M1.5 turn-40 checkpoint');
  expect(hydrated).not.toBe(originalRef);
  expect(findFirstExactFieldDivergence(originalRef, hydrated)).toBeNull();
  return hydrated;
}

function checkpointMidTurn63Capsule(
  state: GameState,
  activeActorId: string,
  nextWorkIndex: number,
  pendingWork: readonly PendingTurnWork[],
  bufferedEvents: readonly RecordedEvent[],
): {
  readonly state: GameState;
  readonly activeActorId: string;
  readonly nextWorkIndex: number;
  readonly pendingWork: readonly PendingTurnWork[];
  readonly bufferedEvents: readonly RecordedEvent[];
} {
  const originalRef = freezePublishedState(state);
  const encoded = encodeEmergencySaveCapsule(originalRef);
  if (!encoded.ok) {
    throw new Error(`Turn 63 emergency capsule encode failed: ${encoded.reason.message}`);
  }
  const serializedCheckpoint = JSON.stringify({
    turn: originalRef.turn,
    activeActorId,
    nextWorkIndex,
    pendingWork,
    bufferedEvents,
    capsule: encoded.capsule,
  } satisfies MidTurnCheckpointPayload);

  // Rehydrate entirely from serialized checkpoint text (no references kept from original graph)
  const parsed = JSON.parse(serializedCheckpoint) as MidTurnCheckpointPayload;
  const decoded = decodeEmergencySaveCapsule(parsed.capsule);
  if (!decoded.ok) {
    throw new Error(`Turn 63 emergency capsule decode failed: ${decoded.reason.message}`);
  }
  const hydrated = hydrateStrict(decoded.state, 'M1.5 mid-turn-63 checkpoint');
  expect(hydrated).not.toBe(originalRef);
  return {
    state: hydrated,
    activeActorId: parsed.activeActorId,
    nextWorkIndex: parsed.nextWorkIndex,
    pendingWork: parsed.pendingWork,
    bufferedEvents: parsed.bufferedEvents,
  };
}

function recordCorpusActivity(
  before: GameState,
  after: GameState,
  roundEvents: readonly RecordedEvent[],
  summary: CorpusActivitySummary,
): void {
  if (Object.keys(after.units).length > 0 && Object.keys(after.cities).length > 0) {
    summary.landActivity += 1;
  }
  const hasPirateFactions = Object.keys(after.pirates?.factions ?? {}).length > 0;
  const hasPirateFleets = Object.keys(after.pirateFleets ?? {}).length > 0;
  const hasPirateHistory = (after.pirates?.history.length ?? 0) > 0;
  const hasPiratePressure = (after.pirates?.pressure.value ?? 0) > 0;
  if (
    hasPirateFactions
    || hasPirateFleets
    || hasPirateHistory
    || hasPiratePressure
    || Object.values(after.units).some(u => u.type === 'galley' || u.type === 'frigate' || u.type === 'transport' || u.type === 'ironclad')
    || roundEvents.some(e => e.type.startsWith('pirate:'))
  ) {
    summary.navalOrPirateActivity += 1;
  }
  if (Object.keys(after.minorCivs).length > 0) {
    summary.minorCivActivity += 1;
  }
  const hasActiveCrises = Object.keys(after.activeCrises ?? {}).length > 0;
  const hasEventChains = Object.keys(after.activeEventChains ?? {}).length > 0;
  const hasCrisisForces = Object.keys(after.crisisForces ?? {}).length > 0;
  const hasBarbarianCamps = Object.keys(after.barbarianCamps).length > 0;
  const hasBeastLairs = Object.keys(after.beasts?.lairs ?? {}).length > 0;
  if (
    hasActiveCrises
    || hasEventChains
    || hasCrisisForces
    || hasBarbarianCamps
    || hasBeastLairs
    || roundEvents.some(
      e =>
        e.type.includes('crisis')
        || e.type.includes('unrest')
        || e.type.includes('revolt')
        || e.type.includes('war')
        || e.type.includes('barbarian'),
    )
  ) {
    summary.crisisOrUnrestActivity += 1;
  }
  if (after.era > before.era) {
    summary.worldEraAdvances += 1;
    summary.eraTransitions += 1;
  }
  const civEraEvents = roundEvents.filter(e => e.type === 'civilization:era-advanced').length;
  if (civEraEvents > 0) {
    summary.civEraAdvances += civEraEvents;
    summary.eraTransitions += civEraEvents;
  }
  for (const [civId, afterCiv] of Object.entries(after.civilizations)) {
    const beforeCiv = before.civilizations[civId];
    if (beforeCiv && afterCiv.techState.completed.length > beforeCiv.techState.completed.length) {
      summary.techCompletions += 1;
    }
  }
}

interface RunOptions {
  readonly mode: 'continuous' | 'split-reload';
  /** Optional negative-control fault injection at Turn 63 checkpoint. */
  readonly injectDrift?: 'rng-cursor-drift' | 'replay-action-1' | 'skip-action-2';
}

function executeContinuityRun(seed: string, initialState: GameState, options: RunOptions): ContinuityRunResult {
  const startedAt = performance.now();
  let state = structuredClone(initialState);
  const recorder = new RecordingEventBus();
  const turnDigests: TurnBoundaryDigest[] = [];
  const activity: CorpusActivitySummary = {
    landActivity: 0,
    navalOrPirateActivity: 0,
    minorCivActivity: 0,
    crisisOrUnrestActivity: 0,
    worldEraAdvances: 0,
    civEraAdvances: 0,
    eraTransitions: 0,
    techCompletions: 0,
  };

  let midTurn63AfterAction1: ContinuityRunResult['midTurn63AfterAction1'];
  let midTurn63AfterResume: ContinuityRunResult['midTurn63AfterResume'];

  while (state.turn <= TARGET_COMPLETED_TURN && !state.gameOver) {
    const currentTurn = state.turn;
    const activeSeat = state.currentPlayer;

    // Seed a persistent resumable RNG stream on Turn 1 so rngState is live across both checkpoints
    if (currentTurn === 1) {
      const initDraw = drawFromSimulationRngState(state, {
        domain: 'm15-campaign-stream',
        actorId: activeSeat,
      });
      state = { ...state, rngState: initDraw.rngState };
    }

    const isMidTurnCheckpoint = currentTurn === CHECKPOINT_MID_TURN;
    const plannedWork = planTurnWorkForSeat(state, activeSeat, isMidTurnCheckpoint);

    if (isMidTurnCheckpoint) {
      expect(plannedWork.length).toBeGreaterThanOrEqual(2);
      const midTurnBuffer = new RecordingEventBus();
      midTurnBuffer.setContext(currentTurn, state.commandSequence ?? 0);

      // Action 1: executed before checkpoint
      const step1 = executePendingWorkItem(state, plannedWork[0]!, midTurnBuffer);
      expect(step1.accepted).toBe(true);
      state = step1.state;
      midTurn63AfterAction1 = {
        commandSequence: state.commandSequence ?? 0,
        stateHash: canonicalHash(state),
        rngState: structuredClone(state.rngState),
      };

      let resumeWork: readonly PendingTurnWork[] = plannedWork;
      let resumeIndex = 1;
      let resumeBuffered = midTurnBuffer.snapshot();

      if (options.mode === 'split-reload') {
        const restored = checkpointMidTurn63Capsule(
          state,
          activeSeat,
          resumeIndex,
          resumeWork,
          resumeBuffered,
        );
        state = restored.state;
        resumeWork = restored.pendingWork;
        resumeIndex = restored.nextWorkIndex;
        resumeBuffered = restored.bufferedEvents;

        // Prove Action 1's accepted effect survived hydration before resuming pending work
        expect(state.commandSequence).toBe(midTurn63AfterAction1.commandSequence);
        expect(state.rngState).toEqual(midTurn63AfterAction1.rngState);

        if (options.injectDrift === 'rng-cursor-drift') {
          const driftDraw = drawFromSimulationRngState(state, {
            domain: 'm15-midturn-continuation',
            actorId: activeSeat,
          });
          state = { ...state, rngState: driftDraw.rngState };
        } else if (options.injectDrift === 'replay-action-1') {
          resumeIndex = 0;
        } else if (options.injectDrift === 'skip-action-2') {
          resumeIndex = resumeWork.length;
        }
      }

      // Replay buffered mid-turn events into the main ordered recorder
      for (const ev of resumeBuffered) {
        recorder.setContext(ev.turn, ev.commandSequence);
        recorder.emit(ev.type as keyof GameEvents, ev.payload as never);
      }

      // Execute remaining pending work from resumeIndex (neither replaying Action 1 nor skipping Action 2)
      for (let i = resumeIndex; i < resumeWork.length; i++) {
        recorder.setContext(state.turn, state.commandSequence ?? 0);
        const step = executePendingWorkItem(state, resumeWork[i]!, recorder);
        state = step.state;
      }

      midTurn63AfterResume = {
        commandSequence: state.commandSequence ?? 0,
        stateHash: canonicalHash(state),
        rngState: structuredClone(state.rngState),
      };
    } else {
      for (const item of plannedWork) {
        recorder.setContext(state.turn, state.commandSequence ?? 0);
        const step = executePendingWorkItem(state, item, recorder);
        state = step.state;
      }
    }

    const beforeRound = state;
    const eventsBeforeCount = recorder.snapshot().length;
    const roundBus = new EventBus();
    const result = runCampaignRound(state, roundBus);
    if (!result.ok) {
      throw result.error;
    }
    recorder.setContext(currentTurn, state.commandSequence ?? 0);
    result.events.commitTo(recorder);
    state = result.state;

    // Checkpoint 1: immediately after completing Turn 40
    if (options.mode === 'split-reload' && currentTurn === CHECKPOINT_COMPLETED_TURN) {
      state = checkpointTurn40Envelope(state);
    }

    const roundEvents = recorder.snapshot().slice(eventsBeforeCount);
    recordCorpusActivity(beforeRound, state, roundEvents, activity);

    turnDigests.push({
      turn: currentTurn,
      commandSequence: state.commandSequence ?? 0,
      stateHash: canonicalHash(state),
      rngHash: canonicalHash(state.rngState),
      eventCount: recorder.snapshot().length,
    });
  }

  return {
    seed,
    finalState: state,
    events: recorder.snapshot(),
    turnDigests,
    midTurn63AfterAction1,
    midTurn63AfterResume,
    activity,
    durationMs: performance.now() - startedAt,
  };
}

describe('#2459 (M1.5) — 5-seed 80-turn save/reload continuity gate', () => {
  const aggregateActivity: CorpusActivitySummary = {
    landActivity: 0,
    navalOrPirateActivity: 0,
    minorCivActivity: 0,
    crisisOrUnrestActivity: 0,
    worldEraAdvances: 0,
    civEraAdvances: 0,
    eraTransitions: 0,
    techCompletions: 0,
  };
  const measuredTimings: Array<{ readonly seed: string; readonly continuousMs: number; readonly splitReloadMs: number; readonly finalTurn: number; readonly events: number }> = [];

  for (const scenario of CONTINUITY_SCENARIOS) {
    it(
      `${scenario.seed} (${scenario.label}): continuous 80-turn run matches Turn-40 envelope + mid-Turn-63 compressed reload`,
      { timeout: PAIR_TIMEOUT_MS },
      () => {
        // Hydrate initial creation state once identically for both Run A and Run B
        // so both start from the exact same canonical initial state and playthroughId.
        const initial = hydrateStrict(scenario.createInitial(), `M1.5 initial ${scenario.seed}`);
        const runA = executeContinuityRun(scenario.seed, initial, { mode: 'continuous' });
        const runB = executeContinuityRun(scenario.seed, initial, { mode: 'split-reload' });

        // Both runs reached the completed turn-80 boundary (neither ended early)
        expect(runA.finalState.turn).toBe(TARGET_COMPLETED_TURN + 1);
        expect(runB.finalState.turn).toBe(TARGET_COMPLETED_TURN + 1);
        expect(runA.midTurn63AfterAction1).toBeDefined();
        expect(runB.midTurn63AfterAction1).toBeDefined();
        expect(runA.finalState.playthroughId).toBe(runB.finalState.playthroughId);
        expect(runA.finalState.commandSequence).toBe(runB.finalState.commandSequence);

        // Zero-normalization continuity comparison with seed/turn/sequence/field diagnostics
        const divergence = compareContinuityRuns(runA, runB);
        expect(
          divergence,
          divergence
            ? `Divergence on seed=${divergence.seed} turn=${divergence.firstDivergentTurn} seq=${divergence.commandSequence} field=${divergence.field}: ${divergence.detail}`
            : undefined,
        ).toBeNull();

        // Mid-turn 63 checkpoint proved neither replay nor skip of Action 1 on resume
        expect(runB.midTurn63AfterAction1).toEqual(runA.midTurn63AfterAction1);
        expect(runB.midTurn63AfterResume).toEqual(runA.midTurn63AfterResume);

        // Explicit separate assertions: exact rngState, canonical hashes, envelope checksum, ordered events
        expect(runB.finalState.rngState).toEqual(runA.finalState.rngState);
        expect(computeSimulationIdentityHash(runB.finalState)).toBe(computeSimulationIdentityHash(runA.finalState));
        expect(canonicalHash(runB.finalState)).toBe(canonicalHash(runA.finalState));
        expect(wrapSaveEnvelope(runB.finalState).checksum).toBe(wrapSaveEnvelope(runA.finalState).checksum);
        expect(runB.events).toEqual(runA.events);

        aggregateActivity.landActivity += runA.activity.landActivity;
        aggregateActivity.navalOrPirateActivity += runA.activity.navalOrPirateActivity;
        aggregateActivity.minorCivActivity += runA.activity.minorCivActivity;
        aggregateActivity.crisisOrUnrestActivity += runA.activity.crisisOrUnrestActivity;
        aggregateActivity.worldEraAdvances += runA.activity.worldEraAdvances;
        aggregateActivity.civEraAdvances += runA.activity.civEraAdvances;
        aggregateActivity.eraTransitions += runA.activity.eraTransitions;
        aggregateActivity.techCompletions += runA.activity.techCompletions;
        measuredTimings.push({
          seed: scenario.seed,
          continuousMs: Math.round(runA.durationMs),
          splitReloadMs: Math.round(runB.durationMs),
          finalTurn: runA.finalState.turn,
          events: runA.events.length,
        });
      },
    );
  }

  it('corpus spans land, naval/pirate activity, minor civs, crisis/unrest, and era transitions across the five seeds', () => {
    console.info('[#2459 M1.5 corpus summary]', {
      pairsExecuted: measuredTimings.length,
      aggregateActivity,
      measuredTimings,
    });
    expect(measuredTimings).toHaveLength(5);
    expect(aggregateActivity.landActivity).toBeGreaterThan(0);
    expect(aggregateActivity.navalOrPirateActivity).toBeGreaterThan(0);
    expect(aggregateActivity.minorCivActivity).toBeGreaterThan(0);
    expect(aggregateActivity.crisisOrUnrestActivity).toBeGreaterThan(0);
    expect(aggregateActivity.worldEraAdvances).toBeGreaterThan(0);
    expect(aggregateActivity.civEraAdvances).toBeGreaterThan(0);
    expect(aggregateActivity.eraTransitions).toBeGreaterThan(0);
  });

  it('negative control: detects RNG cursor drift and action replay/skip order drift at Turn 63', { timeout: PAIR_TIMEOUT_MS }, () => {
    const scenario = CONTINUITY_SCENARIOS[0]!;
    const initial = hydrateStrict(scenario.createInitial(), 'M1.5 negative-control initial');

    const baseline = executeContinuityRun(scenario.seed, initial, { mode: 'continuous' });

    const rngDrifted = executeContinuityRun(scenario.seed, initial, {
      mode: 'split-reload',
      injectDrift: 'rng-cursor-drift',
    });
    const rngDiv = compareContinuityRuns(baseline, rngDrifted);
    expect(rngDiv).not.toBeNull();
    expect(rngDiv?.seed).toBe(scenario.seed);
    expect(rngDiv?.firstDivergentTurn).toBe(CHECKPOINT_MID_TURN);
    expect(rngDiv?.field).toContain('rngState');

    const replayedWork = executeContinuityRun(scenario.seed, initial, {
      mode: 'split-reload',
      injectDrift: 'replay-action-1',
    });
    const replayDiv = compareContinuityRuns(baseline, replayedWork);
    expect(replayDiv).not.toBeNull();
    expect(replayDiv?.seed).toBe(scenario.seed);
    expect(replayDiv?.firstDivergentTurn).toBe(CHECKPOINT_MID_TURN);

    const skippedWork = executeContinuityRun(scenario.seed, initial, {
      mode: 'split-reload',
      injectDrift: 'skip-action-2',
    });
    const skipDiv = compareContinuityRuns(baseline, skippedWork);
    expect(skipDiv).not.toBeNull();
    expect(skipDiv?.seed).toBe(scenario.seed);
    expect(skipDiv?.firstDivergentTurn).toBe(CHECKPOINT_MID_TURN);
    expect(baseline.finalState.commandSequence).not.toBe(skippedWork.finalState.commandSequence);
  });
});

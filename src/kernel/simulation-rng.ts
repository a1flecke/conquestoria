import { rolling31Signed, streamSource } from '@/kernel/deterministic-hash';
import { seededLcg, stepRngByAlgorithm, type RngAlgorithm } from '@/kernel/deterministic-rng';
import { isNonNegativeInteger, isRecord } from '@/kernel/guards';

export type SimulationRng = () => number;

export const CURRENT_RNG_STATE_VERSION = 1;

/**
 * #2456 (M1.2): explicitly encodes whether a simulation RNG stream is stateless
 * between actions (re-derived purely from `(gameId, turn?, key)` on demand) or
 * spans a mid-turn / multi-action checkpoint with persisted exact integer state
 * and draw count.
 */
export type RngStreamLifetime = 'stateless-between-actions' | 'resumable-checkpoint';

export interface RngStreamKeySnapshot {
  readonly kind: 'simulation' | 'stable-identity';
  readonly domain: string;
  readonly actorId?: string;
  readonly targetId?: string;
  readonly eventId?: string;
  readonly ordinal?: number;
}

export interface ResumableRngStreamState {
  readonly algorithm: RngAlgorithm;
  readonly lifetime: RngStreamLifetime;
  readonly key: RngStreamKeySnapshot;
  readonly ordinal: number;
  readonly internalState: number;
  readonly drawCount: number;
}

/**
 * #2456 (M1.2): versioned persistence contract for simulation RNG streams.
 * Existing keyed streams (`createSimulationRng`, `createStableIdentityRng`) remain
 * `stateless-between-actions`; any stream that spans a save/load checkpoint stores
 * its exact algorithm, key, ordinal, internal integer state, and draw count in `streams`
 * so mid-turn saves resume without ever reseeding from `turn`.
 */
export interface SimulationRngState {
  readonly version: number;
  readonly defaultStreamLifetime: 'stateless-between-actions';
  readonly streams: Readonly<Record<string, ResumableRngStreamState>>;
}

/** What a stream reads from the game; `GameState` satisfies it. */
interface SimulationIdentity {
  readonly gameId?: string;
  readonly turn: number;
}

/**
 * The fields a simulation domain key can carry. Not exported directly --
 * `SimulationDomainKey` below (via `RequireAtLeastOneIdentity`) is the real
 * public type, so a key naming only its `domain` can never be constructed.
 */
interface SimulationDomainKeyFields {
  /**
   * Subsystem + draw-kind tag, e.g. `'crisis-spawn'`, `'village-visit'`,
   * `'threat-pressure-response'`. A free string, not a closed union --
   * adding a new stochastic subsystem must never require editing this file.
   * Convention: kebab-case, one tag per meaningfully distinct *kind* of draw
   * within a subsystem (a system with two unrelated rolls, e.g. crisis spawn
   * vs. crisis effect resolution, uses two different domain tags even though
   * both live in `crisis-system.ts`) -- this is what makes two draws for the
   * same actor in the same turn independent streams rather than one shared
   * cursor accidentally advanced twice.
   */
  domain: string;
  /**
   * Full entity id of the primary actor -- `unit.id`, `civId`, `mc.id`.
   * Never a substring or character code of one: every normal unit id in this
   * codebase starts with `unit-`, so `unit.id.charCodeAt(0)` is `117` for
   * every unit in the game -- that exact collision is #983.
   */
  actorId?: string;
  /** Full entity id of a second party, when the draw is scoped to a pair (attacker/defender, civ/target, unit/village...). */
  targetId?: string;
  /** Any further domain-specific identity beyond actor/target -- a crisis id, a village id, a landmass id. */
  eventId?: string;
  /**
   * Required whenever `domain` can draw more than once for the same
   * (actor, target, event) tuple within a single turn -- otherwise those
   * draws alias onto the same stream and are not actually independent.
   * Not required when a domain's own state makes the tuple already unique
   * (e.g. a tribal village is deleted on visit, so `(turn, villageId,
   * unitId)` can only ever occur once) -- write that reasoning at the call
   * site rather than assuming it.
   */
  ordinal?: number;
}

/**
 * At least one of actorId/targetId/eventId/ordinal must be present. This is
 * the actual enforcement mechanism: `{ domain: 'x' }` alone is exactly the
 * "seed = f(turn) alone" shape that produced #983 and most of #982's
 * findings (`state.turn * 7919`, `newState.turn * 16807`, ...), and it is a
 * compile error here, not a subtle runtime collision.
 *
 * This does not (and structurally cannot, without a closed per-domain union
 * -- see the module doc above for why that tradeoff was rejected) guarantee
 * a *sufficient* key for every domain; a caller can still under-key by
 * supplying only `actorId` where `targetId` is also needed to disambiguate.
 * What it removes is the concrete failure mode already seen twice in this
 * codebase: a bare arithmetic seed with no structured identity at all.
 */
type RequireAtLeastOneIdentity<T, K extends keyof T> =
  Pick<T, Exclude<keyof T, K>> &
  { [P in K]-?: Required<Pick<T, P>> & Partial<Record<Exclude<K, P>, T[Exclude<K, P>]>> }[K];

export type SimulationDomainKey = RequireAtLeastOneIdentity<
  SimulationDomainKeyFields,
  'actorId' | 'targetId' | 'eventId' | 'ordinal'
>;

/**
 * Rolling string hash -> 32-bit int: `rolling31Signed`, the one canonical copy of the `Math.imul(31, h) + charCode`
 * convention (#1234; `game-state.ts` hashSeed, the map generators and this module used to carry their own). The
 * leaf is import-free, so this module still depends on no subsystem it may be used from.
 */
function hashToSeed(source: string): number {
  return rolling31Signed(source);
}

/**
 * The one sanctioned way to obtain a deterministic simulation RNG stream.
 * See `.claude/rules/game-systems.md`'s Deterministic Simulation RNG section
 * for the full contract this exists to enforce, and #1021 for why.
 *
 * `gameId` and `turn` are read directly from `state` -- never accepted as
 * key fields -- so a caller cannot omit or mis-supply either. That is the
 * exact omission (`state.gameId` missing from the seed) present in every row
 * of #982's under-keyed-stream table.
 *
 * Deterministic, side-effect free, and reads only `state.gameId`/`state.turn`
 * -- it is safe to call from any actor's turn processing, including hot seat
 * and AI paths, and never mutates `state`.
 *
 * Out of scope, deliberately (see #1021's non-goals):
 * - `createPlaythroughId` (`src/engine/setup/game-state.ts`) -- intentionally
 *   `Date.now()`-salted per-playthrough identity, not simulation state.
 * - `src/adapters/audio/sfx.ts` -- UI/audio randomness, not simulation state.
 * - `src/engine/worldgen/map-generator.ts` (and `rivers.commands.ts`, which it calls)
 *   -- already correctly seeded from the campaign seed string; map
 *   generation happens once, before `gameId` derives from the same seed
 *   string, so keying it to `gameId` would be circular, not stronger.
 */
export function createSimulationRng(
  state: SimulationIdentity,
  key: SimulationDomainKey,
): SimulationRng {
  const source = streamSource([
    'simulation',
    state.gameId ?? 'legacy',
    state.turn,
    key.domain,
    key.actorId ?? '',
    key.targetId ?? '',
    key.eventId ?? '',
    key.ordinal ?? '',
  ]);
  return seededLcg(hashToSeed(source));
}

/**
 * #1089: a sibling to `createSimulationRng` for identity that must stay FIXED for an entity's
 * entire lifetime -- e.g. a barbarian camp's archetype -- rather than a per-turn draw. Deliberately
 * excludes `state.turn` from the seed: `createSimulationRng` folding turn into every seed is
 * correct for an ordinary stochastic draw and wrong here, since it would make a stable identity
 * flicker turn to turn. Reuses this module's own `hashToSeed`/`seededLcg` rather than adding a
 * fourth hand-rolled copy of the same rolling-hash pattern documented in `hashToSeed`'s own comment
 * (three pre-existing copies already exist across `game-state.ts`/`crisis-system.ts`/
 * `minor-civ-system.ts`). Same campaign (`gameId`) + same key ⇒ same result, forever, including
 * across any number of save/reload cycles -- no persisted field is needed for identity derivable
 * this way.
 */
export function createStableIdentityRng(
  state: Pick<SimulationIdentity, 'gameId'>,
  key: SimulationDomainKey,
): SimulationRng {
  const source = streamSource([
    'stable-identity',
    state.gameId ?? 'legacy',
    key.domain,
    key.actorId ?? '',
    key.targetId ?? '',
    key.eventId ?? '',
    key.ordinal ?? '',
  ]);
  return seededLcg(hashToSeed(source));
}

const VALID_RNG_ALGORITHMS = new Set<RngAlgorithm>(['seeded-lcg', 'lehmer-minstd', 'mulberry32']);
const VALID_RNG_LIFETIMES = new Set<RngStreamLifetime>(['stateless-between-actions', 'resumable-checkpoint']);
const LEHMER_MODULUS = 2147483647;

/** Creates the canonical initial `SimulationRngState` for new and migrated campaigns (#2456). */
export function createInitialSimulationRngState(): SimulationRngState {
  return {
    version: CURRENT_RNG_STATE_VERSION,
    defaultStreamLifetime: 'stateless-between-actions',
    streams: {},
  };
}

function buildStreamIdentitySource(
  state: SimulationIdentity,
  key: SimulationDomainKey,
  kind: 'simulation' | 'stable-identity',
): string {
  return kind === 'stable-identity'
    ? streamSource([
      'stable-identity',
      state.gameId ?? 'legacy',
      key.domain,
      key.actorId ?? '',
      key.targetId ?? '',
      key.eventId ?? '',
      key.ordinal ?? '',
    ])
    : streamSource([
      'simulation',
      state.gameId ?? 'legacy',
      state.turn,
      key.domain,
      key.actorId ?? '',
      key.targetId ?? '',
      key.eventId ?? '',
      key.ordinal ?? '',
    ]);
}

function buildResumableStreamId(
  key: SimulationDomainKey,
  kind: 'simulation' | 'stable-identity',
  algorithm: RngAlgorithm,
): string {
  return streamSource([
    kind,
    algorithm,
    key.domain,
    key.actorId ?? '',
    key.targetId ?? '',
    key.eventId ?? '',
    key.ordinal ?? 0,
  ]);
}

function initialInternalStateFor(algorithm: RngAlgorithm, source: string): number {
  const hashed = hashToSeed(source);
  if (algorithm === 'lehmer-minstd') {
    return (Math.abs(hashed) % (LEHMER_MODULUS - 1)) + 1;
  }
  return hashed | 0;
}

/**
 * Initializes a checkpoint-resumable stream descriptor carrying its exact algorithm,
 * key, ordinal, initial internal integer state, and `drawCount: 0` (#2456).
 */
export function initializeResumableRngStream(
  state: SimulationIdentity,
  key: SimulationDomainKey,
  options?: {
    readonly algorithm?: RngAlgorithm;
    readonly kind?: 'simulation' | 'stable-identity';
  },
): { readonly streamId: string; readonly stream: ResumableRngStreamState } {
  const algorithm: RngAlgorithm = options?.algorithm ?? 'seeded-lcg';
  const kind: 'simulation' | 'stable-identity' = options?.kind ?? 'simulation';
  const source = buildStreamIdentitySource(state, key, kind);
  const streamId = buildResumableStreamId(key, kind, algorithm);
  const ordinal = typeof key.ordinal === 'number' ? key.ordinal : 0;
  const snapshot: RngStreamKeySnapshot = {
    kind,
    domain: key.domain,
    ...(typeof key.actorId === 'string' ? { actorId: key.actorId } : {}),
    ...(typeof key.targetId === 'string' ? { targetId: key.targetId } : {}),
    ...(typeof key.eventId === 'string' ? { eventId: key.eventId } : {}),
    ...(typeof key.ordinal === 'number' ? { ordinal: key.ordinal } : {}),
  };
  return {
    streamId,
    stream: {
      algorithm,
      lifetime: 'resumable-checkpoint',
      key: snapshot,
      ordinal,
      internalState: initialInternalStateFor(algorithm, source),
      drawCount: 0,
    },
  };
}

/**
 * Advances a persisted resumable RNG stream by one draw using its exact stored
 * internal integer state — never reseeding from `turn` (#2456).
 */
export function drawResumableRngStream(
  stream: ResumableRngStreamState,
): { readonly value: number; readonly next: ResumableRngStreamState } {
  const step = stepRngByAlgorithm(stream.algorithm, stream.internalState);
  return {
    value: step.value,
    next: {
      ...stream,
      internalState: step.nextState,
      drawCount: stream.drawCount + 1,
    },
  };
}

/**
 * Purely draws one value from a checkpoint-resumable stream stored in `state.rngState`.
 * If the stream already exists in `state.rngState.streams`, resumes from its exact saved
 * `internalState` and `drawCount` (never reseeding from `state.turn`); otherwise seeds it
 * once from `state` and `key` and persists the advanced cursor in the returned `rngState`.
 */
export function drawFromSimulationRngState(
  state: SimulationIdentity & { readonly rngState?: SimulationRngState },
  key: SimulationDomainKey,
  options?: {
    readonly algorithm?: RngAlgorithm;
    readonly kind?: 'simulation' | 'stable-identity';
  },
): { readonly value: number; readonly rngState: SimulationRngState; readonly streamId: string } {
  const algorithm: RngAlgorithm = options?.algorithm ?? 'seeded-lcg';
  const kind: 'simulation' | 'stable-identity' = options?.kind ?? 'simulation';
  const baseRngState = state.rngState ?? createInitialSimulationRngState();
  const streamId = buildResumableStreamId(key, kind, algorithm);
  const existing = baseRngState.streams[streamId];
  const current = existing ?? initializeResumableRngStream(state, key, { algorithm, kind }).stream;
  const { value, next } = drawResumableRngStream(current);
  return {
    value,
    streamId,
    rngState: {
      version: CURRENT_RNG_STATE_VERSION,
      defaultStreamLifetime: 'stateless-between-actions',
      streams: {
        ...baseRngState.streams,
        [streamId]: next,
      },
    },
  };
}

function isValidStreamKeySnapshot(value: unknown): value is RngStreamKeySnapshot {
  if (!isRecord(value)) return false;
  if (value.kind !== 'simulation' && value.kind !== 'stable-identity') return false;
  if (typeof value.domain !== 'string' || value.domain.length === 0) return false;
  if (value.actorId !== undefined && typeof value.actorId !== 'string') return false;
  if (value.targetId !== undefined && typeof value.targetId !== 'string') return false;
  if (value.eventId !== undefined && typeof value.eventId !== 'string') return false;
  if (value.ordinal !== undefined && !isNonNegativeInteger(value.ordinal)) return false;
  return true;
}

function isValidResumableStream(value: unknown): value is ResumableRngStreamState {
  if (!isRecord(value)) return false;
  if (typeof value.algorithm !== 'string' || !VALID_RNG_ALGORITHMS.has(value.algorithm as RngAlgorithm)) return false;
  if (typeof value.lifetime !== 'string' || !VALID_RNG_LIFETIMES.has(value.lifetime as RngStreamLifetime)) return false;
  if (!isValidStreamKeySnapshot(value.key)) return false;
  if (!isNonNegativeInteger(value.ordinal)) return false;
  if (!isNonNegativeInteger(value.drawCount)) return false;
  if (typeof value.internalState !== 'number' || !Number.isSafeInteger(value.internalState)) return false;
  if (value.algorithm === 'lehmer-minstd' && (value.internalState < 1 || value.internalState >= LEHMER_MODULUS)) {
    return false;
  }
  return true;
}

/** Validates a persisted `SimulationRngState` at canonical hydration boundaries (#2456). */
export function isValidSimulationRngState(value: unknown): value is SimulationRngState {
  if (!isRecord(value)) return false;
  if (value.version !== CURRENT_RNG_STATE_VERSION) return false;
  if (value.defaultStreamLifetime !== 'stateless-between-actions') return false;
  if (!isRecord(value.streams)) return false;
  for (const stream of Object.values(value.streams)) {
    if (!isValidResumableStream(stream)) return false;
  }
  return true;
}

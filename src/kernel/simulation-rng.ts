import { rolling31Signed, streamSource } from '@/kernel/deterministic-hash';
import { seededLcg } from '@/kernel/deterministic-rng';

export type SimulationRng = () => number;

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

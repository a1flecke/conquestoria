import type { AutonomyCivState } from '@/core/autonomy-state';
import type { PirateState } from '@/core/pirate-state';
import type { OpponentAIState } from '@/core/types/ai';
import type { DiplomacyState } from '@/core/types/diplomacy';
import type { ActiveGrandContest, GrandContestState } from '@/core/types/grand-contests';
import { draftOf, type Draft } from '@/core/types/immutability';
import type { GameState } from '@/core/types';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from './fixture-value';

/**
 * Fixture edits of readonly state (#1976). Each helper copies one slice, installs the copy in its holder and returns it
 * as a `Draft`, so a test finishes a value it owns and never writes to one that something else still holds.
 *
 * Owning is idempotent: while the holder still has the copy, asking again returns that same copy, so a record a test
 * installed and kept a variable for stays the one in the state. A holder that got its slice elsewhere (a system's
 * result, a clone) gets a new copy. A missing slice or holder fails the test.
 */
function ownership<H extends object, V extends object>(
  read: (holder: H) => V | undefined,
  install: (holder: H, owned: Draft<V>) => void,
): (holder: H | undefined) => Draft<V> {
  const ownedBy = new WeakMap<H, Draft<V>>();
  return maybeHolder => {
    const holder = fixtureValue(maybeHolder);
    const current: unknown = fixtureValue(read(holder));
    const mine = ownedBy.get(holder);
    if (mine !== undefined && mine === current) return mine;
    const owned = draftOf(fixtureValue(read(holder)));
    install(holder, owned);
    ownedBy.set(holder, owned);
    return owned;
  };
}

const ownedFields = new WeakMap<object, Map<PropertyKey, unknown>>();

/**
 * `holder[key]`, owned by the caller: a field of a record (`owned(state, 'tutorial')`) or an entry of a map
 * (`owned(state.legendaryWonderProjects, 'oracle-of-delphi')`).
 */
export function owned<H extends object, K extends keyof H>(holder: H | undefined, key: K): Draft<NonNullable<H[K]>>;
export function owned(holder: object | undefined, key: PropertyKey): unknown {
  const present = fixtureValue(holder);
  const current: unknown = fixtureValue(Reflect.get(present, key) as unknown);
  const fields = ownedFields.get(present) ?? new Map<PropertyKey, unknown>();
  ownedFields.set(present, fields);
  if (fields.get(key) === current) return current;
  const copy = draftOf(current);
  Reflect.set(present, key, copy);
  fields.set(key, copy);
  return copy;
}

const autonomyOwnership = new Map<string, (state: WorkingState | undefined) => Draft<AutonomyCivState>>();

/** `civId`'s autonomy network, owned by the caller. */
export function ownedAutonomy(state: WorkingState, civId: string): Draft<AutonomyCivState> {
  const own = autonomyOwnership.get(civId) ?? ownership<WorkingState, AutonomyCivState>(
    holder => holder.autonomyByCiv?.[civId],
    (holder, owned) => { holder.autonomyByCiv = { ...holder.autonomyByCiv, [civId]: owned }; },
  );
  autonomyOwnership.set(civId, own);
  return own(state);
}

/** The Grand Contest state, owned by the caller. */
export const ownedGrandContests = ownership<WorkingState, GrandContestState>(
  state => state.grandContests,
  (state, owned) => { state.grandContests = owned; },
);

/** The one open Grand Contest, owned by the caller. */
export function ownedContest(state: WorkingState): Draft<ActiveGrandContest> {
  return fixtureValue(Object.values(ownedGrandContests(state).active)[0]);
}

/** The opponent AI state, owned by the caller. */
export const ownedOpponentAI = ownership<WorkingState, OpponentAIState>(
  state => state.opponentAI,
  (state, owned) => { state.opponentAI = owned; },
);

/** The diplomacy state of a civilization or city-state, owned by the caller. */
export const ownedDiplomacy = ownership<{ diplomacy: DiplomacyState }, DiplomacyState>(
  holder => holder.diplomacy,
  (holder, owned) => { holder.diplomacy = owned; },
);

/** The pirate state, owned by the caller. */
export const ownedPirates = ownership<WorkingState, PirateState>(
  state => state.pirates,
  (state, owned) => { state.pirates = owned; },
);

/** The first entry of a map (that `matches`), owned by the caller. No such entry fails the test. */
export function ownedFirst<V extends object>(
  table: Record<string, V> | undefined,
  matches: (value: V) => boolean = () => true,
): Draft<NonNullable<V>> {
  const present = fixtureValue(table);
  return owned(present, fixtureValue(Object.entries(present).find(([, value]) => matches(value)))[0]);
}

/** Every entry of a map, owned by the caller, in the map's order. */
export function ownedAll<V extends object>(table: Record<string, V> | undefined): Array<Draft<NonNullable<V>>> {
  const present = fixtureValue(table);
  return Object.keys(present).map(key => owned(present, key));
}

type OwnedResult<R> = R extends { readonly state: GameState } ? Omit<R, 'state'> & { state: WorkingState } : R;

/** A system's result with its `state` owned by the caller, for a test that edits the result before its next step. */
export function withOwnedState<R extends { readonly state: GameState }>(result: R): OwnedResult<R>;
export function withOwnedState(result: { readonly state: GameState }): object {
  return { ...result, state: workingStateOf(result.state) };
}

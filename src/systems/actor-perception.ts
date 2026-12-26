/**
 * What each computer actor may know, as types (#2299). Every actor decides from a view its own constructor projects
 * out of the world, so an evaluator that takes a view cannot read what the actor has not perceived. The brand has no
 * name outside this file: only a constructor's cast makes one, and no raw `GameState`, unit scan or map passes for it.
 *
 * Constructors: `buildMajorCivPerception`, `buildKnownPathMap` and `seenHostileUnits` (`src/engine/ai/`) for a major
 * civilization, `perceiveLocally` below for the rest. A brand exists only for the compiler, never at run time or in a save.
 */
import type { BarbarianCamp, City, GameMap, HexCoord, LastSeenHealthBand, ResourceType, Unit, UnitType } from '@/core/types';
import { mapDistance } from '@/kernel/hex-utils';

declare const perceivedBy: unique symbol;

/** `Shape`, as actor kind `K` perceives it. */
export type PerceivedBy<K extends PerceivingActorKind, Shape> = Shape & { readonly [perceivedBy]: K };

export type PerceptionConfidence = 'visible' | 'remembered' | 'rumored';

export interface PerceivedUnit {
  readonly id: string;
  readonly owner: string;
  readonly type: UnitType | null;
  readonly position: HexCoord | null;
  readonly lastSeenTurn: number | null;
  readonly confidence: PerceptionConfidence;
  readonly healthBand: LastSeenHealthBand | null;
}

export interface PerceivedCity {
  readonly id: string;
  readonly owner: string;
  readonly position: HexCoord | null;
  readonly confidence: PerceptionConfidence;
  readonly observedTurn: number | null;
  readonly defense?: 'open' | 'fortified';
  readonly hpBand?: LastSeenHealthBand;
}

/** What a major civilization knows: its own holdings, and what it sees or remembers of others. */
export interface MajorCivPerception {
  readonly actorId: string;
  readonly turn: number;
  readonly ownCities: readonly City[];
  readonly ownUnits: readonly Unit[];
  /** Barbarian camps on tiles this civ has explored. */
  readonly knownCamps: readonly BarbarianCamp[];
  readonly knownCities: readonly PerceivedCity[];
  readonly units: readonly PerceivedUnit[];
  readonly cityStateIntel: { readonly cities: readonly PerceivedCity[]; readonly units: readonly PerceivedUnit[] };
  readonly knownCivIds: readonly string[];
  readonly knownResources: ReadonlyArray<{
    readonly resource: ResourceType;
    readonly position: HexCoord;
    readonly owner: string | null;
    readonly confidence: 'visible' | 'remembered';
    readonly observedTurn: number;
  }>;
  readonly knownOpponentCapabilities: Readonly<Record<string, {
    readonly observedUnitTypes: readonly UnitType[];
    readonly inferredEraMin: number;
    readonly inferredEraMax: number;
  }>>;
}

/** What an actor without explored territory knows: the foreigners it senses now, around the places it senses from. */
export interface LocalPerception {
  /** The camp, faction, lair, city-state or band. */
  readonly actorId: string;
  /** In the world's unit order. Its own side and transported cargo are left out. */
  readonly foreignUnits: readonly Unit[];
}

interface PerceptionByActor {
  major: MajorCivPerception;
  minor: LocalPerception;
  barbarian: LocalPerception;
  pirate: LocalPerception;
  beast: LocalPerception;
  rebel: LocalPerception;
}

export type PerceivingActorKind = keyof PerceptionByActor;
export type LocalActorKind = Exclude<PerceivingActorKind, 'major'>;

export type ActorPerception<K extends PerceivingActorKind> = PerceivedBy<K, PerceptionByActor[K]>;
export type MajorCivView = ActorPerception<'major'>;
export type MinorCivView = ActorPerception<'minor'>;
export type BarbarianCampView = ActorPerception<'barbarian'>;
export type PirateFactionView = ActorPerception<'pirate'>;
export type BeastLairView = ActorPerception<'beast'>;
export type RebelBandView = ActorPerception<'rebel'>;

/** The map as a major civilization knows it: tiles it sees, or saw and remembers. `state.map` is not one. */
export type KnownMap = PerceivedBy<'major', GameMap>;

interface LocalSenses {
  readonly actorId: string;
  /** Where it senses from: a camp and its raiders, a city, a lair, a flagship. */
  readonly origins: readonly HexCoord[];
  readonly radius: number;
  isOwn(owner: string): boolean;
}

/**
 * The one constructor of a local actor's view (#2299): of `units`, the foreign ones on the map within `radius` of an
 * origin. It keeps their order, so a chooser that breaks ties by order chooses as it would from the whole list.
 */
export function perceiveLocally<K extends LocalActorKind>(
  _kind: K,
  map: Pick<GameMap, 'width' | 'wrapsHorizontally'>,
  units: readonly Unit[],
  senses: LocalSenses,
): PerceivedBy<K, LocalPerception> {
  const { actorId, origins, radius, isOwn } = senses;
  const perception: LocalPerception = {
    actorId,
    foreignUnits: units.filter(unit => !unit.transportId && !isOwn(unit.owner)
      && origins.some(origin => mapDistance(map, origin, unit.position) <= radius)),
  };
  return perception as PerceivedBy<K, LocalPerception>;
}

export function decayRememberedConfidence(age: number): number {
  if (!Number.isFinite(age)) return 0;
  return Math.max(0, 1 - Math.max(0, age) / 6);
}

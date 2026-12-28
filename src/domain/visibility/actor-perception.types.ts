/**
 * What each computer actor may know, as types (#2299). Every actor decides from a view its own constructor projects
 * out of the world, so an evaluator that takes a view cannot read what the actor has not perceived. The brand has no
 * name outside this file: only a constructor's cast makes one, and no raw `GameState`, unit scan or map passes for it.
 *
 * Constructors: `buildMajorCivPerception`, `buildKnownPathMap` and `seenHostileUnits` (`src/engine/ai/`) for a major
 * civilization, `perceiveLocally` (`actor-perception.queries.ts`) for the rest. A brand exists only for the compiler,
 * never at run time or in a save.
 */
import type { BarbarianCamp, City, GameMap, ResourceType, Unit, UnitType } from '@/core/types';
import type { LastSeenHealthBand } from './visibility.types';
import type { HexCoord } from '@/kernel/hex';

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

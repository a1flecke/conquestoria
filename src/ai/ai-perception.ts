import { requireIndex } from '@/systems/record-entry';
import type {
  City,
  GameMap,
  GameState,
  HexCoord,
  ResourceType,
  Unit,
  UnitType,
  PersonalityTraits,
  SpyMissionType,
  AirBaseRef,
  EspionageCivState,
  TrainableUnitEntry,
  WorkerActionType,
} from '@/core/types';
export type { AirBaseRef, City, EspionageCivState, GameMap, GameState, HexCoord, PersonalityTraits, SpyMissionType, TrainableUnitEntry, Unit, UnitType, WorkerActionType };
import { classifyOwner } from '@/kernel/owner-kind';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey } from '@/kernel/hex-utils';
import { mapResourceTileKeys, withMapTileKeyCache } from '@/systems/map-tile-keys';
export { withMapTileKeyCache };
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import { RESOURCE_DEFINITIONS } from '@/systems/resource-definitions';
import { getUnitUnlockTech } from '@/systems/tech-unlock-index';
import {
  collectPerceivedCities,
  collectPerceivedUnits,
  getContactedCivIds,
  getTrustedLastSeenSnapshots,
  type PerceivedCity,
  type PerceivedUnit,
  type PerceptionConfidence,
} from '@/systems/viewer-military-intel';
import { getOwnHuntFoeUnitIds, isAIHostileOwner } from './ai-hostility';

/** #1334: the unit/city collection and its confidence vocabulary live in `src/systems/viewer-military-intel.ts`. */
export type AIPerceptionConfidence = PerceptionConfidence;
export type AIPerceivedUnit = PerceivedUnit;

export interface MajorCivPerception {
  actorId: string;
  turn: number;
  ownCities: ReadonlyArray<Readonly<City>>;
  ownUnits: ReadonlyArray<Readonly<Unit>>;
  knownCities: PerceivedCity[];
  units: AIPerceivedUnit[];
  cityStateIntel: { cities: PerceivedCity[]; units: AIPerceivedUnit[] };
  knownCivIds: string[];
  knownResources: Array<{
    resource: ResourceType;
    position: HexCoord;
    owner: string | null;
    confidence: 'visible' | 'remembered';
    observedTurn: number;
  }>;
  knownOpponentCapabilities: Record<string, {
    observedUnitTypes: UnitType[];
    inferredEraMin: number;
    inferredEraMax: number;
  }>;
}

const KNOWN_RESOURCE_TYPES = new Set<string>(
  RESOURCE_DEFINITIONS.map(definition => definition.id),
);

function isKnownResourceType(resource: string | null): resource is ResourceType {
  return resource !== null && KNOWN_RESOURCE_TYPES.has(resource);
}

function copyCoord(coord: HexCoord): HexCoord {
  return { q: coord.q, r: coord.r };
}

function requiredEraForUnit(type: UnitType): number {
  // #1604: `TECH_TREE.find(tech => tech.unlocksUnits?.includes(type))` scanned all 400 technologies per perceived
  // unit type. The memoized reverse index keeps `TECH_TREE`'s first-match order and costs one lookup.
  return getUnitUnlockTech(type)?.era ?? 1;
}

export function refreshMajorCivIntel(state: GameState, civId: string): GameState {
  // #1330: `refreshLastSeenPresentationsForCiv` is pure -- it returns a new state
  // and never mutates its input (every other caller invokes it with no preceding
  // clone). The whole-state defensive clone that used to wrap it was therefore
  // discarded work: one redundant whole-GameState clone per AI civ per round.
  return refreshLastSeenPresentationsForCiv(state, civId);
}

/** Whose units the AI perception layer tracks: met civilizations, wars, hostile owners and the foe of its hunt. */
function createRelevantOwnerPredicate(
  state: GameState,
  actorId: string,
  contactedSet: ReadonlySet<string>,
): (ownerId: string) => boolean {
  const actor = requireIndex(state.civilizations, actorId);
  // The foe of a hunt aimed at this civ may be a beast the AI otherwise ignores; it must still be seen,
  // or a plan against it could never confirm its target.
  const huntFoeOwners = new Set([...getOwnHuntFoeUnitIds(state, actorId)].map(id => state.units[id]?.owner).filter(Boolean));
  return (ownerId: string) =>
    contactedSet.has(ownerId)
    || actor.diplomacy.atWarWith.includes(ownerId)
    || isAIHostileOwner(state, actorId, ownerId)
    || huntFoeOwners.has(ownerId);
}

/**
 * Exactly `buildMajorCivPerception(state, actorId).units`, without the cities, resources and own-roster copies the
 * full perception also builds (#1934). For a caller that only asks about the units the civ knows of.
 */
export function buildMajorCivPerceivedUnits(state: GameState, actorId: string): AIPerceivedUnit[] {
  if (!state.civilizations[actorId]) {
    throw new Error(`Cannot build perception for missing civilization: ${actorId}`);
  }
  const contactedSet = new Set(getContactedCivIds(state, actorId));
  return collectPerceivedUnits(state, actorId, createRelevantOwnerPredicate(state, actorId, contactedSet));
}

const KNOWN_CITY_OPTIONS = { includeRumoredSeat: true, includeObservedMinorCities: true } as const;

/**
 * Exactly `buildMajorCivPerception(state, actorId).knownCities`, without the units, resources and own-roster copies the
 * full perception also builds (#1934). For a caller that only asks which cities the civ knows of.
 */
export function buildMajorCivKnownCities(state: GameState, actorId: string): PerceivedCity[] {
  if (!state.civilizations[actorId]) {
    throw new Error(`Cannot build perception for missing civilization: ${actorId}`);
  }
  return collectPerceivedCities(state, actorId, getContactedCivIds(state, actorId), KNOWN_CITY_OPTIONS)
    .filter(city => classifyOwner(city.owner) !== 'minor');
}

export function buildMajorCivPerception(
  state: GameState,
  actorId: string,
): MajorCivPerception {
  const actor = state.civilizations[actorId];
  if (!actor) {
    throw new Error(`Cannot build perception for missing civilization: ${actorId}`);
  }

  const contacted = getContactedCivIds(state, actorId);
  const contactedSet = new Set(contacted);
  const observedCities = collectPerceivedCities(state, actorId, contacted, KNOWN_CITY_OPTIONS);
  const cityStateCities = observedCities.filter(city => classifyOwner(city.owner) === 'minor');
  const knownCityStateIds = new Set(cityStateCities.map(city => city.owner));
  const knownCities = observedCities.filter(city => classifyOwner(city.owner) !== 'minor');
  const relevantOwner = createRelevantOwnerPredicate(state, actorId, contactedSet);
  const ownCities = actor.cities
    .map(id => state.cities[id])
    .filter((city): city is City => city?.owner === actorId)
    .map(city => structuredClone(city));
  const ownUnits = actor.units
    .map(id => state.units[id])
    .filter((unit): unit is Unit => unit?.owner === actorId)
    .map(unit => structuredClone(unit));

  // #1334: units and cities come from the shared viewer-scoped collection.
  // An observed city-state can contribute visible and remembered defenders to its capture forecast.
  const observedUnits = collectPerceivedUnits(state, actorId, ownerId =>
    relevantOwner(ownerId) || knownCityStateIds.has(ownerId));
  const units = observedUnits.filter(unit => relevantOwner(unit.owner));

  const rememberedResources = new Map<string, MajorCivPerception['knownResources'][number]>();
  for (const { key, snapshot } of getTrustedLastSeenSnapshots(state, actorId)) {
    if (isKnownResourceType(snapshot.resource)) {
      rememberedResources.set(key, {
        resource: snapshot.resource,
        position: copyCoord(snapshot.coord),
        owner: snapshot.owner,
        confidence: 'remembered',
        observedTurn: snapshot.observedTurn,
      });
    }
  }

  const knownResources = [...rememberedResources.values()];
  // #1934: `positionKeys[i]` is `hexKey(knownResources[i].position)`, and `firstIndex` the first index holding each, so
  // a visible tile finds the entry `knownResources.findIndex(resource => hexKey(resource.position) === key)` would
  // find without scanning every remembered resource again.
  const positionKeys = knownResources.map(resource => hexKey(resource.position));
  const indexPositions = () => {
    const first = new Map<string, number>();
    positionKeys.forEach((positionKey, index) => {
      if (!first.has(positionKey)) first.set(positionKey, index);
    });
    return first;
  };
  let firstIndex = indexPositions();
  const tiles = state.map.tiles;
  for (const key of mapResourceTileKeys(tiles)) {
    const tile = requireIndex(tiles, key);
    if (
      !isKnownResourceType(tile.resource)
      || getVisibility(actor.visibility, tile.coord) !== 'visible'
    ) {
      continue;
    }
    const visible = {
      resource: tile.resource,
      position: copyCoord(tile.coord),
      owner: tile.owner,
      confidence: 'visible' as const,
      observedTurn: state.turn,
    };
    const visibleKey = hexKey(visible.position);
    const index = firstIndex.get(key) ?? -1;
    if (index >= 0) {
      knownResources[index] = visible;
      if (visibleKey !== key) {
        positionKeys[index] = visibleKey;
        firstIndex = indexPositions();
      }
    } else {
      knownResources.push(visible);
      positionKeys.push(visibleKey);
      if (!firstIndex.has(visibleKey)) firstIndex.set(visibleKey, knownResources.length - 1);
    }
  }
  // Sorted by `hexKey(position)` as before, with each key built once (a stable sort given the same comparisons).
  const sortedResources = knownResources
    .map((resource, index) => ({ resource, positionKey: requireIndex(positionKeys, index) }))
    .sort((left, right) => left.positionKey.localeCompare(right.positionKey))
    .map(entry => entry.resource);

  const knownOpponentCapabilities: MajorCivPerception['knownOpponentCapabilities'] = {};
  for (const civId of contacted) {
    const observedUnitTypes = [...new Set(
      units.filter(unit => unit.owner === civId && unit.type !== null)
        .map(unit => unit.type!),
    )].sort();
    knownOpponentCapabilities[civId] = {
      observedUnitTypes,
      inferredEraMin: Math.max(1, ...observedUnitTypes.map(requiredEraForUnit)),
      inferredEraMax: Math.max(
        1,
        state.era,
        ...observedUnitTypes.map(requiredEraForUnit),
      ),
    };
  }

  return {
    actorId,
    turn: state.turn,
    ownCities,
    ownUnits,
    knownCities,
    units,
    cityStateIntel: {
      cities: cityStateCities,
      units: observedUnits.filter(unit => knownCityStateIds.has(unit.owner)),
    },
    knownCivIds: contacted,
    knownResources: sortedResources,
    knownOpponentCapabilities,
  };
}

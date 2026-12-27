import { requireIndex } from '@/systems/record-entry';
import type {
  City,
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
export type { AirBaseRef, EspionageCivState, GameState, HexCoord, PersonalityTraits, SpyMissionType, TrainableUnitEntry, Unit, UnitType, WorkerActionType };
import type { MajorCivPerception, MajorCivView, PerceivedCity, PerceivedUnit } from '@/systems/actor-perception';
import { classifyOwner } from '@/kernel/owner-kind';
import { getVisibility } from '@/systems/fog-of-war';
import { hexKey, copyCoord } from '@/kernel/hex-utils';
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
} from '@/systems/viewer-military-intel';
import { getOwnHuntFoeUnitIds, isAIHostileOwner } from './ai-hostility';
import { requireMajorCiv } from '@/systems/civilization-liveness';

const KNOWN_RESOURCE_TYPES = new Set<string>(
  RESOURCE_DEFINITIONS.map(definition => definition.id),
);

function isKnownResourceType(resource: string | null): resource is ResourceType {
  return resource !== null && KNOWN_RESOURCE_TYPES.has(resource);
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
  const actor = requireMajorCiv(state.civilizations, actorId, 'createRelevantOwnerPredicate');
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
export function buildMajorCivPerceivedUnits(state: GameState, actorId: string): PerceivedUnit[] {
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
): MajorCivView {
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
  // The state's own records, not copies: they are read-only by type and a round replaces them, never writes them.
  const ownCities = actor.cities
    .map(id => state.cities[id])
    .filter((city): city is City => city?.owner === actorId);
  const ownUnits = actor.units
    .map(id => state.units[id])
    .filter((unit): unit is Unit => unit?.owner === actorId);

  // #1334: units and cities come from the shared viewer-scoped collection.
  // An observed city-state can contribute visible and remembered defenders to its capture forecast.
  const observedUnits = collectPerceivedUnits(state, actorId, ownerId =>
    relevantOwner(ownerId) || knownCityStateIds.has(ownerId));
  const units = observedUnits.filter(unit => relevantOwner(unit.owner));

  const rememberedResources = new Map<string, MajorCivView['knownResources'][number]>();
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

  const knownOpponentCapabilities: Record<string, MajorCivView['knownOpponentCapabilities'][string]> = {};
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

  const perception: MajorCivPerception = {
    actorId,
    turn: state.turn,
    ownCities,
    ownUnits,
    knownCamps: Object.values(state.barbarianCamps)
      .filter(camp => getVisibility(actor.visibility, camp.position) !== 'unexplored'),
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
  return perception as MajorCivView;
}

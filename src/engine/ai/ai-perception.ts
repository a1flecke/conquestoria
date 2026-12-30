import type {
  City,
  GameState,
  HexCoord,
  Unit,
  UnitType,
  PersonalityTraits,
  SpyMissionType,
  AirBaseRef,
  WorkerActionType,
} from '@/core/types';
import { getUnitUnlockTech, type TrainableUnitEntry } from '@/domain/production';
export type { AirBaseRef, GameState, HexCoord, PersonalityTraits, SpyMissionType, TrainableUnitEntry, Unit, UnitType, WorkerActionType };
import { requireMajorCiv } from '@/domain/civs';
import { classifyOwner } from '@/kernel/owner-kind';
import {
  collectPerceivedCities,
  collectPerceivedUnits,
  getContactedCivIds,
  type MajorCivPerception,
  type MajorCivView,
  type PerceivedCity,
  type PerceivedUnit,
  refreshLastSeenPresentationsForCiv,
} from '@/domain/visibility';
import { buildPlayerView, type PlayerView } from '@/engine/views';
import { hexKey, copyCoord } from '@/kernel/hex-utils';
import { withMapTileKeyCache } from '@/domain/world';
export { withMapTileKeyCache };
import { getOwnHuntFoeUnitIds, isAIHostileOwner } from './ai-hostility';

function requiredEraForUnit(type: UnitType): number {
  // #1604: `TECH_TREE.find(tech => tech.unlocksUnits?.includes(type))` scanned all 400 technologies per perceived
  // unit type. The memoized reverse index keeps `TECH_TREE`'s first-match order and costs one lookup.
  return getUnitUnlockTech(type)?.era ?? 1;
}

/**
 * Privileged intel-refresh command (#2469 / M3.2): updates `civId`'s persisted `lastSeen` memory from
 * currently visible tiles. Separated from read-only perception (`buildMajorCivPerception` /
 * `buildMajorCivPerceptionFromView`), which never mutates or refreshes `GameState`.
 */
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
    || state.civilizations[ownerId]?.diplomacy.atWarWith.includes(actorId) === true
    || state.minorCivs[ownerId]?.diplomacy.atWarWith.includes(actorId) === true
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

/**
 * Projects a branded read-only `MajorCivView` from the evaluating seat's M3.1 `PlayerView` (#2469 / M3.2).
 * Uses observed contacts, remembered confidence bands, the actor's own era (never global `state.era`),
 * and tech-revealed resources on visible and remembered fogged tiles.
 */
export function buildMajorCivPerceptionFromView(
  state: GameState,
  playerView: PlayerView,
): MajorCivView {
  const actorId = playerView.viewerId;
  const actor = state.civilizations[actorId];
  if (!actor || !playerView.viewerExists || !playerView.viewer) {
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

  // #2469 (M3.2): consume M3.1 PlayerView knownResources (tech-revealed on visible and trusted fogged tiles),
  // deduplicating by coordinate key with currently visible observations superseding remembered ones.
  const resourcesByCoordKey = new Map<string, MajorCivView['knownResources'][number]>();
  for (const entry of playerView.knownResources) {
    const positionKey = hexKey(entry.position);
    const existing = resourcesByCoordKey.get(positionKey);
    if (!existing || (existing.confidence === 'remembered' && entry.confidence === 'visible')) {
      resourcesByCoordKey.set(positionKey, {
        resource: entry.resource,
        position: copyCoord(entry.position),
        owner: entry.owner,
        confidence: entry.confidence,
        observedTurn: entry.observedTurn,
      });
    }
  }
  const sortedResources = [...resourcesByCoordKey.entries()]
    .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
    .map(([, resource]) => resource);

  // #2469 (M3.2): bound opponent capability inference by the actor's own era and observed rival units —
  // never the global world era (`state.era`), which leaks unseen civilizations' tech progress.
  const ownEra = playerView.viewer.era;
  const knownOpponentCapabilities: Record<string, MajorCivView['knownOpponentCapabilities'][string]> = {};
  for (const civId of contacted) {
    const observedUnitTypes = [...new Set(
      units.filter(unit => unit.owner === civId && unit.type !== null)
        .map(unit => unit.type!),
    )].sort();
    const observedMaxEra = Math.max(1, ...observedUnitTypes.map(requiredEraForUnit));
    knownOpponentCapabilities[civId] = {
      observedUnitTypes,
      inferredEraMin: observedMaxEra,
      inferredEraMax: Math.max(1, ownEra, observedMaxEra),
    };
  }

  const perception: MajorCivPerception = {
    actorId,
    turn: playerView.turn,
    ownCities,
    ownUnits,
    knownCamps: Object.values(state.barbarianCamps)
      .filter(camp => Object.prototype.hasOwnProperty.call(playerView.tiles, hexKey(camp.position))),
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

export function buildMajorCivPerception(
  state: GameState,
  actorId: string,
  playerView?: PlayerView,
): MajorCivView {
  if (!state.civilizations[actorId]) {
    throw new Error(`Cannot build perception for missing civilization: ${actorId}`);
  }
  const view = playerView && playerView.viewerId === actorId ? playerView : buildPlayerView(state, actorId);
  return buildMajorCivPerceptionFromView(state, view);
}

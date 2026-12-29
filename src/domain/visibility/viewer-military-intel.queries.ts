/**
 * Viewer-scoped military intel (#1334): what one civilization legitimately knows about the units and cities of the
 * civilizations it has met, built only from its own visibility and trusted last-seen snapshots.
 *
 * This is the single collection used by both the AI perception layer (`ai-perception.ts`) and the shared diplomatic
 * strength projection (`diplomatic-strength.ts`), so the human and AI paths cannot disagree about what is known.
 * It never reads a target's real roster: an unseen unit, a cargo unit, a concealed unit and a unit last seen beyond
 * the confidence-decay window are all invisible here by construction.
 */
import type { City, GameState, Unit, UnitType } from '@/core/types';
import type { LastSeenHealthBand, LastSeenTilePresentation } from './visibility.types';
import { requireMajorCiv } from '@/domain/civs';
import { decayRememberedConfidence } from './actor-perception.queries';
import type { PerceivedCity, PerceivedUnit } from './actor-perception.types';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isRecord } from '@/kernel/guards';
import { copyCoord } from '@/kernel/hex-utils';
import { classifyOwner } from '@/kernel/owner-kind';
import { healthBand, isTrustedObservedLastSeenTile } from './last-seen.queries';
import { getObservedUnitForViewer } from './viewer-intel.queries';
import { getVisibility } from './visibility-map.queries';

/** A last-seen snapshot that passed the trust check (observed, finite turn and coordinates). */
export type TrustedLastSeenSnapshot = LastSeenTilePresentation & { observedTurn: number; source: 'observed' };

export const HEALTH_BAND_MIDPOINTS: Record<LastSeenHealthBand, number> = {
  healthy: 85,
  damaged: 52,
  critical: 17,
};

function isRememberedUnit(value: unknown): value is {
  id: string;
  owner: string;
  type: UnitType;
  healthBand: LastSeenHealthBand;
} {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.owner === 'string'
    && typeof value.type === 'string'
    && Object.prototype.hasOwnProperty.call(UNIT_DEFINITIONS, value.type)
    && (
      value.healthBand === 'healthy'
      || value.healthBand === 'damaged'
      || value.healthBand === 'critical'
    );
}

/** Civilizations the actor has met: known civs, wars and treaty partners that still exist. */
export function getContactedCivIds(state: GameState, actorId: string): string[] {
  const actor = state.civilizations[actorId];
  if (!actor) return [];
  const ids = new Set(actor.knownCivilizations ?? []);
  for (const id of actor.diplomacy.atWarWith) ids.add(id);
  for (const treaty of actor.diplomacy.treaties) {
    if (treaty.civA === actorId) ids.add(treaty.civB);
    if (treaty.civB === actorId) ids.add(treaty.civA);
  }
  ids.delete(actorId);
  return [...ids]
    .filter(id => state.civilizations[id] !== undefined)
    .sort();
}

/** Trusted fogged snapshots inside the intel window, optionally including older charted major cities. */
export function getTrustedLastSeenSnapshots(
  state: GameState,
  actorId: string,
  options: { includeChartedMajorCities?: boolean } = {},
): Array<{ key: string; snapshot: TrustedLastSeenSnapshot; recent: boolean }> {
  const actor = state.civilizations[actorId];
  if (!actor) return [];
  const result: Array<{ key: string; snapshot: TrustedLastSeenSnapshot; recent: boolean }> = [];
  for (const [key, value] of Object.entries(actor.visibility.lastSeen ?? {})) {
    if (!isTrustedObservedLastSeenTile(value)) continue;
    const age = state.turn - value.observedTurn;
    if (!Number.isFinite(age) || age < 0 || getVisibility(actor.visibility, value.coord) !== 'fog') continue;
    const recent = decayRememberedConfidence(age) > 0;
    const chartedMajorCity = !recent && options.includeChartedMajorCities && isRecord(value.city)
      && typeof value.city.owner === 'string' && classifyOwner(value.city.owner) === 'major';
    if (recent || chartedMajorCity) result.push({ key, snapshot: value, recent });
  }
  return result;
}

/** Units the actor currently sees, then units it remembers (a visible unit is never overwritten by a memory). */
export function collectPerceivedUnits(
  state: GameState,
  actorId: string,
  relevantOwner: (ownerId: string) => boolean,
): PerceivedUnit[] {
  const unitsById = new Map<string, PerceivedUnit>();
  const observedIds = new Set<string>();
  for (const candidate of Object.values(state.units)) {
    if (!Number.isFinite(candidate.health) || candidate.health <= 0) continue;
    const unit = getObservedUnitForViewer(state, actorId, candidate);
    if (!unit) continue;
    observedIds.add(unit.id);
    if (!relevantOwner(unit.owner)) continue;
    unitsById.set(unit.id, {
      id: unit.id,
      owner: unit.owner,
      type: unit.type,
      position: copyCoord(unit.position),
      lastSeenTurn: state.turn,
      confidence: 'visible',
      healthBand: healthBand(unit.health),
    });
  }

  // A unit can leave observations on several fogged tiles. Object insertion order
  // records when the tiles were first mapped, not when the unit was last seen.
  const sightings = getTrustedLastSeenSnapshots(state, actorId).sort((a, b) => {
    const aTurn = Number.isFinite(a.snapshot.observedTurn) ? a.snapshot.observedTurn : -Number.MAX_VALUE;
    const bTurn = Number.isFinite(b.snapshot.observedTurn) ? b.snapshot.observedTurn : -Number.MAX_VALUE;
    return bTurn - aTurn || a.key.localeCompare(b.key);
  });
  for (const { snapshot } of sightings) {
    const rememberedUnits = Array.isArray(snapshot.units)
      ? snapshot.units.filter(isRememberedUnit)
      : [];
    for (const unit of rememberedUnits) {
      if (observedIds.has(unit.id)) continue;
      observedIds.add(unit.id);
      if (!relevantOwner(unit.owner)) continue;
      unitsById.set(unit.id, {
        id: unit.id,
        owner: unit.owner,
        type: unit.type,
        position: copyCoord(snapshot.coord),
        lastSeenTurn: snapshot.observedTurn,
        confidence: 'remembered',
        healthBand: unit.healthBand,
      });
    }
  }

  return [...unitsById.values()].sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Cities the actor knows about: remembered ones, overridden by cities it sees now. With `includeRumoredSeat`, a met
 * civilization with no known city gets a position-less rumored entry (the AI perception layer wants it; strength does not).
 */
export function collectPerceivedCities(
  state: GameState,
  actorId: string,
  contacted: readonly string[],
  options: { includeRumoredSeat: boolean; includeObservedMinorCities?: boolean },
): PerceivedCity[] {
  const actor = state.civilizations[actorId];
  if (!actor) return [];
  const contactedSet = new Set(contacted);
  const rememberedCities = new Map<string, PerceivedCity>();
  for (const { snapshot, recent } of getTrustedLastSeenSnapshots(state, actorId, { includeChartedMajorCities: true })) {
    if (
      isRecord(snapshot.city)
      && typeof snapshot.city.id === 'string'
      && typeof snapshot.city.owner === 'string'
      && (contactedSet.has(snapshot.city.owner)
        || (options.includeObservedMinorCities && classifyOwner(snapshot.city.owner) === 'minor'))
    ) {
      rememberedCities.set(snapshot.city.id, {
        id: snapshot.city.id,
        owner: snapshot.city.owner,
        position: copyCoord(snapshot.coord),
        confidence: 'remembered',
        observedTurn: snapshot.observedTurn,
        // Keep the charted location after the defenses and mobile garrison can no longer be inferred.
        ...(recent ? { defense: snapshot.city.defense, hpBand: snapshot.city.hpBand } : {}),
      });
    }
  }

  const knownCities = [...rememberedCities.values()];
  const recordVisibleCity = (city: City | undefined): void => {
    if (!city || getVisibility(actor.visibility, city.position) !== 'visible') return;
    const known: PerceivedCity = {
      id: city.id,
      owner: city.owner,
      position: copyCoord(city.position),
      confidence: 'visible',
      observedTurn: state.turn,
      defense: city.buildings.includes('walls') || city.buildings.includes('star_fort') ? 'fortified' : 'open',
      hpBand: healthBand(typeof city.hp === 'number' && Number.isFinite(city.hp) ? city.hp : 100),
    };
    const index = knownCities.findIndex(candidate => candidate.id === city.id);
    if (index >= 0) knownCities[index] = known;
    else knownCities.push(known);
  };
  for (const civId of contacted) {
    for (const cityId of requireMajorCiv(state.civilizations, civId, 'collectPerceivedCities').cities) {
      recordVisibleCity(state.cities[cityId]);
    }
    if (options.includeRumoredSeat && !knownCities.some(city => city.owner === civId)) {
      knownCities.push({
        id: `rumor:${civId}:seat`,
        owner: civId,
        position: null,
        confidence: 'rumored',
        observedTurn: null,
      });
    }
  }
  if (options.includeObservedMinorCities) {
    for (const minor of Object.values(state.minorCivs)) {
      if (!minor.isDestroyed) recordVisibleCity(state.cities[minor.cityId]);
    }
  }
  knownCities.sort((left, right) => left.id.localeCompare(right.id));
  return knownCities;
}

/** The actor's own units are not hidden from the actor. */
export function getOwnUnits(state: GameState, actorId: string): Unit[] {
  const actor = state.civilizations[actorId];
  if (!actor || actor.isEliminated) return [];
  return actor.units
    .map(id => state.units[id])
    .filter((unit): unit is Unit => unit?.owner === actorId
      && (typeof unit.health !== 'number' || (Number.isFinite(unit.health) && unit.health > 0)));
}

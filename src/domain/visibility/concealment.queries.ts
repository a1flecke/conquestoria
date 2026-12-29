import type { GameMap, GameState, Unit, UnitType } from '@/core/types';
import { resolveCivDefinition } from '@/domain/civs';
import { getBeastHabitat, UNIT_DEFINITIONS } from '@/domain/roster';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { canonicalVisibilityCoord } from './visibility-map.queries';

export function isForestConcealedUnit(
  state: GameState,
  viewerCivId: string,
  unit: Unit,
): boolean {
  if (unit.owner === viewerCivId) {
    return false;
  }

  const ownerBonus = resolveCivDefinition(state, state.civilizations[unit.owner]?.civType ?? '')?.bonusEffect;
  if (ownerBonus?.type !== 'forest_guardians' || !ownerBonus.concealmentInForest) {
    return false;
  }

  const unitPosition = canonicalVisibilityCoord(unit.position, state.map);
  const tile = state.map.tiles[hexKey(unitPosition)];
  if (tile?.terrain !== 'forest') {
    return false;
  }

  // #2311: a viewer with no civilization record (beasts, pirates, barbarians, city-states) is still a viewer. It sees
  // into the forest only from beside it, like anyone else.
  const viewer = state.civilizations[viewerCivId];
  const isLiveDetector = (candidate: Unit | undefined): candidate is Unit =>
    candidate !== undefined
    && !candidate.transportId
    && !candidate.airBase
    && Number.isFinite(candidate.health)
    && candidate.health > 0;
  const viewerUnits = viewer
    ? viewer.units.map(unitId => state.units[unitId]).filter(isLiveDetector)
    : Object.values(state.units).filter(candidate => candidate.owner === viewerCivId && isLiveDetector(candidate));
  const hasAdjacentUnit = viewerUnits
    .some(viewerUnit => mapDistance(
      state.map,
      canonicalVisibilityCoord(viewerUnit!.position, state.map),
      unitPosition,
    ) <= 1);
  if (hasAdjacentUnit) {
    return false;
  }

  const viewerCities = viewer
    ? viewer.cities.map(cityId => state.cities[cityId]).filter(Boolean)
    : Object.values(state.cities).filter(city => city.owner === viewerCivId);
  const hasAdjacentCity = viewerCities
    .some(city => mapDistance(
      state.map,
      canonicalVisibilityCoord(city!.position, state.map),
      unitPosition,
    ) <= 1);
  return !hasAdjacentCity;
}

const SUBMARINE_TYPES: ReadonlySet<UnitType> = new Set(['submarine', 'missile_submarine']);

/** Whether a unit of `type` can run submerged. */
export function isSubmarineType(type: UnitType): boolean {
  return SUBMARINE_TYPES.has(type);
}

/**
 * Naval/air units and cities (coastal_battery-gated) that could detect a concealed
 * submarine for `viewerCivId`. Land units are deliberately excluded -- there is no
 * real-world or in-game equipment/doctrine reason a land garrison would spot a
 * submerged submarine. See
 * docs/superpowers/specs/2026-08-18-issue-542-submarine-stealth-asw-design.md.
 * Shared by isSubmarineConcealedFrom and getSubmarineRevealState so both agree on
 * what counts as "actively tracked."
 */
function hasActiveDetectorInRange(state: GameState, unit: Unit, viewerCivId: string): boolean {
  // Scanned directly from state.units/state.cities (not civilizations[id].units/
  // .cities rosters) for the same robustness reason as isUnitConcealedFrom's own
  // viewerUnits below -- resilient to a roster that's momentarily out of sync, and
  // requires no civilizations entry to exist at all.
  for (const id in state.units) {
    const candidate = state.units[id];
    if (!candidate || candidate.owner !== viewerCivId || candidate.transportId) continue;
    // #582: air units are no longer implicit adjacency-range detectors
    // merely by existing/being based -- a parked aircraft has no more
    // ability to spot a submerged submarine than the ship carrying it.
    // Naval units keep the implicit range-1 default (a ship's basic
    // lookout is plausible regardless of where it's docked). Aircraft
    // detect submarines only through the active Patrol mission.
    if (UNIT_DEFINITIONS[candidate.type].domain !== 'naval') continue;
    const range = UNIT_DEFINITIONS[candidate.type].detection?.concealedNavalRange ?? 1;
    if (mapDistance(state.map, candidate.position, unit.position) <= range) return true;
  }

  // #582: active Maritime Patrol missions grant submarine detection for the
  // rest of the turn they were flown, independent of where the aircraft
  // itself ends up parked afterward.
  const patrolledByOwner = (state.patrolReveals ?? []).some(reveal =>
    reveal.ownerCivId === viewerCivId
    && reveal.expiresAtTurn === state.turn
    && mapDistance(state.map, reveal.center, unit.position) <= reveal.range);
  if (patrolledByOwner) return true;

  for (const cityId in state.cities) {
    const city = state.cities[cityId];
    if (!city || city.owner !== viewerCivId) continue;
    const range = cityDetectionRange(city.buildings);
    if (range !== null && mapDistance(state.map, city.position, unit.position) <= range) return true;
  }
  return false;
}

const CITY_DETECTION_BASE_RANGE = 1;

const CITY_DETECTION_RADAR_RANGE = 2;

function cityDetectionRange(buildings: readonly string[]): number | null {
  if (!buildings.includes('coastal_battery')) return null;
  return buildings.includes('radar_station') ? CITY_DETECTION_RADAR_RANGE : CITY_DETECTION_BASE_RANGE;
}

/**
 * Submarine/missile-submarine concealment: hidden from an enemy civ unless a viewer
 * naval/air unit or an eligible viewer city is within its own detection range, OR the
 * submarine fired this turn (revealedThisTurn -- reveal-on-fire, a genuine GameState
 * fact visible to every civ with fog visibility of the tile, not a per-viewer overlay).
 */
export function isSubmarineConcealedFrom(
  state: GameState,
  unit: Unit,
  viewerCivId: string,
): boolean {
  if (!SUBMARINE_TYPES.has(unit.type)) return false;
  if (unit.owner === viewerCivId) return false;
  if (unit.revealedThisTurn) return false;
  return !hasActiveDetectorInRange(state, unit, viewerCivId);
}

/**
 * Distinguishes why a submarine is currently visible to `viewerCivId`, for UI badging:
 * 'tracked' (an active detector holds it) stays visible as long as the detector does;
 * 'spotted-momentarily' (visible only via revealedThisTurn) vanishes again next turn.
 * Returns null for the owner's own submarine or a genuinely concealed one.
 */
export function getSubmarineRevealState(
  state: GameState,
  unit: Unit,
  viewerCivId: string,
): 'tracked' | 'spotted-momentarily' | null {
  if (!SUBMARINE_TYPES.has(unit.type) || unit.owner === viewerCivId) return null;
  if (hasActiveDetectorInRange(state, unit, viewerCivId)) return 'tracked';
  return unit.revealedThisTurn ? 'spotted-momentarily' : null;
}

/**
 * Habitat concealment: a beast with concealedInHabitat is invisible to a viewer civ
 * while it stands on its habitat terrain and none of that civ's units are adjacent.
 * Mirrors isForestConcealedUnit — keep the two consistent if either changes.
 */
export function isBeastConcealedFrom(
  beast: Unit,
  map: GameMap,
  viewerUnits: Array<Pick<Unit, 'position'>>,
): boolean {
  if (beast.owner !== BEAST_OWNER) return false;
  const habitat = getBeastHabitat(beast.type);
  if (!habitat?.concealedInHabitat) return false;
  const tile = map.tiles[hexKey(beast.position)];
  if (!tile || !habitat.habitatTerrains.includes(tile.terrain)) return false;
  return !viewerUnits.some(v => mapDistance(map, v.position, beast.position) === 1);
}

/**
 * Canonical concealment predicate. Every consumer (fog, renderer, targeting,
 * selection, AI perception, AI targeting, last-seen) must call this instead of
 * checking beast/forest/submarine concealment independently -- see
 * docs/superpowers/specs/2026-08-18-issue-542-submarine-stealth-asw-design.md
 * "Critical invariant: every consumer should agree."
 *
 * isSubmarineConcealedFrom derives its OWN, differently-filtered detector set
 * internally (naval/air units + eligible cities) -- it does not reuse the generic
 * `viewerUnits` array below, which is what isBeastConcealedFrom expects (any owned
 * unit, no domain filter).
 */
export function isUnitConcealedFrom(
  state: GameState,
  unit: Unit,
  viewerCivId: string,
): boolean {
  if (unit.owner === viewerCivId) return false;
  if (SUBMARINE_TYPES.has(unit.type) && isSubmarineConcealedFrom(state, unit, viewerCivId)) {
    return true;
  }
  if (unit.owner === BEAST_OWNER) {
    // Scanned directly from state.units (matching how most pre-migration call sites
    // built this list) rather than read from civilizations[id].units -- keeps this
    // resilient to a civ roster that's momentarily out of sync, and requires no
    // civilizations entry to exist at all for the beast-concealment sub-check.
    const viewerUnits: Unit[] = [];
    for (const id in state.units) {
      const candidate = state.units[id];
      if (candidate && candidate.owner === viewerCivId && !candidate.transportId) viewerUnits.push(candidate);
    }
    if (isBeastConcealedFrom(unit, state.map, viewerUnits)) return true;
  }
  return isForestConcealedUnit(state, viewerCivId, unit);
}

/**
 * #2252: true when `state` holds at least one non-transported foreign unit whose concealment
 * relative to `viewerCivId` could change as `viewerCivId`'s own units move (a submarine, beast,
 * or forest-guardians unit). When false, friendly unit movement never alters which foreign units
 * are concealed from `viewerCivId`.
 */
export function hasPotentiallyConcealableForeignUnit(
  state: GameState,
  viewerCivId: string,
): boolean {
  const forestOwners = new Map<string, boolean>();
  for (const id in state.units) {
    const candidate = state.units[id];
    if (!candidate || candidate.owner === viewerCivId || candidate.transportId) continue;
    if (candidate.owner === BEAST_OWNER || SUBMARINE_TYPES.has(candidate.type)) return true;
    let isForestOwner = forestOwners.get(candidate.owner);
    if (isForestOwner === undefined) {
      const bonus = resolveCivDefinition(state, state.civilizations[candidate.owner]?.civType ?? '')?.bonusEffect;
      isForestOwner = bonus?.type === 'forest_guardians' && Boolean(bonus.concealmentInForest);
      forestOwners.set(candidate.owner, isForestOwner);
    }
    if (isForestOwner) return true;
  }
  return false;
}

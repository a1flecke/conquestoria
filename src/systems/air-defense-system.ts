import type { City, 
  AirDefenseCoverageProvider,
  AirDefenseCoverageResult,
  GameState,
  HexCoord,
  Unit,
} from '@/core/types';
import type { CombatModifierFact } from '@/core/types/combat';
import { getVisibility } from '@/domain/visibility';
import { mapDistance } from '@/kernel/hex-utils';
import { BUILDINGS } from '@/domain/production';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { isHostileOwnerTo } from '@/domain/civs';

/** A partial city record counts as having no buildings. */
function buildingsOf(city: City): City['buildings'] {
  const record: Partial<City> = city;
  return record.buildings ?? [];
}
import { getTacticalSamRadius } from './legendary-wonder-tactical-effects';

export interface ResolvedAirDefenseProvider extends AirDefenseCoverageProvider {}
interface UnfilteredCoverage { flatDefenseModifier: number; facts: CombatModifierFact[]; providers: ResolvedAirDefenseProvider[]; }

function isEliminatedCiv(state: Partial<Pick<GameState, 'civilizations'>>, civId: string): boolean {
  return state.civilizations?.[civId]?.isEliminated === true;
}

function known(state: GameState, provider: ResolvedAirDefenseProvider, viewerId: string): boolean {
  return provider.ownerId === viewerId || getVisibility(state.civilizations[viewerId]?.visibility ?? { tiles: {} }, provider.position) === 'visible';
}
function providersForOwner(state: GameState, ownerId: string): ResolvedAirDefenseProvider[] {
  if (isEliminatedCiv(state, ownerId)) return [];
  const cityProviders = Object.values(state.cities).flatMap(city => {
    if (city.owner !== ownerId) return [];
    // Render/presentation fixtures may deliberately use partial city records. A missing
    // completed-building list cannot supply a provider, and must not break rendering.
    const buildingIds = buildingsOf(city);
    return buildingIds.flatMap(buildingId => {
    const building = BUILDINGS[buildingId]; const capability = building?.airDefenseProvider;
    const requirementsMet = capability?.requiresCompletedBuildingIds?.every(id => buildingIds.includes(id)) ?? true;
    return capability && requirementsMet ? [{
      id: `city:${city.id}:${building.id}`,
      label: building.name,
      position: { ...city.position },
      ownerId,
      ...capability,
      radius: buildingId === 'sam_site' ? getTacticalSamRadius(state, ownerId, capability.radius) : capability.radius,
    }] : [];
    });
  });
  const unitProviders = Object.values(state.units).flatMap(unit => {
    const capability = UNIT_DEFINITIONS[unit.type].airDefenseProvider;
    const deadOrInvalid = unit.health <= 0 || Number.isNaN(unit.health) || unit.health === Number.POSITIVE_INFINITY;
    return unit.owner === ownerId && !deadOrInvalid && !unit.transportId && !unit.airBase && capability ? [{ id: `unit:${unit.id}:${unit.type}`, label: UNIT_DEFINITIONS[unit.type].name, position: { ...unit.position }, ownerId, ...capability }] : [];
  });
  return [...cityProviders, ...unitProviders];
}
/**
 * Whether a civ currently has at least one built AA-providing building or unit anywhere
 * on the map. Deliberately stricter than a tech-unlock check: researching `air-superiority`
 * alone does not count until the civ actually places a battery or Mobile AA, so the overlay
 * toggle stays hidden through the (potentially long) gap between unlocking and building one.
 */
export function civHasAirDefenseCoverage(state: GameState, civId: string): boolean {
  return providersForOwner(state, civId).length > 0;
}

/** True only at a point protected by a completed-wonder-expanded SAM source. */
export function isWithinTacticalSamCoverage(state: GameState, ownerId: string, position: HexCoord): boolean {
  return providersForOwner(state, ownerId).some(provider => {
    if (!provider.id.startsWith('city:') || !provider.id.endsWith(':sam_site')) return false;
    const baseRadius = BUILDINGS.sam_site?.airDefenseProvider?.radius;
    return baseRadius !== undefined && provider.radius > baseRadius && mapDistance(state.map, provider.position, position) <= provider.radius;
  });
}
function providersFor(state: GameState, defender: Unit): ResolvedAirDefenseProvider[] {
  const defenderDomain = UNIT_DEFINITIONS[defender.type].domain ?? 'land';
  return providersForOwner(state, defender.owner).filter(provider =>
    mapDistance(state.map, provider.position, defender.position) <= provider.radius
      && (provider.protectedDomains === undefined || provider.protectedDomains.includes(defenderDomain)));
}
export function getKnownAirDefenseProviders(state: GameState, viewerId: string): ResolvedAirDefenseProvider[] {
  if (isEliminatedCiv(state, viewerId)) return [];
  return Object.keys(state.civilizations).flatMap(ownerId => providersForOwner(state, ownerId))
    .filter(provider => known(state, provider, viewerId))
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(provider => ({ ...provider, position: { ...provider.position } }));
}
export function selectStrongestAirDefenseProviders(providers: ResolvedAirDefenseProvider[]): UnfilteredCoverage {
  const winners = new Map<string, ResolvedAirDefenseProvider>();
  for (const provider of providers) { const current = winners.get(provider.stackingGroup); if (!current || provider.defenseModifier > current.defenseModifier || (provider.defenseModifier === current.defenseModifier && provider.id.localeCompare(current.id) < 0)) winners.set(provider.stackingGroup, provider); }
  const ids = new Set([...winners.values()].map(provider => provider.id)); const ordered = [...providers].sort((a, b) => a.id.localeCompare(b.id));
  return { flatDefenseModifier: ordered.filter(provider => ids.has(provider.id)).reduce((total, provider) => total + provider.defenseModifier, 0), facts: ordered.map(provider => ({ key: `air-defense:${provider.id}`, label: provider.label, sourceVisibility: 'owner', operation: 'flat', value: provider.defenseModifier, outcome: ids.has(provider.id) ? 'applied' : 'superseded' })), providers: ordered };
}
export function resolveAirDefenseCoverage(state: GameState, defender: Unit, viewerId: string): AirDefenseCoverageResult {
  // Worked out afresh: the few providers there are take less to find than to tell that the board has not changed.
  const result = selectStrongestAirDefenseProviders(providersFor(state, defender));
  const visible = new Set(result.providers.filter(provider => known(state, provider, viewerId)).map(provider => provider.id));
  return { flatDefenseModifier: result.flatDefenseModifier, facts: result.facts.filter(fact => visible.has(fact.key.slice('air-defense:'.length))), providers: result.providers.filter(provider => visible.has(provider.id)).map(provider => ({ ...provider, position: { ...provider.position } })) };
}

/**
 * #543 paradrop flak: the query direction flips relative to resolveAirDefenseCoverage
 * above -- instead of "coverage protecting a defender's own civ", this is "coverage
 * from any civ HOSTILE to the dropping unit that reaches a given point." Reuses
 * providersForOwner/selectStrongestAirDefenseProviders unchanged; only the set of
 * owner ids scanned, and the position compared against, differ.
 */
export function getHostileAirDefenseThreat(state: GameState, unit: Unit, position: HexCoord): UnfilteredCoverage {
  const hostileProviders = Object.keys(state.civilizations)
    .filter(civId => isHostileOwnerTo(state, unit.owner, civId))
    .flatMap(civId => providersForOwner(state, civId))
    .filter(provider => mapDistance(state.map, provider.position, position) <= provider.radius
      && (provider.protectedDomains === undefined || provider.protectedDomains.includes('land')));
  return selectStrongestAirDefenseProviders(hostileProviders);
}

/** Viewer-scoped preview of getHostileAirDefenseThreat -- withholds undiscovered providers. */
export function getKnownHostileAirDefenseThreat(
  state: GameState,
  unit: Unit,
  position: HexCoord,
  viewerId: string,
): AirDefenseCoverageResult {
  const visibleProviders = getHostileAirDefenseThreat(state, unit, position)
    .providers
    .filter(provider => known(state, provider, viewerId))
    .map(provider => ({ ...provider, position: { ...provider.position } }));
  return selectStrongestAirDefenseProviders(visibleProviders);
}

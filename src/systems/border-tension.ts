import type { HexCoord } from '@/kernel/hex';
import { mapDistance } from '@/kernel/hex-utils';
import { classifyTerritorialRelation } from './territorial-access';
import { UNIT_DEFINITIONS } from './unit-definitions';

// The slice of state this reads, typed structurally so a full `GameState` satisfies it without importing the core
// type barrel (#1361).
interface TensionCity { readonly owner: string; readonly position: HexCoord }
interface TensionUnit {
  readonly owner: string;
  readonly type: keyof typeof UNIT_DEFINITIONS;
  readonly position: HexCoord;
  readonly health?: number;
  readonly transportId?: string;
}
type TensionCivilizations = Parameters<typeof classifyTerritorialRelation>[0]['civilizations'];
interface BorderTensionState {
  readonly civilizations: TensionCivilizations;
  readonly cities: Readonly<Record<string, TensionCity | undefined>>;
  readonly units: Readonly<Record<string, TensionUnit | undefined>>;
  readonly map: Parameters<typeof mapDistance>[0];
}

/** A rival's troops within this many hexes of one of a civ's cities sour that civ's opinion of the rival. */
export const BORDER_TENSION_RADIUS = 3;

/** What a viewer may count, so a player-facing reason never reveals a hidden unit or an undiscovered city. */
export interface BorderTensionKnowledge {
  cityKnown?: (city: TensionCity) => boolean;
  unitKnown?: (unit: TensionUnit) => boolean;
}

/**
 * Does `intruderCivId` have troops close to `hostCivId`'s cities? The host is the civ whose opinion drops.
 *
 * Only armed units count (a passing settler, worker or caravan is not a threat), distance follows the map
 * seam, and a partner the host has let in (alliance, Open Borders, vassalage) is never resented for being
 * there. War is left to the caller: relationship drift already skips civs at war.
 */
export function hasBorderTension(
  state: BorderTensionState,
  hostCivId: string,
  intruderCivId: string,
  knowledge: BorderTensionKnowledge = {},
): boolean {
  return getBorderTensionCities(state, hostCivId, intruderCivId, knowledge).length > 0;
}

/**
 * The host cities that `intruderCivId`'s armed units are currently close to: the single derivation behind both the
 * yes/no tension answer and the map's disputed-radius overlay (#1766), so "near" on the map can never disagree with
 * the relationship drift or the demand's eligibility. Every rule in `hasBorderTension` applies unchanged.
 */
export function getBorderTensionCities<C extends TensionCity>(
  state: BorderTensionState & { readonly cities: Readonly<Record<string, C | undefined>> },
  hostCivId: string,
  intruderCivId: string,
  knowledge: BorderTensionKnowledge = {},
): C[] {
  if (hostCivId === intruderCivId) return [];
  const host = state.civilizations[hostCivId];
  const intruder = state.civilizations[intruderCivId];
  if (!host || !intruder) return [];
  const relation = classifyTerritorialRelation(state, intruderCivId, hostCivId);
  if (relation === 'alliance' || relation === 'open-borders' || relation === 'vassalage') return [];

  const cities = (host.cities)
    .map(id => state.cities[id])
    .filter((city): city is C => !!city && city.owner === hostCivId && (knowledge.cityKnown?.(city) ?? true));
  if (cities.length === 0) return [];

  const intruders = (intruder.units)
    .map(id => state.units[id])
    .filter((unit): unit is TensionUnit => {
      if (!unit || unit.owner !== intruderCivId || unit.transportId || (UNIT_DEFINITIONS[unit.type].strength) <= 0) return false;
      if (unit.health !== undefined && (!Number.isFinite(unit.health) || unit.health <= 0)) return false;
      return !knowledge.unitKnown || knowledge.unitKnown(unit);
    });
  return cities.filter(city => intruders.some(unit => mapDistance(state.map, unit.position, city.position) <= BORDER_TENSION_RADIUS));
}

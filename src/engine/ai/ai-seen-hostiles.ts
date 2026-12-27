import type { HexCoord } from '@/kernel/hex';
import type { PerceivedBy } from '@/systems/actor-perception';
import { mapDistance } from '@/kernel/hex-utils';
import { isUnitConcealedFrom } from '@/systems/concealment';
import { getVisibility } from '@/systems/fog-of-war';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import { isAIHostileOwner } from './ai-hostility';
import type { GameState, Unit } from './ai-perception';
import { requireMajorCiv } from '@/systems/civilization-liveness';

/**
 * Visibility records known to hold a tile. The question is asked for every candidate tile, and listing every explored
 * tile to answer it cost a tenth of a late round (#2303). Only "yes" is remembered: a record gains tiles and never
 * loses one.
 */
const exploredRecords = new WeakSet<object>();

/** The hostile units a major civilization sees now. `Object.values(state.units)` is not one (#2299). */
export type SeenHostileUnits = PerceivedBy<'major', readonly Unit[]>;

export function hasExploredVisibility(state: GameState, actorId: string): boolean {
  const tiles = state.civilizations[actorId]?.visibility.tiles;
  if (tiles === undefined) return false;
  if (exploredRecords.has(tiles)) return true;
  if (Object.keys(tiles).length === 0) return false;
  exploredRecords.add(tiles);
  return true;
}

/** The hostiles on tiles `actorId` sees and not concealed from it. A civ with no visibility record at all sees every tile. */
export function seenHostileUnits(state: GameState, actorId: string): SeenHostileUnits {
  const visibility = requireMajorCiv(state.civilizations, actorId, 'seenHostileUnits').visibility;
  const hasFog = hasExploredVisibility(state, actorId);
  const seen: readonly Unit[] = Object.values(state.units).filter(unit =>
    isAIHostileOwner(state, actorId, unit.owner)
    && (!hasFog || getVisibility(visibility, unit.position) === 'visible')
    && !isUnitConcealedFrom(state, unit, actorId));
  return seen as SeenHostileUnits;
}

type MapGeometry = Parameters<typeof mapDistance>[0];

export function hasArmorWithin(map: MapGeometry, hostiles: SeenHostileUnits, position: HexCoord, range: number): boolean {
  return hostiles.some(unit => UNIT_CLASS_BY_TYPE[unit.type].includes('armor')
    && mapDistance(map, unit.position, position) <= range);
}

/** Whether a hostile strike aircraft can reach `position` from where it stands. */
export function isUnderStrikeAircraft(map: MapGeometry, hostiles: SeenHostileUnits, position: HexCoord): boolean {
  return hostiles.some(unit => {
    const { domain, airOperation } = UNIT_DEFINITIONS[unit.type];
    return domain === 'air' && airOperation?.missions.includes('strike') === true
      && mapDistance(map, unit.position, position) <= airOperation.operationalRange;
  });
}

/**
 * #2133: what a city site, or a city, can be struck by this turn.
 *
 * lh-late-era-medium, round 10: ai-3, at war with ai-1, founded a city on its settler's site with an ai-1 tank in
 * sight four tiles away (three moves plus a one-tile shot) and no defender near. The tank struck it that round and
 * razed it two rounds later; ai-3 stayed at one city for 45 rounds. A settler at war does not found where an enemy
 * it can see would strike the city before a defender stands in it, and a city an enemy can strike gets the soldier
 * the home guard would otherwise keep roaming.
 *
 * Only civs the actor is at war with count. Barbarians roam everywhere from the first turn; their camps are already
 * kept off the site list (`knownCampKeys`), and counting every passing raider would stop expansion outright.
 * Fog-safe: only units the actor sees now or remembers, as they appear to it.
 */
import type { HexCoord } from '@/kernel/hex';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { isCityBombardmentCapable } from '@/systems/city-bombardment-system';
import { canUnitOccupyCity } from '@/systems/city-capture-system';
import { isPositionCoastal } from '@/systems/city-lifecycle';
import { collectPerceivedUnits } from '@/domain/visibility';
import { entryOf } from '@/kernel/record-entry';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getMajorCiv } from '@/domain/civs';
import { hasAICombatRole } from '@/systems/unit-strategic-roles';

// The world and unit-type contracts, read off the functions this file already calls rather than from the
// `@/core/types` compatibility barrel (shrink-only, #1361).
type GameState = Parameters<typeof collectPerceivedUnits>[0];
type UnitType = Parameters<typeof getUnitAttackProfile>[0];

/**
 * #1693: whether a seen hostile unit can threaten a city at all. A camp's own guard standing on its camp is
 * a garrison, not a raid (raiders that leave it count again), and a ship cannot reach a city with no water
 * beside it. Before this, a camp guard and a sea serpent kept both cities of a civ under "urgent defense"
 * for 90 rounds without ever moving.
 *
 * #1876: and a unit threatens a city only if it can capture or bombard it, the consequences a land defense
 * exists to stop. A pirate ship targets units only and never attacks a city, yet it raised an emergency land
 * defense at an undefended port, where a warrior then outbid the galley that could answer it. A pirate fleet is
 * still answered at sea (the `repel` crisis dispatch); a land force that can take the city keeps its alarm.
 */
export function canThreatenCity(
  owner: string,
  type: UnitType,
  position: HexCoord,
  cityIsCoastal: boolean,
  knownCampKeys: ReadonlySet<string>,
): boolean {
  if (!canUnitOccupyCity({ type }) && !isCityBombardmentCapable({ type, owner })) return false;
  if ((UNIT_DEFINITIONS[type].domain ?? 'land') === 'naval' && !cityIsCoastal) return false;
  if (owner === 'barbarian' && knownCampKeys.has(hexKey(position))) return false;
  return true;
}

export interface WarStriker {
  owner: string;
  type: UnitType;
  position: HexCoord;
  /** Its full moves plus its shot: the farthest tile it can strike this turn on open ground. */
  reach: number;
}

/**
 * Units of civs `civId` is at war with that could take or bombard a city: those it sees now, and those it has lost sight
 * of within the intel window, where it last saw them. #2309: with only the first, a settler turned away from an archer
 * beside its site, forgot it one tile back, and came again four times.
 */
export function knownWarStrikers(state: Readonly<GameState>, civId: string): WarStriker[] {
  const civ = getMajorCiv(state.civilizations, civId);
  if (!civ || civ.diplomacy.atWarWith.length === 0) return [];
  const enemies = new Set(civ.diplomacy.atWarWith);
  return collectPerceivedUnits(state, civId, owner => enemies.has(owner)).flatMap(({ id, owner, type, position, confidence }) => {
    if (!type || !position || (confidence === 'visible' && entryOf(state.units, id)?.transportId)) return [];
    const definition = UNIT_DEFINITIONS[type];
    if (definition.strength <= 0) return [];
    if (!canUnitOccupyCity({ type }) && !isCityBombardmentCapable({ type, owner })) return [];
    return [{ owner, type, position, reach: definition.movementPoints + getUnitAttackProfile(type).range }];
  });
}

/** Whether one of `strikers` can strike a city standing on `position` this turn. */
export function isStruckBy(
  state: Readonly<GameState>,
  strikers: readonly WarStriker[],
  position: HexCoord,
): boolean {
  if (strikers.length === 0) return false;
  const coastal = isPositionCoastal(position, state.map);
  return strikers.some(striker =>
    mapDistance(state.map, striker.position, position) <= striker.reach
    && canThreatenCity(striker.owner, striker.type, striker.position, coastal, new Set()));
}

/**
 * Whether a city founded on `site` now could be struck this turn with no soldier of `civId` standing in it. Pass
 * `strikers` when testing many sites in one turn.
 */
export function isFoundingSiteExposed(
  state: Readonly<GameState>,
  civId: string,
  site: HexCoord,
  strikers: readonly WarStriker[] = knownWarStrikers(state, civId),
): boolean {
  if (!isStruckBy(state, strikers, site)) return false;
  const key = hexKey(site);
  return !Object.values(state.units).some(unit => {
    if (
      unit.owner !== civId
      || unit.transportId
      || unit.airBase
      || !Number.isFinite(unit.health)
      || unit.health <= 0
      || hexKey(unit.position) !== key
    ) return false;
    const definition = UNIT_DEFINITIONS[unit.type];
    return definition.strength > 0 && (definition.domain ?? 'land') === 'land' && hasAICombatRole(unit.type);
  });
}

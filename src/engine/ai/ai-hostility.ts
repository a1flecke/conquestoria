import { classifyOwner } from '@/kernel/owner-kind';
import type { GameState, HexCoord, Unit } from '@/core/types';
import { canAttackUnitDomain, getUnitAttackProfile } from '@/systems/attack-targeting';
import { getVisibility, isUnitConcealedFrom } from '@/domain/visibility';
import { getCrisisFlavor, getHuntBeastUnitIds, getHuntPirateUnitIds } from '@/domain/cities';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { getMovementRangeDetails, getNavalPorts } from '@/domain/units';
import { isHostileOwnerTo } from '@/domain/civs';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { createOperationalRouting, getKnownOperationalRange, knownBlockedHexKeys } from './ai-operational-routing';

export function isAIHostileOwner(
  state: Readonly<GameState>,
  actorId: string,
  ownerId: string,
): boolean {
  if (ownerId === actorId) return false;
  const ownerKind = classifyOwner(ownerId);
  if (ownerKind === 'beast') {
    return state.settings.aiContestsBeasts === true;
  }
  if (ownerKind === 'pirate') {
    const faction = state.pirates?.factions[ownerId];
    if (
      faction?.contract?.employerId === actorId
      || (faction?.tributeByCiv[actorId]?.protectedUntilRound ?? 0)
        > state.turn
    ) {
      return false;
    }
    return true;
  }
  return isHostileOwnerTo(state, actorId, ownerId);
}

/**
 * The units that are the foe of a hunt crisis aimed at `actorId`: the beast of a beast hunt, the ship of a
 * pirate hunt. A hunt ends only when its foe dies, so the civ it targets must be able to fight it. Beasts are
 * otherwise off-limits to the AI unless `aiContestsBeasts` is on ("players keep the glory"); that applies to
 * every other beast, never to the one menacing the AI's own city. A camp hunt's foe is a camp, not a unit.
 */
export function getOwnHuntFoeUnitIds(state: Readonly<GameState>, actorId: string): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const crisis of Object.values(state.activeCrises ?? {})) {
    if (crisis.archetype !== 'hunt' || crisis.targetCivId !== actorId || !crisis.huntEntityId) continue;
    const spawnKind = getCrisisFlavor(crisis.flavorId)?.hunt?.spawnKind;
    if (spawnKind === 'beast') {
      for (const unitId of getHuntBeastUnitIds(state, crisis)) ids.add(unitId);
    } else if (spawnKind === 'pirate') {
      for (const shipId of getHuntPirateUnitIds(state, crisis)) ids.add(shipId);
    }
  }
  return ids;
}

/** `isAIHostileOwner`, plus the foe of the civ's own hunt crisis (see `getOwnHuntFoeUnitIds`) or a beast trespassing on `actorId`'s own land (#2333 F11). */
export function isAIHostileUnit(
  state: Readonly<GameState>,
  actorId: string,
  unit: { readonly id: string; readonly owner: string; readonly position?: HexCoord },
): boolean {
  if (isAIHostileOwner(state, actorId, unit.owner)) return true;
  if (getOwnHuntFoeUnitIds(state, actorId).has(unit.id)) return true;
  if (classifyOwner(unit.owner) === 'beast' && unit.position) {
    return state.map.tiles[hexKey(unit.position)]?.owner === actorId;
  }
  return false;
}

interface HullThreat {
  position: HexCoord;
  /** The farthest the threat can strike next turn: its full move, then its attack range. */
  reach: number;
}

/**
 * The hostiles `civId` sees now that could attack `hull`'s domain: in fog or concealed from it, a unit is unknown to
 * it. A beast counts although the AI may be barred from attacking one (`aiContestsBeasts`): it attacks hulls anyway.
 */
function visibleHullThreats(state: GameState, civId: string, hull: Readonly<Unit>): HullThreat[] {
  const visibility = state.civilizations[civId]?.visibility;
  return Object.values(state.units).flatMap(candidate => {
    if (candidate.id === hull.id || candidate.owner === civId || candidate.transportId || candidate.airBase || !Number.isFinite(candidate.health) || candidate.health <= 0) return [];
    if (classifyOwner(candidate.owner) !== 'beast' && !isAIHostileOwner(state, civId, candidate.owner)) return [];
    if (getVisibility(visibility, candidate.position) !== 'visible') return [];
    if (isUnitConcealedFrom(state, candidate, civId)) return [];
    const definition = UNIT_DEFINITIONS[candidate.type];
    const profile = getUnitAttackProfile(candidate.type);
    if (definition.strength <= 0 || !profile.targets.includes('unit') || !canAttackUnitDomain(candidate, hull)) return [];
    return [{ position: candidate.position, reach: definition.movementPoints + profile.range }];
  });
}

function inReach(state: GameState, threats: readonly HullThreat[], position: HexCoord): boolean {
  return threats.some(threat => mapDistance(state.map, threat.position, position) <= threat.reach);
}

/**
 * #1877: whether a hull standing at `position` can be attacked next turn by a hostile unit `civId` can see now:
 * one that can attack units of the hull's domain and whose full move plus attack range covers the distance.
 */
export function isHullExposed(
  state: GameState,
  civId: string,
  hull: Readonly<Unit>,
  position: HexCoord,
): boolean {
  return inReach(state, visibleHullThreats(state, civId, hull), position);
}

/**
 * #1877: where an exposed hull withdraws this turn, or null when it is not exposed or no reachable tile is safe
 * (it then holds: a move that stays in reach buys nothing). The candidates are the canonical movement range, so
 * every one is a legal destination; a safe tile is one no visible hostile can strike next turn. Ships cannot enter
 * a city, so a port is no refuge; among safe tiles the hull keeps nearest its own ports, staying in home waters
 * for the operation that will need it.
 */
export function chooseSaferAnchorage(state: GameState, civId: string, hull: Readonly<Unit>): HexCoord | null {
  const threats = visibleHullThreats(state, civId, hull);
  if (!inReach(state, threats, hull.position)) return null;
  const ports = getNavalPorts(state, civId).map(port => port.position);
  const nearestPort = (position: HexCoord) => ports.length === 0
    ? mapDistance(state.map, hull.position, position)
    // straight-line: ranks tiles the unit can already reach this turn by how close they leave it to a port
    : Math.min(...ports.map(port => mapDistance(state.map, port, position)));
  const routing = createOperationalRouting();
  const blocked = knownBlockedHexKeys(state, hull, routing).keys;
  const hasFog = Object.keys(state.civilizations[civId]?.visibility.tiles ?? {}).length > 0;
  const reachable = hasFog
    ? getKnownOperationalRange(state, hull, routing)
    : getMovementRangeDetails(state, hull.id).reachable;
  const safe = reachable
    .filter(position => !blocked.has(hexKey(position)))
    .filter(position => hexKey(position) !== hexKey(hull.position) && !inReach(state, threats, position))
    .map(position => ({ position, key: hexKey(position), rank: nearestPort(position) }))
    .sort((left, right) => left.rank - right.rank || left.key.localeCompare(right.key));
  return safe[0] ? { ...safe[0].position } : null;
}

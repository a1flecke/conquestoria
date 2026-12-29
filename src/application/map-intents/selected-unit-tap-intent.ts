import type { GameState, HexCoord } from '@/core/types';
import { getUnitAttackProfile } from '@/systems/attack-targeting';
import { mapDistance, hexKey } from '@/kernel/hex-utils';
import { buildUnitOccupancy, getStackRelationship } from '@/systems/unit-occupancy';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { getBlockingMapEntityKeys } from '@/systems/unit-movement-legality';
import { getMovementRange } from '@/systems/unit-movement-queries';
import { getDeniedTerritoryOwners } from '@/systems/territorial-access';
import { getEmbarkedAssaultTarget } from '@/systems/attack-targeting';
import { hasAllianceTreaty } from '@/domain/civs';

export type SelectedUnitTapIntent =
  | { kind: 'move' }
  | { kind: 'assault-city'; cityId: string; embarkedAssault?: boolean }
  | { kind: 'assault-minor-civ'; cityId: string; minorCivId: string }
  | { kind: 'confirm-war-minor-civ'; cityId: string; minorCivId: string }
  | { kind: 'confirm-war-city'; cityId: string; defenderId: string }
  | { kind: 'assault-camp'; campId: string };

function canEnterForeignCityPeacefully(state: GameState, owner: string, targetOwner: string): boolean {
  return hasAllianceTreaty(state, owner, targetOwner);
}

// #966: capture is an ADJACENT action for every unit -- beginMajorCityAssault rejects any
// attacker at distance !== 1 with 'not-adjacent'. This used to gate on `profile.range`
// instead, which was harmless only because no ranged unit could target a city at all.
// Now that Archer/Crossbowman/Ballista carry 'city' in attackProfile.targets, gating on
// range would offer an Archer an "assault" from two hexes that the executor then refuses
// -- precisely the preview/execution divergence #965 and #966 were caused by.
// Bombarding from range is a separate action (Phase 2), not an assault.
function canReachCityAssault(state: GameState, unitId: string, targetCoord: HexCoord): boolean {
  const unit = state.units[unitId];
  if (!unit) return false;
  const profile = getUnitAttackProfile(unit.type);
  if (!profile.targets.includes('city')) return false;
  const distance = mapDistance(state.map, unit.position, targetCoord);
  return distance === 1;
}

// #845: camps aren't part of attack-targeting.ts's target/profile system (they have no
// defender to fight when undefended -- see beginPlayerCampAssault), so this doesn't reuse
// canReachCityAssault's profile.targets gate. Any strength-capable land unit that is
// literally adjacent can assault a camp, mirroring how any land combat unit can already
// destroy one by killing its garrison.
function canReachCampAssault(state: GameState, unitId: string, targetCoord: HexCoord): boolean {
  const unit = state.units[unitId];
  if (!unit) return false;
  const definition = UNIT_DEFINITIONS[unit.type];
  if (definition.strength <= 0 || (definition.domain ?? 'land') !== 'land') return false;
  const distance = mapDistance(state.map, unit.position, targetCoord);
  return distance === 1;
}

export function resolveSelectedUnitTapIntent(
  state: GameState,
  unitId: string,
  targetCoord: HexCoord,
  movementRangeOverride?: readonly HexCoord[],
): SelectedUnitTapIntent {
  const unit = state.units[unitId];
  if (!unit) return { kind: 'move' };

  const movementRange = movementRangeOverride ?? (() => {
    const occupancy = buildUnitOccupancy(state.units);
    const civ = state.civilizations[unit.owner];
    const hostileOwners = new Set<string>(['barbarian', ...(civ?.diplomacy.atWarWith ?? [])]);
    for (const [otherCivId, otherCiv] of Object.entries(state.civilizations)) {
      if (otherCivId !== unit.owner && !otherCiv.isEliminated && otherCiv.diplomacy.atWarWith.includes(unit.owner)) {
        hostileOwners.add(otherCivId);
      }
    }
    for (const [mcId, mc] of Object.entries(state.minorCivs)) {
      if (!mc.isDestroyed && mc.diplomacy.atWarWith.includes(unit.owner)) {
        hostileOwners.add(mcId);
      }
    }
    return getMovementRange(
      unit,
      state.map,
      occupancy.unitIdsByHex,
      occupancy.ownersByUnitId,
      hostileOwners,
      { completedTechs: civ?.techState.completed ?? [], freightPassageVisibility: civ?.visibility },
      getBlockingMapEntityKeys(state, unit),
      getDeniedTerritoryOwners(state, unit),
      state.turn,
    );
  })();

  const targetKey = hexKey(targetCoord);
  const embarkedTarget = unit.transportId
    ? getEmbarkedAssaultTarget(state, unitId, targetCoord)
    : undefined;
  const isEmbarkedCityAssault = embarkedTarget?.ok && embarkedTarget.targetType === 'city';
  if (!isEmbarkedCityAssault && !movementRange.some(coord => hexKey(coord) === targetKey)) {
    return { kind: 'move' };
  }

  const occupancy = buildUnitOccupancy(state.units);
  const relationship = getStackRelationship(occupancy, unit, targetCoord);
  if (!isEmbarkedCityAssault && relationship.hasHostileBlocker) {
    return { kind: 'move' };
  }

  const campAtTarget = Object.values(state.barbarianCamps).find(camp => hexKey(camp.position) === targetKey);
  if (campAtTarget && unit.owner !== 'barbarian') {
    return canReachCampAssault(state, unitId, targetCoord)
      ? { kind: 'assault-camp', campId: campAtTarget.id }
      : { kind: 'move' };
  }

  const cityAtTarget = Object.values(state.cities).find(city =>
    hexKey(city.position) === targetKey
    && city.owner !== state.currentPlayer,
  );
  if (!cityAtTarget) {
    return { kind: 'move' };
  }

  if (!isEmbarkedCityAssault && !canReachCityAssault(state, unitId, targetCoord)) {
    return { kind: 'move' };
  }

  if (cityAtTarget.owner.startsWith('mc-')) {
    const atWarWithMinor = (state.civilizations[unit.owner]?.diplomacy.atWarWith.includes(cityAtTarget.owner) ?? false)
      || (state.minorCivs[cityAtTarget.owner]?.diplomacy.atWarWith.includes(unit.owner) ?? false);
    if (!atWarWithMinor) {
      return { kind: 'confirm-war-minor-civ', cityId: cityAtTarget.id, minorCivId: cityAtTarget.owner };
    }
    return { kind: 'assault-minor-civ', cityId: cityAtTarget.id, minorCivId: cityAtTarget.owner };
  }

  if (canEnterForeignCityPeacefully(state, unit.owner, cityAtTarget.owner)) {
    return { kind: 'move' };
  }

  const atWarWithMajor = (state.civilizations[unit.owner]?.diplomacy.atWarWith.includes(cityAtTarget.owner) ?? false)
    || (state.civilizations[cityAtTarget.owner]?.diplomacy.atWarWith.includes(unit.owner) ?? false);
  if (!atWarWithMajor) {
    return { kind: 'confirm-war-city', cityId: cityAtTarget.id, defenderId: cityAtTarget.owner };
  }

  return isEmbarkedCityAssault
    ? { kind: 'assault-city', cityId: cityAtTarget.id, embarkedAssault: true }
    : { kind: 'assault-city', cityId: cityAtTarget.id };
}

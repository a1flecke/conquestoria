import type { UnitType } from '@/core/types';
import type { AIStrategicRole } from '@/core/types/ai';
import { getUnitRoleDefinition } from '@/systems/combat-role-definitions';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { entryOf } from '@/systems/record-entry';
import { canHullEnterOcean } from '@/systems/unit-movement-cost';

export const NAVAL_RECONNAISSANCE_SOURCE_ID = 'naval-reconnaissance';
/** #1866: the one-scout demand that keeps a civ exploring its own landmass until it has met who lives there. */
export const LAND_RECONNAISSANCE_SOURCE_ID = 'land-reconnaissance';

const COMBAT_ROLES = new Set<AIStrategicRole>([
  'capture',
  'frontline',
  'anti-armor',
  'ranged',
  'siege',
  'mobile',
  'air-combat',
  'air-defense',
  'naval-combat',
  'escort',
]);

const COMPATIBLE_REQUIRED_ROLES: Partial<Record<AIStrategicRole, readonly AIStrategicRole[]>> = {
  frontline: ['capture', 'anti-armor'],
  capture: ['frontline'],
  recon: ['mobile'],
  mobile: ['recon'],
  escort: ['naval-combat'],
  'naval-combat': ['escort'],
};

export function getAIStrategicRoles(type: UnitType): readonly AIStrategicRole[] {
  const catalogDefinition = getUnitRoleDefinition(type);
  if (catalogDefinition) return catalogDefinition.aiRoles;

  // Non-trainable actors, such as pirate-only hulls, retain generic AI handling.
  const definition = UNIT_DEFINITIONS[type];
  if (definition.domain === 'air') {
    return definition.attackProfile ? ['air-combat', 'ranged'] : ['recon'];
  }
  if (definition.cargoCapacity !== undefined) {
    return definition.strength > 0 ? ['transport', 'escort'] : ['transport'];
  }
  if (definition.domain === 'naval') return ['naval-combat', 'escort'];
  if (definition.strength <= 0) return [];
  if (
    definition.attackProfile?.kind === 'siege'
    || definition.attackProfile?.kind === 'bombard'
  ) {
    return ['siege', 'ranged'];
  }
  if (definition.attackProfile?.kind === 'ranged') {
    return definition.movementPoints >= 3
      ? ['ranged', 'mobile', 'capture']
      : ['ranged', 'capture'];
  }
  if (definition.movementPoints >= 3) return ['mobile', 'capture'];
  return ['frontline', 'capture'];
}

export function canUnitFulfillAIStrategicRole(
  type: UnitType,
  required: AIStrategicRole,
): boolean {
  const roles = getAIStrategicRoles(type);
  return roles.includes(required)
    || (COMPATIBLE_REQUIRED_ROLES[required] ?? []).some(role => roles.includes(role));
}

/** Shared capability cardinality: a unit can meet different role requirements. */
export function countAIStrategicRoleCapabilities(
  units: readonly Pick<{ type: UnitType }, 'type'>[],
  requiredRoles: Partial<Record<AIStrategicRole, number>>,
): Partial<Record<AIStrategicRole, number>> {
  return Object.fromEntries(Object.keys(requiredRoles).map(role => [role,
    units.filter(unit => canUnitFulfillAIStrategicRole(unit.type, role as AIStrategicRole)).length,
  ])) as Partial<Record<AIStrategicRole, number>>;
}

export function hasAICombatRole(type: UnitType): boolean {
  return getAIStrategicRoles(type).some(role => COMBAT_ROLES.has(role));
}

export function isNavalReconnaissanceHull(type: UnitType): boolean {
  return canHullEnterOcean(type)
    && !UNIT_DEFINITIONS[type].carrierDeckCapacity
    && getAIStrategicRoles(type).includes('naval-combat');
}

/**
 * #1866: a unit whose only job is finding the rest of the world on foot: a land unit that can defend itself, does
 * nothing but reconnaissance, and is fast enough to cover a continent (the Scout; not the slow, costly balloon, the
 * combat Armored Car or the outpost-founding expedition). It explores with no leash and is never a city guard.
 */
export function isLandPathfinderHull(type: UnitType): boolean {
  // A city queue item may be a building id, so the lookup can miss.
  const definition = entryOf(UNIT_DEFINITIONS, type);
  if (!definition || (definition.domain ?? 'land') !== 'land' || definition.strength <= 0 || definition.movementPoints < 2) return false;
  const roles = getAIStrategicRoles(type);
  return roles.length > 0 && roles.every(role => role === 'recon');
}

export function hasAITradeRole(type: UnitType): boolean {
  return getAIStrategicRoles(type).includes('trade');
}

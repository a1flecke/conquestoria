import type { UnitType } from '@/core/types/unit-type';
import type { PirateMaritimeStage } from '@/core/pirate-state';

export const PIRATE_HULL_TYPES = [
  'pirate_galley',
  'pirate_corsair',
  'pirate_brig',
  'pirate_frigate',
  'pirate_corvette',
  'pirate_galleon',
  'pirate_ironclad',
  'pirate_armored_raider',
  'pirate_fast_attack_craft',
  'pirate_mothership',
  'pirate_missile_boat',
  'pirate_drone_carrier',
] as const satisfies readonly UnitType[];

export type PirateHullType = (typeof PIRATE_HULL_TYPES)[number];
export type PirateSfxFamily =
  | 'oared-raider'
  | 'sail-raider'
  | 'cannon-raider'
  | 'iron-raider'
  | 'fast-attack-raider'
  | 'command-flotilla';

export interface PirateHullDefinition {
  type: PirateHullType;
  name: string;
  introducedAtStage: PirateMaritimeStage;
  strength: number;
  movementPoints: number;
  visionRange: number;
  waterAccess: 'coastal' | 'ocean';
  mapIcon: string;
  spriteId: PirateHullType;
  sfxFamily: PirateSfxFamily;
}

export const PIRATE_HULL_DEFINITIONS: Record<PirateHullType, PirateHullDefinition> = {
  pirate_galley: {
    type: 'pirate_galley', name: 'Pirate Galley', introducedAtStage: 1,
    strength: 11, movementPoints: 3, visionRange: 3, waterAccess: 'coastal',
    mapIcon: 'sail', spriteId: 'pirate_galley', sfxFamily: 'oared-raider',
  },
  pirate_corsair: {
    type: 'pirate_corsair', name: 'Corsair Xebec', introducedAtStage: 2,
    strength: 12, movementPoints: 4, visionRange: 3, waterAccess: 'coastal',
    mapIcon: 'lateen-sail', spriteId: 'pirate_corsair', sfxFamily: 'sail-raider',
  },
  pirate_brig: {
    type: 'pirate_brig', name: 'Corsair Brig', introducedAtStage: 3,
    strength: 24, movementPoints: 4, visionRange: 4, waterAccess: 'ocean',
    mapIcon: 'lateen-sail', spriteId: 'pirate_corsair', sfxFamily: 'sail-raider',
  },
  pirate_frigate: {
    type: 'pirate_frigate', name: 'Pirate Frigate', introducedAtStage: 3,
    strength: 26, movementPoints: 4, visionRange: 4, waterAccess: 'ocean',
    mapIcon: 'broadside', spriteId: 'pirate_frigate', sfxFamily: 'cannon-raider',
  },
  pirate_corvette: {
    type: 'pirate_corvette', name: 'Pirate Corvette', introducedAtStage: 4,
    strength: 37, movementPoints: 5, visionRange: 4, waterAccess: 'ocean',
    mapIcon: 'broadside', spriteId: 'pirate_frigate', sfxFamily: 'cannon-raider',
  },
  pirate_galleon: {
    type: 'pirate_galleon', name: 'Corsair Galleon', introducedAtStage: 4,
    strength: 40, movementPoints: 4, visionRange: 4, waterAccess: 'ocean',
    mapIcon: 'broadside', spriteId: 'pirate_frigate', sfxFamily: 'cannon-raider',
  },
  pirate_ironclad: {
    type: 'pirate_ironclad', name: 'Ironclad Raider', introducedAtStage: 5,
    strength: 45, movementPoints: 4, visionRange: 4, waterAccess: 'ocean',
    mapIcon: 'iron-hull', spriteId: 'pirate_ironclad', sfxFamily: 'iron-raider',
  },
  pirate_armored_raider: {
    type: 'pirate_armored_raider', name: 'Armored Raider', introducedAtStage: 6,
    strength: 52, movementPoints: 4, visionRange: 5, waterAccess: 'ocean',
    mapIcon: 'iron-hull', spriteId: 'pirate_ironclad', sfxFamily: 'iron-raider',
  },
  pirate_fast_attack_craft: {
    type: 'pirate_fast_attack_craft', name: 'Fast Attack Craft', introducedAtStage: 7,
    strength: 63, movementPoints: 5, visionRange: 5, waterAccess: 'ocean',
    mapIcon: 'fast-craft', spriteId: 'pirate_fast_attack_craft', sfxFamily: 'fast-attack-raider',
  },
  pirate_mothership: {
    type: 'pirate_mothership', name: 'Pirate Mothership', introducedAtStage: 7,
    strength: 68, movementPoints: 4, visionRange: 5, waterAccess: 'ocean',
    mapIcon: 'command-ship', spriteId: 'pirate_mothership', sfxFamily: 'command-flotilla',
  },
  pirate_missile_boat: {
    type: 'pirate_missile_boat', name: 'Syndicate Missile Boat', introducedAtStage: 8,
    strength: 72, movementPoints: 5, visionRange: 5, waterAccess: 'ocean',
    mapIcon: 'fast-craft', spriteId: 'pirate_fast_attack_craft', sfxFamily: 'fast-attack-raider',
  },
  pirate_drone_carrier: {
    type: 'pirate_drone_carrier', name: 'Drone Syndicate Carrier', introducedAtStage: 9,
    strength: 73, movementPoints: 5, visionRange: 6, waterAccess: 'ocean',
    mapIcon: 'command-ship', spriteId: 'pirate_mothership', sfxFamily: 'command-flotilla',
  },
};

/**
 * Which water a pirate hull may sail: every hull sails `coast`; only an ocean-going hull
 * (`waterAccess: 'ocean'`) sails open `ocean`. The same rule the movement step-cost model applies to
 * every naval hull (`canHullEnterOcean`), kept here as data so the pirate spawners need no movement
 * import. `pirate-definitions.test.ts` pins the parity.
 */
export function canPirateHullSail(type: PirateHullType, terrain: string): boolean {
  if (terrain === 'coast') return true;
  return terrain === 'ocean' && PIRATE_HULL_DEFINITIONS[type].waterAccess === 'ocean';
}

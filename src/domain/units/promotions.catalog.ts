import type { PromotionId } from '@/core/types/combat';

export const PROMOTION_STRENGTH_BONUS = 0.1;

export const PROMOTION_STRENGTH_BONUS_CAP = 0.2;

export const PROMOTION_CITY_DAMAGE_MULTIPLIER = 1.1;

export const PROMOTION_MEDIC_HEAL = 5;

export const PROMOTION_HUNTER_HEALTH = 60;

export const PROMOTION_DEFINITIONS: readonly { id: PromotionId; name: string; effect: string }[] = [
  { id: 'vanguard', name: 'Vanguard', effect: '+10% strength when attacking' },
  { id: 'guardian', name: 'Guardian', effect: '+10% strength when defending' },
  { id: 'pathfinder', name: 'Pathfinder', effect: '+10% strength when the fight is over hills, forest, jungle or swamp' },
  { id: 'siegebreaker', name: 'Siegebreaker', effect: '+10% strength against a unit in an enemy city, and +10% damage to cities' },
  { id: 'hunter', name: 'Hunter', effect: '+10% strength against units below 60 HP' },
  { id: 'medic', name: 'Field Medic', effect: 'Heals 5 more HP on turns it heals' },
];

export function getPromotionDefinition(id: PromotionId) {
  return PROMOTION_DEFINITIONS.find(definition => definition.id === id);
}

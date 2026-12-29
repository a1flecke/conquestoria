import type { PromotionId, UnitCombatRecord } from '@/core/types/combat';
import {
  getUnitRoleDefinition,
  getVeterancyTier,
  UNIT_CLASS_BY_TYPE,
  UNIT_DEFINITIONS,
  VETERANCY_TIERS,
} from '@/domain/roster';
import {
  getPromotionDefinition,
  PROMOTION_CITY_DAMAGE_MULTIPLIER,
  PROMOTION_DEFINITIONS,
  PROMOTION_HUNTER_HEALTH,
  PROMOTION_MEDIC_HEAL,
  PROMOTION_STRENGTH_BONUS,
  PROMOTION_STRENGTH_BONUS_CAP,
} from './promotions.catalog';

/**
 * Veteran promotions (#2346): one choice for each rank above Recruit a unit holds. Waiting choices are derived
 * (`rank index - promotions held`), never stored.
 */

type DefinedUnitType = keyof typeof UNIT_DEFINITIONS;

const ROUGH_TERRAIN: ReadonlySet<string> = new Set(['hills', 'forest', 'jungle', 'swamp']);

export interface PromotableUnit extends UnitCombatRecord {
  readonly id: string;
  readonly type: DefinedUnitType;
  readonly owner: string;
  readonly experience: number;
  readonly health?: number;
}

export interface PromotionState {
  readonly currentPlayer: string;
  readonly civilizations: Readonly<Record<string, unknown>>;
  readonly units: Readonly<Record<string, PromotableUnit>>;
}

export function getAvailablePromotions(unit: Pick<PromotableUnit, 'promotions'>) {
  return PROMOTION_DEFINITIONS.filter(definition => !unit.promotions?.includes(definition.id));
}

/** Choices waiting. Only fighting units of a major civilization ever have one. */
export function getPendingPromotionCount(state: Pick<PromotionState, 'civilizations'>, unit: PromotableUnit): number {
  const ownerCiv = state.civilizations[unit.owner];
  if (
    UNIT_DEFINITIONS[unit.type].strength <= 0
    || !ownerCiv
    || (typeof ownerCiv === 'object' && 'isEliminated' in ownerCiv && ownerCiv.isEliminated === true)
    || (unit.health !== undefined && (!Number.isFinite(unit.health) || unit.health <= 0))
  ) {
    return 0;
  }
  const rank = VETERANCY_TIERS.findIndex(tier => tier.id === getVeterancyTier(unit).id);
  return Math.max(0, rank - (unit.promotions?.length ?? 0));
}

export type PromotionDenial = 'unknown-unit' | 'not-owner' | 'unknown-promotion' | 'already-taken' | 'none-waiting';

export interface PromotionSituation {
  readonly promotions?: readonly PromotionId[];
  readonly foeHealth: number;
  readonly battleTerrain?: string;
  readonly foeInEnemyCity: boolean;
}

/** The strength multiplier from the promotions that apply to this fight; matching ones add and stop at the cap. */
export function getPromotionStrength(role: 'attacker' | 'defender', situation: PromotionSituation): { multiplier: number; label: string } | undefined {
  const applies: Record<PromotionId, boolean> = {
    vanguard: role === 'attacker',
    guardian: role === 'defender',
    pathfinder: ROUGH_TERRAIN.has(situation.battleTerrain ?? ''),
    siegebreaker: situation.foeInEnemyCity,
    hunter: Number.isFinite(situation.foeHealth) && situation.foeHealth < PROMOTION_HUNTER_HEALTH,
    medic: false,
  };
  const active = [...new Set(situation.promotions ?? [])].filter(id => applies[id]);
  if (active.length === 0) return undefined;
  const bonus = Math.min(PROMOTION_STRENGTH_BONUS_CAP, PROMOTION_STRENGTH_BONUS * active.length);
  const names = active.map(id => getPromotionDefinition(id)?.name ?? id).join(', ');
  return { multiplier: 1 + bonus, label: `${names} +${Math.round(bonus * 100)}%` };
}

export function getPromotionCityDamageMultiplier(unit: Pick<PromotableUnit, 'promotions'>): number {
  return unit.promotions?.includes('siegebreaker') ? PROMOTION_CITY_DAMAGE_MULTIPLIER : 1;
}

export function getPromotionHealBonus(unit: Pick<PromotableUnit, 'promotions'>): number {
  return unit.promotions?.includes('medic') ? PROMOTION_MEDIC_HEAL : 0;
}

const DEFENSIVE_ROLES: ReadonlySet<string> = new Set(['anti-mounted', 'anti-armor', 'ground-air-defense']);

/** The AI's fixed rule, with no randomness: by role, falling back to the first promotion still available. */
export function chooseAiPromotion(unit: PromotableUnit, inOwnCity: boolean): PromotionId | undefined {
  const classes = UNIT_CLASS_BY_TYPE[unit.type];
  const preferred: PromotionId[] = classes.includes('siege') ? ['siegebreaker']
    : inOwnCity || DEFENSIVE_ROLES.has(getUnitRoleDefinition(unit.type)?.primaryRole ?? '') ? ['guardian']
    : classes.includes('mounted') || classes.includes('armor') ? ['vanguard', 'hunter']
    : ['vanguard', 'pathfinder'];
  const available = getAvailablePromotions(unit).map(definition => definition.id);
  return preferred.find(id => available.includes(id)) ?? available[0];
}

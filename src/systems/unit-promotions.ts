/**
 * Veteran promotions (#2346): one choice for each rank above Recruit a unit holds. Waiting choices are derived
 * (`rank index - promotions held`), never stored.
 */
import type { Result } from '@/kernel/result';
import type { PromotionId, UnitCombatRecord } from '@/core/types/combat';
import { getUnitRoleDefinition } from '@/systems/combat-role-definitions';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import { getVeterancyTier, VETERANCY_TIERS } from '@/systems/veterancy-tiers';
import { withUnit } from '@/systems/unit-record';

type DefinedUnitType = keyof typeof UNIT_DEFINITIONS;

export const PROMOTION_STRENGTH_BONUS = 0.1;
export const PROMOTION_STRENGTH_BONUS_CAP = 0.2;
export const PROMOTION_CITY_DAMAGE_MULTIPLIER = 1.1;
export const PROMOTION_MEDIC_HEAL = 5;
export const PROMOTION_HUNTER_HEALTH = 60;
const ROUGH_TERRAIN: ReadonlySet<string> = new Set(['hills', 'forest', 'jungle', 'swamp']);

const PROMOTION_DEFINITIONS: readonly { id: PromotionId; name: string; effect: string }[] = [
  { id: 'vanguard', name: 'Vanguard', effect: '+10% strength when attacking' },
  { id: 'guardian', name: 'Guardian', effect: '+10% strength when defending' },
  { id: 'pathfinder', name: 'Pathfinder', effect: '+10% strength when the fight is over hills, forest, jungle or swamp' },
  { id: 'siegebreaker', name: 'Siegebreaker', effect: '+10% strength against a unit in an enemy city, and +10% damage to cities' },
  { id: 'hunter', name: 'Hunter', effect: '+10% strength against units below 60 HP' },
  { id: 'medic', name: 'Field Medic', effect: 'Heals 5 more HP on turns it heals' },
];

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

export function getPromotionDefinition(id: PromotionId) {
  return PROMOTION_DEFINITIONS.find(definition => definition.id === id);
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

export type PromotionResult<S> = Result<{ state: S }, PromotionDenial>;

export function applyUnitPromotion<S extends PromotionState>(
  state: S, unitId: string, promotionId: PromotionId, actorCivId: string = state.currentPlayer,
): PromotionResult<S> {
  const unit = state.units[unitId];
  if (!unit) return { ok: false, reason: 'unknown-unit' };
  if (unit.owner !== actorCivId) return { ok: false, reason: 'not-owner' };
  if (!getPromotionDefinition(promotionId)) return { ok: false, reason: 'unknown-promotion' };
  if (unit.promotions?.includes(promotionId)) return { ok: false, reason: 'already-taken' };
  if (getPendingPromotionCount(state, unit) === 0) return { ok: false, reason: 'none-waiting' };
  return {
    ok: true,
    state: withUnit(state, { ...unit, promotions: [...(unit.promotions ?? []), promotionId] }),
  };
}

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

export interface AiPromotionState extends PromotionState {
  readonly cities: Readonly<Record<string, { owner: string; position: { q: number; r: number } }>>;
  readonly units: Readonly<Record<string, PromotableUnit & { position: { q: number; r: number } }>>;
}

/** Every waiting choice of an AI civilization's units, made at the start of its turn. */
export function applyAiPromotions<S extends AiPromotionState>(state: S, civId: string): S {
  const ownCities = Object.values(state.cities).filter(city => city.owner === civId);
  let next = state;
  for (const [unitId, unit] of Object.entries(state.units)) {
    if (unit.owner !== civId) continue;
    const inOwnCity = ownCities.some(city => city.position.q === unit.position.q && city.position.r === unit.position.r);
    for (let waiting = getPendingPromotionCount(next, unit); waiting > 0; waiting--) {
      const current = next.units[unitId];
      const choice = current && chooseAiPromotion(current, inOwnCity);
      const applied = choice && applyUnitPromotion(next, unitId, choice, civId);
      if (!applied || !applied.ok) break;
      next = applied.state;
    }
  }
  return next;
}

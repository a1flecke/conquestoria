import type { PromotionId } from '@/core/types/combat';
import { withUnit } from '@/domain/civs';
import type { Result } from '@/kernel/result';
import { getPromotionDefinition } from './promotions.catalog';
import {
  chooseAiPromotion,
  getPendingPromotionCount,
  type PromotableUnit,
  type PromotionDenial,
  type PromotionState,
} from './promotions.queries';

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
    if ('health' in unit && typeof unit.health === 'number' && (!Number.isFinite(unit.health) || unit.health <= 0)) continue;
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

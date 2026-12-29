/**
 * The one-use production discounts a civilization holds from a defeated crisis: is each still usable? Pricing reads
 * them, and the crises that grant and spend them read the same answer.
 */
interface DiscountCharge {
  readonly expiresTurn: number;
  readonly consumed?: boolean;
}

/** The saved state the charges are read from; a `GameState` is one. */
export interface DiscountChargeState {
  readonly turn: number;
  readonly stampedes?: Readonly<Record<string, { readonly herdingInsight?: DiscountCharge }>>;
  readonly rogueElephantHosts?: Readonly<Record<string, { readonly recoveredHarnesses?: DiscountCharge }>>;
}

/** A charge is usable before its expiry turn and exactly once. */
function isUsable(charge: DiscountCharge | undefined, turn: number): boolean {
  return Boolean(charge && !charge.consumed && Number.isFinite(turn) && Number.isFinite(charge.expiresTurn) && turn < charge.expiresTurn);
}

export function hasActiveRecoveredHarnesses(state: DiscountChargeState, targetCivId: string): boolean {
  return isUsable(state.rogueElephantHosts?.[targetCivId]?.recoveredHarnesses, state.turn);
}

export function hasActiveHerdingInsight(state: DiscountChargeState, targetCivId: string): boolean {
  return isUsable(state.stampedes?.[targetCivId]?.herdingInsight, state.turn);
}

import type { GameState } from '@/core/types';
import { getPropagandistOffersForViewer, usePropagandistAction } from '@/systems/propagandist-system';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';

/** One deterministic civic action per ready Propagandist. Enemy pressure comes
 * first; without a legal target, the unit relieves its most pressured nearby city. */
export function usePropagandistActionsForAI(state: GameState, civId: string): GameState {
  const civ = state.civilizations[civId];
  if (!civ || civ.isHuman || !getCivilizationLiveness(state, civId).living) return state;
  let next = state;
  const unitIds = civ.units.filter(id => state.units[id]?.type === 'propagandist').sort((a, b) => a.localeCompare(b));
  for (const unitId of unitIds) {
    const offers = getPropagandistOffersForViewer(next, civId, unitId);
    const choice = offers.find(offer => offer.action === 'undermine')
      ?? offers.sort((left, right) =>
        (next.cities[right.cityId]?.spyUnrestBonus ?? 0) - (next.cities[left.cityId]?.spyUnrestBonus ?? 0))[0];
    if (!choice) continue;
    const result = usePropagandistAction(next, unitId, choice.action, choice.cityId);
    if (result.ok) next = result.state;
  }
  return next;
}

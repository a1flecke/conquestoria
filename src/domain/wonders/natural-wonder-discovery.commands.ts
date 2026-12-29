import type { WorkingState } from '@/core/working-state';
import { getOwnedCities, replaceCity, updateMajorCiv } from '@/domain/civs';
import { applyResearchBonus } from '@/domain/research';
import { getWonderDefinition } from '@/domain/world';
import { mapDistance } from '@/kernel/hex-utils';
import { recordLegendaryWonderDiscoverySite } from './wonder-history.commands';

export function processWonderDiscovery(
  state: WorkingState,
  civId: string,
  wonderId: string,
): boolean {
  const wonder = getWonderDefinition(wonderId);
  const civ = state.civilizations[civId];
  if (!wonder || !civ || civ.isEliminated) return false;

  // Track all discoverers
  const discoverers = state.wonderDiscoverers[wonderId] ?? [];
  if (discoverers.includes(civId)) return false;
  state.wonderDiscoverers[wonderId] = [...discoverers, civId];

  const wonderPosition = Object.values(state.map.tiles).find(tile => tile.wonder === wonderId)?.coord ?? { q: 0, r: 0 };
  recordLegendaryWonderDiscoverySite(state, civId, wonderId, 'natural-wonder', wonderPosition);

  const isFirst = !(wonderId in state.discoveredWonders);

  if (isFirst) {
    state.discoveredWonders[wonderId] = civId;

    // Grant discovery bonus
    const rewardMultiplier = civ.civType === 'spain' ? 1.25 : 1;
    const scaledAmount = Math.round(wonder.discoveryBonus.amount * rewardMultiplier);
    switch (wonder.discoveryBonus.type) {
      case 'gold':
        updateMajorCiv(state, civId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + scaledAmount }));
        break;
      case 'science':
        if (civ.techState.currentResearch) {
          const bonusResult = applyResearchBonus(civ.techState, scaledAmount);
          updateMajorCiv(state, civId, current => ({ ...current, techState: bonusResult.state }));
        } else {
          // Fallback: convert to gold if no active research
          updateMajorCiv(state, civId, current => ({ ...current, gold: (Number.isFinite(current.gold) ? current.gold : 0) + scaledAmount }));
        }
        break;
      case 'production': {
        // Find the wonder's position on the map
        // Find nearest city to the wonder
        let nearestCity = null;
        let nearestDist = Infinity;
        for (const city of getOwnedCities(state, civId)) {
          const dist = mapDistance(state.map, wonderPosition, city.position);
          if (dist < nearestDist || (dist === nearestDist && (!nearestCity || city.id.localeCompare(nearestCity.id) < 0))) {
            nearestDist = dist;
            nearestCity = city;
          }
        }

        if (nearestCity) {
          replaceCity(state, nearestCity.id, {
            productionProgress: (Number.isFinite(nearestCity.productionProgress) ? nearestCity.productionProgress : 0) + scaledAmount,
          });
        }
        break;
      }
    }
  }

  return isFirst;
}

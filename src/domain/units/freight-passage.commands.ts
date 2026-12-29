import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import type { HexCoord } from '@/kernel/hex';
import type { FreightVoyageCrossing } from '@/core/types/commerce';
import { hexKey } from '@/kernel/hex-utils';
import { requireIndex } from '@/kernel/record-entry';

/**
 * Follow executed movement only. Entering a channel and backing out is not a crossing.
 * Once this load completes a crossing, later movement cannot replace its historical attribution.
 */
export function recordFreightPassageTravel(state: GameState, unit: Unit, executedPath: readonly HexCoord[]): GameState {
  if (!unit.committedToRouteId || unit.routeDirection !== 'inbound' || !state.marketplace) return state;
  const route = state.marketplace.tradeRoutes.find(candidate => candidate.id === unit.committedToRouteId);
  const manifest = route?.manifest;
  const voyage = manifest?.freightVoyage;
  if (!route || !manifest || !voyage || voyage.crossing?.crossed
    || manifest.carrierUnitId !== unit.id || manifest.ownerCivId !== unit.owner) return state;

  let crossing: FreightVoyageCrossing | undefined = voyage.crossing;
  for (let step = 1; step < executedPath.length; step++) {
    const from = hexKey(requireIndex(executedPath, step - 1));
    const to = hexKey(requireIndex(executedPath, step));
    if (crossing) {
      const passage = state.map.tiles[from]?.freightPassage;
      if (from === crossing.passageHex && passage?.id === crossing.passageId && to === crossing.exitHex) {
        crossing = { ...crossing, crossed: true };
        break;
      }
      crossing = undefined;
    }

    const passage = state.map.tiles[to]?.freightPassage;
    if (!passage) continue;
    const [first, second] = passage.approaches;
    const firstKey = hexKey(first);
    const secondKey = hexKey(second);
    if (from !== firstKey && from !== secondKey) continue;
    crossing = {
      passageId: passage.id,
      passageOwnerCivId: passage.ownerId,
      passageHex: to,
      exitHex: from === firstKey ? secondKey : firstKey,
      crossed: false,
    };
  }
  if (crossing === voyage.crossing) return state;
  const recorded = { ...route, manifest: { ...manifest, freightVoyage: { ...voyage, crossing } } };
  return {
    ...state,
    marketplace: {
      ...state.marketplace,
      tradeRoutes: state.marketplace.tradeRoutes.map(candidate => candidate.id === route.id ? recorded : candidate),
    },
  };
}

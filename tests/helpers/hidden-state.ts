import { fixtureValue } from './fixture-value';
import type { GameState, TerrainType } from '@/core/types';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { owned, ownedAll } from './owned-state';

interface PerturbationStats {
  unexploredTilesMutated: number;
  fogTilesMutated: number;
  hiddenUnitsMutated: number;
  hiddenCitiesMutated: number;
  hiddenCivsMutated: number;
}

function alternateTerrain(terrain: TerrainType): TerrainType {
  switch (terrain) {
    case 'plains': return 'forest';
    case 'grassland': return 'hills';
    case 'forest': return 'plains';
    case 'hills': return 'grassland';
    case 'desert': return 'tundra';
    case 'tundra': return 'desert';
    default: return terrain;
  }
}

export function perturbHiddenStateForViewer(
  source: GameState,
  viewerId: string,
  options: { mutateForeignCivInternals?: boolean; varyHiddenArmor?: boolean } = {},
): { perturbed: GameState; stats: PerturbationStats } {
  const perturbed = structuredClone(source);
  const viewer = perturbed.civilizations[viewerId];
  const stats: PerturbationStats = {
    unexploredTilesMutated: 0,
    fogTilesMutated: 0,
    hiddenUnitsMutated: 0,
    hiddenCitiesMutated: 0,
    hiddenCivsMutated: 0,
  };
  if (!viewer) return { perturbed, stats };

  // 1. Mutate every tile outside viewer's live visibility (preserving lastSeen!)
  for (const tile of Object.values(owned(perturbed, 'map').tiles)) {
    const vis = getVisibility(viewer.visibility, tile.coord);
    if (vis === 'visible') continue;

    if (vis === 'unexplored') {
      const flipped = alternateTerrain(tile.terrain);
      if (flipped !== tile.terrain) {
        tile.terrain = flipped;
      }
      tile.hasRoad = !tile.hasRoad;
      if (tile.owner !== viewerId) {
        tile.improvement = tile.improvement === 'farm' ? 'mine' : 'farm';
      }
      stats.unexploredTilesMutated += 1;
    } else if (vis === 'fog') {
      // Live tile changes under fog must NOT leak past viewer.visibility.lastSeen
      tile.hasRoad = !tile.hasRoad;
      if (tile.owner !== viewerId) {
        tile.improvement = tile.improvement === 'fort' ? 'farm' : 'fort';
      }
      stats.fogTilesMutated += 1;
    }
  }

  // 2. Mutate every foreign unit sitting on a non-visible tile
  for (const unit of ownedAll(perturbed.units)) {
    if (unit.owner === viewerId) continue;
    if (getVisibility(viewer.visibility, unit.position) === 'visible'
      && !isUnitConcealedFrom(source, fixtureValue(source.units[unit.id]), viewerId)) continue;
    // Health-only mutations cannot expose a leak based solely on unit class (#543).
    if (options.varyHiddenArmor && unit.type === 'tank') unit.type = 'infantry';
    unit.health = Math.max(1, unit.health > 50 ? 37 : Math.min(100, unit.health + 15));
    unit.experience = (unit.experience ?? 0) + 42;
    unit.isFortified = !unit.isFortified;
    stats.hiddenUnitsMutated += 1;
  }

  // 3. Mutate every foreign city sitting on a non-visible tile
  for (const city of Object.values(perturbed.cities)) {
    if (city.owner === viewerId) continue;
    if (getVisibility(viewer.visibility, city.position) === 'visible') continue;
    const hidden = owned(perturbed.cities, city.id);
    hidden.productionProgress = (city.productionProgress ?? 0) + 77;
    hidden.unrestLevel = city.unrestLevel === 0 ? 1 : 0;
    stats.hiddenCitiesMutated += 1;
  }

  // 4. Optionally mutate hidden foreign civ internals (treasury, research progress/queue)
  if (options.mutateForeignCivInternals) {
    for (const [otherId, otherCiv] of Object.entries(perturbed.civilizations)) {
      if (otherId === viewerId || otherCiv.isEliminated) continue;
      const hidden = owned(perturbed.civilizations, otherId);
      hidden.gold += 4321;
      owned(hidden, 'techState').researchProgress += 25;
      stats.hiddenCivsMutated += 1;
    }
  }

  return { perturbed, stats };
}

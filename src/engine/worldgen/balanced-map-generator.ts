import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/systems/record-entry';
import type { GameMap, HexTile, HexCoord, ResourceType } from '@/core/types';
import { tagLandmassRegions } from '../../systems/landmass-tagger';
import { generateBaseTerrain, findStartPositions, placeResources } from './map-generator';
import { createRng } from '@/kernel/deterministic-rng';
import { RESOURCE_DEFINITIONS } from '../../systems/resource-definitions';
import { hexKey, mapNeighbors, mapDistance } from '@/kernel/hex-utils';
import { generateRivers, applyRiversToMap } from '../../systems/river-system';

// S2a: extended with all 10 luxury resources so the hotspot/equalization passes
// treat new luxuries the same as the original 6.
const LUXURY_RESOURCES: readonly ResourceType[] = [
  'silk', 'wine', 'spices', 'gems', 'ivory', 'incense', 'gold', 'silver', 'furs', 'sheep',
];

const LUXURY_SET = new Set<ResourceType>(LUXURY_RESOURCES);

const LUXURIES_BY_TERRAIN: Readonly<Record<string, readonly ResourceType[]>> = (() => {
  const byTerrain: Record<string, ResourceType[]> = {};
  for (const def of RESOURCE_DEFINITIONS) {
    if (!LUXURY_SET.has(def.id)) continue;
    const terrains = Array.isArray(def.terrain) ? def.terrain : [def.terrain];
    for (const terrain of terrains) {
      (byTerrain[terrain] ??= []).push(def.id);
    }
  }
  return byTerrain;
})();

function luxuryChoicesForTerrain(terrain: string): readonly ResourceType[] {
  return LUXURIES_BY_TERRAIN[terrain] ?? [];
}

function circularMeanColumn(positions: readonly HexCoord[], width: number): number {
  let sinSum = 0;
  let cosSum = 0;
  for (const pos of positions) {
    const angle = (pos.q / width) * 2 * Math.PI;
    sinSum += Math.sin(angle);
    cosSum += Math.cos(angle);
  }
  if (Math.hypot(sinSum, cosSum) < 1e-9) {
    return Math.round(positions.reduce((s, p) => s + p.q, 0) / positions.length);
  }
  let meanAngle = Math.atan2(sinSum, cosSum);
  if (meanAngle < 0) meanAngle += 2 * Math.PI;
  return Math.round((meanAngle / (2 * Math.PI)) * width) % width;
}

function terrainQualityScore(terrain: string): number {
  if (terrain === 'grassland' || terrain === 'plains') return 3;
  if (terrain === 'forest' || terrain === 'hills') return 2;
  if (terrain === 'coast') return 1;
  return 0;
}

function isUsableLand(terrain: string): boolean {
  return !['ocean', 'coast', 'mountain', 'snow', 'tundra'].includes(terrain);
}

export function generateBalancedMap(
  width: number,
  height: number,
  seed: string,
  civCount: number,
  band?: number,
  pickNoise?: number,
  preferEven?: boolean,
): { map: Draft<GameMap>; startPositions: HexCoord[] } {
  const tiles = generateBaseTerrain(width, height, seed);
  const mapBase: Draft<GameMap> = { width, height, tiles, wrapsHorizontally: true, rivers: [] };
  // Generate rivers before start selection so fresh-water scoring sees real rivers (#1900).
  const rivers = generateRivers(mapBase, seed);
  applyRiversToMap(mapBase, rivers);

  const civIds = Array.from({ length: civCount }, (_, i) => `balanced-civ-${i}`);
  const size = width === 30 ? 'small' : width === 50 ? 'medium' : 'large';
  const startPositions = findStartPositions(mapBase, civIds, 'balanced', size, { seed, band, pickNoise, preferEven });

  // Voronoi — assign each hex to nearest start (wrap-aware on this horizontally wrapping map, #1900)
  const tileKeys = Object.keys(tiles);
  const zones: number[] = tileKeys.map(key => {
    const tile = requireIndex(tiles, key);
    let nearestZone = 0;
    let nearestDist = Infinity;
    for (let i = 0; i < startPositions.length; i++) {
      const d = mapDistance(mapBase, tile.coord, requireIndex(startPositions, i));
      if (d < nearestDist) { nearestDist = d; nearestZone = i; }
    }
    return nearestZone;
  });

  // Audit zones
  const zoneResourceCounts = new Array(civCount).fill(0);
  const zoneQualityScores  = new Array(civCount).fill(0);
  const zoneTiles: Array<Array<Draft<HexTile>>> = Array.from({ length: civCount }, () => []);

  for (let i = 0; i < tileKeys.length; i++) {
    const tile = requireIndex(tiles, requireIndex(tileKeys, i));
    const z = requireIndex(zones, i);
    requireIndex(zoneTiles, z).push(tile);
    if (tile.resource) zoneResourceCounts[z]++;
    zoneQualityScores[z] += terrainQualityScore(tile.terrain);
  }

  const rng = createRng(seed + '-balance');

  // Terrain quality leveling (zones with too much desert/tundra get upgraded)
  const meanQuality = zoneQualityScores.reduce((s, c) => s + c, 0) / civCount;
  for (let z = 0; z < civCount; z++) {
    if (zoneQualityScores[z] < meanQuality) {
      const poorTiles = requireIndex(zoneTiles, z).filter(
        t => t.terrain === 'desert' || t.terrain === 'tundra',
      ).slice(0, 2);
      for (const t of poorTiles) {
        t.terrain = 'plains';
        zoneQualityScores[z] += terrainQualityScore('plains');
      }
    }
  }

  // Luxury hotspot at wrap-aware centroid of starts (#1900)
  const startKeySet = new Set(startPositions.map(hexKey));
  const centroidQ = circularMeanColumn(startPositions, width);
  const centroidR = Math.round(startPositions.reduce((s, p) => s + p.r, 0) / startPositions.length);

  let anchor: HexCoord | null = null;
  const visited = new Set<string>();
  const queue: HexCoord[] = [{ q: centroidQ, r: centroidR }];
  while (queue.length > 0 && !anchor) {
    const cur = queue.shift()!;
    const k = hexKey(cur);
    if (visited.has(k)) continue;
    visited.add(k);
    const tile = tiles[k];
    if (tile && !startKeySet.has(k) && isUsableLand(tile.terrain) && luxuryChoicesForTerrain(tile.terrain).length > 0) {
      anchor = cur;
      break;
    }
    for (const nb of mapNeighbors(mapBase, cur)) {
      if (!visited.has(hexKey(nb))) {
        queue.push(nb);
      }
    }
  }

  if (anchor) {
    const luxuryCount = 3 + Math.floor(rng() * 3);
    let placed = 0;
    const hotspotQueue = [anchor];
    const hotspotVisited = new Set<string>([hexKey(anchor)]);
    while (hotspotQueue.length > 0 && placed < luxuryCount) {
      const cur = hotspotQueue.shift()!;
      if (mapDistance(mapBase, cur, anchor) > 4) break;
      const curKey = hexKey(cur);
      const tile = tiles[curKey];
      const validLuxuries = tile ? luxuryChoicesForTerrain(tile.terrain) : [];
      if (tile && !startKeySet.has(curKey) && isUsableLand(tile.terrain) && validLuxuries.length > 0) {
        tile.resource = requireIndex(validLuxuries, Math.floor(rng() * validLuxuries.length));
        placed++;
      }
      for (const nb of mapNeighbors(mapBase, cur)) {
        const nbk = hexKey(nb);
        if (!hotspotVisited.has(nbk)) {
          hotspotVisited.add(nbk);
          hotspotQueue.push(nb);
        }
      }
    }
  }

  // Standard resource placement (skips tiles with existing resources)
  const resourceRng = createRng(seed + '-resources');
  placeResources(tiles, resourceRng);

  // Post-placement zone equalization: bring under-served zones up to 75% of mean density
  const postCounts = new Array(civCount).fill(0);
  const postLandCounts = new Array(civCount).fill(0);
  for (let i = 0; i < tileKeys.length; i++) {
    const tile = requireIndex(tiles, requireIndex(tileKeys, i));
    if (isUsableLand(tile.terrain)) {
      postLandCounts[requireIndex(zones, i)]++;
      if (tile.resource) postCounts[requireIndex(zones, i)]++;
    }
  }
  const densities = postCounts.map((c, z) => postLandCounts[z] > 0 ? c / postLandCounts[z] : 0);
  const meanDensity = densities.reduce((s, d) => s + d, 0) / civCount;
  const targetDensity = meanDensity * 0.75;
  for (let z = 0; z < civCount; z++) {
    const target = Math.floor(postLandCounts[z] * targetDensity);
    while (postCounts[z] < target) {
      const candidates = requireIndex(zoneTiles, z).filter(
        t => !t.resource && isUsableLand(t.terrain) && luxuryChoicesForTerrain(t.terrain).length > 0,
      );
      if (candidates.length === 0) break;
      const pick = requireIndex(candidates, Math.floor(rng() * candidates.length));
      const validLuxuries = luxuryChoicesForTerrain(pick.terrain);
      pick.resource = requireIndex(validLuxuries, Math.floor(rng() * validLuxuries.length));
      postCounts[z]++;
    }
  }

  const taggedTiles = tagLandmassRegions(mapBase);
  const map: Draft<GameMap> = { ...mapBase, tiles: taggedTiles };
  return { map, startPositions };
}

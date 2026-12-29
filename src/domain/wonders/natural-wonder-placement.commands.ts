import { type GameMap, WONDER_DEFINITIONS } from '@/domain/world';
import { createRng } from '@/kernel/deterministic-rng';
import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import type { Draft } from '@/kernel/immutability';
import { requireIndex } from '@/kernel/record-entry';

const WONDER_COUNTS = { small: 5, medium: 8, large: 15 } as const;

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const result = [...arr];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [requireIndex(result, j), requireIndex(result, i)];
  }
  return result;
}

export function placeWonders(
  map: Draft<GameMap>,
  startPositions: HexCoord[],
  mapSize: 'small' | 'medium' | 'large',
  seed: string,
): HexCoord[] {
  const rng = createRng(seed + '-wonders');
  const targetCount = WONDER_COUNTS[mapSize];
  const shuffled = shuffle(WONDER_DEFINITIONS, rng);

  const placedPositions: HexCoord[] = [];

  for (const wonder of shuffled) {
    if (placedPositions.length >= targetCount) break;

    // Find candidate tiles matching this wonder's valid terrain
    const candidates: HexCoord[] = [];
    for (const tile of Object.values(map.tiles)) {
      if (!wonder.validTerrain.includes(tile.terrain)) continue;
      if (tile.wonder !== null) continue;

      // Distance from start positions — measured with the seam-aware distance: every
      // generator wraps horizontally, so a wonder "6 raw tiles" from a start can sit
      // 3 tiles away around the seam.
      const farEnoughFromStarts = startPositions.every(
        sp => mapDistance(map, tile.coord, sp) >= 6,
      );
      if (!farEnoughFromStarts) continue;

      // Distance from other wonders, seam-aware for the same reason.
      const farEnoughFromWonders = placedPositions.every(
        wp => mapDistance(map, tile.coord, wp) >= 8,
      );
      if (!farEnoughFromWonders) continue;

      candidates.push(tile.coord);
    }

    if (candidates.length === 0) continue;

    // Pick a random candidate
    const chosen = requireIndex(candidates, Math.floor(rng() * candidates.length));
    const tile = requireIndex(map.tiles, hexKey(chosen));
    tile.wonder = wonder.id;
    tile.resource = null; // Wonder replaces resource
    placedPositions.push(chosen);
  }

  return placedPositions;
}

import type { HexCoord } from '@/core/types';
import { hexKey, mapDistance, mapNeighbors } from '@/kernel/hex-utils';

/** Tiles one search may reach. Enough to go round any wall within an actor's sense or leash radius. */
const MAX_VISITED = 256;

/**
 * The first step of a shortest open route from `from` to `goal`, or to a tile beside it when the goal itself is closed
 * (an occupied target). Null when no such route is found within the budget.
 *
 * A world actor asks this before stepping to whichever neighbor is nearest in a straight line: on its own that rule
 * undoes the first step of every detour, so the actor walked A, B, A round after round (#2301). Neighbors are tried
 * nearest the goal first, so on open ground the answer is the straight-line step.
 */
export function firstStepOnOpenRoute(
  map: Parameters<typeof mapNeighbors>[0],
  from: HexCoord,
  goal: HexCoord,
  isOpen: (coord: HexCoord) => boolean,
): HexCoord | null {
  const arrival = isOpen(goal) ? 0 : 1;
  if (mapDistance(map, from, goal) <= arrival) return null;
  const nearestFirst = (coord: HexCoord): HexCoord[] => mapNeighbors(map, coord)
    .map(next => ({ next, distance: mapDistance(map, next, goal) }))
    .sort((a, b) => a.distance - b.distance || a.next.q - b.next.q || a.next.r - b.next.r)
    .map(entry => entry.next);

  const visited = new Set<string>([hexKey(from)]);
  const queue: Array<{ coord: HexCoord; firstStep: HexCoord | null }> = [{ coord: from, firstStep: null }];
  for (let head = 0; head < queue.length && visited.size < MAX_VISITED; head++) {
    const current = queue[head];
    if (!current) break;
    for (const next of nearestFirst(current.coord)) {
      const key = hexKey(next);
      if (visited.has(key) || !isOpen(next)) continue;
      const firstStep = current.firstStep ?? next;
      if (mapDistance(map, next, goal) <= arrival) return firstStep;
      visited.add(key);
      queue.push({ coord: next, firstStep });
    }
  }
  return null;
}

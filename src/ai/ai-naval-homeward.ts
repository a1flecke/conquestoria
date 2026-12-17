import type { HexCoord } from '@/core/types/hex';
import { hexKey, mapDistance, mapNeighbors } from '@/systems/hex-utils';
import { takeFeasible } from './ai-feasible-shortlist';
import { getKnownPathMap, getOperationalRoute, type AIOperationalRouting } from './ai-operational-routing';
import { entryOf, requireIndex } from '@/systems/record-entry';

type GameState = Parameters<typeof getOperationalRoute>[0];
type Unit = Parameters<typeof getOperationalRoute>[1];

/** Routes compared for a ship heading home: the nearest ports on its own known sea that it has a route to. */
export const NAVAL_WITHDRAWAL_PORT_ROUTES = 3;
/** Route searches one ship may spend finding them, so blocked routes cannot run up the cost without bound. */
export const NAVAL_WITHDRAWAL_PORT_CHECKS = 2 * NAVAL_WITHDRAWAL_PORT_ROUTES;

const isSea = (terrain: string | undefined) => terrain === 'ocean' || terrain === 'coast';

/**
 * #1866: a ship goes home along the water. #1922: only a port on the water the ship can sail to, as far as its owner
 * knows the sea, can be the end of that trip. The nearest ports used to be taken by straight-line distance before
 * any route was searched, so three nearer ports on another sea (the far coast of a continent, an inland lake) filled
 * the list and the ship stayed depleted at sea with a port it could reach in plain view. Every water tile of the
 * known sea counts, whatever the hull may enter, so the sea never leaves out a port the ship could reach.
 */
export function chooseNavalHomeRoute(
  state: GameState,
  unit: Unit,
  ports: readonly HexCoord[],
  routing: AIOperationalRouting,
): HexCoord[] | null {
  const map = getKnownPathMap(state, unit.owner, routing);
  const sea = new Set([hexKey(unit.position)]);
  const queue = [unit.position];
  for (let index = 0; index < queue.length; index += 1) {
    for (const neighbor of mapNeighbors(map, requireIndex(queue, index))) {
      const key = hexKey(neighbor);
      if (sea.has(key) || !isSea(entryOf(map.tiles, key)?.terrain)) continue;
      sea.add(key);
      queue.push(neighbor);
    }
  }
  const routes = new Map<string, HexCoord[] | null>();
  const routeTo = (port: HexCoord): HexCoord[] | null => {
    const key = hexKey(port);
    if (!routes.has(key)) {
      const route = getOperationalRoute(state, unit, port, routing);
      routes.set(key, route && route.length > 1 ? route : null);
    }
    return routes.get(key)!;
  };
  const onTheShipsSea = ports
    .filter(port => mapNeighbors(map, port).some(neighbor => sea.has(hexKey(neighbor))))
    .sort((left, right) => mapDistance(state.map, unit.position, left) - mapDistance(state.map, unit.position, right)
      || hexKey(left).localeCompare(hexKey(right)));
  return takeFeasible(onTheShipsSea, {
    want: NAVAL_WITHDRAWAL_PORT_ROUTES,
    maxChecks: NAVAL_WITHDRAWAL_PORT_CHECKS,
    isFeasible: port => routeTo(port) !== null,
  })
    .map(port => routeTo(port)!)
    .sort((left, right) => left.length - right.length)[0] ?? null;
}

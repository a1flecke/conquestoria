import type { HexCoord } from '@/kernel/hex';
import { hexKey, mapDistance } from '@/kernel/hex-utils';
import { takeFeasible } from './ai-feasible-shortlist';
import { createOperationalRouting, getKnownPathMap, getOperationalRoute, type AIOperationalRouting } from './ai-operational-routing';
import { isOnSea, knownSeaKeys, nearestSeaTarget } from './ai-known-sea';

type GameState = Parameters<typeof getOperationalRoute>[0];
type Unit = Parameters<typeof getOperationalRoute>[1];

/** Routes compared for a ship heading home: the nearest ports on its own known sea that it has a route to. */
export const NAVAL_WITHDRAWAL_PORT_ROUTES = 3;
/** Route searches one ship may spend finding them, so blocked routes cannot run up the cost without bound. */
export const NAVAL_WITHDRAWAL_PORT_CHECKS = 2 * NAVAL_WITHDRAWAL_PORT_ROUTES;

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
  const sea = knownSeaKeys(map, unit.position);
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
    .filter(port => isOnSea(map, sea, port))
    // straight-line: ranks for takeFeasible, which keeps the first with a sea route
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

/** The target nearest to a ship on the water its owner knows it can sail (`nearestSeaTarget`); ties go by id. */
export function nearestTargetBySea<T extends Pick<Unit, 'id' | 'position'>>(
  context: { readonly state: GameState; readonly actorId: string; readonly routing?: AIOperationalRouting },
  ship: Unit,
  targets: readonly T[],
): T | undefined {
  if (targets.length === 0) return undefined;
  const map = getKnownPathMap(context.state, context.actorId, context.routing ?? createOperationalRouting());
  return nearestSeaTarget(map, ship.position, [[...targets].sort((left, right) => left.id.localeCompare(right.id))]);
}

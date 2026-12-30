import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as marketplace from '@/domain/economy/marketplace.queries';
import * as resources from '@/domain/resources/resource-definitions.catalog';
import * as caravan from '@/domain/economy/trade-caravan.commands';
import * as economy from '@/domain/economy/trade-route-economy.queries';
import * as lifecycle from '@/domain/economy/trade-route-lifecycle.commands';

/**
 * #1249: trade-system.ts (504 lines, 24 exports, fan-in 22) was split by responsibility and deleted —
 * there is no compatibility barrel. These pins make the public surface explicit: each module's exact
 * runtime export list, so a new export is a deliberate edit here. Dependency direction is pinned by the
 * `trade-*` / `resource-catalog` rules in architecture/module-rules.mjs.
 */
const SURFACE: Array<[name: string, module: object, exports: string[]]> = [
  // #1516 MR19 retires the world-price/fashion cycle: the module now only creates the route roster.
  ['marketplace-system', marketplace, ['createMarketplaceState']],
  ['trade-route-economy', economy,
    ['calculateTradeRouteGold', 'getEffectiveGoldPerTurn', 'getRouteCapacity', 'getRouteOperatingStatus',
      'getRouteTechGoldBonus', 'getRouteThroughputBonus', 'getTradeRouteQuote', 'isRoutePositioning',
      'processTradeRouteIncome', 'settleTradeRouteForCiv']],
  // getRouteDiplomacy is the one new export: establishment and the stale-route scrub now share it.
  // #1499 MR02 adds scrubUnpermittedRoutes: a foreign route with no commercial permission ends once
  // any legacy route-only allowance has expired.
  // #1502 MR05 adds the owner-control query/executor pair and its copy.
  ['trade-route-lifecycle', lifecycle,
    ['ROUTE_CONTROL_DENIAL_MESSAGES', 'ROUTE_CONTROL_NOTIFICATIONS', 'applyRouteControl', 'endTradeRoutesForEliminatedPartner', 'getRouteControlOptions',
      'getRouteDiplomacy', 'markTradeRoutesWithLostDestination', 'removeRouteById', 'removeRouteForUnit',
      'scrubEmbargoedRoutes', 'scrubStaleForeignRoutes', 'scrubUnpermittedRoutes']],
  ['trade-caravan-system', caravan, ['canEstablishRoute', 'establishRoute', 'resolveFromCity']],
  ['resource-definitions.catalog', resources,
    ['BASE_PRICES', 'RESOURCE_DEFINITIONS', 'RESOURCE_ICONS', 'RESOURCE_TECH',
      'getResourceAccessBenefit', 'getResourceAccessLabel', 'getResourceEffectLabel']],
];

describe('#1249 — the trade modules keep their audited public surface', () => {
  for (const [name, module, exports] of SURFACE) {
    it(`${name} exports exactly its responsibility`, () => {
      expect(Object.keys(module).sort()).toEqual([...exports].sort());
    });
  }

  it('accounts for each public trade export with one owner', () => {
    const values = SURFACE.flatMap(([, , exports]) => exports);
    expect(new Set(values).size, 'no export is owned by two modules').toBe(values.length);
    expect(values).toHaveLength(33);
  });

  it('helpers that were private before the split stay private', () => {
    expect(caravan).not.toHaveProperty('routesFromCity');
    expect(economy).not.toHaveProperty('TRADE_UNIT_THROUGHPUT_BONUS');
  });

  it('the compatibility barrel is gone and must not come back', () => {
    expect(existsSync(resolve(__dirname, '../../src/systems/trade-system.ts'))).toBe(false);
  });
});

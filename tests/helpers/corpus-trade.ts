import { workingStateOf } from '@/core/working-state';
import { ownedAll } from './owned-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { getEntitledTradeDestinations, getEntitledTradeOrigins } from '@/domain/economy/commerce-projection.queries';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { establishTradeRoute, getTradeRouteEligibility, isTradeTraderType } from '@/domain/economy/trade-route-contract.queries';
import { applyRouteControl, getRouteControlOptions } from '@/domain/economy/trade-route-lifecycle.commands';
import { getRouteModeId, TRADE_ROUTE_MODES } from '@/domain/economy/trade-route-modes.queries';
import { getTradeRouteRecommendations } from '@/domain/economy/trade-route-recommendations.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { findCityUnitSpawnTile } from '@/domain/units/spawn-placement.queries';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';

// Supply one free trader per empire without inventing cities, corridors,
// commercial rights or free slots. The generated world decides what is legal.
export function tradeVariant(snapshot: GameState): GameState {
  const state = workingStateOf(snapshot);
  for (const civ of ownedAll(state.civilizations)) {
    if (civ.isEliminated) continue;
    for (const id of civ.cities) {
      const city = state.cities[id];
      if (!city) continue;
      const position = findCityUnitSpawnTile(state, { ownerId: civ.id, unitType: 'caravan', stacking: 'same-owner' }, city.position);
      if (!position) continue;
      const trader = createUnit('caravan', civ.id, position, state.idCounters);
      state.units[trader.id] = trader;
      civ.units.push(trader.id);
      break;
    }
  }
  return state;
}

export const tradeAssignment: CorpusActionFamily = {
  family: 'Trade route assignment',
  probes(snapshot, actorId) {
    const state = deepFreeze({ ...snapshot, currentPlayer: actorId });
    const probes: CorpusProbe[] = [];
    for (const trader of Object.values(state.units).filter(unit => isTradeTraderType(unit.type))) {
      const caravanUnitId = trader.id;
      const origins = getEntitledTradeOrigins(state, actorId, caravanUnitId);
      if (trader.owner !== actorId) {
        probes.push({
          label: actorId + ' foreign trader ' + caravanUnitId, offered: false,
          execute() {
            expect(origins).toEqual([]);
            expect(getEntitledTradeDestinations(state, actorId, caravanUnitId)).toEqual([]);
            const result = establishTradeRoute(state, { actingCivId: actorId, caravanUnitId, toCityId: Object.keys(state.cities)[0] ?? '' });
            expect(result.state === state).toBe(true);
            return result;
          },
        });
        continue;
      }
      for (const originCityId of [undefined, ...origins.map(o => o.cityId)]) {
        for (const { id: mode } of TRADE_ROUTE_MODES) {
          const options = { originCityId, mode };
          const rows = getEntitledTradeDestinations(state, actorId, caravanUnitId, options);
          const picks = Object.values(getTradeRouteRecommendations(state, actorId, caravanUnitId, options)).flat();
          const eligible = new Set(rows.filter(r => r.eligible).map(r => r.cityId));
          for (const toCityId of Object.keys(state.cities)) {
            const request = { actingCivId: actorId, caravanUnitId, toCityId, ...options };
            const preview = getTradeRouteEligibility(state, request);
            probes.push({
              label: [actorId, caravanUnitId, originCityId ?? 'default', toCityId, mode].join('/'),
              offered: eligible.has(toCityId),
              execute() {
                const result = establishTradeRoute(state, request);
                expect(result.ok).toBe(preview.ok);
                if (!result.ok) {
                  expect(result.state === state).toBe(true);
                  if (!preview.ok) expect(result.reason).toBe(preview.reason);
                  expect(picks.some(p => p.destination.cityId === toCityId)).toBe(false);
                } else {
                  expect(getRouteModeId(result.route)).toBe(mode);
                  expect(result.state.units[caravanUnitId]?.committedToRouteId).toBe(result.route.id);
                  const committed = deepFreeze(result.state);
                  expect(establishTradeRoute(committed, request).state === committed).toBe(true);
                }
                return result;
              },
            });
          }
        }
      }
    }
    return probes;
  },
};

// Derive an active and paused route from a real accepted assignment so all
// controls are exercised even if the AI never pauses a route at a checkpoint.
export function* routeVariants(state: GameState): Generator<GameState> {
  for (const trader of Object.values(state.units)) {
    if (!isTradeTraderType(trader.type) || trader.committedToRouteId) continue;
    const seat = deepFreeze({ ...state, currentPlayer: trader.owner });
    for (const toCityId of Object.keys(seat.cities)) {
      const result = establishTradeRoute(seat, { actingCivId: trader.owner, caravanUnitId: trader.id, toCityId });
      if (!result.ok) continue;
      yield result.state;
      yield applyRouteControl(deepFreeze(result.state), result.route.id, 'pause', trader.owner).state;
      return;
    }
  }
}

export const routeControls: CorpusActionFamily = {
  family: 'Trade route owner controls',
  probes(state, actorId) {
    const ids = (state.marketplace?.tradeRoutes ?? []).map(r => r.id);
    return [...ids, 'missing-route'].flatMap(id => getRouteControlOptions(state, id, actorId).map(option => ({
      action: option.action, label: [actorId, id, option.action].join('/'), offered: option.enabled,
      execute() {
        const result = applyRouteControl(state, id, option.action, actorId);
        if (!result.ok) {
          expect(result.reason).toBe(option.reason);
          expect(result.state === state).toBe(true);
        } else {
          const next = deepFreeze(result.state);
          const repeat = applyRouteControl(next, id, option.action, actorId);
          expect(repeat.ok).toBe(false);
          expect(repeat.state === next).toBe(true);
        }
        return result;
      },
    })));
  },
};

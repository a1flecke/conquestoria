import { requireIndex } from '@/systems/record-entry';
import type { EventBus } from '@/kernel/event-bus';
import { getCommercialPassagePermission } from '@/systems/commerce-permissions';
import { hasDiscoveredCity, hasExploredCoord } from '@/systems/discovery-system';
import { calculateCityBuildingMaintenance, getRushBuyQuote } from '@/systems/economy-system';
import { hexKey } from '@/kernel/hex-utils';
import { getMarketProcurementPolicy } from '@/systems/resource-market-offers';
import { getCityFuelStatus, getFuelRunway } from '@/systems/resource-fuel-system';
import { getReserveBalance } from '@/systems/resource-reserve-system';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { resourceGoodId } from '@/systems/trade-good-definitions';
import { getTradeRouteEligibility, type TradeRouteDenialReason } from '@/systems/trade-route-contract';
import { getNavalRouteTripRounds } from '@/systems/trade-route-travel';
import type { FreightStudySite } from '../engine/setup/scenario-steps/freight-study-sites';
import { FREIGHT_REPLAY } from '../engine/setup/scenario-steps/freight-replay';
import type { ScenarioState } from '../engine/setup/scenario-types';

export type CapitalChoice = 'passage' | 'Harbor';

export interface CapitalOffer {
  choice: CapitalChoice;
  round: number;
  cost: number;
  currentRounds?: number;
  openRounds?: number;
  occurrence?: number;
}

function openPassage(state: ScenarioState, replay: FreightStudySite): ScenarioState {
  const key = hexKey(replay.passage);
  const tile = requireIndex(state.map.tiles, key);
  return {
    ...state,
    map: { ...state.map, tiles: { ...state.map.tiles, [key]: { ...tile, freightPassage: { ...tile.freightPassage!, open: true } } } },
  };
}

function knownTrip(state: ScenarioState, trader: ScenarioState['units'][string], replay: FreightStudySite): number | undefined {
  const home = requireIndex(state.cities, replay.west);
  const atHome = { ...trader, position: home.position };
  // An unexplored shortcut cannot influence even the availability of a forecast.
  const tiles = Object.fromEntries(Object.entries(state.map.tiles)
    .filter(([, tile]) => hasExploredCoord(state, trader.owner, tile.coord)));
  const knownState = { ...state, map: { ...state.map, tiles } };
  const rounds = getNavalRouteTripRounds(knownState, atHome, replay.west, replay.supplier);
  return rounds ? rounds.outbound + rounds.inbound : undefined;
}

export function getCapitalComparison(state: ScenarioState, viewer: string, replay: FreightStudySite = FREIGHT_REPLAY) {
  const viewerCiv = state.civilizations[viewer];
  const west = state.cities[replay.west];
  const north = replay.north ? state.cities[replay.north] : undefined;
  const channel = state.map.tiles[hexKey(replay.passage)]?.freightPassage;
  if (state.gameOver || viewer !== state.currentPlayer || !viewerCiv?.isHuman
    || west?.owner !== viewer || (replay.north && north?.owner !== viewer)
    || channel?.id !== replay.passageId) return undefined;

  const protectedGold = getMarketProcurementPolicy(state, viewer).treasuryFloor;
  const treasuryGold = viewerCiv.gold;
  const freeGold = Math.max(0, treasuryGold - protectedGold);
  const studyUnit = state.units[replay.trader];
  const trader = studyUnit?.owner === viewer && studyUnit.type === 'naval_trader' ? studyUnit : undefined;
  const supplier = state.cities[replay.supplier];
  const route = state.marketplace?.tradeRoutes.find(candidate => candidate.id === trader?.committedToRouteId);
  const siteKnown = channel.ownerId === viewer && hasExploredCoord(state, viewer, replay.passage)
    && channel.approaches.every(coord => hasExploredCoord(state, viewer, coord));
  const supplierKnown = siteKnown && supplier && hasDiscoveredCity(state, viewer, supplier.id);
  const permission = supplierKnown ? getCommercialPassagePermission(state, viewer, supplier.owner) : undefined;
  const operatingRoute = route?.fromCityId === west.id && route.toCityId === supplier?.id;
  const serviceKnown = trader && permission?.allowed
    && (operatingRoute || (!replay.north && !trader.committedToRouteId));
  const currentRounds = serviceKnown ? knownTrip(state, trader, replay) : undefined;
  let openRounds: number | undefined;
  let passageBlocker: TradeRouteDenialReason | undefined;
  if (siteKnown && !channel.open) {
    if (!trader) passageBlocker = 'unit-missing';
    else if (!supplierKnown) passageBlocker = 'destination-unknown';
    else if (permission && !permission.allowed) passageBlocker = permission.reason;
    else if (!serviceKnown) passageBlocker = trader.committedToRouteId ? 'already-committed' : 'unit-unavailable';
    else {
      const opened = openPassage(state, replay);
      if (operatingRoute) openRounds = knownTrip(opened, trader, replay);
      else {
        const readiness = getTradeRouteEligibility(opened, {
          caravanUnitId: trader.id, toCityId: replay.supplier, actingCivId: viewer, originCityId: west.id,
        });
        if (readiness.ok) openRounds = knownTrip(opened, trader, replay);
        else passageBlocker = readiness.reason;
      }
      if (!passageBlocker && openRounds === undefined) passageBlocker = 'corridor-not-explored';
    }
  }
  const harborQuote = north && getRushBuyQuote(state, viewer, north.id);
  const passageImprovesRoute = openRounds !== undefined && (currentRounds === undefined || openRounds < currentRounds);
  const passageGoldShortfall = passageImprovesRoute ? Math.max(0, replay.passageCost - freeGold) : 0;
  const passage: CapitalOffer | undefined = passageImprovesRoute && passageGoldShortfall === 0
    ? { choice: 'passage', round: state.turn, cost: replay.passageCost, currentRounds, openRounds }
    : undefined;
  const harbor: CapitalOffer | undefined = north && harborQuote?.available && harborQuote.itemId === 'harbor' && harborQuote.cost <= freeGold
    ? { choice: 'Harbor', round: state.turn, cost: harborQuote.cost, occurrence: north.productionMaterials?.activeOccurrence ?? 0 }
    : undefined;
  const reserves = state.materialReservesByCiv?.[viewer];
  const coalId = resourceGoodId('coal');
  const coalAboard = operatingRoute && Boolean(route?.manifest?.items.some(item => item.goodId === coalId));
  const coalOrdered = operatingRoute && !route?.cancelPending && !route?.endpointLost
    && Boolean(route?.procurement?.orders.some(order => order.goodId === coalId));
  const coal = reserves ? getReserveBalance(reserves, coalId).imported : 0;
  const harborBuilt = north?.buildings.includes('harbor') ?? false;
  const harborUpkeep = !north || harborBuilt ? 0 : calculateCityBuildingMaintenance(state, {
    ...north, buildings: [...north.buildings, 'harbor'],
  }).upkeep - calculateCityBuildingMaintenance(state, north).upkeep;
  return {
    treasuryGold, protectedGold, freeGold, passageGoldShortfall, passageBlocker, westName: west.name, northName: north?.name,
    coalSupplierName: supplierKnown ? supplier.name : undefined,
    traderPosition: trader && !trader.committedToRouteId ? trader.position : undefined,
    traderReturning: Boolean(route?.cancelPending),
    traderCommitted: Boolean(trader?.committedToRouteId),
    coalDeliveryPending: coalAboard || coalOrdered,
    coalRoutePaused: Boolean(route?.paused),
    homeProductionItem: west.productionQueue[0],
    currentRounds, openRounds, passage, harbor, coal,
    passageKnown: siteKnown,
    passageOpened: siteKnown && channel.open,
    harborBuilt,
    harborUpkeep,
    harborCost: harborQuote?.itemId === 'harbor' && harborQuote.cost > 0 ? harborQuote.cost : undefined,
    factoryFueled: getCityFuelStatus(state, west).find(building => building.buildingId === 'factory')?.powered,
    factoryCoalReady: getFuelRunway(state, viewer, coalId).status === 'funded',
  };
}

type CapitalResult = { ok: true; state: ScenarioState }
  | { ok: false; reason: 'terms-changed' | 'purchase-refused'; message: string };

export function applyCapitalOffer(
  state: ScenarioState, viewer: string, expected: CapitalOffer, bus: EventBus, replay: FreightStudySite = FREIGHT_REPLAY,
): CapitalResult {
  const comparison = getCapitalComparison(state, viewer, replay);
  const current = expected.choice === 'Harbor' ? comparison?.harbor : comparison?.passage;
  if (!current || current.round !== expected.round || current.cost !== expected.cost
    || current.currentRounds !== expected.currentRounds || current.openRounds !== expected.openRounds
    || current.occurrence !== expected.occurrence) {
    return { ok: false, reason: 'terms-changed', message: 'Terms changed. Review the current offer.' };
  }
  if (expected.choice === 'Harbor' && replay.north) {
    const purchase = rushBuyActiveProduction(state, viewer, replay.north, bus, { expectedOccurrence: current.occurrence });
    return purchase.success ? { ok: true, state: purchase.state }
      : { ok: false, reason: 'purchase-refused', message: purchase.message };
  }
  const opened = openPassage(state, replay);
  const civ = requireIndex(opened.civilizations, viewer);
  return {
    ok: true,
    state: { ...opened, civilizations: { ...opened.civilizations, [viewer]: { ...civ, gold: civ.gold - current.cost } } },
  };
}

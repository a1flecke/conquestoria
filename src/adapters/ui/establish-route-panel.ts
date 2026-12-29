import { requireIndex } from '@/kernel/record-entry';
import type { GameState, TradeRouteModeId } from '@/core/types';
import type { TradeGoodId } from '@/core/types/commerce';
import { findTradeGood, getResourceDefinition, type TradeGoodDefinition } from '@/domain/resources';
import { getTradeCargoCapacity, UNIT_DEFINITIONS } from '@/domain/roster';
import {
  getEntitledTradeDestinations,
  getEntitledTradeOrigins,
  type EntitledTradeDestination,
} from '@/systems/commerce-projection';
import { TRADE_ROUTE_DENIAL_MESSAGES } from '@/systems/trade-route-contract';
import {
  TRADE_ROUTE_MODES,
  TRADE_ROUTE_MODE_DENIAL_MESSAGES,
  getTradeRouteMode,
  getTradeRouteModeEligibility,
} from '@/systems/trade-route-modes';
import {
  getTradeRouteRecommendations,
  describeRouteModeYield,
  type TradeRouteRecommendation,
  type TradeRouteRecommendationKind,
} from '@/systems/trade-route-recommendations';
import { getEntitledRouteDanger } from '@/systems/trade-danger-adapters';
import { getMarketProcurementPolicy } from '@/systems/resource-market-offers';
import { previewMarketOffers } from '@/application/view-models/market-offer-preview';
import { ROUTE_CONTROL_NOTIFICATIONS } from '@/systems/trade-route-lifecycle';
import { createGameButton, setButtonDisabled } from '@/adapters/ui/ui-kit';
import { markModal } from '@/adapters/ui/modal-contract';
import type { EstablishRouteHandler, RouteProcurementDraft } from '@/application/panel-views-port';
import { clamp } from '@/kernel/compare';

/**
 * The trade-route chooser (#1500 MR03, extended by #1504 MR07).
 *
 * Every row comes from `commerce-projection`, so a destination the viewer has not discovered does
 * not exist here — no name, id, count, order or tooltip — and a known-but-denied destination stays
 * visible with its entitled reason.
 *
 * MR07 adds a purpose (mode) and a short recommendation surface. Recommendations only *reorder
 * attention*: the complete entitled catalog stays reachable through `All known destinations`, and the
 * selected destination shows cost, expected return, travel time and known danger before Confirm.
 * Route options describe the cancel/return consequence.
 */
const SECTION_LABEL = 'font-size:11px;text-transform:uppercase;color:#bfcbd8;padding:8px 0 4px;letter-spacing:0.05em;';

const RECOMMENDATION_HEADING: Record<TradeRouteRecommendationKind, string> = {
  profitable: 'Most profitable',
  'useful-development': 'Useful development',
  'lower-known-danger': 'Lower known danger',
};

export function openEstablishRoutePanel(
  container: HTMLElement,
  state: GameState,
  caravanUnitId: string,
  onEstablish: EstablishRouteHandler,
): void {
  container.querySelector('#establish-route-panel')?.remove();
  document.getElementById('establish-route-panel')?.remove();

  const unit = state.units[caravanUnitId];
  if (!unit) return;

  const viewerCivId = state.currentPlayer;
  const origins = getEntitledTradeOrigins(state, viewerCivId, caravanUnitId);

  const panel = document.createElement('div');
  panel.id = 'establish-route-panel';
  panel.style.cssText = 'position:absolute;bottom:0;left:0;right:0;z-index:50;background:#171923;color:#f5f1e8;border-top:1px solid rgba(255,255,255,0.15);padding:16px;max-height:70vh;overflow-y:auto;';
  type RouteChooserState = 'active' | 'resolved';
  let chooserState: RouteChooserState = 'active';
  let wasConnected = false;
  const isMounted = (): boolean => (wasConnected ? panel.isConnected : container.contains(panel));
  const isActive = (): boolean => chooserState === 'active' && isMounted();

  const header = document.createElement('div');
  header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;';
  const title = document.createElement('h3');
  title.style.cssText = 'font-size:15px;color:#e8c170;margin:0;';
  const unitDisplayName = UNIT_DEFINITIONS[unit.type].name;
  title.textContent = `Trade Routes (${unitDisplayName})`;
  const closeBtn = createGameButton('✕', 'ghost');
  closeBtn.setAttribute('aria-label', 'Close trade route chooser');
  header.appendChild(title);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  let selectedOriginCityId: string | null = origins[0]?.cityId ?? null;
  let selectedCityId: string | null = null;
  let selectedMode: TradeRouteModeId = 'commerce';
  const canCarryImports = getTradeCargoCapacity(unit.type) > 0;
  const marketOffers = canCarryImports ? previewMarketOffers(state, viewerCivId) : [];
  interface DraftOrder { goodId: TradeGoodId; targetQuantity: number; maxUnitPrice: number }
  const procurementOrders: DraftOrder[] = [];
  function defaultOrder(good: TradeGoodDefinition): DraftOrder {
    return { goodId: good.id, targetQuantity: good.quantity?.standardRecipeQuantity ?? 1, maxUnitPrice: 20 };
  }

  const procurementPolicy = getMarketProcurementPolicy(state, viewerCivId);
  const currentBudget = procurementPolicy.roundBudget ?? null;
  let procurementBudget = currentBudget;
  let procurementFloor = procurementPolicy.treasuryFloor;
  let procurementDetour = 2;

  const routeOptions = document.createElement('details');
  const routeOptionsLabel = document.createElement('summary');
  routeOptionsLabel.style.cssText = 'min-height:44px;padding-block:12px;box-sizing:border-box;cursor:pointer;';
  routeOptionsLabel.textContent = 'Route options';
  routeOptions.appendChild(routeOptionsLabel);
  const modeSection = document.createElement('div');
  const recommendationSection = document.createElement('div');
  const destinationSection = document.createElement('div');
  const detailSection = document.createElement('div');
  detailSection.style.cssText = 'margin-top:10px;padding:10px 12px;border-radius:8px;background:rgba(255,255,255,0.05);font-size:14px;';
  detailSection.dataset.routeSummary = 'selected';
  detailSection.tabIndex = -1;

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:16px;';
  const confirmBtn = createGameButton('Confirm', 'primary', { disabled: true });
  const cancelBtn = createGameButton('Cancel', 'secondary');

  /** The destination rows the chooser is allowed to show for the viewer. */
  function entitledDestinations(): EntitledTradeDestination[] {
    return getEntitledTradeDestinations(state, viewerCivId, caravanUnitId, {
      originCityId: selectedOriginCityId ?? undefined,
      mode: selectedMode,
    });
  }

  /**
   * Whether a destination may run the selected purpose. The catalog is the one authority; the row's
   * reason comes from it, never from a UI-local rule.
   */
  function modeDenialFor(destination: EntitledTradeDestination): string | null {
    const decision = getTradeRouteModeEligibility({
      state,
      ownerCivId: viewerCivId,
      destinationCityId: destination.cityId,
    }, selectedMode);
    return decision.ok ? null : TRADE_ROUTE_MODE_DENIAL_MESSAGES[decision.reason];
  }

  function selectDestination(cityId: string): void {
    if (!isActive()) return;
    if (selectedCityId !== cityId) procurementOrders.length = 0;
    selectedCityId = cityId;
    panel.querySelectorAll('.route-row-selected').forEach(el => {
      (el as HTMLElement).style.background = 'transparent';
      el.classList.remove('route-row-selected');
      el.setAttribute('aria-pressed', 'false');
    });
    panel.querySelectorAll<HTMLElement>(`[data-destination-city="${cityId}"]`).forEach(row => {
      row.style.background = 'rgba(107, 155, 75, 0.2)';
      row.classList.add('route-row-selected');
      row.setAttribute('aria-pressed', 'true');
    });
    setButtonDisabled(confirmBtn, false);
    renderDetail();
    detailSection.focus();
  }

  function renderDetail(): void {
    detailSection.textContent = '';
    if (!selectedCityId) {
      detailSection.style.display = 'none';
      return;
    }
    detailSection.style.display = '';
    const destination = entitledDestinations().find(row => row.cityId === selectedCityId);
    if (!destination) return;

    const mode = getTradeRouteMode(selectedMode);
    const summary = document.createElement('dl');
    summary.setAttribute('aria-live', 'polite');
    summary.style.cssText = 'display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 12px;margin:0 0 8px;';
    function summaryLine(label: string, value: string): HTMLElement {
      const term = document.createElement('dt');
      term.style.fontWeight = 'bold';
      term.textContent = label;
      const description = document.createElement('dd');
      description.style.margin = '0';
      description.textContent = value;
      summary.append(term, description);
      return description;
    }
    const routeYield = describeRouteModeYield(destination, selectedMode);
    const cost = summaryLine('Cost', '0 gold');
    const expectedReturn = summaryLine('Expected return', routeYield);
    const positioning = destination.positioningTurns > 0
      ? ' · ' + destination.positioningTurns + ' turns to origin'
      : '';
    summaryLine('Time', 'Round trip: ' + destination.roundTripRounds + ' rounds' + positioning);
    const context = document.createElement('div');
    const origin = origins.find(row => row.cityId === selectedOriginCityId);
    context.textContent = origin?.cityName + ' → ' + destination.cityName + ' · ' + (mode?.label ?? selectedMode);
    context.style.cssText = 'font-weight:bold;margin-bottom:8px;';
    detailSection.append(context, summary);
    const dangerLine = document.createElement('div');
    dangerLine.dataset.knownDanger = 'true';
    dangerLine.style.cssText = 'padding:1px 0;color:#d98d4a;';
    const knownDanger = knownDangerLabel(destination);
    dangerLine.textContent = knownDanger ?? '';
    dangerLine.hidden = !knownDanger;
    detailSection.appendChild(dangerLine);

    // #1509 MR12: a foreign route can carry a standing import order. The price is locked only at
    // loading, within this maximum; the budget/floor are shared across every route.
    const destinationCity = state.cities[destination.cityId];
    if (!destinationCity || destinationCity.owner === viewerCivId) return;
    if (!canCarryImports) {
      const note = document.createElement('div');
      note.dataset.procurementUnavailable = 'true';
      note.style.cssText = 'margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.1);font-size:11px;opacity:0.7;';
      note.textContent = 'Imports unavailable for this trader: it has no dedicated goods capacity. Ordinary commerce remains available.';
      detailSection.appendChild(note);
      return;
    }

    const offeredGoods = marketOffers.flatMap(offer => {
      if (offer.supplierCivId !== destinationCity.owner || offer.available <= 0) return [];
      const good = findTradeGood(offer.goodId);
      return good ? [good] : [];
    });
    if (offeredGoods.length > 0) {
      const cargoLabel = document.createElement('label');
      cargoLabel.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;';
      const cargo = document.createElement('select');
      cargo.setAttribute('aria-label', 'Bring home');
      cargo.style.cssText = 'min-height:44px;max-width:100%;background:#222;color:inherit;border:1px solid #777;border-radius:4px;padding:4px;';
      const tradeOnly = document.createElement('option');
      tradeOnly.value = '';
      tradeOnly.textContent = 'Trade without buying cargo';
      cargo.appendChild(tradeOnly);
      for (const good of offeredGoods) {
        const option = document.createElement('option');
        option.value = good.id;
        option.textContent = good.name;
        cargo.appendChild(option);
      }
      cargoLabel.append('Bring home', cargo);
      detailSection.appendChild(cargoLabel);

      const options = document.createElement('details');
      options.dataset.procurementSection = 'true';
      options.style.cssText = 'margin-top:6px;border-top:1px solid rgba(255,255,255,0.1);';
      const optionsLabel = document.createElement('summary');
      optionsLabel.style.cssText = 'min-height:44px;padding-block:12px;box-sizing:border-box;cursor:pointer;';
      optionsLabel.textContent = 'More options';
      options.appendChild(optionsLabel);
      const box = document.createElement('div');
      box.style.cssText = 'display:flex;flex-direction:column;gap:6px;';

      function renderImportSummary(): void {
        cargoLabel.style.display = procurementOrders.length > 1 ? 'none' : 'flex';
        cargo.value = procurementOrders[0]?.goodId ?? '';
        const goods = procurementOrders.map(order => ({
          name: offeredGoods.find(good => good.id === order.goodId)?.name ?? order.goodId,
          cap: Math.min(order.maxUnitPrice, procurementPolicy.maxUnitPrice),
        }));
        cost.textContent = goods.length > 0
          ? goods.map(({ name, cap }) => 'Up to ' + cap + ' gold per ' + name).join(' · ')
          : '0 gold';
        expectedReturn.textContent = goods.length > 0
          ? routeYield + ' · Tries to bring home ' + goods.map(good => good.name).join(', ')
          : routeYield;
      }

      const numberRow = (
        labelText: string,
        value: number | null,
        dataAttr: string,
        onChange: (value: number | null) => void,
        placeholder = '',
      ): HTMLLabelElement => {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;';
        label.appendChild(document.createTextNode(labelText));
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.max = String(Number.MAX_SAFE_INTEGER);
        input.step = '1';
        input.value = value === null ? '' : String(value);
        input.placeholder = placeholder;
        input.setAttribute(`data-${dataAttr}`, 'true');
        input.style.cssText = 'width:84px;min-height:44px;background:#222;color:inherit;border:1px solid #555;border-radius:4px;padding:4px;';
        input.addEventListener('input', () => {
          if (input.validity.badInput) return;
          const value = input.valueAsNumber;
          onChange(Number.isNaN(value) ? null : clamp(Math.trunc(value), 0, Number.MAX_SAFE_INTEGER));
        });
        label.appendChild(input);
        return label;
      };

      const ordersContainer = document.createElement('div');
      ordersContainer.style.cssText = 'display:flex;flex-direction:column;gap:6px;';
      const renderOrders = () => {
        ordersContainer.textContent = '';
        renderImportSummary();
        setButtonDisabled(add, offeredGoods.every(good => procurementOrders.some(order => order.goodId === good.id)));
        procurementOrders.forEach((order, index) => {
          const row = document.createElement('div');
          row.dataset.procurementOrder = String(index);
          row.style.cssText = 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;';
          const select = document.createElement('select');
          select.dataset.procurementGood = 'true';
          select.setAttribute('aria-label', 'Import order ' + (index + 1) + ' good');
          select.style.cssText = 'min-height:44px;background:#222;color:inherit;border:1px solid #555;border-radius:4px;padding:4px;flex:1;min-width:120px;';
          for (const good of offeredGoods) {
            const option = document.createElement('option');
            option.value = good.id;
            const icon = good.nativeSource?.kind === 'resource'
              ? getResourceDefinition(good.nativeSource.resource)?.icon
              : undefined;
            option.textContent = icon ? `${icon} ${good.name}` : good.name;
            option.selected = good.id === order.goodId;
            select.appendChild(option);
          }
          select.addEventListener('change', () => {
            order.goodId = select.value;
            if (offeredGoods.find(good => good.id === order.goodId)?.settlement === 'continuing-access') order.targetQuantity = 1;
            renderOrders();
          });
          row.appendChild(select);
          const target = document.createElement('input');
          target.type = 'number';
          target.min = '1';
          target.step = '1';
          target.value = String(order.targetQuantity);
          target.dataset.procurementTarget = 'true';
          target.setAttribute('aria-label', 'Target quantity');
          target.style.cssText = 'width:72px;min-height:44px;background:#222;color:inherit;border:1px solid #555;border-radius:4px;padding:4px;';
          target.addEventListener('input', () => { order.targetQuantity = Math.max(1, Number.parseInt(target.value, 10) || 1); });
          row.appendChild(target);
          const max = document.createElement('input');
          max.type = 'number';
          max.min = '1';
          max.step = '1';
          max.value = String(order.maxUnitPrice);
          max.dataset.procurementMaxPrice = 'true';
          max.setAttribute('aria-label', 'Maximum unit price');
          max.style.cssText = 'width:72px;min-height:44px;background:#222;color:inherit;border:1px solid #555;border-radius:4px;padding:4px;';
          max.addEventListener('input', () => {
            order.maxUnitPrice = Math.max(1, Number.parseInt(max.value, 10) || 1);
            renderImportSummary();
          });
          row.appendChild(max);
          for (const [label, action] of [
            ['↑', () => {
              if (index === 0) return;
              [procurementOrders[index - 1], procurementOrders[index]] = [requireIndex(procurementOrders, index), requireIndex(procurementOrders, index - 1)];
              renderOrders();
            }],
            ['↓', () => {
              if (index >= procurementOrders.length - 1) return;
              [procurementOrders[index + 1], procurementOrders[index]] = [requireIndex(procurementOrders, index), requireIndex(procurementOrders, index + 1)];
              renderOrders();
            }],
            ['✕', () => { procurementOrders.splice(index, 1); renderOrders(); }],
          ] as const) {
            const button = createGameButton(label, 'ghost');
            button.dataset.procurementOrderAction = label;
            button.setAttribute('aria-label', `${label} import order ${index + 1}`);
            button.addEventListener('click', action);
            row.appendChild(button);
          }
          ordersContainer.appendChild(row);
        });
        if (procurementOrders.length === 0) {
          const empty = document.createElement('div');
          empty.style.cssText = 'font-size:11px;opacity:0.6;';
          empty.textContent = 'No import orders — ordinary commerce only.';
          ordersContainer.appendChild(empty);
        }
      };

      cargo.addEventListener('change', () => {
        const good = offeredGoods.find(entry => entry.id === cargo.value);
        procurementOrders.splice(0, 1, ...(good ? [defaultOrder(good)] : []));
        renderOrders();
      });

      const presetRow = document.createElement('div');
      presetRow.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
      for (const multiplier of [1, 2, 3]) {
        const preset = createGameButton(`${multiplier} recipe${multiplier === 1 ? '' : 's'}`, 'secondary');
        preset.dataset.procurementPreset = String(multiplier);
        preset.addEventListener('click', () => {
          const first = procurementOrders[0];
          if (!first) return;
          const standard = offeredGoods.find(good => good.id === first.goodId)?.quantity?.standardRecipeQuantity;
          first.targetQuantity = standard === undefined ? 1 : standard * multiplier;
          renderOrders();
        });
        presetRow.appendChild(preset);
      }
      const add = createGameButton('Add order', 'secondary');
      add.dataset.procurementAdd = 'true';
      add.addEventListener('click', () => {
        const used = new Set(procurementOrders.map(order => order.goodId));
        const next = offeredGoods.find(good => !used.has(good.id));
        if (!next) return;
        procurementOrders.push(defaultOrder(next));
        renderOrders();
      });
      presetRow.appendChild(add);
      box.appendChild(presetRow);
      box.appendChild(ordersContainer);
      renderOrders();

      box.appendChild(numberRow('Conservative detour limit', procurementDetour, 'procurement-detour', value => { procurementDetour = value ?? 0; }));

      const limitsNote = document.createElement('div');
      limitsNote.style.cssText = 'margin-top:4px;font-size:11px;opacity:0.8;';
      const priceCap = procurementPolicy.maxUnitPrice < Number.MAX_SAFE_INTEGER
        ? ` · ${procurementPolicy.maxUnitPrice} gold per unit cap`
        : '';
      limitsNote.textContent = 'Changes apply when you start a route with an import order. ' + `Empire-wide import limits · ${procurementPolicy.spentThisTurn ?? 0} gold spent this round${priceCap}`;
      box.appendChild(limitsNote);
      box.appendChild(numberRow('Shared round budget', procurementBudget, 'procurement-budget', value => { procurementBudget = value; }, 'No limit'));
      box.appendChild(numberRow('Treasury floor', procurementFloor, 'procurement-floor', value => { procurementFloor = value ?? 0; }));
      const note = document.createElement('div');
      note.style.cssText = 'font-size:11px;opacity:0.6;';
      note.textContent = 'Priority order controls the next manifest. Confirmed cargo is owned; the remaining target is only a potential purchase. Prices lock at loading within each maximum.';
      box.appendChild(note);
      options.appendChild(box);
      detailSection.appendChild(options);
    } else {
      const note = document.createElement('p');
      note.textContent = 'No cargo for sale here this round.';
      detailSection.appendChild(note);
    }
  }

  /** Entitled danger only: a blockade of a city the viewer does not own is never named here. */
  function knownDangerLabel(destination: EntitledTradeDestination): string | undefined {
    const danger = getEntitledRouteDanger(state, viewerCivId, {
      id: `preview-${destination.cityId}`,
      fromCityId: selectedOriginCityId ?? destination.cityId,
      toCityId: destination.cityId,
      goldPerTrip: 0,
      turnsPerTrip: destination.roundTripRounds || 1,
    });
    return danger ? `Known danger: ${danger.label}` : undefined;
  }

  function destinationRow(
    destination: EntitledTradeDestination,
    selectable: boolean,
    /** Replaces the default yield line, e.g. with a recommendation's own reason. */
    rightText?: string,
  ): HTMLElement {
    const denial = modeDenialFor(destination);
    const canSelect = selectable && !denial;
    const row = document.createElement(canSelect ? 'button' : 'div');
    row.dataset.destinationCity = destination.cityId;
    row.style.cssText = [
      'display:flex', 'justify-content:space-between', 'align-items:center',
      'width:100%', 'box-sizing:border-box', 'min-height:44px', 'gap:8px',
      'font:inherit', 'color:inherit', 'background:transparent', 'text-align:left',
      'padding:10px 8px', 'border:0', 'border-bottom:1px solid rgba(255,255,255,0.08)',
      canSelect ? 'cursor:pointer' : 'cursor:default;color:#bfcbd8',
    ].join(';');

    const left = document.createElement('span');
    left.textContent = `${destination.cityName} (${destination.ownerName})`;
    row.appendChild(left);

    const right = document.createElement('span');
    right.style.cssText = 'font-size:12px;text-align:right;';
    if (canSelect) {
      row.setAttribute('type', 'button');
      row.setAttribute('aria-pressed', 'false');
      right.style.color = '#b0d592';
      const positioning = destination.positioningTurns > 0 ? ` · ${destination.positioningTurns} turns to origin` : '';
      right.textContent = rightText
        ?? `${describeRouteModeYield(destination, selectedMode)} · ${destination.roundTripRounds}-round round trip${positioning}`;
      row.addEventListener('click', () => selectDestination(destination.cityId));
    } else {
      const reason = document.createElement('div');
      reason.style.fontSize = '11px';
      // Entitled reason only: a known destination may say why it is refused.
      reason.textContent = denial
        ?? (destination.denialReason ? TRADE_ROUTE_DENIAL_MESSAGES[destination.denialReason] : 'Unavailable');
      right.appendChild(reason);
    }
    row.appendChild(right);
    return row;
  }

  function renderDestinations(): void {
    destinationSection.textContent = '';
    recommendationSection.textContent = '';
    selectedCityId = null;
    procurementOrders.length = 0;
    setButtonDisabled(confirmBtn, true);
    renderDetail();

    const destinations = entitledDestinations();
    if (destinations.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'text-align:center;padding:24px;opacity:0.5;font-size:13px;';
      empty.textContent = 'No eligible destinations.';
      destinationSection.appendChild(empty);
      return;
    }

    // --- Recommendations: short sets that reorder attention, never hide the catalog.
    const recommendations = getTradeRouteRecommendations(state, viewerCivId, caravanUnitId, {
      originCityId: selectedOriginCityId ?? undefined,
      mode: selectedMode,
    });
    const recommendedIds = new Set<string>();
    for (const kind of ['profitable', 'useful-development', 'lower-known-danger'] as const) {
      const entries: TradeRouteRecommendation[] = recommendations[kind];
      if (entries.length === 0) continue;
      const heading = document.createElement('div');
      heading.style.cssText = SECTION_LABEL;
      heading.textContent = RECOMMENDATION_HEADING[kind];
      heading.dataset.recommendation = kind;
      recommendationSection.appendChild(heading);
      for (const entry of entries) {
        recommendedIds.add(entry.destination.cityId);
        const row = destinationRow(entry.destination, true, entry.reason);
        recommendationSection.appendChild(row);
      }
    }

    // --- `All known destinations`: the complete entitled catalog, always present below the
    // recommendations, so a recommendation can never be the only way to reach a destination.
    const heading = document.createElement('div');
    heading.style.cssText = SECTION_LABEL;
    heading.textContent = `All known destinations (${destinations.length})`;
    heading.dataset.allDestinations = 'true';
    destinationSection.appendChild(heading);
    for (const destination of destinations) {
      const row = destinationRow(destination, destination.eligible);
      if (recommendedIds.has(destination.cityId)) row.dataset.recommended = 'true';
      destinationSection.appendChild(row);
    }
  }

  function renderModes(): void {
    modeSection.textContent = '';
    const heading = document.createElement('div');
    heading.style.cssText = SECTION_LABEL;
    heading.textContent = 'Purpose';
    modeSection.appendChild(heading);

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    const destinations = entitledDestinations();
    for (const mode of TRADE_ROUTE_MODES) {
      // A purpose is offered when at least one entitled destination can run it.
      const available = destinations.some(destination => getTradeRouteModeEligibility({
        state,
        ownerCivId: viewerCivId,
        destinationCityId: destination.cityId,
      }, mode.id).ok);
      const button = createGameButton(mode.label, mode.id === selectedMode ? 'primary' : 'secondary');
      button.dataset.routeMode = mode.id;
      button.setAttribute('aria-pressed', String(mode.id === selectedMode));
      button.disabled = !available;
      button.title = available ? mode.description : 'No entitled destination supports this purpose yet.';
      button.addEventListener('click', () => {
        if (!isActive()) return;
        selectedMode = mode.id;
        renderModes();
        renderDestinations();
      });
      row.appendChild(button);
    }
    modeSection.appendChild(row);

    const description = document.createElement('div');
    description.style.cssText = 'font-size:11px;opacity:0.6;padding-top:6px;';
    description.textContent = getTradeRouteMode(selectedMode)?.description ?? '';
    modeSection.appendChild(description);
  }

  // --- Origin choice: the trader must reach this city before commerce begins.
  if (origins.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'text-align:center;padding:24px;opacity:0.5;font-size:13px;';
    empty.textContent = 'No origin city has a free route slot.';
    panel.appendChild(empty);
  } else {
    const originHeading = document.createElement('div');
    originHeading.textContent = 'Origin';
    originHeading.style.cssText = SECTION_LABEL;
    routeOptions.appendChild(originHeading);

    const originRow = document.createElement('div');
    originRow.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    for (const origin of origins) {
      const button = createGameButton(
        origin.positioningTurns > 0 ? `${origin.cityName} (${origin.positioningTurns} turns)` : origin.cityName,
        origin.cityId === selectedOriginCityId ? 'primary' : 'secondary',
      );
      button.dataset.originCityId = origin.cityId;
      button.addEventListener('click', () => {
        if (!isActive()) return;
        selectedOriginCityId = origin.cityId;
        originRow.querySelectorAll('button').forEach(el => {
          el.setAttribute('aria-pressed', String((el as HTMLElement).dataset.originCityId === origin.cityId));
        });
        renderModes();
        renderDestinations();
      });
      button.setAttribute('aria-pressed', String(origin.cityId === selectedOriginCityId));
      originRow.appendChild(button);
    }
    routeOptions.append(originRow, modeSection, recommendationSection);
    const cancellation = document.createElement('p');
    cancellation.textContent = 'Cancelling later: ' + ROUTE_CONTROL_NOTIFICATIONS['cancel-and-return'];
    routeOptions.appendChild(cancellation);
    panel.append(destinationSection, detailSection, routeOptions);
    renderModes();
    renderDestinations();
  }

  const dismiss = (): boolean => {
    if (!isActive()) return false;
    chooserState = 'resolved';
    panel.remove();
    return true;
  };
  closeBtn.addEventListener('click', () => {
    dismiss();
  });
  confirmBtn.addEventListener('click', () => {
    if (!isActive() || !selectedCityId || !selectedOriginCityId) return;
    const destination = state.cities[selectedCityId];
    const orders = procurementOrders.filter(order => order.targetQuantity > 0);
    const draft: RouteProcurementDraft | undefined = destination
      && destination.owner !== viewerCivId
      && orders.length > 0
      ? {
        procurement: { orders },
        ...(procurementBudget !== currentBudget ? { roundBudget: procurementBudget } : {}),
        ...(procurementFloor !== procurementPolicy.treasuryFloor ? { treasuryFloor: procurementFloor } : {}),
        detourRounds: procurementDetour,
      }
      : undefined;
    if (!dismiss()) return;
    onEstablish(selectedCityId, selectedOriginCityId, selectedMode, draft);
  });
  cancelBtn.addEventListener('click', () => {
    dismiss();
  });
  btnRow.appendChild(confirmBtn);
  btnRow.appendChild(cancelBtn);
  panel.appendChild(btnRow);

  markModal(panel, { cancel: cancelBtn, initialFocus: closeBtn });
  container.appendChild(panel);
  wasConnected = panel.isConnected;
}

import { MINOR_CIV_DEFINITIONS } from '@/systems/minor-civ-definitions';
import type { GameState, ResourceType } from '@/core/types';
import {
  getCivAvailableResources,
  getFuelConservationPolicy,
  getResourceAccessBenefit,
  getResourceAccessLabel,
  RESOURCE_DEFINITIONS,
  resourceGoodId,
} from '@/domain/resources';
import { getCommercialPassagePermission, getCommerceResourcePolicy } from '@/systems/commerce-permissions';
import { getReserveSuppliesRows } from '@/systems/resource-reserve-presentation';
import { getLuxuryCoverage, getNextLuxuryShipment } from '@/systems/luxury-service-system';
import { createGameButton } from './ui-kit';
import { buildPlayerRouteListSection } from './trade-route-presentation';
import type { MarketplaceCallbacks } from '@/application/panel-views-port';
import { countLabel } from '@/kernel/text';
import { appendElement, appendText } from '@/adapters/ui/dom-text';

export function createMarketplacePanel(
  container: HTMLElement,
  state: GameState,
  callbacks: MarketplaceCallbacks,
): HTMLElement | null {
  container.querySelector('#marketplace-panel')?.remove();
  document.getElementById('marketplace-panel')?.remove();

  const marketplace = state.marketplace;
  if (!marketplace) return null;

  const panel = document.createElement('div');
  panel.id = 'marketplace-panel';
  panel.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(10,10,30,0.95);z-index:50;overflow-y:auto;padding:16px;';

  let panelState: 'active' | 'closed' = 'active';
  let wasConnected = false;
  const isPanelActive = (): boolean =>
    panelState === 'active' && (wasConnected ? panel.isConnected : container.contains(panel));

  const ownedResources = getCivAvailableResources(state, state.currentPlayer);
  const reserveRows = new Map(
    getReserveSuppliesRows(state, state.currentPlayer).map(row => [row.goodId, row]),
  );

  const civ = state.civilizations[state.currentPlayer];
  const viewerTechs  = new Set(civ?.techState.completed ?? []);
  const knownDefs    = RESOURCE_DEFINITIONS.filter(d => viewerTechs.has(d.tech));
  const unknownCount = RESOURCE_DEFINITIONS.length - knownDefs.length;

  const root = appendElement(panel, 'div', 'max-width:500px;margin:0 auto;');
  const header = appendElement(root, 'div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;');
  appendText(header, 'h2', 'Trade & Supply', 'margin:0;font-size:18px;color:#e8c170;');
  const close = document.createElement('button');
  close.type = 'button';
  close.id = 'mp-close';
  close.setAttribute('aria-label', 'Close Trade & Supply');
  close.style.cssText = 'min-width:44px;min-height:44px;color:inherit;font:inherit;border:none;background:none;cursor:pointer;font-size:22px;';
  close.textContent = '✕';
  header.appendChild(close);

  // Every game string is set as text, never as markup.
  const text = (parent: HTMLElement, tag: 'div' | 'span', key: string, value: string, style?: string): HTMLElement => {
    const element = appendText(parent, tag, value, style);
    element.dataset.text = key;
    return element;
  };
  const section = (name: string, key: string, heading: string, style?: string): HTMLElement => {
    const element = appendElement(root, 'section', style);
    element.dataset.section = name;
    text(element, 'div', key, heading, 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;');
    return element;
  };

  // #1504 MR07: the three named sections. Routes is the live route roster; Supplies explains what
  // cannot be bought yet rather than offering unfinished controls; Policies names the controls that
  // arrive with supply (MR12/MR16) without advertising an action that does not exist.
  const routes = section('trade-supply-routes', 'routes-heading', 'Routes', 'margin-bottom:18px;');
  const routesSection = appendElement(routes, 'div');
  routesSection.id = 'mp-routes-section';
  const supplies = section('trade-supply-supplies', 'supplies-heading', 'Supplies', 'margin-bottom:18px;');

  // "Your Resources" summary: filtered against knownDefs so it shows only what the viewer's techs reveal.
  const luxuryOwned = knownDefs
    .filter(d => d.type === 'luxury' && ownedResources.has(d.id as ResourceType))
    .map(d => d.name);
  const strategicOwned = knownDefs
    .filter(d => d.type === 'strategic' && ownedResources.has(d.id as ResourceType))
    .map(d => d.name);
  const yours = appendElement(supplies, 'div', 'background:rgba(255,255,255,0.04);border-radius:8px;padding:10px 12px;margin-bottom:12px;');
  text(yours, 'div', 'your-resources-heading', 'Your Resources', 'font-size:13px;font-weight:bold;color:#e8c170;margin-bottom:6px;');
  const yoursBody = appendElement(yours, 'div');
  yoursBody.dataset.text = 'your-resources-body';
  if (luxuryOwned.length === 0 && strategicOwned.length === 0) {
    yoursBody.textContent = 'None';
  } else {
    for (const [label, names] of [['Luxury', luxuryOwned], ['Strategic', strategicOwned]] as const) {
      appendText(yoursBody, 'div', `${label} (${names.length}): ${names.length > 0 ? names.join(', ') : '—'}`, 'font-size:12px;opacity:0.8;');
    }
  }

  // Resource rows: knownDefs only (tech-gated). A counted material row shows the live reserve model
  // instead of an inventory boolean (#1506 MR09).
  const rows = appendElement(supplies, 'div', 'display:flex;flex-direction:column;gap:8px;');
  knownDefs.forEach((def, idx) => {
    const reserve = reserveRows.get(resourceGoodId(def.id));
    const card = appendElement(rows, 'div', 'background:rgba(255,255,255,0.06);border-radius:8px;padding:10px 12px;display:flex;align-items:center;gap:10px;');
    const column = appendElement(card, 'div', 'flex:1;');
    const title = appendElement(column, 'div', 'font-size:13px;font-weight:bold;');
    text(title, 'span', `res-name-${idx}`, `${def.icon} ${def.name}`);
    title.appendChild(document.createTextNode(' '));
    text(title, 'span', `res-type-${idx}`, def.type.charAt(0).toUpperCase() + def.type.slice(1),
      `font-size:10px;color:${def.type === 'luxury' ? '#d4a' : '#8af'};`);
    if (reserve) {
      const stock = appendElement(column, 'div', 'font-size:11px;display:flex;flex-direction:column;gap:2px;margin-top:2px;');
      stock.dataset.reserveGood = reserve.goodId;
      text(stock, 'div', `res-stored-${idx}`, `${reserve.stored}/${reserve.capacity} ${reserve.unitLabel} stored`, 'opacity:0.8;');
      text(stock, 'div', `res-committed-${idx}`,
        `${reserve.committed} committed · ${reserve.free} free · ${reserve.incoming} incoming`, 'opacity:0.7;');
      text(stock, 'div', `res-rate-${idx}`,
        reserve.sources > 0
          ? `+${reserve.extractionPerRound} ${reserve.unitLabel}/round from ${reserve.sources} source${reserve.sources === 1 ? '' : 's'}`
          : 'No local extraction', 'opacity:0.7;');
      const capParts: string[] = [];
      if (reserve.capped) capParts.push(`Storage capped — ${countLabel(reserve.cappedQuantity, 'unit')} cannot fit this round`);
      if (reserve.overflow > 0) capParts.push(`${countLabel(reserve.overflow, 'unit')} above capacity`);
      text(stock, 'div', `res-cap-${idx}`, capParts.join(' · '), 'color:#d9a25c;');
      text(stock, 'div', `res-fuel-${idx}`,
        reserve.fuelStatus === undefined || reserve.fuelStatus === 'no-demand'
          ? ''
          : reserve.fuelStatus === 'funded'
            ? `Fuel demand ${reserve.fuelDemandPerRound}/round · runway ${reserve.fuelRunwayRounds ?? '∞'} round(s)`
            : reserve.incoming > 0
              ? `Fuel demand ${reserve.fuelDemandPerRound}/round · Awaiting confirmed cargo`
              : `Fuel demand ${reserve.fuelDemandPerRound}/round · projected shortage`, 'color:#e8c170;');
      text(stock, 'div', `res-assistance-${idx}`,
        reserve.migrationAssistance > 0 ? `${reserve.migrationAssistance} migration assistance (restricted)` : '',
        'color:#e8c170;');
    } else {
      text(column, 'div', `res-owned-${idx}`,
        ownedResources.has(def.id as ResourceType) ? '✓ Owned' : '✗ Not in inventory', 'font-size:11px;opacity:0.6;');
    }
    let effectText: string;
    if (!def.effect) {
      effectText = '(unlocks advanced units & buildings)';
    } else {
      switch (def.effect.type) {
        case 'happiness':   effectText = '★ +1 happiness'; break;
        case 'gold':        effectText = '$ +1 gold/turn on the worked tile'; break;
        case 'production':  effectText = '⚙ +1 production/turn on the worked tile'; break;
        case 'food':        effectText = '🌾 +1 food/turn on the worked tile'; break;
        case 'science':     effectText = '🔬 +1 science/turn on the worked tile'; break;
        default:            effectText = '';
      }
    }
    if (def.type === 'luxury') {
      effectText = `★ ${getResourceAccessLabel(def)} (access)${effectText ? ` · ${effectText}` : ''}`;
    }
    text(column, 'div', `res-effect-${idx}`, effectText, 'font-size:10px;opacity:0.65;');
    if (def.type === 'luxury') {
      const goodId = resourceGoodId(def.id);
      const coverage = getLuxuryCoverage(state, state.currentPlayer, goodId);
      const nextShipment = getNextLuxuryShipment(state, state.currentPlayer, goodId);
      const hasImportedCoverage = coverage && coverage.expiresOnTurn > state.turn;
      const hasLocalAccess = !hasImportedCoverage && ownedResources.has(def.id);
      const status = hasImportedCoverage ? `Imported coverage until turn ${coverage.expiresOnTurn}`
        : hasLocalAccess ? 'Local access' : 'No imported coverage';
      const details = [status];
      if (nextShipment) {
        details.push(`next shipment via route ${nextShipment.id} (${nextShipment.turnsPerTrip * 2}-round round trip)`);
      } else if (!hasLocalAccess) {
        details.push('no active import route');
      }
      text(column, 'div', `lux-coverage-${idx}`, details.join(' · '), 'font-size:10px;color:#d4a;');
    }
  });

  if (unknownCount > 0) {
    text(supplies, 'div', 'discoverable-footer',
      `🔬 ${unknownCount} more resources will become visible as you research new technologies`,
      'font-size:12px;opacity:0.5;text-align:center;margin-top:8px;');
  }
  const policies = section('trade-supply-policies', 'policies-heading', 'Seller policies');
  const policiesBody = appendElement(policies, 'div', 'font-size:12px;opacity:0.85;');
  policiesBody.id = 'mp-policies-body';

  const onSelectUnit = callbacks.onSelectUnit
    ? (unitId: string) => {
        if (!isPanelActive()) return;
        callbacks.onSelectUnit?.(unitId);
      }
    : undefined;
  const onRouteControl = callbacks.onRouteControl
    ? (unitId: string, action: Parameters<NonNullable<MarketplaceCallbacks['onRouteControl']>>[1]) => {
        if (!isPanelActive()) return;
        callbacks.onRouteControl?.(unitId, action);
      }
    : undefined;
  routesSection.appendChild(buildPlayerRouteListSection(state, state.currentPlayer, onSelectUnit, onRouteControl));

  // #1509 MR12: seller controls. A policy exists per stored good; partners default closed, and the
  // protected reserve is subtracted from native free stock before any offer is derived.
  const partnerCivIds = [
    ...Object.keys(state.civilizations),
    ...Object.keys(state.minorCivs),
  ].filter(id => id !== state.currentPlayer
    && getCommercialPassagePermission(state, state.currentPlayer, id).allowed)
    .sort();
  const partnerName = (id: string) => {
    const major = state.civilizations[id];
    if (major) return major.name || id;
    const minor = state.minorCivs[id];
    return MINOR_CIV_DEFINITIONS.find(def => def.id === minor?.definitionId)?.name ?? id;
  };
  const policyDefs = RESOURCE_DEFINITIONS.filter(def =>
    viewerTechs.has(def.tech)
    && (reserveRows.has(resourceGoodId(def.id))
      || (def.type === 'luxury' && getResourceAccessBenefit(def).kind === 'happiness')));
  if (policyDefs.length === 0) {
    const empty = document.createElement('div');
    empty.textContent = 'No stored goods are revealed yet.';
    empty.style.cssText = 'opacity:0.6;padding:6px 0;';
    policiesBody.appendChild(empty);
  }
  const onSetResourcePolicy = callbacks.onSetResourcePolicy;
  for (const def of policyDefs) {
    const goodId = resourceGoodId(def.id);
    const policy = getCommerceResourcePolicy(state, state.currentPlayer, goodId);
    const isLuxury = def.type === 'luxury' && getResourceAccessBenefit(def).kind === 'happiness';
    const row = document.createElement('div');
    row.dataset.policyGood = goodId;
    row.style.cssText = 'background:rgba(255,255,255,0.04);border-radius:8px;padding:8px 10px;margin-bottom:8px;display:flex;flex-direction:column;gap:6px;';

    const title = document.createElement('div');
    title.style.cssText = 'font-weight:bold;color:#e8c170;';
    title.textContent = `${def.icon} ${def.name}`;
    row.appendChild(title);

    const reserveLabel = document.createElement('label');
    reserveLabel.style.cssText = 'display:flex;align-items:center;gap:8px;';
    reserveLabel.appendChild(document.createTextNode(isLuxury ? 'Foreign service slots' : 'Protected reserve'));
    const reserveInput = document.createElement('input');
    reserveInput.type = 'number';
    reserveInput.min = '0';
    reserveInput.step = '1';
    reserveInput.value = String(isLuxury ? (policy?.serviceAllotments ?? 0) : (policy?.protectedReserve ?? 0));
    if (isLuxury) reserveInput.dataset.policyService = goodId;
    else reserveInput.dataset.policyReserve = goodId;
    reserveInput.style.cssText = 'width:72px;min-height:44px;background:#222;color:inherit;border:1px solid #555;border-radius:4px;padding:4px;';
    reserveLabel.appendChild(reserveInput);
    row.appendChild(reserveLabel);

    if (partnerCivIds.length > 0) {
      const partners = document.createElement('div');
      partners.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
      for (const partnerId of partnerCivIds) {
        const label = document.createElement('label');
        label.style.cssText = 'display:flex;align-items:center;gap:4px;min-height:44px;';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = policy?.partnerCivIds.includes(partnerId) ?? false;
        checkbox.dataset.policyPartner = partnerId;
        label.appendChild(checkbox);
        label.appendChild(document.createTextNode(partnerName(partnerId)));
        partners.appendChild(label);
      }
      row.appendChild(partners);
    }

    const summary = document.createElement('div');
    summary.dataset.policySummary = goodId;
    summary.style.cssText = 'font-size:11px;opacity:0.7;';
    summary.textContent = policy
      ? isLuxury
        ? `${policy.partnerCivIds.length} partner${policy.partnerCivIds.length === 1 ? '' : 's'} · service ${policy.serviceAllotments ?? 0}`
        : `${policy.partnerCivIds.length} partner${policy.partnerCivIds.length === 1 ? '' : 's'} · reserve ${policy.protectedReserve}`
      : 'Exports closed';
    row.appendChild(summary);

    if (onSetResourcePolicy) {
      const save = createGameButton('Save policy', 'secondary');
      save.dataset.policySave = goodId;
      save.addEventListener('click', () => {
        if (!isPanelActive()) return;
        const checked = [...row.querySelectorAll<HTMLInputElement>('input[data-policy-partner]')]
          .filter(input => input.checked)
          .map(input => input.dataset.policyPartner ?? '')
          .filter(Boolean);
        const reserve = Number.parseInt(reserveInput.value, 10);
        onSetResourcePolicy({
          civId: state.currentPlayer,
          goodId,
          protectedReserve: isLuxury ? 0 : (Number.isSafeInteger(reserve) && reserve >= 0 ? reserve : 0),
          partnerCivIds: checked,
          ...(isLuxury ? { serviceAllotments: Number.isSafeInteger(reserve) && reserve >= 0 ? reserve : 0 } : {}),
        });
      });
      row.appendChild(save);
    }
    policiesBody.appendChild(row);
  }
  const onSetFuelConservation = callbacks.onSetFuelConservation;
  if (onSetFuelConservation) {
    const conservation = document.createElement('div');
    conservation.dataset.fuelConservation = 'true';
    conservation.style.cssText = 'margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,0.1);display:flex;gap:8px;align-items:center;flex-wrap:wrap;';
    const label = document.createElement('span');
    label.textContent = 'Fuel conservation:';
    conservation.appendChild(label);
    const current = getFuelConservationPolicy(state, state.currentPlayer);
    for (const policy of ['balanced', 'conserve'] as const) {
      const button = createGameButton(policy === 'balanced' ? 'Balanced' : 'Conserve', policy === current ? 'primary' : 'secondary');
      button.dataset.fuelPolicy = policy;
      button.setAttribute('aria-pressed', String(policy === current));
      button.addEventListener('click', () => {
        if (!isPanelActive()) return;
        onSetFuelConservation(policy);
      });
      conservation.appendChild(button);
    }
    policiesBody.appendChild(conservation);
  }

  container.appendChild(panel);
  wasConnected = panel.isConnected;
  close.addEventListener('click', () => {
    if (!isPanelActive()) return;
    panelState = 'closed';
    panel.remove();
    callbacks.onClose();
  });
  return panel;
}

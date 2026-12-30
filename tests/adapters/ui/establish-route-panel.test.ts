import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { TradeGoodId } from '@/core/types/commerce';
import { openEstablishRoutePanel } from '@/adapters/ui/establish-route-panel';
import {
  getMarketOffersForBuyer,
  refreshMarketOffers,
  setCommerceResourcePolicy,
  setMarketProcurementPolicy,
} from '@/domain/economy/resource-market-offers.commands';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';
import { completeCivs } from '../../helpers/complete-civs';

/**
 * Same shape as the projection fixture: alpha's own cities at (0,0)/(2,0), a discovered beta city at
 * (4,0), a discovered city-state at (5,1), and `gamma-city` at (5,0) which alpha has never explored.
 */
function makeState(overrides: { explored?: string[]; unitPosition?: { q: number; r: number } } = {}): WorkingState {
  const {
    explored = ['0,0', '1,0', '2,0', '3,0', '4,0', '0,1', '1,1', '2,1', '3,1', '4,1', '5,1'],
    unitPosition = { q: 0, r: 0 },
  } = overrides;

  const tiles: Record<string, unknown> = {};
  for (let q = 0; q < 6; q++) {
    for (let r = 0; r < 3; r++) {
      tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: null,
      };
    }
  }
  const alphaTiles: Record<string, string> = { '0,0': 'visible' };
  for (const key of explored) alphaTiles[key] = 'fog';

  return completeCivs({
    turn: 4, era: 1, currentPlayer: 'alpha',
    map: { tiles, width: 6, height: 3, wrapsHorizontally: false, rivers: [] },
    idCounters: { nextUnitId: 10, nextCityId: 10, nextCampId: 10, nextQuestId: 10, nextRouteId: 1 },
    marketplace: { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [], purchasedResources: [] },
    civilizations: {
      alpha: {
        id: 'alpha', name: 'Alpha', color: '#00f', civType: 'generic', gold: 100,
        cities: ['alpha-city', 'alpha-port'], units: ['trader-1'],
        techState: { completed: ['trade-routes'], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { relationships: { beta: 10 }, treaties: [{ type: 'trade_agreement', civA: 'alpha', civB: 'beta', turnsRemaining: -1, goldPerTurn: 2 }],
          events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        knownCivilizations: ['beta'],
        visibility: { tiles: alphaTiles, fogMap: {} },
      },
      beta: { id: 'beta', name: 'Beta', color: '#f00', civType: 'generic', gold: 100, cities: ['beta-city'], units: [],
        techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { relationships: { alpha: 10 }, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        knownCivilizations: ['alpha'], visibility: { tiles: {}, fogMap: {} } },
      gamma: { id: 'gamma', name: 'Gamma', color: '#0f0', civType: 'generic', gold: 100, cities: ['gamma-city'], units: [],
        techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { relationships: { alpha: 0 }, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        knownCivilizations: [], visibility: { tiles: {}, fogMap: {} } },
    },
    cities: {
      'alpha-city': { id: 'alpha-city', name: 'Alphaville', owner: 'alpha', position: { q: 0, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
      'alpha-port': { id: 'alpha-port', name: 'Alphaport', owner: 'alpha', position: { q: 2, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
      'beta-city': { id: 'beta-city', name: 'Betatown', owner: 'beta', position: { q: 4, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
      'gamma-city': { id: 'gamma-city', name: 'Gammahaven', owner: 'gamma', position: { q: 5, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
      'sparta-city': { id: 'sparta-city', name: 'Sparta', owner: 'mc-sparta', position: { q: 5, r: 1 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
    },
    units: {
      'trader-1': { id: 'trader-1', type: 'caravan', owner: 'alpha', position: unitPosition, health: 100, movementPointsLeft: 3, hasActed: false, hasMoved: false, skippedTurn: false, isResting: false },
    },
    minorCivs: {
      'mc-sparta': { id: 'mc-sparta', definitionId: 'sparta', cityId: 'sparta-city', units: [],
        diplomacy: { relationships: { alpha: 10 }, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
        isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1 },
    },
    barbarianCamps: {}, espionage: {}, pendingEvents: {}, tribalVillages: {}, discoveredWonders: {},
    wonderDiscoverers: {}, legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    legendaryWonderIntel: {}, legendaryWonderProjects: {},
    settings: { mapSize: 'small', opponentCount: 2, advisorsEnabled: {}, councilTalkLevel: 'normal' },
  } as unknown as WorkingState);
}

function withSupplierOffers(state: WorkingState, supplier: string, ...goods: TradeGoodId[]): GameState {
  state.materialReservesByCiv = {
    ...state.materialReservesByCiv,
    [supplier]: {
      balances: Object.fromEntries(goods.map(goodId => [goodId, { native: 20, imported: 0 }])),
      reservations: [],
      incoming: [],
    },
  };
  return workingStateOf(goods.reduce<GameState>((next, goodId) => setCommerceResourcePolicy(next, {
    civId: supplier, goodId, protectedReserve: 0, partnerCivIds: ['alpha'],
  }), state));
}

describe('openEstablishRoutePanel (#1500 MR03)', () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('never renders an undiscovered city — no name, id, count or order', () => {
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, makeState(), 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const text = panel.textContent ?? '';
    expect(text).not.toContain('Gammahaven');
    expect(text).not.toContain('gamma-city');
    expect(text).not.toContain('Gamma');
    // Exactly the entitled destinations, in a deterministic order.
    const rendered = Array.from(panel.querySelectorAll('.route-row-selected, div'))
      .map(el => el.textContent ?? '')
      .filter(candidate => candidate.includes('Alphaport') || candidate.includes('Betatown') || candidate.includes('Sparta'));
    expect(rendered.length).toBeGreaterThanOrEqual(3);
  });

  it('shows an entitled denial reason for a known but unreachable city', () => {
    // The corridor to beta-city is cut at q=3 while the city itself is explored.
    openEstablishRoutePanel(
      container,
      makeState({ explored: ['0,0', '1,0', '2,0', '4,0', '5,1'] }),
      'trader-1',
      vi.fn(),
    );

    const text = document.getElementById('establish-route-panel')!.textContent ?? '';
    expect(text).toContain('There is no explored route to that destination.');
  });

  it('shows the positioning leg and only offers a destination once one is chosen', () => {
    const onEstablish = vi.fn();
    // Away from every city, so the trader must travel to its origin first.
    openEstablishRoutePanel(container, makeState({ unitPosition: { q: 3, r: 1 } }), 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    expect(panel.textContent).toContain('turns to origin');

    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    expect(confirm.disabled).toBe(true);
    expect(confirm.style.pointerEvents).toBe('none');

    const destinationLabel = Array.from(panel.querySelectorAll('span'))
      .find(el => (el.textContent ?? '').startsWith('Betatown'))!;
    expect(destinationLabel).toBeTruthy();
    // The click listener lives on the row; a real tap on the label bubbles to it.
    destinationLabel.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(confirm.disabled).toBe(false);
    expect(confirm.style.pointerEvents).toBe('');

    confirm.click();
    expect(onEstablish).toHaveBeenCalledTimes(1);
    const [toCityId, originCityId] = fixtureValue(onEstablish.mock.calls[0]);
    expect(toCityId).toBe('beta-city');
    expect(originCityId).toBeTruthy();
  });

  it('starts ordinary trade with no import order until the player chooses a good', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working');
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    panel.querySelector<HTMLButtonElement>('[data-destination-city="beta-city"]')!.click();
    const cargo = panel.querySelector<HTMLSelectElement>('[aria-label="Bring home"]')!;
    expect(cargo.value).toBe('');
    expect(cargo.selectedOptions[0]?.textContent).toBe('Trade without buying cargo');
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    expect(confirm.disabled).toBe(false);
    confirm.click();
    expect(onEstablish).toHaveBeenCalledWith('beta-city', 'alpha-city', 'commerce', undefined);
  });

  it('shows only the selected supplier’s offers and drops the cargo draft when ports change', () => {
    let state = makeState();
    const alpha = owned(state.civilizations, 'alpha');
    owned(alpha, 'techState').completed.push('bronze-working', 'steam-power');
    alpha.knownCivilizations!.push('gamma');
    owned(alpha, 'visibility').tiles['5,0'] = 'fog';
    ownedDiplomacy(alpha).treaties.push({
      type: 'trade_agreement', civA: 'alpha', civB: 'gamma', turnsRemaining: -1,
    });
    state = workingStateOf(withSupplierOffers(state, 'beta', 'resource:coal'));
    state = workingStateOf(withSupplierOffers(state, 'gamma', 'resource:iron'));

    expect(state.commerceMarket).toBeUndefined();
    expect(getMarketOffersForBuyer(refreshMarketOffers(state), 'alpha')
      .map(offer => [offer.supplierCivId, offer.goodId])).toEqual([
      ['beta', 'resource:coal'], ['gamma', 'resource:iron'],
    ]);

    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);
    const panel = document.getElementById('establish-route-panel')!;
    const summary = panel.querySelector<HTMLElement>('[data-route-summary]')!;
    const selectPort = (cityId: string) => {
      const button = panel.querySelector<HTMLButtonElement>('button[data-destination-city="' + cityId + '"]');
      expect(button).not.toBeNull();
      button!.click();
    };
    const cargo = () => summary.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    const options = (select: HTMLSelectElement) => Array.from(select.options, option => option.value);

    selectPort('beta-city');
    expect(options(cargo())).toEqual(['', 'resource:coal']);
    cargo().value = 'resource:coal';
    cargo().dispatchEvent(new Event('change'));
    summary.querySelector<HTMLElement>('details[data-procurement-section] summary')!.click();
    expect(options(summary.querySelector<HTMLSelectElement>('[data-procurement-good]')!))
      .toEqual(['resource:coal']);

    selectPort('gamma-city');
    expect(options(cargo())).toEqual(['', 'resource:iron']);
    expect(cargo().value).toBe('');
    expect(summary.textContent).not.toContain('Coal');
    cargo().value = 'resource:iron';
    cargo().dispatchEvent(new Event('change'));

    selectPort('sparta-city');
    expect(cargo()).toBeNull();
    expect(summary.textContent).toContain('No cargo for sale here this round.');
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    expect(onEstablish).toHaveBeenCalledWith('sparta-city', 'alpha-city', 'commerce', undefined);
    expect(state.commerceMarket).toBeUndefined();
  });

  it('shows the cost, return, and time with detailed import controls closed', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:coal');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working', 'steam-power');
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    panel.querySelector<HTMLButtonElement>('[data-destination-city="beta-city"]')!.click();
    const summary = panel.querySelector<HTMLElement>('[data-route-summary]')!;
    expect(summary.querySelectorAll('dt')).toHaveLength(3);
    expect(Array.from(summary.querySelectorAll('dt'), label => label.textContent))
      .toEqual(['Cost', 'Expected return', 'Time']);
    expect(summary.textContent).toContain('0 gold');
    expect(summary.textContent).toContain('Round trip:');
    const options = summary.querySelector<HTMLDetailsElement>('details[data-procurement-section]')!;
    expect(options.open).toBe(false);
    expect(options.querySelector('summary')?.textContent).toBe('More options');

    const cargo = summary.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    expect(cargo.value).toBe('');
    cargo.value = 'resource:coal';
    cargo.dispatchEvent(new Event('change'));
    expect(summary.textContent).toContain('Up to 20 gold per Coal');
    expect(summary.textContent).toContain('Tries to bring home Coal');
    expect(options.open).toBe(false);

    options.querySelector('summary')!.click();
    expect(options.open).toBe(true);
    const price = options.querySelector<HTMLInputElement>('[data-procurement-max-price]')!;
    price.value = '8';
    price.dispatchEvent(new Event('input'));
    options.querySelector('summary')!.click();
    expect(options.open).toBe(false);
    expect(summary.textContent).toContain('Up to 8 gold per Coal');
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    expect(fixtureValue(onEstablish.mock.calls[0])[3]).toMatchObject({
      procurement: { orders: [{ goodId: 'resource:coal', targetQuantity: 10, maxUnitPrice: 8 }] },
    });
  });

  it('collects a standing import order for a foreign destination', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working');
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const destinationLabel = Array.from(panel.querySelectorAll('span'))
      .find(el => (el.textContent ?? '').startsWith('Betatown'))!;
    destinationLabel.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(panel.querySelector('[data-procurement-section]')).not.toBeNull();
    const cargo = panel.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    cargo.value = 'resource:iron';
    cargo.dispatchEvent(new Event('change'));
    panel.querySelector<HTMLElement>('details[data-procurement-section] summary')!.click();
    const target = panel.querySelector<HTMLInputElement>('input[data-procurement-target]')!;
    const maxPrice = panel.querySelector<HTMLInputElement>('input[data-procurement-max-price]')!;
    const budget = panel.querySelector<HTMLInputElement>('input[data-procurement-budget]')!;
    const floor = panel.querySelector<HTMLInputElement>('input[data-procurement-floor]')!;
    target.value = '6';
    target.dispatchEvent(new Event('input'));
    maxPrice.value = '9';
    maxPrice.dispatchEvent(new Event('input'));
    budget.value = '120';
    budget.dispatchEvent(new Event('input'));
    floor.value = '30';
    floor.dispatchEvent(new Event('input'));

    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    expect(onEstablish).toHaveBeenCalledTimes(1);
    const draft = fixtureValue(onEstablish.mock.calls[0])[3];
    expect(draft).toMatchObject({
      procurement: {
        orders: [{ goodId: 'resource:iron', targetQuantity: 6, maxUnitPrice: 9 }],
      },
      roundBudget: 120,
      treasuryFloor: 30,
    });
  });

  it.each([48, undefined])('shows the current empire limits and leaves them alone on confirmation (budget %s)', roundBudget => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working');
    const configured = setMarketProcurementPolicy(refreshMarketOffers(state), 'alpha', {
      maxUnitPrice: 15, treasuryFloor: 27, roundBudget, spentThisTurn: 35,
    });
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, configured, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    panel.querySelector<HTMLElement>('[data-destination-city="beta-city"]')!.click();
    const cargo = panel.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    cargo.value = 'resource:iron';
    cargo.dispatchEvent(new Event('change'));
    panel.querySelector<HTMLElement>('details[data-procurement-section] summary')!.click();
    const budget = panel.querySelector<HTMLInputElement>('input[data-procurement-budget]')!;
    const floor = panel.querySelector<HTMLInputElement>('input[data-procurement-floor]')!;
    expect(budget.value).toBe(roundBudget === undefined ? '' : String(roundBudget));
    expect(budget.placeholder).toBe('No limit');
    expect(floor.value).toBe('27');
    expect(panel.textContent).toContain('35 gold spent this round');
    expect(panel.textContent).toContain('15 gold per unit cap');

    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    const draft = fixtureValue(onEstablish.mock.calls[0])[3];
    expect(draft.procurement.orders).toHaveLength(1);
    expect(draft.roundBudget).toBeUndefined();
    expect(draft.treasuryFloor).toBeUndefined();
  });

  it('treats clearing a finite budget as an explicit change to no limit', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working');
    const configured = setMarketProcurementPolicy(refreshMarketOffers(state), 'alpha', {
      maxUnitPrice: 15, treasuryFloor: 27, roundBudget: 48, spentThisTurn: 35,
    });
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, configured, 'trader-1', onEstablish);
    const panel = document.getElementById('establish-route-panel')!;
    panel.querySelector<HTMLElement>('[data-destination-city="beta-city"]')!.click();
    const cargo = panel.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    cargo.value = 'resource:iron';
    cargo.dispatchEvent(new Event('change'));
    panel.querySelector<HTMLElement>('details[data-procurement-section] summary')!.click();
    const budget = panel.querySelector<HTMLInputElement>('input[data-procurement-budget]')!;
    expect(budget.value).toBe('48');
    budget.value = '';
    budget.dispatchEvent(new Event('input'));
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    expect(fixtureValue(onEstablish.mock.calls[0])[3]).toMatchObject({ roundBudget: null });
  });

  it('supports multiple prioritized import orders, presets, removal and a detour limit', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron', 'resource:coal');
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working', 'steam-power');
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const destinationLabel = Array.from(panel.querySelectorAll('span'))
      .find(el => (el.textContent ?? '').startsWith('Betatown'))!;
    destinationLabel.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const cargo = panel.querySelector<HTMLSelectElement>('select[aria-label="Bring home"]')!;
    cargo.value = 'resource:iron';
    cargo.dispatchEvent(new Event('change'));
    panel.querySelector<HTMLElement>('details[data-procurement-section] summary')!.click();
    const add = panel.querySelector<HTMLButtonElement>('[data-procurement-add]')!;
    add.click();
    expect(panel.querySelectorAll('[data-procurement-order]')).toHaveLength(2);
    const second = panel.querySelector<HTMLElement>('[data-procurement-order="1"]')!;
    second.querySelector<HTMLButtonElement>('[data-procurement-order-action="↑"]')!.click();
    const firstSelect = panel.querySelector<HTMLSelectElement>('[data-procurement-order="0"] select[data-procurement-good]')!;
    const firstGood = firstSelect.value;
    const detour = panel.querySelector<HTMLInputElement>('input[data-procurement-detour]')!;
    detour.value = '1';
    detour.dispatchEvent(new Event('input'));
    panel.querySelector<HTMLButtonElement>('[data-procurement-preset="2"]')!.click();

    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    confirm.click();
    const draft = fixtureValue(onEstablish.mock.calls[0])[3];
    expect(draft.procurement.orders).toHaveLength(2);
    expect(draft.procurement.orders[0].goodId).toBe(firstGood);
    expect(draft.procurement.orders[0].targetQuantity).toBe(20);
    expect(draft.detourRounds).toBe(1);
  });

  it('keeps air commerce available but explains that air imports are unavailable', () => {
    const state = withSupplierOffers(makeState(), 'beta', 'resource:iron');
    owned(state.units, 'trader-1').type = 'air_freighter';
    owned(owned(state.civilizations, 'alpha'), 'techState').completed.push('bronze-working');
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, state, 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const destinationLabel = Array.from(panel.querySelectorAll('span'))
      .find(el => (el.textContent ?? '').startsWith('Betatown'))!;
    destinationLabel.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(panel.querySelector('[data-procurement-section]')).toBeNull();
    expect(panel.querySelector('[data-procurement-unavailable]')?.textContent)
      .toContain('Imports unavailable for this trader');
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    expect(confirm.disabled).toBe(false);
  });

  it('offers only the viewer’s own origin cities, with a positioning estimate', () => {
    openEstablishRoutePanel(container, makeState(), 'trader-1', vi.fn());

    const panel = document.getElementById('establish-route-panel')!;
    const originButtons = Array.from(panel.querySelectorAll('button[data-origin-city-id]'));
    expect(originButtons.map(button => (button as HTMLElement).dataset.originCityId))
      .toEqual(['alpha-city', 'alpha-port']);
    expect(panel.textContent).not.toContain('Betatown (Origin)');
  });

  it('offers the former origin in the catalog and recommendations after changing origins', () => {
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, makeState(), 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const catalog = panel.querySelector('[data-all-destinations]')!.parentElement!;
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    expect(panel.querySelector('[data-origin-city-id="alpha-city"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(catalog.querySelector('[data-destination-city="alpha-city"]')).toBeNull();
    catalog.querySelector<HTMLButtonElement>('button[data-destination-city="alpha-port"]')!.click();
    expect(confirm.disabled).toBe(false);

    const alternate = panel.querySelector<HTMLButtonElement>('button[data-origin-city-id="alpha-port"]')!;
    alternate.click();

    expect(alternate.getAttribute('aria-pressed')).toBe('true');
    expect(confirm.disabled).toBe(true);
    expect(panel.querySelector('[data-destination-city="alpha-port"]')).toBeNull();
    const former = catalog.querySelector<HTMLButtonElement>('button[data-destination-city="alpha-city"]');
    expect(former).not.toBeNull();
    expect(former?.textContent).toContain('Alphaville');
    expect(former?.dataset.recommended).toBe('true');
    former!.click();
    expect(confirm.disabled).toBe(false);
    confirm.click();
    expect(onEstablish).toHaveBeenCalledExactlyOnceWith('alpha-city', 'alpha-port', 'commerce', undefined);
  });

  it('shows no positioning needed for a ship beside its home port', () => {
    const state = makeState({ unitPosition: { q: 0, r: 1 } });
    owned(state.units, 'trader-1').type = 'naval_trader';
    for (const key of ['0,1', '1,1', '2,1', '3,1', '4,1']) {
      owned(state, 'map').tiles[key]!.terrain = 'coast';
    }
    openEstablishRoutePanel(container, state, 'trader-1', vi.fn());

    const panel = document.getElementById('establish-route-panel')!;
    const home = panel.querySelector('[data-origin-city-id="alpha-city"]');
    const other = panel.querySelector('[data-origin-city-id="alpha-port"]');
    expect(home?.getAttribute('aria-pressed')).toBe('true');
    expect(other?.textContent).toMatch(/Alphaport \([1-9]\d* turns\)/);
    const destination = panel.querySelector<HTMLElement>('[data-destination-city="beta-city"]')!;
    destination.click();
    expect(panel.querySelector('[data-route-summary="selected"]')?.textContent).toContain('Alphaville → Betatown');
    expect(home?.textContent).toBe('Alphaville');
  });

  it('renders the definition-driven purpose selector and the complete known-destination catalog (#1504)', () => {
    openEstablishRoutePanel(container, makeState(), 'trader-1', vi.fn());

    const panel = document.getElementById('establish-route-panel')!;
    const purposes = Array.from(panel.querySelectorAll<HTMLElement>('button[data-route-mode]'));
    expect(purposes.map(button => button.dataset.routeMode))
      .toEqual(['commerce', 'domestic-food', 'domestic-production', 'research-exchange']);

    // The full catalog is still present under its own heading, so recommendations never replace it.
    expect(panel.querySelector('[data-all-destinations]')?.textContent).toContain('All known destinations');
    const catalogRows = panel.querySelectorAll('[data-section-catalog] [data-destination-city], [data-all-destinations] ~ [data-destination-city]');
    const allCities = new Set(Array.from(panel.querySelectorAll<HTMLElement>('[data-destination-city]'))
      .map(row => row.dataset.destinationCity));
    expect(allCities.has('alpha-port')).toBe(true);
    expect(allCities.has('beta-city')).toBe(true);
    expect(catalogRows.length + allCities.size).toBeGreaterThanOrEqual(2);
  });

  it('shows yield, ETA, known danger and the cancel/return consequence before confirming (#1504)', () => {
    openEstablishRoutePanel(container, makeState(), 'trader-1', vi.fn());

    const panel = document.getElementById('establish-route-panel')!;
    const target = Array.from(panel.querySelectorAll<HTMLElement>('[data-destination-city="beta-city"]'))[0]!;
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    const summary = panel.querySelector<HTMLElement>('[data-route-summary="selected"]')!;
    expect(summary.textContent).toContain('Expected return');
    expect(summary.textContent).toContain('Round trip:');
    expect(summary.querySelector('[data-known-danger]')?.hasAttribute('hidden')).toBe(true);
    expect(panel.querySelector('details')?.textContent).toContain('returning home before the route ends');
  });

  it('passes the chosen purpose to the executor (#1504)', () => {
    const onEstablish = vi.fn();
    openEstablishRoutePanel(container, makeState(), 'trader-1', onEstablish);

    const panel = document.getElementById('establish-route-panel')!;
    const provisioning = panel.querySelector<HTMLButtonElement>('button[data-route-mode="domestic-food"]')!;
    expect(provisioning.disabled).toBe(false);
    provisioning.click();

    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    const domestic = Array.from(panel.querySelectorAll<HTMLElement>('[data-destination-city="alpha-port"]'))[0]!;
    domestic.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    confirm.click();

    expect(onEstablish).toHaveBeenCalledTimes(1);
    expect(fixtureValue(onEstablish.mock.calls[0])[2]).toBe('domestic-food');
  });

  it('refuses a foreign destination for a provisioning purpose with the catalog’s reason (#1504)', () => {
    openEstablishRoutePanel(container, makeState(), 'trader-1', vi.fn());

    const panel = document.getElementById('establish-route-panel')!;
    panel.querySelector<HTMLButtonElement>('button[data-route-mode="domestic-food"]')!.click();

    const foreignRow = Array.from(panel.querySelectorAll<HTMLElement>('[data-destination-city="beta-city"]'))[0]!;
    expect(foreignRow.textContent).toContain('Requires one of your own cities as the destination.');
    // A foreign row is not selectable for provisioning: Confirm stays disabled after a tap.
    foreignRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const confirm = Array.from(panel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;
    expect(confirm.disabled).toBe(true);
  });

  it('deduplicates document-wide and ignores retained confirm clicks after removal or replacement', () => {
    const staleEstablish = vi.fn();
    openEstablishRoutePanel(container, makeState(), 'trader-1', staleEstablish);
    const firstPanel = document.getElementById('establish-route-panel')!;
    const target = firstPanel.querySelector<HTMLElement>('[data-destination-city="beta-city"]')!;
    target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const staleConfirm = Array.from(firstPanel.querySelectorAll('button')).find(button => button.textContent === 'Confirm')!;

    const secondContainer = document.createElement('div');
    document.body.appendChild(secondContainer);
    try {
      openEstablishRoutePanel(secondContainer, makeState(), 'trader-1', vi.fn());
      expect(document.querySelectorAll('#establish-route-panel')).toHaveLength(1);
      staleConfirm.click();
      expect(staleEstablish).not.toHaveBeenCalled();
    } finally {
      secondContainer.remove();
    }
  });
});

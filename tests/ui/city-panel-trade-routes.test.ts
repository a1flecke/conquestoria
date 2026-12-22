import { fixtureValue } from '../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCityPanel } from '../helpers/city-panel';
import { createUnit, resetUnitTurn } from '@/systems/unit-lifecycle';
import { makeWonderPanelFixture } from './helpers/wonder-panel-fixture';
import type { GameState, HexCoord } from '@/core/types';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

// Trade Routes Overhaul (#553 MR4/4) — City panel Trade Routes section.

afterEach(() => {
  document.body.innerHTML = '';
});

function baseCallbacks() {
  return {
    onBuild: () => {},
    onOpenWonderPanel: () => {},
    onClose: () => {},
  };
}

describe('city-panel Trade Routes section', () => {
  it('hides the section without research or existing routes', () => {
    const { container, city, state } = makeWonderPanelFixture();
    // Fixture's default completedTechs (['philosophy', 'sacred-sites']) does not include trade-routes.

    const panel = createCityPanel(container, city, state, baseCallbacks());

    expect(panel.querySelector('[data-section="trade-routes"]')).toBeNull();
  });

  it('shows the always-visible help text once trade-routes is researched', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]');
    expect(section).toBeTruthy();
    expect(section!.textContent).toContain('Train a trade unit, then use Establish Route to start a new route.');
  });

  it('shows "No active routes from this city" and capacity 0/1 when the city has no outgoing routes', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.marketplace = { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] };

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('No active routes from this city.');
    expect(section.textContent).toContain('Route capacity: 0/1');
  });

  it('prompts to train Caravan for a land-only (non-coastal) city with tech but no idle trade unit', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.marketplace = { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] };

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('Train Caravan to start a new route.');
    expect(section.textContent).not.toContain('Naval Trader');
  });

  it('prompts to train Naval Trader (in addition to Caravan) for a coastal city once colonial-trade is researched', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes', 'colonial-trade');
    state.marketplace = { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] };
    // Make city's own tile coastal (city-river sits at 2,2 — neighbor 3,2 becomes ocean).
    const oceanCoord: HexCoord = { q: 3, r: 2 };
    owned(state, 'map').tiles['3,2'] = {
      coord: oceanCoord, terrain: 'ocean', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('Naval Trader');
  });

  it('renders active outgoing routes via the shared trade-route-presentation helper, and shows correct capacity usage', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    (state.cities[city.id] as { name: string }).name = 'Rome';
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1 }],
    };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...city.position },
      health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    } as never;

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('Rome → Ostia');
    expect(section.textContent).toContain('round trip 2 rounds');
    expect(section.textContent).toContain('Route capacity: 1/1');
    expect(section.textContent).not.toContain('No active routes');
  });

  it('clicking a route row with a committed unit calls onSelectUnit with the unit id', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    (state.cities[city.id] as { name: string }).name = 'Rome';
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1 }],
    };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...city.position },
      health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    } as never;
    const onSelectUnit = vi.fn();

    const panel = createCityPanel(container, city, state, { ...baseCallbacks(), onSelectUnit });

    const label = Array.from(panel.querySelectorAll('span, button')).find(el => el.textContent === 'Rome → Ostia');
    expect(label).toBeTruthy();
    label!.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onSelectUnit).toHaveBeenCalledWith('caravan1');
  });

  it('the route row also has a keyboard-reachable button that selects the unit exactly once (#1459)', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    (state.cities[city.id] as { name: string }).name = 'Rome';
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1 }],
    };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...city.position },
      health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    } as never;
    const onSelectUnit = vi.fn();
    const panel = createCityPanel(container, city, state, { ...baseCallbacks(), onSelectUnit });

    const button = panel.querySelector<HTMLButtonElement>('button[aria-label="Select the trade unit on Rome → Ostia"]');
    expect(button).toBeTruthy();
    button!.click();
    // The button's click must not bubble to the row's pointer shortcut and select twice.
    expect(onSelectUnit).toHaveBeenCalledTimes(1);
    expect(onSelectUnit).toHaveBeenCalledWith('caravan1');
  });

  it('shows an idle trade unit with an Establish Route button, and clicking it calls the same onEstablishRoute callback path used by selected-unit-info', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.marketplace = { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...city.position },
      health: 100, movementPointsLeft: 3,
    } as never;
    const onEstablishRoute = vi.fn();

    const panel = createCityPanel(container, city, state, { ...baseCallbacks(), onEstablishRoute });

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('ready to establish a route');
    const btn = Array.from(section.querySelectorAll('button')).find(b => b.textContent === 'Establish Route');
    expect(btn).toBeTruthy();
    btn!.click();
    expect(onEstablishRoute).toHaveBeenCalledWith('caravan1');
  });

  it('shows when a spent local trader will be ready without prompting the player to train another', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    const trader = {
      ...createUnit('caravan', city.owner, city.position, state.idCounters),
      hasActed: true,
      movementPointsLeft: 0,
    };
    state.units[trader.id] = trader;
    const onEstablishRoute = vi.fn();
    const render = () => createCityPanel(container, city, state, { ...baseCallbacks(), onEstablishRoute })
      .querySelector('[data-section="trade-routes"]')!;
    const getEstablishButton = (section: Element) => Array.from(section.querySelectorAll('button'))
      .find(button => button.textContent === 'Establish Route');

    const spentSection = render();
    expect(spentSection.textContent).toContain('Route capacity: 0/1');
    expect(getEstablishButton(spentSection)).toBeUndefined();
    expect(spentSection.textContent).toContain('Caravan can establish a route next turn');
    expect(spentSection.textContent).not.toContain('Train Caravan to start a new route.');

    state.units[trader.id] = resetUnitTurn(trader);
    const readySection = render();
    expect(readySection.textContent).toContain('Caravan ready to establish a route');
    getEstablishButton(readySection)!.click();
    expect(onEstablishRoute).toHaveBeenCalledExactlyOnceWith(trader.id);
  });

  it('lets the owner manage an existing route before the technology unlocks new routes', () => {
    const { container, city, state } = makeWonderPanelFixture();
    expect(fixtureValue(state.civilizations.player).techState.completed).not.toContain('trade-routes');
    city.buildings.push('bank');
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1 }],
    };
    state.units['caravan1'] = {
      ...createUnit('caravan', 'player', { ...city.position }, state.idCounters),
      id: 'caravan1', health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    };
    state.units['idle-caravan'] = { ...state.units.caravan1, id: 'idle-caravan', committedToRouteId: undefined };
    const onRouteControl = vi.fn();

    const panel = createCityPanel(container, city, state, { ...baseCallbacks(), onRouteControl, onEstablishRoute: vi.fn() });
    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('Route capacity: 1/2');
    expect(section.textContent).toContain('Research Trade Routes to start new routes.');
    expect(Array.from(section.querySelectorAll('button')).some(button => button.textContent === 'Establish Route')).toBe(false);

    const pause = section.querySelector<HTMLButtonElement>('[data-action="route-pause"]');
    expect(pause).toBeTruthy();
    expect(panel.querySelector('[data-action="route-cancel-and-return"]')).toBeTruthy();
    pause!.click();
    expect(onRouteControl).toHaveBeenCalledWith('route-1', 'pause');
  });

  it('shows a paused route as earning nothing and offers Resume instead of Pause (#1502)', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1, paused: true }],
    };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...city.position },
      health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    } as never;

    const panel = createCityPanel(container, city, state, { ...baseCallbacks(), onRouteControl: vi.fn() });

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('earning 0 · paused');
    expect(section.querySelector('[data-action="route-resume"]')).toBeTruthy();
    expect(section.querySelector('[data-action="route-pause"]')).toBeNull();
  });

  it('does not offer an "Establish Route" button for an idle trade unit that resolves to a different (nearer) city — the panel must stay locally coherent, not empire-wide', () => {
    const { container, city, state } = makeWonderPanelFixture();
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.marketplace = { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] };
    // Second player-owned city, far from city-river, with its own capacity.
    state.cities['city-far'] = {
      ...structuredClone(city),
      id: 'city-far',
      name: 'Farhaven',
      position: { q: 5, r: 5 },
      buildings: [],
    };
    fixtureValue(state.civilizations.player).cities.push('city-far');
    // Idle unit sits exactly on city-far's tile — resolveFromCity resolves it to
    // city-far (path length 1), not city-river (no connected path through the
    // fixture's sparse tile map).
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { q: 5, r: 5 },
      health: 100, movementPointsLeft: 3,
    } as never;

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).not.toContain('ready to establish a route');
    expect(Array.from(section.querySelectorAll('button')).find(b => b.textContent === 'Establish Route')).toBeUndefined();
    // Falls back to the "train a new unit" prompt since no idle unit resolves here.
    expect(section.textContent).toContain('Train Caravan to start a new route.');
  });

  /**
   * #1503 MR06: a real major-civ blockade ring around `cityId` (two combat warships within radius 2,
   * one adjacent, no defender contesting). The city's tile must be coastal for the blockade to form.
   */
  function blockadeCity(state: GameState, blockaderId: string, cityId: string): void {
    const target = state.cities[cityId]!;
    // Make the city coastal: one neighbour becomes ocean.
    const coastal: HexCoord = { q: target.position.q + 1, r: target.position.r };
    owned(state, 'map').tiles[`${coastal.q},${coastal.r}`] = {
      coord: coastal, terrain: 'ocean', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    } as never;
    ownedDiplomacy(fixtureValue(state.civilizations[blockaderId])).atWarWith = [
      ...new Set([...fixtureValue(state.civilizations[blockaderId]).diplomacy.atWarWith, target.owner]),
    ];
    ownedDiplomacy(fixtureValue(state.civilizations[target.owner])).atWarWith = [
      ...new Set([...fixtureValue(state.civilizations[target.owner]).diplomacy.atWarWith, blockaderId]),
    ];
    const ring: HexCoord[] = [{ ...target.position }, coastal];
    ring.forEach((position, index) => {
      const id = `${blockaderId}-warship-${index}`;
      state.units[id] = {
        id, type: 'galley', owner: blockaderId, position, health: 100,
        movementPointsLeft: 3, hasActed: false, hasMoved: false, isResting: false,
      } as never;
      fixtureValue(state.civilizations[blockaderId]).units.push(id);
    });
  }

  function playerRoute(state: GameState, cityId: string, toCityId: string): void {
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: cityId, toCityId, goldPerTrip: 10, turnsPerTrip: 1 }],
    };
    state.units['caravan1'] = {
      id: 'caravan1', type: 'caravan', owner: 'player', position: { ...state.cities[cityId]!.position },
      health: 100, movementPointsLeft: 3, committedToRouteId: 'route-1', routeDirection: 'outbound',
    } as never;
  }

  it('shows the entitled blockade reason on a route whose own endpoint is blockaded (#1503)', () => {
    const { container, city, state } = makeWonderPanelFixture();
    const cityRival = city;
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'player', name: 'Ostia' } as never;
    playerRoute(state, cityRival.id, 'city-rival');
    // The player's own origin city is blockaded by a rival fleet: the owner is entitled to know.
    blockadeCity(state, 'rival', cityRival.id);

    const panel = createCityPanel(container, cityRival, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('earning 0 · blockaded');
    const notice = section.querySelector('[data-entitled-danger="blockade"]');
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain('Blockaded');
  });

  it('never names a blockade of a foreign endpoint to the viewer (#1503)', () => {
    const { container, city, state } = makeWonderPanelFixture();
    state.cities['city-rival'] = { ...state.cities['city-rival'], owner: 'rival', name: 'Ostia' } as never;
    playerRoute(state, city.id, 'city-rival');
    // The destination (rival's city) is blockaded — a fact the player cannot see. The row must report
    // the interruption without naming the cause, and render no entitled danger notice.
    blockadeCity(state, 'player', 'city-rival');

    const panel = createCityPanel(container, city, state, baseCallbacks());

    const section = panel.querySelector('[data-section="trade-routes"]')!;
    expect(section.textContent).toContain('earning 0 · service interrupted');
    expect(section.textContent).not.toContain('blockaded');
    expect(section.querySelector('[data-entitled-danger]')).toBeNull();
  });

  it('#553 MR4/4 hot-seat regression — a route another civ receives (toCityId) does not show as that civ\'s own outgoing route', () => {
    const { container, city, state } = makeWonderPanelFixture();
    // Player A's city (city-river) sends a route to rival's city (city-rival).
    owned(fixtureValue(state.civilizations.player), 'techState').completed.push('trade-routes');
    owned(fixtureValue(state.civilizations.rival), 'techState').completed.push('trade-routes');
    state.marketplace = {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
      tradeRoutes: [{ id: 'route-1', fromCityId: city.id, toCityId: 'city-rival', goldPerTrip: 10, turnsPerTrip: 1 }],
    };

    // Player A's own panel: city-river is fromCityId — shows the route.
    const panelA = createCityPanel(container, city, state, baseCallbacks());
    const sectionA = panelA.querySelector('[data-section="trade-routes"]')!;
    expect(sectionA.textContent).not.toContain('No active routes from this city.');

    document.body.innerHTML = '';
    const container2 = document.createElement('div');
    document.body.appendChild(container2);

    // Switch current player to rival and render rival's destination city panel — must
    // NOT show the route as its own outgoing route (city-rival is toCityId, not
    // fromCityId).
    state.currentPlayer = 'rival';
    const rivalCity = state.cities['city-rival'];
    const panelB = createCityPanel(container2, fixtureValue(rivalCity), state, baseCallbacks());
    const sectionB = panelB.querySelector('[data-section="trade-routes"]')!;
    expect(sectionB.textContent).toContain('No active routes from this city.');
  });
});

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { buildDesktopOutlinerModel, createDesktopOutliner } from '@/adapters/ui/desktop-outliner';

function buildFixtureState() {
  const base = createHotSeatGame(
    {
      playerCount: 2,
      players: [
        { slotId: 'player-1', name: 'Rome', civType: 'romans', isHuman: true },
        { slotId: 'player-2', name: 'Egypt', civType: 'egyptians', isHuman: true },
      ],
      mapSize: 'small',
    },
    '193201',
  );

  const civIds = Object.keys(base.civilizations);
  const p1 = civIds[0]!;
  const p2 = civIds[1]!;

  return {
    p1,
    p2,
    state: {
      ...base,
      currentPlayer: p1,
      cities: {
        'city-rome-idle': {
          id: 'city-rome-idle',
          name: 'Roma',
          owner: p1,
          position: { q: 2, r: 2 },
          population: 4,
          food: 0,
          foodNeeded: 20,
          buildings: [],
          productionQueue: [],
          productionProgress: 0,
          ownedTiles: [{ q: 2, r: 2 }],
          workedTiles: [{ q: 2, r: 2 }],
          focus: 'balanced' as const,
          maturity: 'town' as const,
          unrestLevel: 0 as const,
          unrestTurns: 0,
          spyUnrestBonus: 0,
        },
        'city-rome-busy': {
          id: 'city-rome-busy',
          name: 'Ostia',
          owner: p1,
          position: { q: 4, r: 2 },
          population: 3,
          food: 0,
          foodNeeded: 20,
          buildings: [],
          productionQueue: ['granary'],
          productionProgress: 5,
          ownedTiles: [{ q: 4, r: 2 }],
          workedTiles: [{ q: 4, r: 2 }],
          focus: 'balanced' as const,
          maturity: 'town' as const,
          unrestLevel: 0 as const,
          unrestTurns: 0,
          spyUnrestBonus: 0,
        },
        'city-egypt-secret': {
          id: 'city-egypt-secret',
          name: 'Thebes',
          owner: p2,
          position: { q: 10, r: 10 },
          population: 5,
          food: 0,
          foodNeeded: 20,
          buildings: [],
          productionQueue: [],
          productionProgress: 0,
          ownedTiles: [{ q: 10, r: 10 }],
          workedTiles: [{ q: 10, r: 10 }],
          focus: 'balanced' as const,
          maturity: 'town' as const,
          unrestLevel: 0 as const,
          unrestTurns: 0,
          spyUnrestBonus: 0,
        },
      },
      units: {
        'unit-p1-ready': {
          id: 'unit-p1-ready',
          type: 'warrior' as const,
          owner: p1,
          position: { q: 2, r: 3 },
          movementPointsLeft: 2,
          health: 85,
          experience: 0,
          hasMoved: false,
          hasActed: false,
          isResting: false,
        },
        'unit-p1-fortified': {
          id: 'unit-p1-fortified',
          type: 'archer' as const,
          owner: p1,
          position: { q: 3, r: 2 },
          movementPointsLeft: 0,
          health: 100,
          experience: 0,
          hasMoved: true,
          hasActed: true,
          isResting: false,
          isFortified: true,
        },
        'unit-p2-secret': {
          id: 'unit-p2-secret',
          type: 'scout' as const,
          owner: p2,
          position: { q: 10, r: 11 },
          movementPointsLeft: 3,
          health: 100,
          experience: 0,
          hasMoved: false,
          hasActed: false,
          isResting: false,
        },
      },
    },
  };
}

describe('desktop-outliner', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('filters owned cities and units by attention, cities, units, and all', () => {
    const { state, p1 } = buildFixtureState();

    const attention = buildDesktopOutlinerModel(state, p1, 'attention');
    expect(attention.cityRows.map(c => c.id)).toEqual(['city-rome-idle']);
    expect(attention.unitRows.map(u => u.id)).toEqual(['unit-p1-ready']);
    expect(attention.attentionCount).toBe(2);
    expect(attention.totalCityCount).toBe(2);
    expect(attention.totalUnitCount).toBe(2);

    const citiesOnly = buildDesktopOutlinerModel(state, p1, 'cities');
    expect(citiesOnly.cityRows.map(c => c.id)).toEqual(['city-rome-idle', 'city-rome-busy']);
    expect(citiesOnly.unitRows).toEqual([]);

    const unitsOnly = buildDesktopOutlinerModel(state, p1, 'units');
    expect(unitsOnly.cityRows).toEqual([]);
    expect(unitsOnly.unitRows.map(u => u.id)).toEqual(['unit-p1-ready', 'unit-p1-fortified']);

    const all = buildDesktopOutlinerModel(state, p1, 'all');
    expect(all.cityRows).toHaveLength(2);
    expect(all.unitRows).toHaveLength(2);
  });

  it('toggles visibility, switches filters, invokes row callbacks, and closes on Escape', () => {
    const { state } = buildFixtureState();
    const onSelectCity = vi.fn();
    const onSelectUnit = vi.fn();
    const onVisibilityChange = vi.fn();
    const outliner = createDesktopOutliner({ onSelectCity, onSelectUnit, onVisibilityChange });
    document.body.appendChild(outliner.element);

    expect(outliner.isOpen()).toBe(false);
    expect(outliner.toggle(state)).toBe(true);
    expect(outliner.isOpen()).toBe(true);
    expect(onVisibilityChange).toHaveBeenLastCalledWith(true);

    const cityBtn = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-city-id="city-rome-idle"]');
    expect(cityBtn?.textContent).toContain('Roma');
    cityBtn!.click();
    expect(onSelectCity).toHaveBeenCalledWith('city-rome-idle', { q: 2, r: 2 });

    const unitBtn = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-unit-id="unit-p1-ready"]');
    expect(unitBtn?.textContent).toContain('85 HP');
    unitBtn!.click();
    expect(onSelectUnit).toHaveBeenCalledWith('unit-p1-ready', { q: 2, r: 3 });

    const allFilter = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-filter="all"]')!;
    allFilter.click();
    expect(allFilter.getAttribute('aria-pressed')).toBe('true');
    expect(outliner.element.querySelector('[data-outliner-city-id="city-rome-busy"]')).not.toBeNull();
    expect(outliner.element.querySelector('[data-outliner-unit-id="unit-p1-fortified"]')).not.toBeNull();

    outliner.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(outliner.isOpen()).toBe(false);
    expect(onVisibilityChange).toHaveBeenLastCalledWith(false);
  });

  it('shows only the active hot-seat viewer cities and units without leaking other seats', () => {
    const { state, p2 } = buildFixtureState();
    const outliner = createDesktopOutliner({ onSelectCity: vi.fn(), onSelectUnit: vi.fn() });
    document.body.appendChild(outliner.element);

    outliner.open(state);
    expect(outliner.element.textContent).toContain('Roma');
    expect(outliner.element.textContent).not.toContain('Thebes');

    outliner.render({ ...state, currentPlayer: p2 });
    expect(outliner.element.textContent).toContain('Thebes');
    expect(outliner.element.textContent).not.toContain('Roma');
    expect(outliner.element.textContent).not.toContain('Ostia');
  });

  it('offers a Show All button when the attention queue is empty', () => {
    const { state } = buildFixtureState();
    const calmState = {
      ...state,
      cities: {
        'city-rome-busy': state.cities['city-rome-busy']!,
      },
      units: {
        'unit-p1-fortified': state.units['unit-p1-fortified']!,
      },
    };
    const outliner = createDesktopOutliner({ onSelectCity: vi.fn(), onSelectUnit: vi.fn() });
    document.body.appendChild(outliner.element);

    outliner.open(calmState);
    expect(outliner.element.textContent).toContain('All caught up for this turn.');
    const showAll = Array.from(outliner.element.querySelectorAll('button'))
      .find(btn => btn.textContent === 'Show All');
    expect(showAll).toBeDefined();
    showAll!.click();
    expect(outliner.getFilter()).toBe('all');
    expect(outliner.element.querySelector('[data-outliner-city-id="city-rome-busy"]')).not.toBeNull();
  });

  it('refreshes state without emitting duplicate onVisibilityChange(true) when open() is called while already open', () => {
    const { state, p2 } = buildFixtureState();
    const onVisibilityChange = vi.fn();
    const outliner = createDesktopOutliner({
      onSelectCity: vi.fn(),
      onSelectUnit: vi.fn(),
      onVisibilityChange,
    });
    document.body.appendChild(outliner.element);

    outliner.open(state);
    expect(onVisibilityChange).toHaveBeenCalledTimes(1);
    expect(onVisibilityChange).toHaveBeenLastCalledWith(true);

    outliner.open({ ...state, currentPlayer: p2 });
    expect(onVisibilityChange).toHaveBeenCalledTimes(1);
    expect(outliner.element.textContent).toContain('Thebes');
  });

  it('ignores retained row clicks after rerender or close', () => {
    const { state, p2 } = buildFixtureState();
    const onSelectCity = vi.fn();
    const onSelectUnit = vi.fn();
    const outliner = createDesktopOutliner({ onSelectCity, onSelectUnit });
    document.body.appendChild(outliner.element);

    outliner.open(state);
    const staleCityBtn = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-city-id="city-rome-idle"]')!;
    const staleUnitBtn = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-unit-id="unit-p1-ready"]')!;

    outliner.render({ ...state, currentPlayer: p2 });
    staleCityBtn.click();
    staleUnitBtn.click();
    expect(onSelectCity).not.toHaveBeenCalled();
    expect(onSelectUnit).not.toHaveBeenCalled();

    const p2CityBtn = outliner.element.querySelector<HTMLButtonElement>('[data-outliner-city-id="city-egypt-secret"]')!;
    outliner.close();
    p2CityBtn.click();
    expect(onSelectCity).not.toHaveBeenCalled();
  });
});

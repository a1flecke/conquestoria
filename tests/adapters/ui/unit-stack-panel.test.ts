import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import type { Unit } from '@/core/types';
import { renderUnitStackPanel } from '@/adapters/ui/unit-stack-panel';

function unit(id: string, type: Unit['type'], overrides: Partial<Unit> = {}): Unit {
  return {
    id,
    type,
    owner: 'player',
    position: { q: 2, r: 1 },
    movementPointsLeft: 2,
    health: 100,
    experience: 0,
    hasMoved: false,
    hasActed: false,
    isResting: false,
    ...overrides,
  };
}

function stateWithStack(): WorkingState {
  return {
    currentPlayer: 'player',
    turn: 3,
    era: 1,
    map: { width: 10, height: 10, wrapsHorizontally: false, tiles: {}, rivers: [] },
    units: {
      warrior: unit('warrior', 'warrior'),
      worker: unit('worker', 'worker', { movementPointsLeft: 0 }),
      scout: unit('scout', 'scout', { movementPointsLeft: 3 }),
    },
    cities: {
      city: {
        id: 'city',
        name: 'Roma',
        owner: 'player',
        position: { q: 2, r: 1 },
        population: 2,
        food: 0,
        foodNeeded: 10,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 2, r: 1 }],
        grid: [],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      player: { id: 'player', name: 'Player', color: '#4a90d9', units: ['warrior', 'worker', 'scout'], cities: ['city'] },
    },
  } as unknown as WorkingState;
}

describe('unit stack panel', () => {
  it('renders every stacked unit and keeps spent units reachable', () => {
    const container = document.createElement('div');

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['warrior', 'worker', 'scout'], {
      onSelectUnit: () => {},
    }, { selectedUnitId: 'warrior' });

    const rows = Array.from(container.querySelectorAll('[data-unit-stack-item]'));
    expect(rows.map(row => row.getAttribute('data-unit-id'))).toEqual(['warrior', 'scout', 'worker']);
    expect(container.textContent).toContain('3 units at Roma');
    expect(container.textContent).toContain('Warrior');
    expect(container.textContent).toContain('Scout');
    expect(container.textContent).toContain('Worker');
    expect(container.textContent).toContain('Spent');
  });

  it('fires onSelectUnit with the clicked unit id', () => {
    const container = document.createElement('div');
    let selected: string | null = null;

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['warrior', 'worker', 'scout'], {
      onSelectUnit: unitId => { selected = unitId; },
    });

    (container.querySelector('[data-unit-id="worker"]') as HTMLButtonElement).click();

    expect(selected).toBe('worker');
  });

  it('#1807 — labels a unit with an unspent Seize grant "Moment granted", not "Spent"', () => {
    const state = stateWithStack();
    state.units.warrior = unit('warrior', 'warrior', {
      hasActed: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: state.turn },
    });
    const container = document.createElement('div');

    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['warrior', 'worker'], {
      onSelectUnit: () => {},
    });

    // The granted warrior's own row carries the Moment label (the worker stays "Spent").
    const warriorRow = container.querySelector('[data-unit-id="warrior"]')!;
    expect(warriorRow.textContent).toContain('Moment granted');
    expect(warriorRow.textContent).not.toContain('Spent');
  });

  it('#1807 — the Moment label ends once the grant is spent or stale', () => {
    const spent = stateWithStack();
    spent.units.warrior = unit('warrior', 'warrior', {
      hasActed: true,
      movementPointsLeft: 0,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: spent.turn, spent: true },
    });
    const spentContainer = document.createElement('div');
    renderUnitStackPanel(spentContainer, spent, { q: 2, r: 1 }, ['warrior'], { onSelectUnit: () => {} });
    expect(spentContainer.textContent).not.toContain('Moment granted');
    expect(spentContainer.textContent).toContain('Spent');

    const stale = stateWithStack();
    stale.units.warrior = unit('warrior', 'warrior', {
      hasActed: true,
      movementPointsLeft: 1,
      seizeGrantedBy: { generalDefinitionId: 'gen_hannibal', turn: stale.turn - 1 },
    });
    const staleContainer = document.createElement('div');
    renderUnitStackPanel(staleContainer, stale, { q: 2, r: 1 }, ['warrior'], { onSelectUnit: () => {} });
    expect(staleContainer.textContent).not.toContain('Moment granted');
  });

  it('renders a friendly city action for city stacks', () => {
    const container = document.createElement('div');
    let openedCity: string | null = null;

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['warrior', 'worker'], {
      onSelectUnit: () => {},
      onOpenCity: cityId => { openedCity = cityId; },
    });

    const cityButton = container.querySelector('[data-stack-action="open-city"]') as HTMLButtonElement;
    expect(cityButton.textContent).toContain('Open Roma');
    cityButton.click();
    expect(openedCity).toBe('city');
  });

  it('shows XP and veterancy for each stacked unit', () => {
    const state = stateWithStack();
    state.units.warrior = { ...fixtureValue(state.units.warrior), experience: 25 };
    const container = document.createElement('div');

    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['warrior'], {
      onSelectUnit: () => {},
    });

    expect(container.textContent).toContain('Veteran');
    expect(container.textContent).toContain('XP 25');
  });

  it('shows no veterancy for a unit that cannot fight (#1692)', () => {
    const container = document.createElement('div');

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['worker'], {
      onSelectUnit: () => {},
    });

    expect(container.textContent).not.toContain('XP');
    expect(container.textContent).not.toContain('Recruit');
  });

  it('does not render loaded cargo even if the caller passes its id', () => {
    const state = stateWithStack();
    state.units.transport = unit('transport', 'transport', { movementPointsLeft: 3, cargoUnitIds: ['cargo'] });
    state.units.cargo = unit('cargo', 'warrior', { transportId: 'transport' });
    const container = document.createElement('div');

    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['transport', 'cargo'], {
      onSelectUnit: () => {},
    });

    const rows = Array.from(container.querySelectorAll('[data-unit-stack-item]'));
    expect(rows.map(row => row.getAttribute('data-unit-id'))).toEqual(['transport']);
    expect(container.textContent).toContain('Transport');
    expect(container.textContent).not.toContain('Warrior');
  });

  it('missile_submarine description drops the launch claim when superweapons is off (#545 MR7)', () => {
    const state = stateWithStack();
    state.units.sub = unit('sub', 'missile_submarine', { movementPointsLeft: 3 });
    (state as any).settings = { superweapons: 'off' };
    const container = document.createElement('div');

    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['sub'], {
      onSelectUnit: () => {},
    });

    expect(container.textContent).not.toMatch(/launch|warhead|4 hexes/i);
    expect(container.textContent).toContain('coastal city');
  });
});

describe('#974 Hold Siege status', () => {
  it('labels a unit holding a siege distinctly from auto-explore and from Spent', () => {
    const state = stateWithStack();
    state.units.warrior = unit('warrior', 'warrior', {
      automation: { mode: 'hold-siege', cityId: 'athens', startedTurn: 4 },
    });

    const container = document.createElement('div');
    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['warrior'], {
      onSelectUnit: () => {},
    }, { selectedUnitId: 'warrior' });

    expect(container.textContent).toContain('Holding siege');
    expect(container.textContent).not.toContain('Auto-explore');
  });

  it('#1932: uses 44px touch-safe controls and highlights the selected unit row', () => {
    const state = stateWithStack();
    const container = document.createElement('div');
    renderUnitStackPanel(container, state, { q: 2, r: 1 }, ['warrior', 'worker'], {
      onSelectUnit: () => {},
    }, { selectedUnitId: 'warrior' });

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close unit stack"]')!;
    expect(closeBtn.textContent).toBe('✕');
    expect(closeBtn.style.minHeight).toBe('44px');
    expect(closeBtn.style.minWidth).toBe('44px');

    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-unit-stack-item]'));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.type).toBe('button');
      expect(row.style.minHeight).toBe('44px');
    }
    const selectedRow = rows.find(r => r.dataset.unitId === 'warrior')!;
    expect(selectedRow.style.borderColor).toBeTruthy();
  });

  it('ignores retained close, city, and unit buttons after close or re-render replacement', () => {
    const container = document.createElement('div');
    const selected: string[] = [];
    const openedCities: string[] = [];
    let closeCalls = 0;

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['warrior', 'worker'], {
      onSelectUnit: unitId => selected.push(unitId),
      onOpenCity: cityId => openedCities.push(cityId),
      onClose: () => { closeCalls++; },
    });

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close unit stack"]')!;
    const cityBtn = container.querySelector<HTMLButtonElement>('[data-stack-action="open-city"]')!;
    const unitBtn = container.querySelector<HTMLButtonElement>('[data-unit-id="worker"]')!;

    closeBtn.click();
    closeBtn.click();
    cityBtn.click();
    unitBtn.click();

    expect(closeCalls).toBe(1);
    expect(openedCities).toEqual([]);
    expect(selected).toEqual([]);

    const staleSelected: string[] = [];
    const staleCities: string[] = [];
    let staleCloses = 0;
    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['warrior', 'worker'], {
      onSelectUnit: unitId => staleSelected.push(unitId),
      onOpenCity: cityId => staleCities.push(cityId),
      onClose: () => { staleCloses++; },
    });
    const staleCloseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close unit stack"]')!;
    const staleCityBtn = container.querySelector<HTMLButtonElement>('[data-stack-action="open-city"]')!;
    const staleUnitBtn = container.querySelector<HTMLButtonElement>('[data-unit-id="warrior"]')!;

    renderUnitStackPanel(container, stateWithStack(), { q: 2, r: 1 }, ['scout'], {
      onSelectUnit: () => {},
    });

    staleCloseBtn.click();
    staleCityBtn.click();
    staleUnitBtn.click();

    expect(staleCloses).toBe(0);
    expect(staleCities).toEqual([]);
    expect(staleSelected).toEqual([]);
  });
});

import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createCityPanel } from '../../helpers/city-panel';
import { EventBus } from '@/kernel/event-bus';
import type { City, GameState } from '@/core/types';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { getProductionCostForCivItem } from '@/domain/cities/city-production-cost.queries';
import { beginCityMaterialOccurrence } from '@/domain/production/city-materials.commands';
import { removeCityProductionItem, reorderCityProduction } from '@/domain/cities/production-queue.commands';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { collectText, makeWonderPanelFixture } from './helpers/wonder-panel-fixture';
import { describeHeadChangeLoss, describeProductionDecision, headChangeConfirmLabel } from '@/adapters/ui/production-decision-copy';
import { getProductionDecision } from '@/systems/production-decision';
import { simTimeout } from '../../helpers/sim-timeout';
import { owned } from '../../helpers/owned-state';

const cb = () => ({ onBuild: () => {}, onOpenWonderPanel: () => {}, onClose: () => {} });

function click(element: Element | null | undefined): void {
  expect(element).toBeTruthy();
  element!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

function fixture() {
  const { container, city, state } = makeWonderPanelFixture();
  owned(state.civilizations, state.currentPlayer).gold = 5000;
  city.productionQueue = [];
  city.productionProgress = 0;
  const production = calculateProjectedCityYields(state, city.id).production;
  return { container, city, state, production };
}

/** An item the city cannot finish in one turn at its fixture production. */
function slowItem(state: GameState, cityId: string, production: number): string {
  const id = ['workshop', 'granary', 'library', 'marketplace'].find(candidate =>
    getProductionCostForCivItem(state, state.currentPlayer, cityId, candidate) > production * 2);
  expect(id, 'fixture needs an item costing more than two turns of production').toBeTruthy();
  return id!;
}

describe('city panel: rush-buy explanation (production-decision arc)', () => {
  // 1.9 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('tells the player an item the city finishes next turn does not need gold, but keeps Buy available', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = ['warrior'];
    city.productionProgress = Math.max(0, getProductionCostForCivItem(state, state.currentPlayer, city.id, 'warrior') - production);
    const onRush = vi.fn(() => state);

    const panel = createCityPanel(container, city, state, { ...cb(), onRushBuyActiveProduction: onRush });

    const note = panel.querySelector('[data-rush-note]')!;
    expect(note.textContent).toBe('This city is expected to finish this item next turn without spending gold. Buying now completes it immediately.');
    const button = panel.querySelector<HTMLButtonElement>('[data-rush-buy]')!;
    expect(button.disabled).toBe(false); // legal actions stay available
    click(button);
    expect(onRush).toHaveBeenCalledWith(city.id, 0);
    // The same decision the note came from is what the simulation then does: the city really finishes it.
    expect(getProductionDecision(state, state.currentPlayer, city.id, { productionPerTurn: production })!.finishesThisTurn).toBe(true);
  }, simTimeout(927));

  it('says how many turns a purchase saves when production would take longer', () => {
    const { container, city, state, production } = fixture();
    const item = slowItem(state, city.id, production);
    city.productionQueue = [item];
    const decision = getProductionDecision(state, state.currentPlayer, city.id, { productionPerTurn: production })!;
    expect(decision.rush.turnsSaved).toBeGreaterThanOrEqual(2);

    const panel = createCityPanel(container, city, state, { ...cb(), onRushBuyActiveProduction: () => state });

    expect(panel.querySelector('[data-rush-note]')!.textContent)
      .toBe(`Buying now finishes this about ${decision.rush.turnsSaved} turns sooner than waiting.`);
  });

  it('shows no redundancy note when the purchase is disabled for treasury reasons (its own reason stands)', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = ['warrior'];
    city.productionProgress = 7;
    owned(state.civilizations, state.currentPlayer).gold = 0;
    void production;

    const panel = createCityPanel(container, city, state, { ...cb(), onRushBuyActiveProduction: () => state });

    expect(panel.querySelector('[data-rush-note]')).toBeNull();
    expect(panel.querySelector<HTMLButtonElement>('[data-rush-buy]')!.disabled).toBe(true);
  });

  it('rejects a stale Buy button and completes the item from the refreshed button', () => {
    const { container, city, state, production } = fixture();
    const item = slowItem(state, city.id, production);
    city.productionQueue = [item];
    let current = state;

    const panel = createCityPanel(container, city, state, {
      ...cb(),
      onRushBuyActiveProduction: (cityId, expectedOccurrence) => {
        const result = rushBuyActiveProduction(current, current.currentPlayer, cityId, new EventBus(), { expectedOccurrence });
        if (result.ok) current = workingStateOf(result.state);
        return current;
      },
    });

    const oldButton = panel.querySelector<HTMLButtonElement>('[data-rush-buy]')!;
    expect(oldButton.disabled).toBe(false);
    current = workingStateOf(beginCityMaterialOccurrence(current, city.id));
    const replacement = current;
    click(oldButton);
    expect(current).toBe(replacement);
    expect(fixtureValue(current.cities[city.id]).productionQueue).toEqual([item]);

    const refreshedButton = container.querySelector<HTMLButtonElement>('[data-rush-buy]')!;
    expect(refreshedButton).not.toBe(oldButton);
    expect(refreshedButton.disabled).toBe(false);
    click(refreshedButton);

    expect(current.cities[city.id]!.productionQueue).toEqual([]);
    expect(fixtureValue(current.civilizations[current.currentPlayer]).gold).toBeLessThan(5000);
  });
});

describe('city panel: queue-head change consequence', () => {
  function queued() {
    const f = fixture();
    f.city.productionQueue = ['warrior', 'workshop', 'granary'];
    f.city.productionProgress = 6;
    return f;
  }

  it('warns, with the real number, beside the item that would replace the active one', () => {
    const { container, city, state } = queued();
    const panel = createCityPanel(container, city, state, cb());

    const warning = panel.querySelector('[data-queue-index="1"] [data-head-change-warning]')!;
    expect(warning.textContent).toBe('Moving this to the front replaces the current project and loses 6 stored production.');
    expect(panel.querySelector('[data-queue-index="2"] [data-head-change-warning]')).toBeNull();
  });

  it('does not warn when nothing is stored', () => {
    const { container, city, state } = queued();
    city.productionProgress = 0;
    const panel = createCityPanel(container, city, state, cb());
    expect(panel.querySelector('[data-head-change-warning]')).toBeNull();
  });

  it('needs a second, explicit tap before erasing stored production, then performs the real reorder', () => {
    const { container, city, state } = queued();
    let current = state;
    const onMove = vi.fn((cityId: string, from: number, to: number) => {
      const target = current.cities[cityId]!;
      current = { ...current, cities: { ...current.cities, [cityId]: reorderCityProduction(target, from, to) } };
      return current;
    });
    createCityPanel(container, city, state, { ...cb(), onMoveQueueItem: onMove });

    const up = () => container.querySelector<HTMLButtonElement>('[data-queue-action="up"][data-queue-index="1"]')!;
    click(up());
    expect(onMove).not.toHaveBeenCalled(); // armed, not committed
    expect(up().textContent).toBe(headChangeConfirmLabel(6));
    expect(current.cities[city.id]!.productionProgress).toBe(6);

    click(up());
    expect(onMove).toHaveBeenCalledWith(city.id, 1, 0);
    expect(current.cities[city.id]!.productionQueue[0]).toBe('workshop');
    expect(current.cities[city.id]!.productionProgress).toBe(0); // exactly the loss the warning named
  });

  it('reordering behind the active item is a single tap and keeps progress', () => {
    const { container, city, state } = queued();
    let current = state;
    const onMove = vi.fn((cityId: string, from: number, to: number) => {
      const target = current.cities[cityId]!;
      current = { ...current, cities: { ...current.cities, [cityId]: reorderCityProduction(target, from, to) } };
      return current;
    });
    createCityPanel(container, city, state, { ...cb(), onMoveQueueItem: onMove });

    click(container.querySelector('[data-queue-action="up"][data-queue-index="2"]'));

    expect(onMove).toHaveBeenCalledWith(city.id, 2, 1);
    expect(current.cities[city.id]!.productionQueue).toEqual(['warrior', 'granary', 'workshop']);
    expect(current.cities[city.id]!.productionProgress).toBe(6);
  });

  it('removing a queued (non-active) item is a single tap and keeps progress', () => {
    const { container, city, state } = queued();
    let current = state;
    createCityPanel(container, city, state, {
      ...cb(),
      onRemoveQueueItem: (cityId, index) => {
        current = { ...current, cities: { ...current.cities, [cityId]: removeCityProductionItem(current.cities[cityId]!, index) } };
        return current;
      },
    });

    click(container.querySelector('[data-queue-action="remove"][data-queue-index="1"]'));

    expect(current.cities[city.id]!.productionQueue).toEqual(['warrior', 'granary']);
    expect(current.cities[city.id]!.productionProgress).toBe(6);
  });
});

describe('city panel: overflow, estimates and conversion honesty', () => {
  it('shows production carried over while the queue is empty, and only then (#1426)', () => {
    const { container, city, state } = fixture();
    city.productionQueue = [];
    city.productionProgress = 17;
    const waiting = createCityPanel(container, city, state, cb());
    expect(waiting.querySelector('[data-stored-production]')!.textContent)
      .toBe('17 production carried over is waiting and will go into the next item you build.');

    city.productionProgress = 0;
    expect(createCityPanel(container, city, state, cb()).querySelector('[data-stored-production]')).toBeNull();

    city.productionQueue = ['warrior'];
    city.productionProgress = 17; // queued: the active item shows its own progress instead
    expect(createCityPanel(container, city, state, cb()).querySelector('[data-stored-production]')).toBeNull();
  });

  it('explains carried surplus only when the city would actually produce more than the item needs', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = ['warrior'];
    city.productionProgress = 0;
    const cost = getProductionCostForCivItem(state, state.currentPlayer, city.id, 'warrior');
    const panel = createCityPanel(container, city, state, cb());
    const note = panel.querySelector('[data-overflow-note]');
    if (production > cost) {
      expect(note!.textContent).toContain(`About ${production - cost} production`);
      expect(note!.textContent).toContain('will carry over to whatever you build next');
    } else {
      expect(note).toBeNull(); // no surplus => no warning
    }
  });

  it('with surplus it says the surplus carries; stored progress above one turn is named as lost, with 3D Printing gold (#1426)', () => {
    const { container, city, state } = fixture();
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = 0;
    const cost = getProductionCostForCivItem(state, state.currentPlayer, city.id, 'warrior');
    // Force a surplus by storing almost the whole cost.
    city.productionProgress = cost - 1;

    const carried = createCityPanel(container, city, state, cb());
    const carriedNote = carried.querySelector('[data-overflow-note]')!.textContent!;
    expect(carriedNote).toContain('will carry over to the next item in the queue');
    expect(carriedNote).not.toMatch(/lost/);

    // Stored well beyond the item: the one-turn cap forfeits it. Without 3D Printing the note says how to use it ...
    city.productionProgress = cost + 25;
    const forfeit = createCityPanel(container, city, state, cb()).querySelector('[data-overflow-note]')!.textContent!;
    expect(forfeit).toContain('about 25 stored production will be lost');
    expect(forfeit).toContain('Build something bigger');

    // ... and with it, names the gold.
    owned(owned(state.civilizations, state.currentPlayer), 'techState').completed.push('3d-printing');
    city.productionProgress = getProductionCostForCivItem(state, state.currentPlayer, city.id, 'warrior') + 25;
    const withTech = createCityPanel(container, city, state, cb());
    expect(withTech.querySelector('[data-overflow-note]')!.textContent).toContain('3D Printing turns it into about 6 gold');
  });

  it('labels turns remaining as an estimate and never shows an ETA for a locked city', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = [slowItem(state, city.id, production)];
    const open = createCityPanel(container, city, state, cb());
    expect(collectText(open)).toContain('(estimate from current production)');

    city.unrestLevel = 2; // production locked
    const locked = createCityPanel(container, city, state, cb());
    expect(locked.querySelector('[data-production-stalled]')!.textContent)
      .toContain('Production is paused in this city right now');
    expect(collectText(locked)).toContain('∞ turns remaining');
  });

  it('idle conversion: a selected mode is described as paused while something is queued', () => {
    const { container, city, state } = fixture();
    city.idleProduction = 'gold';
    city.productionQueue = ['warrior'];
    const queuedPanel = createCityPanel(container, city, state, cb());
    expect(queuedPanel.querySelector('[data-idle-dormant]')!.textContent).toContain('paused while something is queued');

    city.productionQueue = [];
    const emptyPanel = createCityPanel(container, city, state, cb());
    expect(emptyPanel.querySelector('[data-idle-dormant]')).toBeNull();
  });

  it('follow-up timings never say a covered item starts in 0 turns', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = getProductionCostForCivItem(state, state.currentPlayer, city.id, 'warrior');
    void production;
    const panel = createCityPanel(container, city, state, cb());
    expect(collectText(panel)).not.toContain('Starts in 0 turns');
  });
});

describe('hot seat: the panel reads only its owner', () => {
  it('the decision for another civ asking about this city is empty, so nothing of it can render', () => {
    const { city, state } = fixture();
    city.productionQueue = ['warrior'];
    expect(getProductionDecision(state, 'rival', city.id)).toBeNull();
  });

  it('shows the active player\'s own city numbers regardless of who else is in the game', () => {
    const { container, city, state, production } = fixture();
    city.productionQueue = [slowItem(state, city.id, production)];
    state.civilizations.rival ??= { ...fixtureValue(state.civilizations[state.currentPlayer]), id: 'rival' };
    const before = collectText(createCityPanel(container, city, state, cb()));
    owned(state.civilizations, 'rival').gold = 99999; // a rival's treasury must not move this panel
    const after = collectText(createCityPanel(container, city, state, cb()));
    expect(after).toBe(before);
  });
});

describe('production-decision copy', () => {
  it('says nothing for an empty decision and names real numbers otherwise', () => {
    expect(describeProductionDecision(null)).toEqual({ rushNote: null, overflowNote: null, stalledNote: null });
    expect(describeHeadChangeLoss(0)).toBeNull();
    expect(describeHeadChangeLoss(42)).toBe('Moving this to the front replaces the current project and loses 42 stored production.');
    expect(headChangeConfirmLabel(42)).toBe('Lose 42?');
  });
});

// Keep the City type referenced so a fixture shape change fails loudly here rather than silently.
export type _CityShape = Pick<City, 'productionQueue' | 'productionProgress' | 'idleProduction'>;

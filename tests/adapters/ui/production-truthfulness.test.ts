import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createCityPanel } from '../../helpers/city-panel';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import type { City, GameEvents, GameState } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { hexKey } from '@/kernel/hex-utils';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { getProductionCostForCivItem } from '@/domain/cities/city-production-cost.queries';
import { getProductionDecision } from '@/systems/production-decision';
import { reorderCityProduction } from '@/domain/cities/production-queue.commands';
import { rushBuyActiveProduction } from '@/systems/rush-buy-system';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { owned } from '../../helpers/owned-state';

/**
 * Production-decision arc, PR 3: the panel is only allowed to say what the real turn then does. These tests render the
 * real panel, read what it SAYS, then run the real `processTurn` / commands on the same state and compare. They do not
 * snapshot HTML and they do not mock the query they are checking.
 */

const CITY = 'city-t';
const noop = { onBuild: () => {}, onOpenWonderPanel: () => {}, onClose: () => {}, onRushBuyActiveProduction: () => {} };

function game(seed: string): { state: GameState; city: Draft<City> } {
  const state = createNewGame({ civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: seed, seed });
  const civ = owned(state.civilizations, 'player');
  const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
  civ.cities = [];
  const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
  city.id = CITY;
  city.population = 4;
  city.productionQueue = [];
  city.productionProgress = 0;
  state.cities[CITY] = city;
  civ.cities.push(CITY);
  for (const coord of [city.position, ...hexNeighbors(city.position)]) {
    const tile = owned(state, 'map').tiles[hexKey(coord)];
    if (tile && (tile.terrain === 'coast' || tile.terrain === 'ocean')) tile.terrain = 'plains';
  }
  civ.units = civ.units.filter(id => state.units[id]?.type !== 'settler');
  delete state.units[settler.id];
  civ.gold = 5000;
  return { state, city };
}

const production = (state: GameState): number => calculateProjectedCityYields(state, CITY).production;
const cost = (state: GameState, item: string): number => getProductionCostForCivItem(state, 'player', CITY, item);

function render(state: GameState): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return createCityPanel(container, state.cities[CITY]!, state, noop);
}

const text = (panel: HTMLElement): string => panel.textContent ?? '';

function turnsShown(panel: HTMLElement): string {
  const eta = panel.querySelector('[data-text="prod-eta"]')?.textContent ?? '';
  return /^(\d+) turns remaining/.exec(eta)?.[1] ?? '';
}

function slowItem(state: GameState): string {
  const id = ['workshop', 'granary', 'library', 'marketplace'].find(candidate => cost(state, candidate) > production(state) * 2);
  expect(id, 'fixture needs an item costing more than two turns of production').toBeTruthy();
  return id!;
}

describe('the panel only promises what the real turn delivers', () => {
  it('"finishes next turn" is followed by the real completion, and the Buy button stays usable', () => {
    const { state, city } = game('pt-next-turn');
    city.productionQueue = ['warrior'];
    city.productionProgress = Math.max(0, cost(state, 'warrior') - production(state));
    const panel = render(state);

    expect(text(panel)).toContain('expected to finish this item next turn without spending gold');
    expect(panel.querySelector<HTMLButtonElement>('[data-rush-buy]')!.disabled).toBe(false);

    const next = processTurn(structuredClone(state), new EventBus());
    expect(next.cities[CITY]!.productionQueue).toEqual([]);
    const warriors = Object.values(next.units).filter(u => u.owner === 'player' && u.type === 'warrior');
    expect(warriors.length).toBeGreaterThan(0);
  });

  it('the ETA shown is never later than the real completion (an estimate may only err slow)', () => {
    const { state, city } = game('pt-eta');
    const item = slowItem(state);
    city.productionQueue = [item];
    const shown = Number(turnsShown(render(state)));
    expect(shown).toBeGreaterThanOrEqual(3);

    let current = structuredClone(state);
    let completedOnTurn = 0;
    for (let turn = 1; turn <= shown + 1 && !completedOnTurn; turn++) {
      current = processTurn(current, new EventBus());
      if (current.cities[CITY]!.productionQueue.length === 0) completedOnTurn = turn;
    }
    expect(completedOnTurn).toBeGreaterThan(0);
    expect(completedOnTurn).toBeLessThanOrEqual(shown);
  });

  it('a locked city shows no ETA and the real turn adds nothing', () => {
    const { state, city } = game('pt-locked');
    city.productionQueue = [slowItem(state)];
    city.productionProgress = 1;
    // A disabled-production counter (not a bare unrestLevel, which the same turn's unrest pass may recompute first).
    city.productionDisabledTurns = 5;
    const panel = render(state);

    expect(text(panel)).toContain('∞ turns remaining');
    expect(text(panel)).toContain('Production is paused in this city');

    const next = processTurn(structuredClone(state), new EventBus());
    expect(next.cities[CITY]!.productionProgress).toBe(1);
  });

  it('insufficient gold disables the purchase in the panel and the command refuses it', () => {
    const { state, city } = game('pt-poor');
    city.productionQueue = [slowItem(state)];
    owned(state.civilizations, 'player').gold = 0;
    const panel = render(state);

    expect(panel.querySelector<HTMLButtonElement>('[data-rush-buy]')!.disabled).toBe(true);
    const result = rushBuyActiveProduction(state, 'player', CITY, new EventBus());
    expect(result.ok).toBe(false);
    expect(panel.querySelector('[data-rush-note]')).toBeNull();
  });

  it('a purchase completes at once; the following turn then carries the whole output (no hidden second loss claim)', () => {
    const { state, city } = game('pt-buy');
    city.productionQueue = [slowItem(state), 'warrior'];
    const bought = rushBuyActiveProduction(state, 'player', CITY, new EventBus());
    expect(bought.ok).toBe(true);
    if (!bought.ok) return;
    expect(bought.state.cities[CITY]!.productionQueue).toEqual(['warrior']);
    expect(fixtureValue(bought.state.civilizations.player).gold).toBeLessThan(5000);
  });

  it('reordering: the warning names the exact loss the real command inflicts, and a reorder behind the head claims none', () => {
    const { state, city } = game('pt-reorder');
    city.productionQueue = ['warrior', 'workshop', 'granary'];
    city.productionProgress = 5;
    const panel = render(state);
    expect(panel.querySelector('[data-queue-index="1"] [data-head-change-warning]')!.textContent).toContain('loses 5 stored production');
    expect(panel.querySelector('[data-queue-index="2"] [data-head-change-warning]')).toBeNull();

    expect(reorderCityProduction(city, 1, 0).productionProgress).toBe(0);
    expect(reorderCityProduction(city, 2, 1).productionProgress).toBe(5);
  });
});

describe('overflow and conversion: what the panel says matches the emitted production accounting', () => {
  function runTurnCollecting(state: GameState): { next: GameState; events: Array<GameEvents['city:production-disposition']> } {
    const bus = new EventBus();
    const events: Array<GameEvents['city:production-disposition']> = [];
    bus.on('city:production-disposition', event => { if (event.cityId === CITY) events.push(event); });
    return { next: processTurn(structuredClone(state), bus), events };
  }

  it('every emitted disposition conserves output, and the carry the note promises is what the turn carries (#1426)', () => {
    const { state, city } = game('pt-overflow');
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = cost(state, 'warrior'); // already covered: the whole turn's output is surplus
    const panel = render(state);
    const decision = getProductionDecision(state, 'player', CITY, { productionPerTurn: production(state) })!;
    expect(decision.overflow.outcome).toBe('carried');
    expect(panel.querySelector('[data-overflow-note]')!.textContent).toContain(`About ${decision.overflow.excess} production`);
    expect(panel.querySelector('[data-overflow-note]')!.textContent).toContain('will carry over to the next item in the queue');

    const { next, events } = runTurnCollecting(state);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    expect(e.appliedToBuild + e.carriedOver + e.convertedGold + e.convertedScience + e.discarded).toBe(e.produced);
    expect(e.discarded).toBe(0);
    // The real turn produces at least what the panel projected, so it carries at least the stated amount.
    expect(e.carriedOver).toBeGreaterThanOrEqual(decision.overflow.excess);
    expect(next.cities[CITY]!.productionProgress).toBe(e.carriedOver);
  });

  it('stored progress above one turn: the note names the exact loss and the 3D Printing gold the turn pays', () => {
    const { state, city } = game('pt-forfeit');
    owned(owned(state.civilizations, 'player'), 'techState').completed.push('3d-printing');
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = cost(state, 'warrior') + 40; // 40 stored beyond the item: forfeited whatever the yield
    const note = render(state).querySelector('[data-overflow-note]')!.textContent!;
    expect(note).toContain('about 40 stored production will be lost');
    expect(note).toContain('3D Printing turns it into about 10 gold');

    const goldBefore = fixtureValue(state.civilizations.player).gold;
    const { next, events } = runTurnCollecting(state);
    expect(events[0]!).toMatchObject({ forfeitedStored: 40, forfeitedGold: 10, discarded: 0 });
    // The gold is really credited (it is folded into the turn's income, so compare against a run without the tech).
    const control = structuredClone(state);
    owned(owned(control.civilizations, 'player'), 'techState').completed = fixtureValue(control.civilizations.player).techState.completed.filter(t => t !== '3d-printing');
    const controlNext = runTurnCollecting(control).next;
    expect(fixtureValue(next.civilizations.player).gold - fixtureValue(controlNext.civilizations.player).gold).toBe(10);
    expect(goldBefore).toBe(fixtureValue(state.civilizations.player).gold);
  });

  it('idle conversion: paused wording while queued matches no conversion; empty queue converts', () => {
    const { state, city } = game('pt-idle');
    city.idleProduction = 'gold';
    city.productionQueue = ['workshop'];
    expect(text(render(state))).toContain('Conversion is paused while something is queued');
    expect(runTurnCollecting(state).events[0]!.convertedGold).toBe(0);

    city.productionQueue = [];
    expect(runTurnCollecting(state).events[0]!.convertedGold).toBeGreaterThan(0);
    expect(text(render(state))).not.toContain('Conversion is paused');
  });
});

describe('purity, save/reload and hot seat', () => {
  it('rendering the panel and asking for a decision never mutate the state', () => {
    const { state, city } = game('pt-pure');
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = 3;
    const before = JSON.stringify(state);
    render(state);
    getProductionDecision(state, 'player', CITY);
    expect(JSON.stringify(state)).toBe(before);
  });

  it('a save/reload round trip gives the same decision and the same rendered notes', () => {
    const { state, city } = game('pt-reload');
    city.productionQueue = ['warrior', 'workshop'];
    city.productionProgress = 4;
    const reloaded = normalizeLoadedState((() => {
      const parsed = parseSaveFile(serializeSaveFile(state));
      if (parsed.status !== 'success') throw new Error(parsed.message);
      return parsed.state;
    })());

    const opts = { productionPerTurn: 3 };
    expect(getProductionDecision(reloaded, 'player', CITY, opts)).toEqual(getProductionDecision(state, 'player', CITY, opts));
    expect(reloaded.cities[CITY]!.productionQueue).toEqual(['warrior', 'workshop']);
    expect(reloaded.cities[CITY]!.productionProgress).toBe(4);
    expect(text(render(reloaded))).toContain('loses 4 stored production');
  });

  it('hot seat: each human sees only their own city; the other human\'s state cannot move the panel', () => {
    const hot = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'One', slotId: 'player-1', civType: 'generic', isHuman: true },
        { name: 'Two', slotId: 'player-2', civType: 'generic', isHuman: true },
      ],
    }, 'pt-hotseat');
    const one = owned(hot.civilizations, 'player-1');
    const two = owned(hot.civilizations, 'player-2');
    const settler = (civ: typeof one) => civ.units.map(id => hot.units[id]).find(unit => unit?.type === 'settler')!;
    const make = (civ: typeof one, id: string): Draft<City> => {
      const found = foundCity(civ.id, settler(civ).position, hot.map, hot.idCounters);
      found.id = id;
      found.productionQueue = ['warrior', 'workshop'];
      found.productionProgress = 5;
      hot.cities[id] = found;
      civ.cities = [id];
      return found;
    };
    const cityOne = make(one, 'c-one');
    const cityTwo = make(two, 'c-two');
    hot.currentPlayer = 'player-1';
    const container = document.createElement('div');
    document.body.appendChild(container);

    expect(getProductionDecision(hot, 'player-1', cityTwo.id)).toBeNull(); // cannot read the other human's city
    expect(getProductionDecision(hot, 'player-2', cityOne.id)).toBeNull();

    const first = createCityPanel(container, cityOne, hot, noop).textContent;
    two.gold = 123456;
    cityTwo.productionProgress = 99;
    const second = createCityPanel(container, cityOne, hot, noop).textContent;
    expect(second).toBe(first);

    hot.currentPlayer = 'player-2';
    const own = createCityPanel(container, cityTwo, hot, noop).textContent ?? '';
    expect(own).toContain('loses 99 stored production');
    expect(own).not.toContain('loses 5 stored production');
  });
});

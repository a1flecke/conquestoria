import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, Unit } from '@/core/types';
import { createNetworkIntentPanel, getNetworkIntentPanelModel } from '@/adapters/ui/network-intent-panel';

function city(id: string, owner: string, q: number): City {
  return {
    id, name: id, owner, position: { q, r: 0 }, population: 1, food: 0, foodNeeded: 10,
    buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [],
    focus: 'balanced', maturity: 'village', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    idleProduction: null,
  };
}

function cyber(): Unit {
  return {
    id: 'cyber', type: 'cyber_unit', owner: 'player', position: { q: 1, r: 0 },
    movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
  };
}

function state(): WorkingState {
  const game = createNewGame(undefined, 'network-intent-panel', 'small');
  game.units = { cyber: cyber() };
  game.cities = {
    friendly: city('friendly', 'player', 0),
    enemy: city('enemy', 'ai-1', 2),
    distant: city('distant', 'ai-1', 5),
  };
  game.civilizations.player = {
    ...fixtureValue(game.civilizations.player),
    units: ['cyber'], cities: ['friendly'],
    techState: { ...fixtureValue(game.civilizations.player).techState, completed: ['quantum-computing'] },
    diplomacy: { ...fixtureValue(game.civilizations.player).diplomacy, atWarWith: ['ai-1'] },
  };
  game.civilizations['ai-1'] = {
    ...fixtureValue(game.civilizations['ai-1']), cities: ['enemy', 'distant'],
    diplomacy: { ...fixtureValue(game.civilizations['ai-1']).diplomacy, atWarWith: ['player'] },
  };
  return game;
}

describe('network intent panel model', () => {
  it('keeps both persistent choices understandable and filters city targets to legal range and war state', () => {
    const model = getNetworkIntentPanelModel(state(), 'player', 'cyber');

    expect(model).toMatchObject({ sourceName: 'Cyber Unit', currentIntentLabel: 'Hold' });
    expect(model.hardenTargets).toEqual([{ cityId: 'friendly', cityName: 'friendly' }]);
    expect(model.exploitTargets).toEqual([{ cityId: 'enemy', cityName: 'enemy' }]);
    expect(model.hardenDescription).toContain('half');
    expect(model.exploitDescription).toContain('10%');
  });
});

describe('network intent panel across the map seam', () => {
  it('offers a city just across the wrapping edge', () => {
    const game = state();
    expect(game.map.wrapsHorizontally).toBe(true);
    game.units.cyber = { ...fixtureValue(game.units.cyber), position: { q: game.map.width - 1, r: 0 } };
    game.cities.enemy = { ...fixtureValue(game.cities.enemy), position: { q: 0, r: 0 } };
    game.cities.friendly = { ...fixtureValue(game.cities.friendly), position: { q: 10, r: 0 } };
    const model = getNetworkIntentPanelModel(game, 'player', 'cyber');
    expect(model.exploitTargets).toEqual([{ cityId: 'enemy', cityName: 'enemy' }]);
  });

  it('fires at most one of onAssign, onHold, or onClose across repeated clicks', () => {
    class FakeEl {
      children: FakeEl[] = [];
      style: Record<string, string> = { cssText: '' };
      dataset: Record<string, string> = {};
      textContent = '';
      type = '';
      private listeners = new Map<string, Array<() => void>>();
      setAttribute(): void {}
      appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
      append(...nodes: FakeEl[]): void { this.children.push(...nodes); }
      addEventListener(event: string, fn: () => void): void {
        this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]);
      }
      click(): void { for (const fn of this.listeners.get('click') ?? []) fn(); }
    }
    const prevDoc = globalThis.document;
    Object.defineProperty(globalThis, 'document', {
      value: { createElement: () => new FakeEl() },
      configurable: true,
    });
    try {
      const onAssign = vi.fn();
      const onHold = vi.fn();
      const onClose = vi.fn();
      const panel = createNetworkIntentPanel(state(), 'player', 'cyber', { onAssign, onHold, onClose }) as unknown as FakeEl;
      const collect = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(collect)];
      const all = collect(panel);
      const hardenBtn = all.find(n => n.textContent === 'Harden friendly')!;
      const holdBtn = all.find(n => n.textContent === 'Hold')!;
      const closeBtn = all.find(n => n.textContent === 'Close')!;

      hardenBtn.click();
      hardenBtn.click();
      holdBtn.click();
      closeBtn.click();

      expect(onAssign).toHaveBeenCalledTimes(1);
      expect(onAssign).toHaveBeenCalledWith('harden', 'friendly');
      expect(onHold).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  });
});

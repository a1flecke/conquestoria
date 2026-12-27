// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { closePlanningPanels, createRequiredChoicePanel } from '@/adapters/ui/required-choice-panel';

describe('required-choice-panel', () => {
  it('renders both research and production prompts with actionable buttons', () => {
    const panel = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [{ cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 }],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });

    expect(panel.textContent).toContain('Choose Research');
    expect(panel.textContent).toContain('Choose Production');
    expect(panel.querySelectorAll('button').length).toBeGreaterThan(1);
  });

  it('shows only the section that has a decision, and says what a technology gives (#1692)', () => {
    const researchOnly = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4, detail: 'Unlocks Workshop' }],
      cityChoices: [],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });
    expect(researchOnly.textContent).toContain('Choose Research');
    expect(researchOnly.textContent).toContain('Unlocks Workshop');
    expect(researchOnly.textContent).not.toContain('Choose Production');
    // The choice button's own name still ends in its estimate.
    expect(researchOnly.querySelector('section button')?.textContent).toBe('Fire · 4 turns');

    const productionOnly = createRequiredChoicePanel(document.body, {
      researchChoices: [],
      cityChoices: [{ cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 }],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });
    expect(productionOnly.textContent).toContain('Choose Production');
    expect(productionOnly.textContent).not.toContain('Choose Research');
    expect(productionOnly.textContent).not.toContain('required right now');
  });

  it('can be recreated cleanly for the next required choice after one action resolves', () => {
    const first = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [{ cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 }],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });

    expect(first.textContent).toContain('Fire');

    const second = createRequiredChoicePanel(document.body, {
      researchChoices: [],
      cityChoices: [{ cityId: 'city-2', cityName: 'Neapolis', itemId: 'shrine', label: 'Shrine', turns: 2 }],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });

    expect(document.querySelectorAll('#required-choice-panel')).toHaveLength(1);
    expect(second.textContent).toContain('Neapolis');
    expect(second.textContent).not.toContain('Fire');
  });

  it('removes stale city and tech panels before the chooser is shown', () => {
    const techPanel = document.createElement('div');
    techPanel.id = 'tech-panel';
    const cityPanel = document.createElement('div');
    cityPanel.id = 'city-panel';
    document.body.appendChild(techPanel);
    document.body.appendChild(cityPanel);

    closePlanningPanels(document);

    expect(document.getElementById('tech-panel')).toBeNull();
    expect(document.getElementById('city-panel')).toBeNull();
  });

  it('links to Research and each named city from turn review', () => {
    const onOpenTech = vi.fn();
    const onOpenCity = vi.fn();
    const panel = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [
        { cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 },
        { cityId: 'city-2', cityName: 'Neapolis', itemId: 'shrine', label: 'Shrine', turns: 2 },
      ],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech,
      onOpenCity,
      onBackToMap: vi.fn(),
    });
    const buttons = [...panel.querySelectorAll('button')];
    for (const label of ['Open Research', 'Build in Neapolis', 'Build in Roma']) {
      const button = buttons.find(candidate => candidate.textContent === label);
      expect(button, label).toBeDefined();
      expect(button!.style.background).not.toBe('');
      expect(button!.style.color).not.toBe('');
      button!.click();
    }
    expect(onOpenTech).toHaveBeenCalledOnce();
    expect(onOpenCity.mock.calls).toEqual([['city-2'], ['city-1']]);
  });

  it('cancels a mounted city panel frustration timer when closePlanningPanels tears it down', async () => {
    vi.useFakeTimers();
    try {
      const { createNewGame } = await import('@/engine/setup/game-state');
      const { createCityPanel } = await import('@/adapters/ui/city-panel');
      const { SESSION_SHOWN_TIPS } = await import('@/application/advisor-system');
      const { spriteArt } = await import('../../helpers/sprite-art');
      SESSION_SHOWN_TIPS.clear();
      const state = createNewGame(undefined, 'close-planning-city-timer', 'small');
      const civ = state.civilizations[state.currentPlayer]!;
      const city = Object.values(state.cities).find(c => c.owner === state.currentPlayer)
        ?? {
          id: 'c1',
          name: 'Roma',
          owner: state.currentPlayer,
          position: { q: 1, r: 1 },
          population: 2,
          food: 0,
          foodNeeded: 20,
          production: 0,
          buildings: [],
          currentProduction: null,
          productionQueue: [],
          territory: [{ q: 1, r: 1 }],
          ownedTiles: [{ q: 1, r: 1 }],
          workedTiles: [{ q: 1, r: 1 }],
          hp: 100,
          maxHp: 100,
          defense: 10,
          unrestLevel: 0,
        };
      const withCity = {
        ...state,
        cities: { ...state.cities, [city.id]: city },
        civilizations: {
          ...state.civilizations,
          [state.currentPlayer]: {
            ...civ,
            cities: civ.cities.includes(city.id) ? civ.cities : [...civ.cities, city.id],
            techState: { ...civ.techState, completed: ['bronze_working', 'iron_working', 'horseback_riding'] },
          },
        },
      };
      const onTip = vi.fn();
      createCityPanel(document.body, city as never, withCity as never, {
        art: spriteArt,
        onBuild: vi.fn(),
        onOpenWonderPanel: vi.fn(),
        onClose: vi.fn(),
        onTip,
      });

      closePlanningPanels(document);
      expect(document.getElementById('city-panel')).toBeNull();
      vi.advanceTimersByTime(6000);
      expect(onTip).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores retained buttons after Back to map or panel replacement', () => {
    const callbacks = {
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    };
    const panel = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [{ cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 }],
      ...callbacks,
    });
    const find = (root: HTMLElement, text: string) =>
      Array.from(root.querySelectorAll('button')).find(b => b.textContent === text)!;

    find(panel, 'Back to map').click();
    find(panel, 'Back to map').click();
    find(panel, 'Fire · 4 turns').click();
    find(panel, 'Open Research').click();
    find(panel, 'Roma: Warrior · 3 turns').click();
    find(panel, 'Build in Roma').click();

    expect(callbacks.onBackToMap).toHaveBeenCalledTimes(1);
    expect(callbacks.onChooseResearch).not.toHaveBeenCalled();
    expect(callbacks.onOpenTech).not.toHaveBeenCalled();
    expect(callbacks.onChooseCityBuild).not.toHaveBeenCalled();
    expect(callbacks.onOpenCity).not.toHaveBeenCalled();

    const staleCallbacks = {
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    };
    const stalePanel = createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'fire', label: 'Fire', turns: 4 }],
      cityChoices: [{ cityId: 'city-1', cityName: 'Roma', itemId: 'warrior', label: 'Warrior', turns: 3 }],
      ...staleCallbacks,
    });
    createRequiredChoicePanel(document.body, {
      researchChoices: [{ techId: 'wheel', label: 'Wheel', turns: 5 }],
      cityChoices: [],
      onChooseResearch: vi.fn(),
      onChooseCityBuild: vi.fn(),
      onOpenTech: vi.fn(),
      onOpenCity: vi.fn(),
      onBackToMap: vi.fn(),
    });

    find(stalePanel, 'Fire · 4 turns').click();
    find(stalePanel, 'Build in Roma').click();
    find(stalePanel, 'Back to map').click();
    expect(staleCallbacks.onChooseResearch).not.toHaveBeenCalled();
    expect(staleCallbacks.onOpenCity).not.toHaveBeenCalled();
    expect(staleCallbacks.onBackToMap).not.toHaveBeenCalled();
  });
});

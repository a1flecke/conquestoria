import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { initializeLegendaryWonderProjectsForCity } from '@/domain/wonders/project-seeding.commands';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createCouncilPanel } from '@/adapters/ui/council-panel';
import { makeCouncilFixture } from './helpers/council-fixture';
import { owned } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('council-panel', () => {
  it('renders do-now, soon, to-win, and drama buckets with talk-level controls', () => {
    const { state, container } = makeCouncilFixture();

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    expect(panel.textContent).toContain('Do Now');
    expect(panel.textContent).toContain('Soon');
    expect(panel.textContent).toContain('To Win');
    expect(panel.textContent).toContain('Council Drama');
    expect(panel.textContent).toContain('quiet');
    expect(panel.textContent).toContain('chaos');
  });

  it('does not reveal undiscovered city names in the panel', () => {
    const { state, container } = makeCouncilFixture({ discoveredForeignCity: false });

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    expect(panel.textContent).not.toContain('Rome');
  });

  it('renders why-copy in a readable way for actionable guidance', () => {
    const { state, container } = makeCouncilFixture();

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    expect(panel.textContent).toContain('Why');
  });

  it('invokes the talk-level callback when the player changes the council mode', () => {
    const onTalkLevelChange = vi.fn();
    const { state, container } = makeCouncilFixture();

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange,
    });

    (panel.querySelector('[data-talk-level="chaos"]') as HTMLButtonElement).click();

    expect(onTalkLevelChange).toHaveBeenCalledWith('chaos');
  });

  it('keeps wonder recommendations playful but bounded', () => {
    const { state, container } = makeCouncilFixture();
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      'philosophy',
      'sacred-sites',
      'city-planning',
      'printing',
      'banking',
      'astronomy',
      'natural-philosophy',
      'engineering',
    ];
    state.wonderDiscoverers = {
      '1,1': ['player'],
    };
    let playerCityId = fixtureValue(state.civilizations.player).cities[0];
    if (!playerCityId) {
      const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
      if (settler) {
        const city = foundCity('player', settler.position, state.map, mkC());
        state.cities[city.id] = city;
        owned(state.civilizations, 'player').cities.push(city.id);
        playerCityId = city.id;
      }
    }
    if (!playerCityId) {
      throw new Error('expected player city for wonder recommendation test');
    }
    const seededState = initializeLegendaryWonderProjectsForCity(state, 'player', playerCityId);
    const readyProjectId = Object.entries(seededState.legendaryWonderProjects ?? {}).find(([, project]) =>
      project.ownerId === 'player' && project.wonderId === 'oracle-of-delphi',
    )?.[0];
    if (readyProjectId) {
      const readyProject = owned(seededState.legendaryWonderProjects, readyProjectId);
      readyProject.phase = 'ready_to_build';
      readyProject.questSteps = readyProject.questSteps.map(step => ({ ...step, completed: true }));
    }

    const panel = createCouncilPanel(container, seededState, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    const wonderCards = panel.querySelectorAll('[data-card-type="wonder"]');
    expect(wonderCards.length).toBeGreaterThan(0);
    expect(wonderCards.length).toBeLessThanOrEqual(3);
    expect(panel.textContent).toContain('Legendary');
  });

  it('keeps to-win wonder advice limited to reachable opportunities', () => {
    const { state, container } = makeCouncilFixture();
    let cityId = fixtureValue(state.civilizations.player).cities[0];
    if (!cityId) {
      const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
      if (settler) {
        const city = foundCity('player', settler.position, state.map, mkC());
        state.cities[city.id] = city;
        owned(state.civilizations, 'player').cities.push(city.id);
        cityId = city.id;
      }
    }
    const city = cityId ? state.cities[cityId] : undefined;
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['gathering', 'philosophy', 'sacred-sites'];
    if (city) {
      for (const coord of city.ownedTiles) {
        const key = `${coord.q},${coord.r}`;
        if (state.map.tiles[key]) {
          owned(state, 'map').tiles[key]!.resource = 'stone';
          owned(state, 'map').tiles[key]!.improvement = 'quarry';
        }
      }
    }

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    expect(panel.textContent).toContain('Oracle of Delphi');
    expect(panel.textContent).not.toContain('World Archive');
  });

  it('#990: renders an event-chain decision as real, clickable buttons and reports the clicked card id', () => {
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture();
    state.activeEventChains = {
      'chain-1': {
        id: 'chain-1',
        kind: 'financial-panic',
        targetCivId: 'player',
        cityIds: [],
        stageId: 'onset',
        startedTurn: state.turn,
        turnsInStage: 0,
        nextEvaluationTurn: state.turn,
        priorChoices: [],
        pendingChoice: { stageId: 'onset', optionIds: ['bailout', 'austerity-reform', 'do-nothing'] },
      },
    };

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction,
    });

    expect(panel.textContent).toContain('Financial Panic');
    const bailoutButton = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === 'Emergency Bailout');
    expect(bailoutButton).toBeTruthy();
    bailoutButton!.click();

    expect(onCardAction).toHaveBeenCalledWith('event-chain-choice:chain-1:bailout', undefined);
  });

  it('#990: a resolved event chain (no pendingChoice) leaves no decision card behind on re-render', () => {
    const { state, container } = makeCouncilFixture();
    state.activeEventChains = {
      'chain-1': {
        id: 'chain-1',
        kind: 'financial-panic',
        targetCivId: 'player',
        cityIds: [],
        stageId: 'consequence',
        startedTurn: state.turn - 4,
        turnsInStage: 4,
        nextEvaluationTurn: state.turn + 10,
        priorChoices: [{ stageId: 'onset', optionId: 'bailout', turn: state.turn - 4, actorCivId: 'player' }],
      },
    };

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction: () => {},
    });

    expect(panel.textContent).not.toContain('Financial Panic');
  });

  it('renders remembered disagreements and callback-safe memory labels', () => {
    const { state, container } = makeCouncilFixture({ metForeignCiv: true, discoveredForeignCity: false });
    state.councilMemory = {
      player: {
        entries: [
          {
            key: 'watch-rival-harbor',
            advisor: 'spymaster',
            kind: 'watch-rival-city',
            turn: 12,
            subjects: { civId: 'ai-1', cityId: 'city-rome' },
            outcome: 'pending',
          },
          {
            key: 'war-vs-trade-rival',
            advisor: 'chancellor',
            kind: 'advisor-disagreement',
            turn: 12,
            subjects: {
              civId: 'ai-1',
              advisorFor: 'warchief',
              advisorAgainst: 'treasurer',
              forAction: 'Press the frontier',
              againstAction: 'Fund markets instead',
            },
            outcome: 'pending',
          },
        ],
        eraCallbackCount: 0,
        callbackEra: state.era,
      },
    };

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    expect(panel.textContent).toContain('Council Memory');
    expect(panel.textContent).toContain('Council Disagreements');
    expect(panel.textContent).toContain('an undiscovered foreign city');
    expect(panel.textContent).not.toContain('Rome');
  });
});

describe('council-panel pre-existing actionLabel card wiring', () => {
  function findButtonByText(panel: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(panel.querySelectorAll('button')).find(b => b.textContent === text);
    if (!button) throw new Error(`expected a button with text "${text}"`);
    return button;
  }

  it('renders the Scout button on the survey-frontier card and reports a typed scout action', () => {
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture();

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction,
    });

    findButtonByText(panel, 'Scout').click();

    expect(onCardAction).toHaveBeenCalledWith('survey-frontier', { kind: 'scout' });
  });

  it('renders the Open city button on a food card and reports the starving city to open', () => {
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture({ lowPriorityFoodWarning: true });
    const playerCity = Object.values(state.cities).find(city => city.owner === state.currentPlayer);
    if (!playerCity) throw new Error('expected a player city from the food-warning fixture');

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction,
    });

    findButtonByText(panel, 'Open city').click();

    expect(onCardAction).toHaveBeenCalledWith('constraint-food', { kind: 'open-city', cityId: playerCity.id });
  });

  it('renders the Review quest button on a minor-civ quest card and reports the minor civ to open', () => {
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture();
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: fixtureValue(state.civilizations.player).diplomacy,
      activeQuests: {
        player: {
          id: 'quest-gift', type: 'gift_gold', description: 'Gift gold to earn favor.',
          target: { type: 'gift_gold', amount: 25 },
          reward: { relationshipBonus: 10 }, progress: 0, status: 'active', turnIssued: 1, expiresOnTurn: state.turn + 10,
        },
      },
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    state.cities['mc-city'] = {
      id: 'mc-city', name: 'Sparta', owner: 'mc-sparta', position: { q: 8, r: 8 },
      population: 3, food: 0, foodNeeded: 20, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 8, r: 8 }], workedTiles: [], focus: 'balanced', maturity: 'outpost',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    };
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['8,8'] = 'visible';

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction,
    });

    findButtonByText(panel, 'Review quest').click();

    expect(onCardAction).toHaveBeenCalledWith('quest-quest-gift', { kind: 'open-quest', minorCivId: 'mc-sparta' });
  });

  it('renders the Track quest button on a reachable wonder card and reports the city/wonder to open', () => {
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture();
    let cityId = fixtureValue(state.civilizations.player).cities[0];
    if (!cityId) {
      const settler = Object.values(state.units).find(unit => unit.owner === 'player' && unit.type === 'settler');
      if (settler) {
        const city = foundCity('player', settler.position, state.map, mkC());
        state.cities[city.id] = city;
        owned(state.civilizations, 'player').cities.push(city.id);
        cityId = city.id;
      }
    }
    if (!cityId) throw new Error('expected player city for wonder recommendation test');
    const city = state.cities[cityId];
    owned(owned(state.civilizations, 'player'), 'techState').completed = ['gathering', 'philosophy', 'sacred-sites'];
    for (const coord of fixtureValue(city).ownedTiles) {
      const key = `${coord.q},${coord.r}`;
      if (state.map.tiles[key]) {
        owned(state, 'map').tiles[key]!.resource = 'stone';
        owned(state, 'map').tiles[key]!.improvement = 'quarry';
      }
    }

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
      onCardAction,
    });

    expect(panel.textContent).toContain('Oracle of Delphi');
    findButtonByText(panel, 'Track quest').click();

    expect(onCardAction).toHaveBeenCalledWith(
      `wonder-${cityId}-oracle-of-delphi`,
      { kind: 'open-wonder', cityId, wonderId: 'oracle-of-delphi' },
    );
  });
});

describe('council-panel visual structure', () => {
  it('exposes a header element containing both an h2 title and a close button', () => {
    const { state, container } = makeCouncilFixture();
    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });
    const header = panel.querySelector('header');
    expect(header).toBeTruthy();
    expect(header?.querySelector('h2')).toBeTruthy();
    expect(header?.querySelector('button')).toBeTruthy();
  });

  it('marks exactly one talk-level button with aria-pressed=true matching state.settings.councilTalkLevel', () => {
    const { state, container } = makeCouncilFixture();
    owned(state, 'settings').councilTalkLevel = 'chatty';

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    const buttons = Array.from(panel.querySelectorAll('button[data-talk-level]')) as HTMLButtonElement[];
    expect(buttons.length).toBe(4);
    const pressed = buttons.filter(b => b.getAttribute('aria-pressed') === 'true');
    expect(pressed.length).toBe(1);
    expect(fixtureValue(pressed[0]).dataset.talkLevel).toBe('chatty');
  });

  it('updates aria-pressed immediately on click before the next render', () => {
    const { state, container } = makeCouncilFixture();
    owned(state, 'settings').councilTalkLevel = 'normal';

    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    const quietBtn = panel.querySelector('button[data-talk-level="quiet"]') as HTMLButtonElement;
    quietBtn.click();
    expect(quietBtn.getAttribute('aria-pressed')).toBe('true');
    const others = Array.from(panel.querySelectorAll('button[data-talk-level]:not([data-talk-level="quiet"])'));
    for (const o of others) {
      expect(o.getAttribute('aria-pressed')).toBe('false');
    }
  });

  it('renders the four agenda buckets as <section> elements with distinct headings', () => {
    const { state, container } = makeCouncilFixture();
    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });
    const sections = panel.querySelectorAll('section');
    const headings = Array.from(sections).map(s => s.querySelector('h3')?.textContent ?? '');
    expect(headings).toEqual(expect.arrayContaining(['Do Now', 'Soon', 'To Win', 'Council Drama']));
  });

  it('provides 44px touch-safe controls and filters Council sections across all four filter modes', () => {
    const { state, container } = makeCouncilFixture();
    const panel = createCouncilPanel(container, state, {
      onClose: () => {},
      onTalkLevelChange: () => {},
    });

    const closeBtn = panel.querySelector('header button') as HTMLButtonElement;
    expect(closeBtn.type).toBe('button');
    expect(closeBtn.style.minHeight).toBe('44px');
    expect(closeBtn.style.minWidth).toBe('44px');

    const talkButtons = Array.from(panel.querySelectorAll('button[data-talk-level]')) as HTMLButtonElement[];
    expect(talkButtons.length).toBe(4);
    for (const btn of talkButtons) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const filterBar = panel.querySelector('[data-council-filters="true"]');
    expect(filterBar).toBeTruthy();
    const filterButtons = Array.from(panel.querySelectorAll('button[data-council-filter]')) as HTMLButtonElement[];
    expect(filterButtons.map(b => b.dataset.councilFilter)).toEqual(['all', 'do-now', 'strategy', 'memory']);
    for (const btn of filterButtons) {
      expect(btn.type).toBe('button');
      expect(btn.style.minHeight).toBe('44px');
    }

    const visibleSections = () =>
      Array.from(panel.querySelectorAll('section[data-section]'))
        .filter(sec => !(sec as HTMLElement).hidden)
        .map(sec => (sec as HTMLElement).dataset.section);

    // Default: all sections visible
    expect(fixtureValue(filterButtons[0]).getAttribute('aria-pressed')).toBe('true');
    expect(visibleSections()).toEqual(expect.arrayContaining(['do-now', 'soon', 'to-win', 'council-drama', 'memory', 'disagreements']));

    // Do Now filter
    fixtureValue(filterButtons[1]).click();
    expect(fixtureValue(filterButtons[1]).getAttribute('aria-pressed')).toBe('true');
    expect(fixtureValue(filterButtons[0]).getAttribute('aria-pressed')).toBe('false');
    expect(visibleSections()).toContain('do-now');
    expect(visibleSections()).not.toContain('soon');
    expect(visibleSections()).not.toContain('memory');

    // Strategy filter
    fixtureValue(filterButtons[2]).click();
    expect(fixtureValue(filterButtons[2]).getAttribute('aria-pressed')).toBe('true');
    expect(visibleSections()).toEqual(['soon', 'to-win']);

    // Drama & Memory filter
    fixtureValue(filterButtons[3]).click();
    expect(fixtureValue(filterButtons[3]).getAttribute('aria-pressed')).toBe('true');
    expect(visibleSections()).toEqual(['council-drama', 'memory', 'disagreements']);

    // Back to All
    fixtureValue(filterButtons[0]).click();
    expect(fixtureValue(filterButtons[0]).getAttribute('aria-pressed')).toBe('true');
    expect(visibleSections()).toEqual(expect.arrayContaining(['do-now', 'soon', 'to-win', 'council-drama', 'memory', 'disagreements']));
  });

  it('ignores retained close, talk-level, filter, and card-action clicks after close or replacement', () => {
    const onClose = vi.fn();
    const onTalkLevelChange = vi.fn();
    const onCardAction = vi.fn();
    const { state, container } = makeCouncilFixture();

    const firstPanel = createCouncilPanel(container, state, {
      onClose,
      onTalkLevelChange,
      onCardAction,
    });
    const closeBtn = firstPanel.querySelector<HTMLButtonElement>('header button')!;
    const chaosBtn = firstPanel.querySelector<HTMLButtonElement>('button[data-talk-level="chaos"]')!;
    const filterBtn = firstPanel.querySelector<HTMLButtonElement>('button[data-council-filter="do-now"]')!;
    const scoutBtn = Array.from(firstPanel.querySelectorAll('button')).find(b => b.textContent === 'Scout')!;

    closeBtn.click();
    closeBtn.click();
    chaosBtn.click();
    filterBtn.click();
    scoutBtn.click();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onTalkLevelChange).not.toHaveBeenCalled();
    expect(onCardAction).not.toHaveBeenCalled();
    expect(chaosBtn.getAttribute('aria-pressed')).toBe('false');
    expect(filterBtn.getAttribute('aria-pressed')).toBe('false');

    const secondCallbacks = { onClose: vi.fn(), onTalkLevelChange: vi.fn(), onCardAction: vi.fn() };
    const secondPanel = createCouncilPanel(container, state, secondCallbacks);
    const staleScoutBtn = Array.from(secondPanel.querySelectorAll('button')).find(b => b.textContent === 'Scout')!;
    const thirdPanel = createCouncilPanel(container, state, {
      onClose: vi.fn(),
      onTalkLevelChange: vi.fn(),
      onCardAction: vi.fn(),
    });
    expect(container.querySelectorAll('#council-panel')).toHaveLength(1);
    expect(container.contains(thirdPanel)).toBe(true);

    staleScoutBtn.click();
    expect(secondCallbacks.onCardAction).not.toHaveBeenCalled();
  });
});

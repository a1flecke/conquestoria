import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { editSessionState } from '../../helpers/edit-session-state';
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, GameState } from '@/core/types';
import { createGameSession } from '@/application/game-session';
import { createPanelHost } from '@/application/panel-host';
import { createPanelRouter } from '@/application/panel-router';
import type { PanelContext, PanelRegistry } from '@/application/panel-registry';
import { calculateCivResearchOutput } from '@/domain/economy/research-output.queries';
import { getUnmovedUnitsForEndTurn } from '@/systems/unit-lifecycle-system';
import { panelViews } from '@/adapters/ui/panel-views';
import { setActiveContest } from '../../helpers/grand-contest-fixture';
import {
  createHudController,
  type HudController,
  type HudControllerDeps,
  type HudRenderer,
} from '@/application/controllers/hud-controller';
import { owned } from '../../helpers/owned-state';

function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'hud-controller', 'small');
  state.currentPlayer = 'player';
  return state;
}

function addPlayerAirDefenseCity(state: WorkingState): void {
  const city: City = {
    id: 'air-defense-city', name: 'Aegis', owner: 'player', position: { q: 0, r: 0 },
    population: 3, food: 0, foodNeeded: 15, buildings: ['anti_air_battery'],
    productionQueue: [], productionProgress: 0, ownedTiles: [{ q: 0, r: 0 }],
    workedTiles: [], focus: 'balanced', maturity: 'town', unrestLevel: 0,
    unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  state.cities[city.id] = city;
  owned(state.civilizations, 'player').cities = [city.id];
}

function fakeRenderer(overrides: Partial<HudRenderer> = {}): HudRenderer {
  return {
    isAirDefenseOverlayEnabled: () => false,
    toggleAirDefenseOverlay: vi.fn(() => true),
    resizeCanvas: vi.fn(),
    ...overrides,
  };
}

function baseDeps(state: GameState, overrides: Partial<HudControllerDeps> = {}): HudControllerDeps {
  document.body.innerHTML = '<div id="hud"></div><div id="game-shell"></div>';
  return {
    session: createGameSession(state),
    renderLoop: fakeRenderer(),
    canvas: document.createElement('canvas'),
    router: { open: vi.fn() },
    getElementById: id => document.getElementById(id),
    getDrawerMountRoot: () => document.getElementById('game-shell') ?? document.body,
    panelViews,
    ...overrides,
  };
}

describe('HudController', () => {
  it('updates the status by End Turn when orders or required choices change', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);
    const status = document.createElement('span');
    status.id = 'end-turn-status';
    document.getElementById('game-shell')!.appendChild(status);
    deps.session.subscribe(() => hud.update());
    const idle = getUnmovedUnitsForEndTurn(state, state.currentPlayer);
    expect(idle.length).toBeGreaterThan(0);

    hud.update();
    expect(status.textContent).toBe(`${idle.length} units idle`);

    const units = { ...state.units };
    for (const unit of idle) units[unit.id] = { ...unit, skippedTurn: true };
    deps.session.commit({ ...state, units });
    expect(status.hidden).toBe(true);
    expect(status.textContent).toBe('');

    const founded = workingStateOf({
      ...deps.session.getState(),
      cities: {},
      civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player) } },
    });
    addPlayerAirDefenseCity(founded);
    deps.session.commit(founded);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe('Choice due');

    const player = fixtureValue(founded.civilizations.player);
    const researching: GameState = {
      ...founded,
      civilizations: {
        ...founded.civilizations,
        player: { ...player, techState: { ...player.techState, currentResearch: 'fire' } },
      },
    };
    deps.session.commit(researching);
    expect(status.textContent).toBe('Choice due');

    const city = deps.session.getState().cities['air-defense-city'];
    deps.session.commit({
      ...researching,
      cities: { [fixtureValue(city).id]: { ...fixtureValue(city), productionQueue: ['warrior'] } },
    });
    expect(status.hidden).toBe(true);
  });

  it('renders the gold total into the HUD and refreshes it after a state commit', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud: HudController = createHudController(deps);

    hud.update();
    const hudEl = document.getElementById('hud')!;
    expect(hudEl.textContent).toContain(String(fixtureValue(state.civilizations['player']).gold));

    deps.session.commit({
      ...deps.session.getState(),
      civilizations: {
        ...deps.session.getState().civilizations,
        player: { ...fixtureValue(deps.session.getState().civilizations['player']), gold: 9999 },
      },
    });
    hud.update();
    expect(hudEl.textContent).toContain('9999');
  });

  it('opens a fresh canonical research breakdown after a research-output change', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);
    const initialScience = calculateCivResearchOutput(state, 'player').finalScience;

    hud.update();
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();
    expect(document.querySelector('[data-research-output-kind="final"]')?.textContent).toBe(`Final research+${initialScience}`);

    const current = deps.session.getState();
    deps.session.commit({
      ...current,
      civilizations: {
        ...current.civilizations,
        player: {
          ...fixtureValue(current.civilizations.player),
          researchPenaltyTurns: 1,
          researchPenaltyMultiplier: 0.5,
        },
      },
    });
    hud.update();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();

    const updated = deps.session.getState();
    const updatedScience = calculateCivResearchOutput(updated, 'player').finalScience;
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();
    expect(document.querySelector('[data-research-output-kind="final"]')?.textContent).toBe(`Final research+${updatedScience}`);
  });

  it('keeps the research breakdown open across an unchanged HUD refresh', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    hud.update();
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();
    expect(document.querySelector('[data-role="research-breakdown"]')).not.toBeNull();

    hud.update();

    expect(document.querySelector('[data-role="research-breakdown"]')).not.toBeNull();
  });

  it('clears tracked breakdown state on close and does not let a stale close callback clobber a reopened breakdown', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    hud.update();
    const openBtn = () => document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement;
    openBtn().click();
    const firstClose = document.querySelector('[data-action="close-research-breakdown"]') as HTMLButtonElement;
    expect(firstClose).not.toBeNull();

    // Reopen (replaces the first breakdown); firing the detached first close button must not affect the second.
    openBtn().click();
    const secondPanel = document.querySelector('[data-role="research-breakdown"]');
    expect(secondPanel).not.toBeNull();
    firstClose.click();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBe(secondPanel);

    // Closing the active breakdown leaves HUD refreshes clean and reopenable.
    (document.querySelector('[data-action="close-research-breakdown"]') as HTMLButtonElement).click();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();
    hud.update();
    openBtn().click();
    expect(document.querySelector('[data-role="research-breakdown"]')).not.toBeNull();
  });

  it('shows only the incoming hot-seat player\'s research in the HUD and breakdown', () => {
    const state = makeFixture();
    addPlayerAirDefenseCity(state);
    state.hotSeat = {
      playerCount: 2,
      mapSize: 'small',
      players: [
        { name: 'Alice', slotId: 'player', civType: 'rome', isHuman: true },
        { name: 'Bob', slotId: 'player-2', civType: 'rome', isHuman: true },
      ],
    };
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    state.civilizations['player-2'] = {
      ...structuredClone(fixtureValue(state.civilizations.player)),
      id: 'player-2',
      name: 'Bob',
      cities: [],
      techState: { ...fixtureValue(state.civilizations.player).techState, currentResearch: 'writing' },
    };
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    hud.update();
    expect(document.getElementById('hud')?.textContent).toContain('Fire');
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();
    const outgoingScience = document.querySelector('[data-research-output-kind="final"]')?.textContent;

    deps.session.commit({ ...deps.session.getState(), currentPlayer: 'player-2' });
    hud.update();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();
    expect(document.getElementById('hud')?.textContent).toContain('Writing');
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();

    expect(document.querySelector('[data-research-output-kind="final"]')?.textContent).not.toBe(outgoingScience);
  });

  it('dismisses an open research breakdown when playthroughId changes even if viewer and science output match', () => {
    const state = makeFixture();
    state.playthroughId = 'playthrough-1';
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    hud.update();
    (document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement).click();
    expect(document.querySelector('[data-role="research-breakdown"]')).not.toBeNull();

    deps.session.commit({ ...deps.session.getState(), playthroughId: 'playthrough-2' });
    hud.update();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();
  });

  it('starts hidden and stays hidden after update() when the civ has no air-defense coverage', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    document.body.innerHTML = '<div id="hud"></div><div id="game-nav-map"></div>';
    const hud = createHudController(deps);
    hud.placeAirDefenseButton();
    const button = document.getElementById('btn-air-defense-overlay') as HTMLButtonElement;

    // Starts hidden so it never flashes visible before the first update() call.
    expect(button.hidden).toBe(true);

    hud.update();
    expect(button.hidden).toBe(true);

    button.click();
    expect(deps.renderLoop.toggleAirDefenseOverlay).not.toHaveBeenCalled();
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('reveals #btn-hall-of-fame only once the current player has earned a General, re-hiding it per viewer', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const button = document.createElement('button');
    button.id = 'btn-hall-of-fame';
    button.hidden = true;
    document.body.appendChild(button);
    const hud = createHudController(deps);

    editSessionState(deps.session, draft => {
      owned(draft.civilizations, 'player').generalHistory = [];
    });
    hud.update();
    expect(button.hidden).toBe(true);

    editSessionState(deps.session, draft => {
      owned(draft.civilizations, 'player').generalHistory = [
        { unitId: 'u1', generalDefinitionId: 'gen_caesar', spawnedTurn: 2, careerEvents: [{ type: 'spawned', turn: 2 }] },
      ];
    });
    hud.update();
    expect(button.hidden).toBe(false);

    // hot-seat handoff to a player with no history re-hides it
    const aiId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    editSessionState(deps.session, draft => {
      draft.currentPlayer = aiId;
      owned(draft.civilizations, aiId).generalHistory = [];
    });
    hud.update();
    expect(button.hidden).toBe(true);
  });

  it('reveals #btn-hall-of-fame for a Grand Contest medal without a General, per viewer (#1693)', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const button = document.createElement('button');
    button.id = 'btn-hall-of-fame';
    button.hidden = true;
    document.body.appendChild(button);
    const hud = createHudController(deps);
    editSessionState(deps.session, draft => {
      owned(draft.civilizations, 'player').generalHistory = [];
      draft.grandContests = {
        active: {}, history: {}, nextOpenAfterTurn: 0,
        awards: [{ contestId: 'grand-exhibition', edition: 1, civId: 'player', medal: 'bronze', champion: false, awardedTurn: 1, halfwayTurn: 9 }],
      };
    });
    hud.update();
    expect(button.hidden).toBe(false);

    const otherId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    editSessionState(deps.session, draft => {
      draft.currentPlayer = otherId;
      owned(draft.civilizations, otherId).generalHistory = [];
    });
    hud.update();
    expect(button.hidden).toBe(true);
  });

  it('places the anti-aircraft toggle in the Map controls', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    document.body.innerHTML = '<div id="hud"></div><div id="game-nav-map"></div>';
    const hud = createHudController(deps);

    hud.placeAirDefenseButton();

    const toolbar = document.getElementById('game-nav-map')!;
    const button = document.getElementById('btn-air-defense-overlay');
    expect(button).not.toBeNull();
    expect(toolbar.contains(button)).toBe(true);
    // Regression for #783: this button used to carry its own
    // `position:absolute;right:12px;top:64px` and land directly on `uiLayer`,
    // overlapping the utility toolbar's own icon buttons and the HUD's
    // turn/era text at the same screen coordinates. It joins the toolbar's
    // flex row instead, so it must not reintroduce a competing absolute anchor.
    expect(button?.style.position).not.toBe('absolute');
  });

  it('shows the fog-safe coverage legend only while the overlay is enabled', () => {
    const state = makeFixture();
    addPlayerAirDefenseCity(state);
    const renderer = fakeRenderer({
      isAirDefenseOverlayEnabled: () => true,
      toggleAirDefenseOverlay: vi.fn(() => true),
    });
    const deps = baseDeps(state, { renderLoop: renderer });
    document.body.innerHTML = '<div id="hud"></div><div id="game-shell"></div><div id="game-nav-map"></div>';
    const hud = createHudController(deps);

    hud.placeAirDefenseButton();
    hud.update();

    const legend = document.getElementById('air-defense-overlay-legend')!;
    expect(legend.hidden).toBe(false);
    expect(legend.textContent).toBe('Air defense coverage — known providers only');
    expect(legend.getAttribute('aria-hidden')).toBe('false');
  });

  it('the anti-aircraft toggle reports the renderer\'s new state on its label, pressed state and legend', () => {
    const state = makeFixture();
    addPlayerAirDefenseCity(state);
    let enabled = false;
    const deps = baseDeps(state, {
      renderLoop: fakeRenderer({
        isAirDefenseOverlayEnabled: () => enabled,
        toggleAirDefenseOverlay: () => (enabled = !enabled),
      }),
    });
    document.body.innerHTML = '<div id="hud"></div><div id="game-shell"></div><div id="game-nav-map"></div>';
    const hud = createHudController(deps);
    hud.placeAirDefenseButton();
    hud.update();
    const button = document.getElementById('btn-air-defense-overlay') as HTMLButtonElement;
    const legend = document.getElementById('air-defense-overlay-legend')!;
    const presentation = () => [button.hidden, button.textContent, button.getAttribute('aria-pressed'), legend.hidden, legend.getAttribute('aria-hidden')];
    const off = [false, '🛡 Anti-aircraft coverage', 'false', true, 'true'];

    expect(presentation()).toEqual(off);
    button.click();
    expect(presentation()).toEqual([false, '🛡 Anti-aircraft coverage: on', 'true', false, 'false']);
    button.click();
    expect(presentation()).toEqual(off);
  });

  it('the research button names the current research, and closing the breakdown returns focus to it', () => {
    const state = makeFixture();
    owned(owned(state.civilizations, 'player'), 'techState').currentResearch = 'fire';
    const deps = baseDeps(state);
    createHudController(deps).update();
    const science = calculateCivResearchOutput(state, 'player').finalScience;
    const button = document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement;

    expect(button.querySelector('.hud-research-full')?.textContent).toBe(`🔬 Fire (+${science})`);
    expect(button.querySelector('.hud-research-compact')?.textContent).toBe(`Research +${science}`);
    expect(button.getAttribute('aria-label')).toBe(`Research +${science}, current research: Fire`);
    expect(button.title).toBe('Current research: Fire');

    button.click();
    const close = document.querySelector('[data-action="close-research-breakdown"]') as HTMLButtonElement;
    expect(document.activeElement).toBe(close);
    close.click();
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();
    expect(document.activeElement).toBe(button);
  });

  it('mounts the treasury drawer once, idempotently, and closes it on demand', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    expect(hud.isDrawerOpen()).toBe(false);
    hud.ensureDrawerMounted();
    const shell = document.getElementById('game-shell')!;
    expect(shell.children.length).toBe(1);

    hud.ensureDrawerMounted();
    expect(shell.children.length).toBe(1); // idempotent — no second drawer

    hud.closeDrawer();
    expect(hud.isDrawerOpen()).toBe(false);
  });

  it('closes the treasury drawer when a main panel opens through the real PanelRouter', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);
    hud.ensureDrawerMounted();

    const host = createPanelHost(document.getElementById('game-shell') ?? document.body);
    const context = {} as PanelContext;
    const registry: Partial<PanelRegistry> = {
      council: { domId: 'council-panel', group: 'main', open: () => {
        const el = document.createElement('div');
        el.id = 'council-panel';
        host.layer.appendChild(el);
      } },
    };
    const router = createPanelRouter({ host, registry, context, onBeforeOpen: () => hud.closeDrawer() });

    // Force the drawer open the same way clicking the gold button would.
    hud.update();
    const goldBtn = document.getElementById('hud')!.querySelector('button')!;
    goldBtn.click();
    expect(hud.isDrawerOpen()).toBe(true);

    router.open('council');
    expect(hud.isDrawerOpen()).toBe(false);
  });

  it('closes an open treasury drawer when the hot-seat viewer or playthroughId changes', () => {
    const state = makeFixture();
    state.playthroughId = 'playthrough-a';
    const otherId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    const deps = baseDeps(state);
    const hud = createHudController(deps);
    hud.ensureDrawerMounted();
    hud.update();

    const openDrawer = () => {
      const goldBtn = document.getElementById('hud')!.querySelector('button')!;
      goldBtn.click();
    };

    openDrawer();
    expect(hud.isDrawerOpen()).toBe(true);

    deps.session.commit({ ...deps.session.getState(), currentPlayer: otherId });
    hud.update();
    expect(hud.isDrawerOpen()).toBe(false);

    openDrawer();
    expect(hud.isDrawerOpen()).toBe(true);

    deps.session.commit({ ...deps.session.getState(), playthroughId: 'playthrough-b' });
    hud.update();
    expect(hud.isDrawerOpen()).toBe(false);
  });

  it('sets the canvas bottom inset and triggers a resize', () => {
    const state = makeFixture();
    const deps = baseDeps(state);
    const hud = createHudController(deps);

    hud.setMapViewportInsets(64, 320);

    expect(deps.canvas.style.height).toBe('calc(100% - 64px)');
    expect(deps.canvas.style.width).toBe('calc(100% - 320px)');
    expect((deps.renderLoop.resizeCanvas as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  describe('Strategic Arsenal button (#545 MR4)', () => {
    function withManhattanProject(state: WorkingState, arsenal: number): void {
      state.builtNationalProjects = { 'player:manhattan_project': { civId: 'player', cityId: 'city-1', eraBuilt: 10 } as any };
      owned(state.civilizations, 'player').strategicArsenal = arsenal;
    }

    it('is absent without Manhattan Project (capacity 0)', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();
      expect(document.getElementById('hud')!.textContent).not.toContain('☢');
    });

    it('shows the arsenal count/capacity and opens the strategic-arsenal panel on click', () => {
      const state = makeFixture();
      withManhattanProject(state, 2);
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();

      const hudEl = document.getElementById('hud')!;
      expect(hudEl.textContent).toContain('☢');
      const arsenalButton = Array.from(hudEl.querySelectorAll('button')).find(b => b.textContent?.includes('☢'))!;
      expect(arsenalButton).toBeTruthy();
      arsenalButton.click();
      expect(deps.router.open).toHaveBeenCalledWith('strategic-arsenal');
    });

    it('is absent when superweapons is off, even with real physical capacity (#545 MR7)', () => {
      const state = makeFixture();
      withManhattanProject(state, 2);
      owned(state, 'settings').superweapons = 'off';
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();
      expect(document.getElementById('hud')!.textContent).not.toContain('☢');
    });
  });

  describe('#927 Rung 6 — Federal Autonomy toggle', () => {
    function federalismButton(): HTMLButtonElement | null {
      return document.querySelector('[data-action="toggle-federalism"]');
    }

    it('is absent before Decolonization is researched', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();
      expect(federalismButton()).toBeNull();
    });

    it('shows Off once researched, and toggles to On via a real click, refreshing itself through session.commit', () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'decolonization'];
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();

      const btn = federalismButton();
      expect(btn).not.toBeNull();
      expect(btn!.textContent).toContain('Off');
      expect(btn!.disabled).toBe(false);

      btn!.click();
      hud.update();

      const afterClick = federalismButton();
      expect(afterClick!.textContent).toContain('On');
      expect(fixtureValue(deps.session.getState().civilizations.player).federalismEnabled).toBe(true);
      expect(fixtureValue(deps.session.getState().civilizations.player).federalismChangedTurn).toBe(state.turn);
    });

    it('is disabled with a title naming the unlock turn while the post-toggle lock is active', () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'decolonization'];
      owned(state.civilizations, 'player').federalismEnabled = true;
      owned(state.civilizations, 'player').federalismChangedTurn = state.turn; // just toggled -> locked
      const deps = baseDeps(state);
      const hud = createHudController(deps);
      hud.update();

      const btn = federalismButton()!;
      expect(btn.disabled).toBe(true);
      expect(btn.title).toMatch(/locked until turn/i);
    });
  });

  describe('Grand Contest badge (#1693)', () => {
    const badge = () => document.querySelector<HTMLButtonElement>('[data-action="open-grand-contest"]');
    function contestState(flag: 'on' | 'off', open: boolean): GameState {
      const state = makeFixture();
      state.settings = { ...state.settings, grandContests: flag };
      state.grandContests = { active: {}, history: {}, awards: [], nextOpenAfterTurn: 0 };
      if (open) setActiveContest(state, 'grand-exhibition', { closesAfterTurn: state.turn + 7 });
      return state;
    }

    it('shows the contest icon and turns left while contests are on and one is open', () => {
      const deps = baseDeps(contestState('on', true));
      createHudController(deps).update();
      expect(badge()?.textContent).toBe('🎡 7 turns left');
      expect(badge()?.getAttribute('aria-label')).toContain('Grand Exhibition');
    });

    it('is absent with no open contest, and absent with the flag off even if one is open', () => {
      const closed = baseDeps(contestState('on', false));
      createHudController(closed).update();
      expect(badge()).toBeNull();

      const off = baseDeps(contestState('off', true));
      createHudController(off).update();
      expect(badge()).toBeNull();
    });

    it('opens the contest through the panel router', () => {
      const deps = baseDeps(contestState('on', true));
      createHudController(deps).update();
      badge()!.click();
      expect(deps.router.open).toHaveBeenCalledExactlyOnceWith('grand-contest');
    });
  });

  it('ignores clicks from detached HUD buttons after re-render and prevents stale federalism toggle on a different seat', () => {
    const state = makeFixture();
    state.playthroughId = 'pt-1';
    const otherId = Object.keys(state.civilizations).find(id => id !== 'player')!;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [
      ...fixtureValue(state.civilizations.player).techState.completed,
      'decolonization',
    ];
    owned(owned(state.civilizations, otherId), 'techState').completed = [
      ...fixtureValue(state.civilizations[otherId]).techState.completed,
      'decolonization',
    ];
    const deps = baseDeps(state);
    const hud = createHudController(deps);
    hud.ensureDrawerMounted();
    hud.update();

    const staleGoldBtn = document.getElementById('hud')!.querySelector('button')!;
    const staleResearchBtn = document.querySelector('[data-action="open-research-breakdown"]') as HTMLButtonElement;
    const staleFederalismBtn = document.querySelector('[data-action="toggle-federalism"]') as HTMLButtonElement;

    // Switch hot-seat viewer before HUD refreshes: stale federalism button still mounted must NOT toggle otherId.
    deps.session.commit({ ...deps.session.getState(), currentPlayer: otherId });
    staleFederalismBtn.click();
    staleResearchBtn.click();
    expect(fixtureValue(deps.session.getState().civilizations[otherId]).federalismEnabled).not.toBe(true);
    expect(document.querySelector('[data-role="research-breakdown"]')).toBeNull();

    // After HUD re-renders, clicking detached references from the prior render must do nothing.
    hud.update();
    staleGoldBtn.click();
    staleFederalismBtn.click();
    expect(hud.isDrawerOpen()).toBe(false);
    expect(fixtureValue(deps.session.getState().civilizations[otherId]).federalismEnabled).not.toBe(true);
  });
});

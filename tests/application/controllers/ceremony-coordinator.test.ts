// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { WonderDiscoveryRevealItem } from '@/application/view-models/wonders/wonder-discovery-reveal';
import type { LegendaryWonderCompletionCeremonyItem } from '@/application/view-models/wonders/legendary-wonder-completion-presentation';
import type { LegendaryWonderCompletionCeremonyAction, VictoryPanelOptions, WonderDiscoveryCeremonyAction } from '@/application/panel-views-port';
import type { EventChainConclusionMomentItem } from '@/systems/event-chain-presentation';
import type { WorldRaceConclusionMomentItem } from '@/systems/world-race-presentation';
import type { GrandContestMedalMomentItem } from '@/systems/grand-contest-presentation';
import { getWonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import { createPanelHost } from '@/application/panel-host';
import { panelViews } from '@/adapters/ui/panel-views';
import { createCeremonyCoordinator, type CeremonyCoordinatorDeps } from '@/application/controllers/ceremony-coordinator';
import type { GeneralRetirementMomentItem } from '@/systems/great-general-presentation';
import { exploreScripts, formatCounterexample, minimalCounterexample, type Decide } from '../../helpers/model-check';

function wonderItem(overrides: Partial<WonderDiscoveryRevealItem> = {}): WonderDiscoveryRevealItem {
  return {
    title: 'Natural Wonder Discovered',
    wonderId: 'great_volcano',
    civId: 'player',
    coord: { q: 2, r: 0 },
    name: 'Great Volcano',
    revealLine: 'A discovery line.',
    effectSummary: 'Yields +1 Science',
    rewardSummary: '+30 Science discovery reward',
    visual: getWonderVisualDefinition('great_volcano'),
    motionAssetId: null,
    ...overrides,
  };
}

function legendaryItem(overrides: Partial<LegendaryWonderCompletionCeremonyItem> = {}): LegendaryWonderCompletionCeremonyItem {
  return {
    title: 'Legendary Wonder Completed',
    civId: 'player',
    cityId: 'city-river',
    wonderId: 'oracle-of-delphi',
    turnCompleted: 42,
    name: 'Oracle of Delphi',
    cityName: 'city-river',
    achievementLine: 'city-river has completed a work that will shape its legacy.',
    rewardSummary: '+60 research immediately',
    rewardActiveLabel: 'Reward active',
    visual: getWonderVisualDefinition('oracle-of-delphi'),
    ...overrides,
  };
}

function eventChainItem(overrides: Partial<EventChainConclusionMomentItem> = {}): EventChainConclusionMomentItem {
  return {
    civId: 'player',
    chainId: 'chain-1',
    kind: 'financial-panic',
    title: 'Financial Panic',
    optionLabel: 'Emergency Bailout',
    optionDescription: 'Pay a gold sum now to guarantee the treasury crisis passes quietly.',
    ...overrides,
  };
}

function victoryOptions(overrides: Partial<VictoryPanelOptions> = {}): VictoryPanelOptions {
  return {
    winnerName: 'Rome',
    victoryType: 'Domination Victory',
    outcome: 'victory',
    turn: 120,
    onNewGame: () => {},
    ...overrides,
  };
}

function worldRaceItem(overrides: Partial<WorldRaceConclusionMomentItem> = {}): WorldRaceConclusionMomentItem {
  return {
    kind: 'interstellar-colony',
    displayName: 'Interstellar Colony',
    turn: 500,
    won: true,
    winnerName: 'Rome',
    rewardSummary: 'Humanity\'s first permanent extraterrestrial colony marks the dawn of a new era.',
    ...overrides,
  };
}

function baseDeps(overrides: Partial<CeremonyCoordinatorDeps> = {}): CeremonyCoordinatorDeps {
  return {
    host: createPanelHost(document.createElement('div')),
    views: panelViews.ceremonies,
    reducedMotion: () => false,
    requestMapHighlight: vi.fn(),
    playDiscoveryAudio: vi.fn(),
    openAtlas: vi.fn(),
    openCity: vi.fn(),
    openJournal: vi.fn(),
    // Never-resolving by default so tests only observe the synchronous
    // portion of ceremony playback unless they explicitly await resolution.
    presentWonderDiscovery: () => new Promise(() => {}),
    presentLegendaryCompletion: () => new Promise(() => {}),
    presentEventChainConclusion: () => new Promise(() => {}),
    presentVictory: () => new Promise(() => {}),
    presentGeneralRetirement: () => new Promise(() => {}),
    presentGrandContestMedal: () => new Promise(() => {}),
    ...overrides,
  };
}

describe('ceremony coordinator', () => {
  it('plays a ceremony queued while the UI was blocked, once the overlay clears', () => {
    const host = createPanelHost(document.createElement('div'));
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({ host, playDiscoveryAudio }));

    host.setBlockingOverlay('city-panel');
    coordinator.enqueueWonderDiscovery(wonderItem());
    expect(playDiscoveryAudio).not.toHaveBeenCalled();

    host.setBlockingOverlay(null);

    expect(playDiscoveryAudio).toHaveBeenCalledTimes(1);
  });

  it('defers a reveal queued during an animated move until the move settles', () => {
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({ playDiscoveryAudio }));

    coordinator.beginDeferredAction();
    coordinator.enqueueWonderDiscovery(wonderItem());
    expect(playDiscoveryAudio).not.toHaveBeenCalled();

    coordinator.endAction();

    expect(playDiscoveryAudio).toHaveBeenCalledTimes(1);
  });

  it('does not play a reveal queued mid-move before the move settles, even if nothing blocks the UI', () => {
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({ playDiscoveryAudio }));

    coordinator.beginDeferredAction();
    coordinator.enqueueWonderDiscovery(wonderItem());

    expect(playDiscoveryAudio).not.toHaveBeenCalled();
  });

  it('passes reduced-motion through to the queue when the media query matches', async () => {
    const requestMapHighlight = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({
      reducedMotion: () => true,
      requestMapHighlight,
      presentWonderDiscovery: () => Promise.resolve('continue'),
    }));

    coordinator.enqueueWonderDiscovery(wonderItem());
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMapHighlight).toHaveBeenCalledWith(expect.objectContaining({ wonderId: 'great_volcano' }), true);
  });

  it('a legendary completion plays immediately — it is never deferred by a move', () => {
    const presentLegendaryCompletion = vi.fn(
      (): Promise<LegendaryWonderCompletionCeremonyAction> => new Promise(() => {}),
    );
    const coordinator = createCeremonyCoordinator(baseDeps({ presentLegendaryCompletion }));

    coordinator.beginDeferredAction();
    coordinator.enqueueLegendaryCompletion(legendaryItem());

    expect(presentLegendaryCompletion).toHaveBeenCalledTimes(1);
  });

  it('routes an open-atlas ceremony resolution to the openAtlas callback', async () => {
    const openAtlas = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({
      openAtlas,
      presentWonderDiscovery: () => Promise.resolve('open-atlas'),
    }));

    coordinator.enqueueWonderDiscovery(wonderItem({ wonderId: 'crystal_caverns' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(openAtlas).toHaveBeenCalledWith('crystal_caverns');
  });

  it('routes an open-city ceremony resolution to the openCity callback', async () => {
    const openCity = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({
      openCity,
      presentLegendaryCompletion: () => Promise.resolve('open-city'),
    }));

    coordinator.enqueueLegendaryCompletion(legendaryItem({ cityId: 'city-river' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(openCity).toHaveBeenCalledWith('city-river');
  });

  it('clearForHandoff drops a reveal queued but not yet shown, so it never plays after the host later unblocks', () => {
    // Reproduces a hot-seat leak: a discovery deferred by an in-flight move
    // animation (or blocked by any overlay) must not survive a handoff and
    // play on the next player's screen. See beginHotSeatHandoff in main.ts.
    const host = createPanelHost(document.createElement('div'));
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({ host, playDiscoveryAudio }));

    host.setBlockingOverlay('city-panel');
    coordinator.enqueueWonderDiscovery(wonderItem());
    coordinator.clearForHandoff();

    host.setBlockingOverlay(null);

    expect(playDiscoveryAudio).not.toHaveBeenCalled();
  });

  it('clearForHandoff cancels an in-progress move-settle defer', () => {
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({ playDiscoveryAudio }));

    coordinator.beginDeferredAction();
    coordinator.enqueueWonderDiscovery(wonderItem());
    coordinator.clearForHandoff();

    // A later, unrelated discovery must play normally -- clearForHandoff
    // must not leave the coordinator permanently stuck mid-defer.
    coordinator.enqueueWonderDiscovery(wonderItem({ wonderId: 'crystal_caverns' }));

    expect(playDiscoveryAudio).toHaveBeenCalledTimes(1);
    expect(playDiscoveryAudio).toHaveBeenCalledWith('crystal_caverns');
  });

  it('clearForHandoff drops a queued legendary completion too', () => {
    const presentLegendaryCompletion = vi.fn(
      (): Promise<LegendaryWonderCompletionCeremonyAction> => new Promise(() => {}),
    );
    const host = createPanelHost(document.createElement('div'));
    const coordinator = createCeremonyCoordinator(baseDeps({ host, presentLegendaryCompletion }));

    host.setBlockingOverlay('city-panel');
    coordinator.enqueueLegendaryCompletion(legendaryItem());
    coordinator.clearForHandoff();

    host.setBlockingOverlay(null);

    expect(presentLegendaryCompletion).not.toHaveBeenCalled();
  });

  it('clearForHandoff does not let an already-played reveal replay on a later re-encounter', async () => {
    // wonder:discovered re-fires whenever fog-of-war re-reveals an
    // already-discovered wonder tile, not just on first discovery. A
    // hot-seat handoff must not reset that dedupe for ceremonies the player
    // already saw -- only for backlog it never got to show them.
    const playDiscoveryAudio = vi.fn();
    const coordinator = createCeremonyCoordinator(baseDeps({
      playDiscoveryAudio,
      presentWonderDiscovery: () => Promise.resolve('continue'),
    }));

    coordinator.enqueueWonderDiscovery(wonderItem());
    await Promise.resolve();
    await Promise.resolve();
    expect(playDiscoveryAudio).toHaveBeenCalledTimes(1);

    coordinator.clearForHandoff();
    coordinator.enqueueWonderDiscovery(wonderItem());

    expect(playDiscoveryAudio).toHaveBeenCalledTimes(1);
  });

  describe('event-chain conclusion (#993)', () => {
    it('plays a resolved chain conclusion once nothing blocks the UI', () => {
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentEventChainConclusion }));

      coordinator.enqueueEventChainConclusion(eventChainItem());

      expect(presentEventChainConclusion).toHaveBeenCalledTimes(1);
      expect(presentEventChainConclusion).toHaveBeenCalledWith(expect.objectContaining({ chainId: 'chain-1' }));
    });

    it('is never deferred by a move, like a legendary completion', () => {
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentEventChainConclusion }));

      coordinator.beginDeferredAction();
      coordinator.enqueueEventChainConclusion(eventChainItem());

      expect(presentEventChainConclusion).toHaveBeenCalledTimes(1);
    });

    it('ignores a null item (a different civ/outcome that built no moment)', () => {
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentEventChainConclusion }));

      coordinator.enqueueEventChainConclusion(null);

      expect(presentEventChainConclusion).not.toHaveBeenCalled();
    });

    it('dedupes repeat enqueue of the same civ/chain', () => {
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentEventChainConclusion }));

      coordinator.enqueueEventChainConclusion(eventChainItem());
      coordinator.enqueueEventChainConclusion(eventChainItem());

      expect(presentEventChainConclusion).toHaveBeenCalledTimes(1);
    });

    it('clearForHandoff drops a queued chain conclusion, same as the wonder ceremonies', () => {
      const host = createPanelHost(document.createElement('div'));
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ host, presentEventChainConclusion }));

      host.setBlockingOverlay('city-panel');
      coordinator.enqueueEventChainConclusion(eventChainItem());
      coordinator.clearForHandoff();

      host.setBlockingOverlay(null);

      expect(presentEventChainConclusion).not.toHaveBeenCalled();
    });
  });

  describe('victory (#993)', () => {
    it('plays immediately when nothing is presenting', () => {
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentVictory }));

      coordinator.enqueueVictory(victoryOptions({ winnerName: 'Rome' }));

      expect(presentVictory).toHaveBeenCalledWith(expect.objectContaining({ winnerName: 'Rome' }));
    });

    it('waits for a currently-presenting ceremony to finish before showing, instead of stacking on top of it', async () => {
      // Reproduces a confirmed pre-#993 race: a legendary wonder can complete
      // on the exact round the game ends (its ceremony begins presenting
      // synchronously during round processing, before handleVictoryIfNeeded
      // ever runs), and the old direct showVictoryPanel() call had no
      // awareness of that in-flight ceremony's own overlay.
      let resolveLegendary: (() => void) | undefined;
      const presentLegendaryCompletion = vi.fn(() => new Promise<LegendaryWonderCompletionCeremonyAction>(resolve => {
        resolveLegendary = () => resolve('continue');
      }));
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentLegendaryCompletion, presentVictory }));

      coordinator.enqueueLegendaryCompletion(legendaryItem());
      expect(presentLegendaryCompletion).toHaveBeenCalledTimes(1);

      coordinator.enqueueVictory(victoryOptions());
      expect(presentVictory).not.toHaveBeenCalled();

      resolveLegendary!();
      await Promise.resolve();
      await Promise.resolve();

      expect(presentVictory).toHaveBeenCalledTimes(1);
    });

    it('drops any wonder/legendary/event-chain/world-race backlog not yet presenting once the game ends', () => {
      const presentWonderDiscovery = vi.fn(() => new Promise<WonderDiscoveryCeremonyAction>(() => {}));
      const presentEventChainConclusion = vi.fn(() => new Promise<void>(() => {}));
      const presentWorldRaceConclusion = vi.fn(() => new Promise<void>(() => {}));
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const host = createPanelHost(document.createElement('div'));
      const coordinator = createCeremonyCoordinator(baseDeps({
        host, presentWonderDiscovery, presentEventChainConclusion, presentWorldRaceConclusion, presentVictory,
      }));

      // Block the UI so the wonder/chain/race moments queue but never start.
      host.setBlockingOverlay('city-panel');
      coordinator.enqueueWonderDiscovery(wonderItem());
      coordinator.enqueueEventChainConclusion(eventChainItem());
      coordinator.enqueueWorldRaceConclusion(worldRaceItem());
      expect(presentWonderDiscovery).not.toHaveBeenCalled();
      expect(presentEventChainConclusion).not.toHaveBeenCalled();
      expect(presentWorldRaceConclusion).not.toHaveBeenCalled();

      coordinator.enqueueVictory(victoryOptions());
      host.setBlockingOverlay(null);

      // Victory itself still shows; the dropped backlog never plays -- this is what stops a
      // player who wins a Science Victory (#986) from seeing the "you won the Interstellar
      // Colony race" ceremony immediately followed by the real victory screen.
      expect(presentVictory).toHaveBeenCalledTimes(1);
      expect(presentWonderDiscovery).not.toHaveBeenCalled();
      expect(presentEventChainConclusion).not.toHaveBeenCalled();
      expect(presentWorldRaceConclusion).not.toHaveBeenCalled();
    });

    it('blocks every further enqueue* call once victory has been shown, until clearForNewGame', () => {
      const presentWonderDiscovery = vi.fn(() => new Promise<WonderDiscoveryCeremonyAction>(() => {}));
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentWonderDiscovery, presentVictory }));

      coordinator.enqueueVictory(victoryOptions());
      expect(presentVictory).toHaveBeenCalledTimes(1);

      coordinator.enqueueWonderDiscovery(wonderItem());
      expect(presentWonderDiscovery).not.toHaveBeenCalled();

      coordinator.clearForNewGame();
      coordinator.enqueueWonderDiscovery(wonderItem());
      expect(presentWonderDiscovery).toHaveBeenCalledTimes(1);
    });

    it('a repeat enqueueVictory call while already presenting is a safe no-op', () => {
      // handleVictoryIfNeeded() is called from several turn-flow-controller
      // call sites and can legitimately run more than once against an
      // already-gameOver state. The dedupe key makes a second call inert
      // rather than pushing a second overlay on top of the first.
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentVictory }));

      coordinator.enqueueVictory(victoryOptions({ winnerName: 'Rome' }));
      coordinator.enqueueVictory(victoryOptions({ winnerName: 'Rome' }));

      expect(presentVictory).toHaveBeenCalledTimes(1);
    });

    it('clearForNewGame drops a still-queued victory so it never resurfaces in the next game', () => {
      const host = createPanelHost(document.createElement('div'));
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ host, presentVictory }));

      host.setBlockingOverlay('turn-handoff');
      coordinator.enqueueVictory(victoryOptions());
      expect(presentVictory).not.toHaveBeenCalled();

      coordinator.clearForNewGame();
      host.setBlockingOverlay(null);

      expect(presentVictory).not.toHaveBeenCalled();
    });

    it('clearForNewGame resets the terminal guard, so loading a different already-game-over save can show its own victory', () => {
      // campaign-entry-controller.ts's enterCampaign() calls startGame()
      // (which clears) immediately before handleVictoryIfNeeded() whenever
      // the state it's entering is already gameOver -- without resetting
      // `terminal`, a second game-over save loaded in the same browser tab
      // would silently never show its own victory panel.
      const presentVictory = vi.fn(() => new Promise<void>(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentVictory }));

      coordinator.enqueueVictory(victoryOptions({ winnerName: 'Rome' }));
      expect(presentVictory).toHaveBeenCalledTimes(1);

      coordinator.clearForNewGame();
      coordinator.enqueueVictory(victoryOptions({ winnerName: 'Carthage' }));

      expect(presentVictory).toHaveBeenCalledTimes(2);
      expect(presentVictory).toHaveBeenLastCalledWith(expect.objectContaining({ winnerName: 'Carthage' }));
    });
  });

  describe('General retirement moment (#889)', () => {
    const retirement = (over: Partial<GeneralRetirementMomentItem> = {}): GeneralRetirementMomentItem => ({
      civId: 'player', generalDefinitionId: 'gen_caesar', name: 'Julius Caesar', careerLine: 'Retired.', ...over,
    });

    it('presents an enqueued retirement once the UI is free', () => {
      const presentGeneralRetirement = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentGeneralRetirement }));
      coordinator.enqueueGeneralRetirement(retirement());
      expect(presentGeneralRetirement).toHaveBeenCalledTimes(1);
    });

    it('waits behind a blocking overlay, then plays', () => {
      const host = createPanelHost(document.createElement('div'));
      const presentGeneralRetirement = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ host, presentGeneralRetirement }));
      host.setBlockingOverlay('city-panel');
      coordinator.enqueueGeneralRetirement(retirement());
      expect(presentGeneralRetirement).not.toHaveBeenCalled();
      host.setBlockingOverlay(null);
      expect(presentGeneralRetirement).toHaveBeenCalledTimes(1);
    });

    it('never plays the same retirement twice (duplicate enqueue is deduped) but plays two different Generals one after another', async () => {
      const shown: string[] = [];
      const coordinator = createCeremonyCoordinator(baseDeps({
        presentGeneralRetirement: item => { shown.push(item.name); return Promise.resolve(); },
      }));
      coordinator.enqueueGeneralRetirement(retirement());
      coordinator.enqueueGeneralRetirement(retirement());
      coordinator.enqueueGeneralRetirement(retirement({ generalDefinitionId: 'gen_alexander', name: 'Alexander the Great' }));
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(shown).toEqual(['Julius Caesar', 'Alexander the Great']);
    });

    it("clearForHandoff drops a queued retirement so it never plays on the next player's screen", () => {
      const host = createPanelHost(document.createElement('div'));
      const presentGeneralRetirement = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ host, presentGeneralRetirement }));
      host.setBlockingOverlay('city-panel');
      coordinator.enqueueGeneralRetirement(retirement());
      coordinator.clearForHandoff();
      host.setBlockingOverlay(null);
      expect(presentGeneralRetirement).not.toHaveBeenCalled();
    });

    it('is a no-op after victory, and a new game starts with a clean slate', () => {
      const presentGeneralRetirement = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentGeneralRetirement }));
      coordinator.enqueueVictory({} as VictoryPanelOptions);
      coordinator.enqueueGeneralRetirement(retirement());
      expect(presentGeneralRetirement).not.toHaveBeenCalled();
      coordinator.clearForNewGame();
      coordinator.enqueueGeneralRetirement(retirement());
      expect(presentGeneralRetirement).toHaveBeenCalledTimes(1);
    });

    it('the real presentation blocks the UI while open, wires Hall of Fame, and frees the UI when dismissed', () => {
      const layer = document.createElement('div');
      document.body.appendChild(layer);
      const host = createPanelHost(layer);
      const openHallOfFame = vi.fn();
      const coordinator = createCeremonyCoordinator({
        views: panelViews.ceremonies,
        host, reducedMotion: () => false, requestMapHighlight: vi.fn(), playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(), openCity: vi.fn(), openJournal: vi.fn(), openHallOfFame,
      });
      coordinator.enqueueGeneralRetirement(retirement());
      expect(host.isInteractionBlocked()).toBe(true);
      const hall = [...layer.querySelectorAll('button')].find(b => /hall of fame/i.test(b.textContent ?? ''))!;
      hall.click();
      expect(host.isInteractionBlocked()).toBe(false);
      expect(openHallOfFame).toHaveBeenCalledTimes(1);
      expect(layer.querySelector('#general-retirement-ceremony')).toBeNull();
    });
  });

  describe('Grand Contest medal moment (#1693)', () => {
    const medal = (over: Partial<GrandContestMedalMomentItem> = {}): GrandContestMedalMomentItem => ({
      civId: 'player', contestId: 'grand-exhibition', edition: 1, contestName: 'Grand Exhibition', icon: '🎡',
      headline: 'You earned Gold in the Grand Exhibition.', prizeLines: ['+3 production in every city'], champion: false, ...over,
    });

    it('presents a queued medal once, deduped by contest edition', async () => {
      const shown: string[] = [];
      const coordinator = createCeremonyCoordinator(baseDeps({
        presentGrandContestMedal: item => { shown.push(`${item.contestId}#${item.edition}`); return Promise.resolve(); },
      }));
      coordinator.enqueueGrandContestMedal(medal());
      coordinator.enqueueGrandContestMedal(medal());
      coordinator.enqueueGrandContestMedal(medal({ edition: 2 }));
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(shown).toEqual(['grand-exhibition#1', 'grand-exhibition#2']);
    });

    it("clearForHandoff drops a queued medal so it never plays on the next player's screen", () => {
      const host = createPanelHost(document.createElement('div'));
      const presentGrandContestMedal = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ host, presentGrandContestMedal }));
      host.setBlockingOverlay('city-panel');
      coordinator.enqueueGrandContestMedal(medal());
      coordinator.clearForHandoff();
      host.setBlockingOverlay(null);
      expect(presentGrandContestMedal).not.toHaveBeenCalled();
    });

    it('is a no-op after victory, and a new game starts clean', () => {
      const presentGrandContestMedal = vi.fn((): Promise<void> => new Promise(() => {}));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentGrandContestMedal }));
      coordinator.enqueueVictory({} as VictoryPanelOptions);
      coordinator.enqueueGrandContestMedal(medal());
      expect(presentGrandContestMedal).not.toHaveBeenCalled();
      coordinator.clearForNewGame();
      coordinator.enqueueGrandContestMedal(medal());
      expect(presentGrandContestMedal).toHaveBeenCalledTimes(1);
    });

    it('the real card blocks the UI while open, shows the headline and prizes, and frees the UI on Continue', () => {
      const layer = document.createElement('div');
      document.body.appendChild(layer);
      const host = createPanelHost(layer);
      const coordinator = createCeremonyCoordinator({
        views: panelViews.ceremonies,
        host, reducedMotion: () => false, requestMapHighlight: vi.fn(), playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(), openCity: vi.fn(), openJournal: vi.fn(),
      });
      coordinator.enqueueGrandContestMedal(medal({ champion: true, headline: 'You won the Grand Exhibition! A trophy now stands in Roma.', prizeLines: ['+3 production in every city', '+2 happiness'] }));
      const card = layer.querySelector<HTMLElement>('#grand-contest-medal-ceremony')!;
      expect(card.textContent).toContain('You won the Grand Exhibition! A trophy now stands in Roma.');
      expect(card.textContent).toContain('+2 happiness');
      expect(host.isInteractionBlocked()).toBe(true);
      card.querySelector<HTMLButtonElement>('[data-grand-contest-medal-action="continue"]')!.click();
      expect(layer.querySelector('#grand-contest-medal-ceremony')).toBeNull();
      expect(host.isInteractionBlocked()).toBe(false);
      layer.remove();
    });

    it('beginDeferredAction and endAction after victory never exit terminal state', () => {
      const presentWonderDiscovery = vi.fn((): Promise<'continue'> => Promise.resolve('continue'));
      const coordinator = createCeremonyCoordinator(baseDeps({ presentWonderDiscovery }));
      coordinator.enqueueVictory({} as VictoryPanelOptions);
      coordinator.beginDeferredAction();
      coordinator.endAction();
      coordinator.enqueueWonderDiscovery({
        civId: 'p1',
        wonderId: 'grand_canyon',
        wonderName: 'Grand Canyon',
        coord: { q: 0, r: 0 },
      } as never);
      expect(presentWonderDiscovery).not.toHaveBeenCalled();
    });

    it('releases the blocking overlay if a ceremony view throws synchronously during mount and ignores duplicate onResolve', async () => {
      const layer = document.createElement('div');
      const host = createPanelHost(layer);
      const throwingViews: CeremonyCoordinatorDeps['views'] = {
        ...panelViews.ceremonies,
        eventChainConclusion: vi.fn(() => { throw new Error('mount failure'); }),
        grandContestMedal: vi.fn((_container, _item, callbacks) => {
          callbacks.onResolve();
          callbacks.onResolve();
          return document.createElement('div');
        }),
      };
      const coordinator = createCeremonyCoordinator({
        views: throwingViews,
        host,
        reducedMotion: () => false,
        requestMapHighlight: vi.fn(),
        playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(),
        openCity: vi.fn(),
        openJournal: vi.fn(),
      });

      expect(() => coordinator.enqueueEventChainConclusion(eventChainItem())).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
      expect(host.isInteractionBlocked()).toBe(false);

      const unblockedHost = createPanelHost(layer);
      const secondCoordinator = createCeremonyCoordinator({
        views: throwingViews,
        host: unblockedHost,
        reducedMotion: () => false,
        requestMapHighlight: vi.fn(),
        playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(),
        openCity: vi.fn(),
        openJournal: vi.fn(),
      });
      secondCoordinator.enqueueGrandContestMedal(medal());
      await Promise.resolve();
      await Promise.resolve();
      expect(unblockedHost.isInteractionBlocked()).toBe(false);
    });

    it('ignores stale victory afterUnblock callbacks if clearForNewGame already started a new campaign', async () => {
      const layer = document.createElement('div');
      const host = createPanelHost(layer);
      let staleOnNewGame!: () => void;
      const onNewGame = vi.fn();
      const coordinator = createCeremonyCoordinator({
        views: {
          ...panelViews.ceremonies,
          victory: vi.fn((_container, options) => {
            staleOnNewGame = options.onNewGame;
            return document.createElement('div');
          }),
        },
        host,
        reducedMotion: () => false,
        requestMapHighlight: vi.fn(),
        playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(),
        openCity: vi.fn(),
        openJournal: vi.fn(),
      });

      coordinator.enqueueVictory(victoryOptions({ onNewGame }));
      expect(host.isInteractionBlocked()).toBe(true);

      coordinator.clearForNewGame();
      staleOnNewGame();
      await Promise.resolve();

      expect(host.isInteractionBlocked()).toBe(false);
      expect(onNewGame).not.toHaveBeenCalled();
    });

    it('clearForNewGame immediately releases active modal and wonder overlays and prevents stale resolutions from popping a new game overlay', async () => {
      const layer = document.createElement('div');
      const host = createPanelHost(layer);
      let staleMedalResolve!: () => void;
      let staleWonderResolve!: (action: WonderDiscoveryCeremonyAction) => void;
      const coordinator = createCeremonyCoordinator({
        views: {
          ...panelViews.ceremonies,
          grandContestMedal: vi.fn((_container, _item, callbacks) => {
            staleMedalResolve = callbacks.onResolve;
            return document.createElement('div');
          }),
        },
        host,
        reducedMotion: () => false,
        requestMapHighlight: vi.fn(),
        playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(),
        openCity: vi.fn(),
        openJournal: vi.fn(),
        presentWonderDiscovery: () => new Promise<WonderDiscoveryCeremonyAction>(resolve => {
          staleWonderResolve = resolve;
        }),
      });

      coordinator.enqueueGrandContestMedal(medal());
      expect(host.isInteractionBlocked()).toBe(true);

      coordinator.clearForNewGame();
      expect(host.isInteractionBlocked()).toBe(false);

      host.setBlockingOverlay('new-game-panel');
      staleMedalResolve();
      await Promise.resolve();
      expect(host.isInteractionBlocked()).toBe(true);
      host.setBlockingOverlay(null);

      coordinator.enqueueWonderDiscovery(wonderItem());
      expect(host.isInteractionBlocked()).toBe(true);

      coordinator.clearForNewGame();
      expect(host.isInteractionBlocked()).toBe(false);

      host.setBlockingOverlay('second-new-game-panel');
      staleWonderResolve('continue');
      await Promise.resolve();
      await Promise.resolve();
      expect(host.isInteractionBlocked()).toBe(true);
    });
  });
});

/**
 * #1992 — ceremonies across hot-seat seats, model-checked against the real coordinator.
 *
 * Every sequence of: a wonder reveal or an event-chain conclusion queued for the seat now playing, an animated move
 * starting (only while nothing is presenting, as the UI allows) and settling, the presenting ceremony finishing,
 * a hot-seat handoff (not mid-move) and victory. The order across queues is the engine's business, not the
 * contract's, so the model accepts any eligible choice and checks the choice the real coordinator makes:
 *
 *   - at most one ceremony presents, and each plays at most once;
 *   - a ceremony that starts was queued for the seat now playing and is still queued (a handoff drops the backlog,
 *     victory drops everything but itself), and it is the oldest of its kind;
 *   - a reveal queued during a move waits for the move to settle;
 *   - after victory only victory plays, and nothing new is queued;
 *   - nothing eligible is left waiting while nothing presents and no move is in progress.
 */
describe('#1992 — ceremonies across seats, model-checked', () => {
  type Op = 'wonder' | 'chain' | 'move' | 'settle' | 'finish' | 'handoff' | 'victory';
  type Kind = 'wonder' | 'chain' | 'victory';
  interface Moment { id: string; kind: Kind; seat: 'A' | 'B'; waiting: boolean }
  interface CeremonyModel {
    seat: 'A' | 'B';
    moving: boolean;
    terminal: boolean;
    presenting: Moment | null;
    backlog: Moment[];
    queued: number;
  }
  const STEPS = 6;

  function enabledOps(model: CeremonyModel): Op[] {
    const ops: Op[] = ['wonder', 'chain'];
    if (!model.presenting && !model.moving) ops.push('move');
    if (model.moving) ops.push('settle');
    if (model.presenting) ops.push('finish');
    if (!model.moving && !model.terminal) ops.push('handoff', 'victory');
    return ops;
  }

  function apply(model: CeremonyModel, op: Op): void {
    if (op === 'wonder' || op === 'chain') {
      model.queued += 1;
      if (model.terminal) return; // after victory nothing new is queued
      model.backlog.push({ id: `${op}-${model.queued}`, kind: op, seat: model.seat, waiting: op === 'wonder' && model.moving });
    } else if (op === 'move') {
      model.moving = true;
    } else if (op === 'settle') {
      model.moving = false;
      for (const moment of model.backlog) moment.waiting = false;
    } else if (op === 'finish') {
      model.presenting = null;
    } else if (op === 'handoff') {
      model.seat = model.seat === 'A' ? 'B' : 'A';
      model.backlog = [];
    } else {
      model.terminal = true;
      model.backlog = [{ id: 'victory', kind: 'victory', seat: model.seat, waiting: false }];
    }
  }

  /** The steps a script takes; the model is re-driven against the real choices in the check. */
  function runModel(decide: Decide<Op>): Op[] {
    const model: CeremonyModel = { seat: 'A', moving: false, terminal: false, presenting: null, backlog: [], queued: 0 };
    const ops: Op[] = [];
    for (let i = 0; i < STEPS; i++) {
      const op = decide(enabledOps(model));
      ops.push(op);
      apply(model, op);
      // The model's own presentation choice while exploring: the first eligible moment, so the reachable states
      // (and so the offered ops) match the real coordinator's in every case the contract cares about.
      if (!model.presenting) {
        const next = model.backlog.find(moment => !moment.waiting);
        if (next) {
          model.presenting = next;
          model.backlog = model.backlog.filter(moment => moment !== next);
        }
      }
    }
    return ops;
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  async function check(ops: readonly Op[]): Promise<{ step: number; consumed: number; message: string } | null> {
    const host = createPanelHost(document.createElement('div'));
    let presenting: { id: string; finish: () => void } | null = null;
    const started: string[] = [];
    const overlap: string[] = [];
    const present = (id: string, overlay: boolean) => new Promise<void>(resolve => {
      if (presenting) overlap.push(`${id} started while ${presenting.id} was presenting`);
      started.push(id);
      if (overlay) host.setBlockingOverlay(`ceremony-${id}`);
      presenting = {
        id,
        finish: () => {
          presenting = null;
          if (overlay) host.setBlockingOverlay(null);
          resolve();
        },
      };
    });
    const coordinator = createCeremonyCoordinator(baseDeps({
      host,
      // The wonder adapter pushes its own overlay around `present`; the others are replaced whole, overlay included.
      presentWonderDiscovery: item => present(item.wonderId, false).then(() => 'continue' as const),
      presentEventChainConclusion: item => present(item.chainId, true),
      presentVictory: () => present('victory', true),
    }));

    const model: CeremonyModel = { seat: 'A', moving: false, terminal: false, presenting: null, backlog: [], queued: 0 };
    for (const [index, op] of ops.entries()) {
      const fail = (message: string) => ({ step: index + 1, consumed: index + 1, message: `after ${op}: ${message}` });
      const before = started.length;
      apply(model, op);
      const civId = model.seat === 'A' ? 'player-1' : 'player-2';
      if (op === 'wonder') coordinator.enqueueWonderDiscovery(wonderItem({ civId, wonderId: `wonder-${model.queued}` }));
      else if (op === 'chain') coordinator.enqueueEventChainConclusion(eventChainItem({ civId, chainId: `chain-${model.queued}` }));
      else if (op === 'move') coordinator.beginDeferredAction();
      else if (op === 'settle') coordinator.endAction();
      else if (op === 'finish') (presenting as { finish: () => void } | null)?.finish();
      else if (op === 'handoff') coordinator.clearForHandoff();
      else coordinator.enqueueVictory(victoryOptions());
      await settle();

      if (overlap.length > 0) return fail(overlap[0]!);
      for (const id of started.slice(before)) {
        const moment = model.backlog.find(candidate => candidate.id === id);
        if (!moment) return fail(`${id} started, but it is not queued (played already, or dropped by a handoff or victory)`);
        if (moment.seat !== model.seat) return fail(`${id} was queued for seat ${moment.seat} but started on seat ${model.seat}'s turn`);
        if (moment.waiting) return fail(`${id} started while the move it was queued during has not settled`);
        const oldest = model.backlog.find(candidate => candidate.kind === moment.kind);
        if (oldest !== moment) return fail(`${id} started before the older ${oldest!.id}`);
        model.backlog = model.backlog.filter(candidate => candidate !== moment);
        model.presenting = moment;
      }
      const realPresenting = (presenting as { id: string } | null)?.id ?? null;
      if (realPresenting !== (model.presenting?.id ?? null)) {
        return fail(`presenting ${realPresenting ?? 'nothing'}, the model has ${model.presenting?.id ?? 'nothing'}`);
      }
      const stuck = model.backlog.find(moment => !moment.waiting);
      if (!model.presenting && !model.moving && stuck) return fail(`${stuck.id} is eligible but nothing is presenting`);
    }
    return null;
  }

  // Bounded: every ceremony sequence of STEPS operations.
  const scripts = exploreScripts<Op, Op[]>(runModel, { maxScripts: 50_000 });

  it(`the real coordinator satisfies the model for all ${scripts.length} sequences of ${STEPS} operations`, async () => {
    expect(scripts.length).toBeGreaterThan(1_000);
    const counterexample = await minimalCounterexample(scripts, ({ result: ops }) => check(ops));
    expect(counterexample && formatCounterexample(counterexample, op => op)).toBeNull();
  });
});

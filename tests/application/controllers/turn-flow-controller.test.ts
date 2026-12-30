import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
// @vitest-environment jsdom
import { editSessionState } from '../../helpers/edit-session-state';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createUnit } from '@/domain/units/unit-creation.commands';
import type { GameState, HotSeatPlayer, Religion, Unit } from '@/core/types';
import { createSelectionStore } from '@/application/selection-store';
import { createPanelHost } from '@/application/panel-host';
import { createCeremonyCoordinator } from '@/application/controllers/ceremony-coordinator';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import * as saveManager from '@/adapters/storage/save-manager';
import * as aiRoundScheduler from '@/engine/ai/ai-round-scheduler';
import * as strategicWarningSystem from '@/systems/strategic-warning-system';
import * as supplyWarningSystem from '@/domain/logistics/supply-warning.view';
import * as cityCaptureSystem from '@/systems/city-capture-system';
import * as hotseatOutcome from '@/engine/turn/hotseat-outcome';
import type { PendingCityCaptureChoice } from '@/application/city-assault-flow';
import {
  createTurnFlowController,
  type TurnFlowControllerDeps,
} from '@/application/controllers/turn-flow-controller';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { subscribeRecordingViews } from '../../helpers/session-subscribers';
import { baseDeps, clearRequiredChoices, fakeRenderer, idCounters, makeFixture } from '../../helpers/turn-flow-harness';
import { panelViews } from '@/adapters/ui/panel-views';
import { owned } from '../../helpers/owned-state';

vi.mock('@/adapters/storage/save-manager', async () => {
  const actual = await vi.importActual<typeof saveManager>('@/adapters/storage/save-manager');
  return { ...actual, autoSave: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('@/engine/ai/ai-round-scheduler', async () => {
  const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
  return { ...actual, processNonHumanMajorRound: vi.fn(actual.processNonHumanMajorRound) };
});

vi.mock('@/systems/strategic-warning-system', async () => {
  const actual = await vi.importActual<typeof strategicWarningSystem>('@/systems/strategic-warning-system');
  return { ...actual, applyStrategicWarningTransitions: vi.fn(actual.applyStrategicWarningTransitions) };
});

vi.mock('@/domain/logistics/supply-warning.view', async () => {
  const actual = await vi.importActual<typeof supplyWarningSystem>('@/domain/logistics/supply-warning.view');
  return { ...actual, supplyWarningNotices: vi.fn(actual.supplyWarningNotices) };
});

vi.mock('@/systems/city-capture-system', async () => {
  const actual = await vi.importActual<typeof cityCaptureSystem>('@/systems/city-capture-system');
  return { ...actual, majorCityCaptureEvents: vi.fn(actual.majorCityCaptureEvents) };
});

vi.mock('@/engine/turn/hotseat-outcome', async () => {
  const actual = await vi.importActual<typeof hotseatOutcome>('@/engine/turn/hotseat-outcome');
  return { ...actual, resolveHotSeatPostSimulation: vi.fn(actual.resolveHotSeatPostSimulation) };
});


function placeUnit(state: WorkingState, owner: string, id: string, overrides: Partial<Unit> = {}): Unit {
  const template = createUnit('warrior', owner, { q: 0, r: 0 }, idCounters);
  state.units[id] = { ...template, id, owner, position: { q: 0, r: 0 }, ...overrides };
  if (!owned(state.civilizations, owner).units.includes(id)) owned(state.civilizations, owner).units.push(id);
  return state.units[id];
}

function makeHotSeatFixture(): WorkingState {
  const state = makeFixture();
  const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
  owned(state.civilizations, 'player').isHuman = true;
  owned(state.civilizations, aiCivId).isHuman = true;
  const players: HotSeatPlayer[] = [
    { name: 'Alice', slotId: 'player', civType: fixtureValue(state.civilizations['player']).civType, isHuman: true },
    { name: 'Bob', slotId: aiCivId, civType: fixtureValue(state.civilizations[aiCivId]).civType, isHuman: true },
  ];
  state.hotSeat = { playerCount: 2, mapSize: 'small', players };
  return state;
}


async function flushMicrotasks(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
  }
}

/**
 * `required-choice-panel.ts` gives no id/data-* attribute to individual
 * research/build buttons -- only each section's `<h3>` heading text is a
 * stable anchor. Within "Choose Research", index 0 is always the first
 * available tech choice (it's appended before "Open Research"); within
 * "Choose Production", index 0 is always the first idle city's build choice
 * (appended before that row's "Build in …" button) -- both hold regardless of
 * how many techs/cities are on offer.
 */
function findSectionButton(container: HTMLElement, sectionTitle: string, buttonIndex = 0): HTMLButtonElement {
  const heading = Array.from(container.querySelectorAll('h3')).find(h => h.textContent === sectionTitle);
  const section = heading?.closest('section');
  const buttons = section ? Array.from(section.querySelectorAll('button')) : [];
  const button = buttons[buttonIndex];
  if (!button) throw new Error(`No button at index ${buttonIndex} in section "${sectionTitle}"`);
  return button as HTMLButtonElement;
}

describe('createTurnFlowController', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blocks endTurn before deselection when a city-capture choice is pending', async () => {
    const state = makeFixture();
    const selection = createSelectionStore();
    const city = Object.values(state.cities).find(candidate => candidate.owner !== 'player')!;
    selection.setPendingIntent({
      kind: 'city-capture',
      choice: {
        attackerId: 'player',
        cityId: city.id,
        targetCoord: city.position,
        occupiedPopulation: city.population,
        razeGold: 0,
      },
    });
    const deps = baseDeps(state, { selection });

    await createTurnFlowController(deps).endTurn({ allowUnmovedUnits: true });

    expect(deps.deselectUnit).not.toHaveBeenCalled();
    expect(session_getState(deps).turn).toBe(state.turn);
    expect(deps.showNotification).toHaveBeenCalledWith(
      'Choose whether to occupy or raze the captured city before ending the turn.',
      'info',
    );
  });

  describe('endTurn — solo mode', () => {
    it('coalesces concurrent requests into one turn and accepts a new request after settlement', async () => {
      const state = makeFixture();
      const startingTurn = state.turn;
      const deps = baseDeps(state);
      let releaseSave!: () => void;
      const pendingSave = new Promise<void>(resolveSave => {
        releaseSave = resolveSave;
      });
      vi.mocked(saveManager.autoSave).mockImplementation(() => pendingSave);
      const turnFlow = createTurnFlowController(deps);
      const shown = vi.fn();
      const stopFollowing = turnFlow.followEndTurns(shown);
      const lateFollower = vi.fn();

      const first = turnFlow.endTurn({ allowUnmovedUnits: true });
      const second = turnFlow.endTurn({ allowUnmovedUnits: true });
      const sharedTheSameFlight = second === first;

      turnFlow.followEndTurns(lateFollower);

      releaseSave();
      await Promise.all([first, second]);

      expect(shown.mock.calls).toEqual([[first]]);
      expect(lateFollower.mock.calls[0]).toEqual([first]);
      stopFollowing();
      expect(sharedTheSameFlight).toBe(true);
      expect(saveManager.autoSave).toHaveBeenCalledTimes(1);
      expect(deps.session.getState().turn).toBe(startingTurn + 1);

      const later = turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(later).not.toBe(first);
      await later;
      expect(shown).toHaveBeenCalledTimes(1);
      expect(lateFollower).toHaveBeenCalledTimes(2);

      expect(saveManager.autoSave).toHaveBeenCalledTimes(2);
      expect(deps.session.getState().turn).toBe(startingTurn + 2);
    });

    it('runs the completed round, replays AI moves, then refreshes, then opens required choices, in order', async () => {
      const state = makeFixture();
      const order: string[] = [];
      const deps = baseDeps(state, {
        renderLoop: fakeRenderer({
          setRenderView: vi.fn(() => order.push('setGameState')),
        }),
        updateHUD: vi.fn(() => order.push('updateHUD')),
      });
      const turnFlow = createTurnFlowController(deps);

      // `replayAIMoves`'s own behavior (filtering, the 6-move cap,
      // gate-abort) is covered directly by the "captureAIMoves /
      // replayAIMoves" describe block below; here we only need proof it
      // runs *between* the round completing and the refresh, which
      // `await`ing it inline in `endTurn` already guarantees structurally
      // — `setGameState` (pre-replay) must complete before `updateHUD`
      // (post-replay) per the order array below.
      await turnFlow.endTurn();

      expect(order).toEqual(['setGameState', 'updateHUD']);
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringMatching(/^Turn \d+$/), 'info');
      expect(saveManager.autoSave).toHaveBeenCalled();
    });

    it('publishes the finished round to subscribers even when it ends the game (#1015)', async () => {
      // The round is adopted silently ('presentation-deferred') so AI moves can be captured
      // for replay. The victory branch returns before the normal refresh, so it must publish
      // itself -- otherwise the renderer and HUD keep showing the pre-round world behind the
      // victory ceremony.
      const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementationOnce((current, eventBus) => {
        const result = actual.processNonHumanMajorRound(current, eventBus);
        return { ...result, state: { ...result.state, gameOver: true, gameOverReason: 'domination' as const } };
      });
      const state = makeFixture();
      const deps = baseDeps(state);
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn();

      expect(deps.session.getState().gameOver).toBe(true);
      expect(published.length).toBeGreaterThanOrEqual(1);
      expect(published.at(-1)).toBe(deps.session.getState());
    });

    it('advances the ending player\'s Council baseline on the turn they leave, before the round runs (#1238)', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      expect(deps.session.getState().assessmentDigestByCiv).toBeUndefined();

      await createTurnFlowController(deps).endTurn();

      const digests = deps.session.getState().assessmentDigestByCiv;
      expect(Object.keys(digests ?? {})).toEqual(['player']);
      // Recorded as the player left (turn N), not after the round advanced the world to N+1.
      expect(fixtureValue(digests?.player).turn).toBe(state.turn);
      expect(deps.session.getState().turn).toBeGreaterThan(state.turn);
    });

    it('a blocked end turn does not advance the baseline (#1238)', async () => {
      const state = makeFixture();
      const selection = createSelectionStore();
      const city = Object.values(state.cities).find(candidate => candidate.owner !== 'player')!;
      selection.setPendingIntent({
        kind: 'city-capture',
        choice: { attackerId: 'player', cityId: city.id, targetCoord: city.position, occupiedPopulation: city.population, razeGold: 0 },
      });
      const deps = baseDeps(state, { selection });

      await createTurnFlowController(deps).endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().assessmentDigestByCiv).toBeUndefined();
    });

    it('is a no-op when state.gameOver is true', async () => {
      const state = makeFixture();
      state.gameOver = true;
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn();

      expect(deps.showNotification).not.toHaveBeenCalled();
      expect(deps.updateHUD).not.toHaveBeenCalled();
      expect(saveManager.autoSave).not.toHaveBeenCalled();
    });

    it('a pending religion boon blocks endTurn and toasts, without advancing the turn', async () => {
      const state = makeFixture();
      const startingTurn = state.turn;
      state.religions = {
        'rel-1': {
          id: 'rel-1',
          name: 'Sun Worship',
          ownerCivId: 'player',
          foundedTurn: 1,
          followers: {},
          boon: undefined,
        } as Religion,
      };
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn();

      expect(deps.showNotification).toHaveBeenCalledWith(
        'Choose a boon for your religion before ending the turn.',
        'info',
      );
      expect(session_getState(deps).turn).toBe(startingTurn);
      expect(saveManager.autoSave).not.toHaveBeenCalled();
    });
  });

  describe('endTurn — solo completed-round persistence', () => {
    const SAVE_FAILED = /could not be saved/i;
    const roundsRun = (): number => vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mock.calls.length;
    const savedTurns = (): number[] => vi.mocked(saveManager.autoSave).mock.calls.map(([saved]) => saved.turn);

    beforeEach(() => {
      vi.mocked(saveManager.autoSave).mockReset();
      vi.mocked(saveManager.autoSave).mockResolvedValue(undefined);
    });

    it('a failed autosave is reported as a save failure, and End Turn retries the save before any new round', async () => {
      const state = makeFixture();
      const startingTurn = state.turn;
      const deps = baseDeps(state);
      const saved = vi.fn();
      deps.bus.on('game:saved', saved);
      const turnFlow = createTurnFlowController(deps);
      vi.mocked(saveManager.autoSave)
        .mockRejectedValueOnce(new Error('QuotaExceededError'))
        .mockRejectedValueOnce(new Error('QuotaExceededError'));

      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().turn).toBe(startingTurn + 1);
      expect(roundsRun()).toBe(1);
      expect(saved).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringMatching(SAVE_FAILED), 'warning');
      expect(deps.showNotification).not.toHaveBeenCalledWith('Error processing turn!', 'warning');

      // Second press: the retry fails again. The completed round must not be abandoned by running another.
      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(roundsRun()).toBe(1);
      expect(deps.session.getState().turn).toBe(startingTurn + 1);
      expect(savedTurns()).toEqual([startingTurn + 1, startingTurn + 1]);

      // Third press: the retry succeeds, so the round is durable and the player's End Turn proceeds.
      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(savedTurns()).toEqual([startingTurn + 1, startingTurn + 1, startingTurn + 1, startingTurn + 2]);
      expect(roundsRun()).toBe(2);
      expect(deps.session.getState().turn).toBe(startingTurn + 2);
      expect(saved.mock.calls.map(([payload]) => payload.turn)).toEqual([startingTurn + 1, startingTurn + 2]);
    });

    it('does not carry a pending save retry into a different campaign', async () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('QuotaExceededError'));
      await turnFlow.endTurn({ allowUnmovedUnits: true });

      const other = makeFixture();
      other.playthroughId = 'a-different-playthrough';
      deps.session.commit(other);
      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(roundsRun()).toBe(2);
      expect(vi.mocked(saveManager.autoSave).mock.calls.at(-1)![0].playthroughId).toBe('a-different-playthrough');
    });

    it('autosaves the final round when it ends the game', async () => {
      const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementationOnce((current, eventBus) => {
        const result = actual.processNonHumanMajorRound(current, eventBus);
        return { ...result, state: { ...result.state, gameOver: true, gameOverReason: 'domination' as const } };
      });
      const state = makeFixture();
      const deps = baseDeps(state);
      const saved = vi.fn();
      deps.bus.on('game:saved', saved);

      await createTurnFlowController(deps).endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().gameOver).toBe(true);
      expect(saveManager.autoSave).toHaveBeenCalledTimes(1);
      expect(vi.mocked(saveManager.autoSave).mock.calls[0]![0]).toBe(deps.session.getState());
      expect(saved).toHaveBeenCalledWith({ turn: state.turn + 1 });
      expect(deps.ceremonies.enqueueVictory).toHaveBeenCalledTimes(1);
    });

    it('reports a failed save of the final round instead of staying silent', async () => {
      const actual = await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler');
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementationOnce((current, eventBus) => {
        const result = actual.processNonHumanMajorRound(current, eventBus);
        return { ...result, state: { ...result.state, gameOver: true, gameOverReason: 'domination' as const } };
      });
      vi.mocked(saveManager.autoSave).mockRejectedValueOnce(new Error('QuotaExceededError'));
      const deps = baseDeps(makeFixture());
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringMatching(SAVE_FAILED), 'warning');
      expect(deps.ceremonies.enqueueVictory).toHaveBeenCalledTimes(1);

      // A later End Turn (e.g. a keyboard shortcut behind the ceremony) retries the save, never a round.
      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(saveManager.autoSave).toHaveBeenCalledTimes(2);
      expect(vi.mocked(saveManager.autoSave).mock.calls[1]![0].gameOver).toBe(true);
      expect(roundsRun()).toBe(1);
    });

    it('a presentation failure after the round is adopted still publishes and saves the round', async () => {
      const state = makeFixture();
      const startingTurn = state.turn;
      const deps = baseDeps(state, {
        checkAdvisors: vi.fn(() => { throw new Error('advisor exploded'); }),
      });
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().turn).toBe(startingTurn + 1);
      expect(published.at(-1)).toBe(deps.session.getState());
      expect(savedTurns()).toEqual([startingTurn + 1]);
      expect(deps.showNotification).not.toHaveBeenCalledWith(expect.stringMatching(SAVE_FAILED), 'warning');

      // The next End Turn runs a new round normally: nothing was left pending.
      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(roundsRun()).toBe(2);
    });

    it('a failed simulation adopts nothing, saves nothing, and End Turn simulates again', async () => {
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementationOnce(() => {
        throw new Error('AI exploded');
      });
      const state = makeFixture();
      const startingTurn = state.turn;
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().turn).toBe(startingTurn);
      expect(saveManager.autoSave).not.toHaveBeenCalled();
      expect(deps.showNotification).toHaveBeenCalledWith(expect.stringMatching(/could not be completed/i), 'warning');

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(deps.session.getState().turn).toBe(startingTurn + 1);
      expect(savedTurns()).toEqual([startingTurn + 1]);
    });
  });

  describe('endTurn — hot-seat mode', () => {
    it('suppresses the presentation gate, mutes audio, autosaves, and restores volume once the handoff resolves', async () => {
      const state = makeHotSeatFixture();
      const deps = baseDeps(state, {
        userSettingsStore: { getMasterVolume: () => 0.6 },
      });
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      // beginHotSeatHandoff suppresses synchronously before the handoff UI's
      // "ready" callback can fire.
      expect(deps.roundPresentationGate.isSuppressed()).toBe(true);
      expect(deps.audio.setMasterVolume).toHaveBeenCalledWith(0);

      await flushMicrotasks();
      // Non-completing handoff (round not complete): auto-marks ready, so click through.
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      expect(saveManager.autoSave).toHaveBeenCalled();
      expect(deps.audio.setMasterVolume).toHaveBeenCalledWith(0.6);
      expect(deps.roundPresentationGate.isSuppressed()).toBe(false);
    });

    it('endTurn refuses while a handoff is unrevealed, so it can never end the next seat\'s turn (the UI blocks it too; this is the owner\'s guard)', async () => {
      const state = makeHotSeatFixture();
      const nextSeat = state.hotSeat!.players.find(p => p.slotId !== state.currentPlayer)!.slotId;
      clearRequiredChoices(state, state.currentPlayer);
      clearRequiredChoices(state, nextSeat);
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn();
      await flushMicrotasks();
      // The next seat is now current, but has not been revealed: its turn is not playable yet.
      expect(deps.session.getState().currentPlayer).toBe(nextSeat);
      const veiled = deps.session.getState();
      const handoffsShown = vi.mocked(deps.setBlockingOverlay).mock.calls.filter(c => c[0] === 'turn-handoff').length;

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      await flushMicrotasks();

      expect(deps.session.getState()).toBe(veiled);
      expect(vi.mocked(deps.setBlockingOverlay).mock.calls.filter(c => c[0] === 'turn-handoff')).toHaveLength(handoffsShown);
      expect(document.querySelectorAll('#turn-handoff')).toHaveLength(1);

      // Once that seat is revealed, its own End Turn works normally.
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      expect(document.querySelector('#turn-handoff')).toBeNull();
      await turnFlow.endTurn({ allowUnmovedUnits: true });
      await flushMicrotasks();
      expect(document.querySelectorAll('#turn-handoff')).toHaveLength(1);
      document.querySelector('#turn-handoff')?.remove();
    });

    it('records the baseline for the ending human seat only, never the next seat\'s (#1238)', async () => {
      const state = makeHotSeatFixture();
      const endingSeat = state.currentPlayer;
      const otherHuman = Object.values(state.civilizations).find(civ => civ.isHuman && civ.id !== endingSeat);
      expect(otherHuman, 'fixture needs a second human seat').toBeDefined();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      // Recorded synchronously, before the handoff or the round: the ending seat only.
      expect(Object.keys(deps.session.getState().assessmentDigestByCiv ?? {})).toEqual([endingSeat]);
      expect(deps.session.getState().assessmentDigestByCiv?.[otherHuman!.id]).toBeUndefined();

      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;
    });

    it('adopts the incoming player silently: no subscriber sees their state until the viewer is revealed (#1015)', async () => {
      // Publishing would flash the next player's fog, yields and units through the renderer/HUD
      // while the previous viewer is still looking at the screen. This is the one place the
      // silence is a privacy requirement, not a shortcut ('viewer-not-yet-revealed').
      const state = makeHotSeatFixture();
      const previousViewer = state.currentPlayer;
      const deps = baseDeps(state);
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));

      const endTurnPromise = createTurnFlowController(deps).endTurn();
      await flushMicrotasks();

      // The handoff veil is up and the session already holds the next player...
      expect(document.querySelector('#handoff-confirm')).not.toBeNull();
      expect(deps.session.getState().currentPlayer).not.toBe(previousViewer);
      // ...but nothing was published for them.
      expect(published.filter(next => next.currentPlayer !== previousViewer)).toEqual([]);

      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      // Once the viewer is revealed, publication happens.
      expect(published.some(next => next.currentPlayer === deps.session.getState().currentPlayer)).toBe(true);
    });

    it('#1199: the recording renderer/HUD never receive the incoming viewer state before reveal', async () => {
      // Complements the published-array test above by using the same recording
      // renderer + HUD subscriptions bootstrap.ts wires (#1199): a controller
      // push, or an early publish, would reach them before the reveal.
      const state = makeHotSeatFixture();
      const previousViewer = state.currentPlayer;
      const deps = baseDeps(state);
      const views = subscribeRecordingViews(deps.session);

      const endTurnPromise = createTurnFlowController(deps).endTurn();
      await flushMicrotasks();

      expect(document.querySelector('#handoff-confirm')).not.toBeNull();
      const incomingViewer = deps.session.getState().currentPlayer;
      expect(incomingViewer).not.toBe(previousViewer);
      // Nothing reached the renderer for the incoming viewer: no controller push,
      // no publication (the array may hold the outgoing viewer's own refreshes).
      expect(views.renderer.setGameState.mock.calls.every(call => call[0].currentPlayer === previousViewer)).toBe(true);

      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      // On reveal the incoming viewer's state does publish.
      expect(views.renderer.setGameState.mock.calls.some(call => call[0].currentPlayer === incomingViewer)).toBe(true);
      views.unsubscribe();
    });

    it('removes the private diplomacy inbox before the hot-seat veil mounts (#910)', async () => {
      const state = makeHotSeatFixture();
      const uiLayer = document.createElement('div');
      const panel = document.createElement('div'); panel.id = 'diplomacy-panel';
      panel.textContent = 'Private incoming vassalage offer'; uiLayer.append(panel);
      const deps = baseDeps(state, { uiLayer });
      const handoff = createTurnFlowController(deps).endTurn();
      expect(uiLayer.querySelector('#diplomacy-panel')).toBeNull();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await handoff;
    });

    it('closes the strategic-launch flow panel and clears its map preview on handoff (#545 MR8)', async () => {
      const state = makeHotSeatFixture();
      const setStrategicLaunchPreview = vi.fn();
      const testUiLayer = document.createElement('div');
      const launchPanel = document.createElement('div');
      launchPanel.id = 'strategic-launch-flow';
      testUiLayer.appendChild(launchPanel);
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        renderLoop: fakeRenderer({ setStrategicLaunchPreview }),
      });
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      // beginHotSeatHandoff's cleanup block (closePirateWatersPanels etc.,
      // now including this) runs synchronously before the handoff UI mounts
      // -- same timing as the roundPresentationGate assertion in the test
      // above.
      expect(testUiLayer.querySelector('#strategic-launch-flow')).toBeNull();
      expect(setStrategicLaunchPreview).toHaveBeenCalledWith(null);

      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;
    });

    it('clears a pending last-stand-target intent before the next hot-seat player can act (#544 MR6 item 87)', async () => {
      const state = makeHotSeatFixture();
      const selection = createSelectionStore();
      selection.setPendingIntent({ kind: 'last-stand-target', unitId: 'some-general', range: [] });
      const deps = baseDeps(state, {
        selection,
        // Wire the REAL deselectUnit -> selection.clear() contract instead of
        // baseDeps's default vi.fn() -- this test exists specifically to
        // prove that wiring runs before handoff, not just that some mock was
        // called.
        deselectUnit: () => selection.clear(),
      });
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      // deselectUnit() runs synchronously before the first await inside
      // endTurn (turn-flow-controller.ts:696, ahead of the awaited
      // beginHotSeatHandoff at :701) -- so the real ordering claim is
      // checkable immediately, before the handoff UI has even appeared, not
      // just "eventually true" once the whole promise settles.
      expect(selection.getPendingIntent()).toEqual({ kind: 'none' });

      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      expect(selection.getPendingIntent()).toEqual({ kind: 'none' });
    });
  });

  describe('difficulty — pending challenge applied at handoff', () => {
    it('applies a pending challenge to the correct civ exactly once at handoff, and a personal challenge only affects its own civ', async () => {
      const state = makeHotSeatFixture();
      const aiCivId = state.hotSeat!.players.find(p => p.slotId !== 'player')!.slotId;
      owned(state.civilizations, aiCivId).challenge = 'standard';
      owned(state.civilizations, aiCivId).pendingChallenge = 'veteran';
      owned(state.civilizations, 'player').challenge = 'standard';
      // No pendingChallenge on 'player' -- must remain untouched.

      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      const finalState = session_getState(deps);
      expect(fixtureValue(finalState.civilizations[aiCivId]).challenge).toBe('veteran');
      expect(fixtureValue(finalState.civilizations[aiCivId]).pendingChallenge).toBeUndefined();
      expect(fixtureValue(finalState.civilizations['player']).challenge).toBe('standard');
      expect(fixtureValue(finalState.civilizations['player']).pendingChallenge).toBeUndefined();
    });
  });

  // These four describe blocks replace source-grep assertions of the same
  // intent that used to live in tests/main.integration.test.ts and read
  // src/main.ts's raw text (see .claude/rules/hooks-and-tooling.md and this
  // phase's handoff for that convention). Now that the logic they guarded
  // has moved into this real, testable module, they assert runtime behavior
  // instead of source-text shape -- a strictly stronger guarantee than the
  // original (which only proved call *order in the source text*, not that
  // the calls actually execute in that order).
  describe('required choices open after the viewer can act (was: "opens required research choices...")', () => {
    it('solo endTurn shows required choices last, after the post-round refresh', async () => {
      const state = makeFixture();
      const order: string[] = [];
      const deps = baseDeps(state, {
        renderLoop: fakeRenderer({ setRenderView: vi.fn(() => order.push('setGameState')) }),
        updateHUD: vi.fn(() => order.push('updateHUD')),
        getElementById: vi.fn((id: string) => {
          if (id === 'required-choice-panel') order.push('showRequiredChoicesIfNeeded');
          return null;
        }),
      });
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn();

      // showRequiredChoicesIfNeeded also runs once as part of endTurn's own
      // pre-flight blocking check, before setGameState -- that's expected
      // (see endTurn's own two early-exit guards); the invariant under test
      // is that the *final* check happens after the refresh, not that it's
      // the only check.
      const updateHUDIndex = order.indexOf('updateHUD');
      expect(order.indexOf('setGameState')).toBeGreaterThanOrEqual(0);
      expect(updateHUDIndex).toBeGreaterThan(order.indexOf('setGameState'));
      expect(order.lastIndexOf('showRequiredChoicesIfNeeded')).toBeGreaterThan(updateHUDIndex);
    });

    // A Great General choice is queued at round end, and a hoard choice when a unit slays a beast while
    // defending. Hot seat opens both when the seat's turn begins; solo opened neither after a round, so the
    // player was told "Choose your reward" and saw no chooser until the game was reloaded.
    it('solo endTurn opens a pending hoard or Great General choice once the round is shown', async () => {
      const state = makeFixture();
      const order: string[] = [];
      const deps = baseDeps(state, {
        updateHUD: vi.fn(() => order.push('updateHUD')),
        maybeShowPendingHoardChoice: vi.fn(() => order.push('hoard')),
        maybeShowPendingGeneralChoice: vi.fn(() => order.push('general')),
      });

      await createTurnFlowController(deps).endTurn();

      expect(deps.maybeShowPendingHoardChoice).toHaveBeenCalledTimes(1);
      expect(deps.maybeShowPendingGeneralChoice).toHaveBeenCalledTimes(1);
      expect(order.indexOf('hoard')).toBeGreaterThan(order.indexOf('updateHUD'));
    });

    it('enterViewerTurn shows required choices last, after refreshing render/HUD state', () => {
      const state = makeFixture();
      const order: string[] = [];
      const deps = baseDeps(state, {
        renderLoop: fakeRenderer({ setRenderView: vi.fn(() => order.push('setGameState')) }),
        updateHUD: vi.fn(() => order.push('updateHUD')),
        getElementById: vi.fn((id: string) => {
          if (id === 'required-choice-panel') order.push('showRequiredChoicesIfNeeded');
          return null;
        }),
      });
      // Mirrors bootstrap.ts: the renderer then the HUD are session subscribers (#1015).
      deps.session.subscribe(next => deps.renderLoop.setRenderView(projectMapRenderView(next)));
      deps.session.subscribe(() => deps.updateHUD());

      createTurnFlowController(deps).enterViewerTurn('player');

      // showRequiredChoicesIfNeeded may probe the panel id twice (once to read
      // `existing`, once more inside closeRequiredChoicePanel() when nothing is
      // needed) -- the invariant under test is that its first probe comes after
      // the refresh, not that it probes exactly once.
      const updateHUDIndex = order.indexOf('updateHUD');
      expect(order.indexOf('setGameState')).toBeGreaterThanOrEqual(0);
      expect(updateHUDIndex).toBeGreaterThan(order.indexOf('setGameState'));
      expect(order.indexOf('showRequiredChoicesIfNeeded')).toBeGreaterThan(updateHUDIndex);
    });

    it('#544 MR3: enterViewerTurn checks for a pending Great General candidate choice', () => {
      const state = makeFixture();
      const deps = baseDeps(state);

      createTurnFlowController(deps).enterViewerTurn('player');

      expect(deps.maybeShowPendingGeneralChoice).toHaveBeenCalledTimes(1);
    });

    it('enterViewerTurn reports the passed nextSlotId, not session.currentPlayer, in the audio snapshot', () => {
      // Regression lock for a real review finding: an earlier draft had
      // enterViewerTurn() read session.getState().currentPlayer instead of
      // taking a parameter, on the (verified-at-the-time, but judged too
      // fragile) claim that the two are always equal when this fires. This
      // test pins the parameter as the source of truth so a future refactor
      // can't silently reintroduce that coupling.
      const state = makeFixture();
      const aiCivId = Object.keys(state.civilizations).find(id => id !== 'player')!;
      // session.currentPlayer deliberately does NOT match the nextSlotId argument.
      state.currentPlayer = 'player';
      const deps = baseDeps(state);
      let reportedCivId: string | undefined;
      deps.bus.on('currentPlayer:changed-after-handoff', ({ civId }) => { reportedCivId = civId; });

      createTurnFlowController(deps).enterViewerTurn(aiCivId);

      expect(reportedCivId).toBe(aiCivId);
    });
  });

  describe('completed-round scheduling and postprocess (was: "completed-round AI wiring")', () => {
    it('runs the shared non-human major-round scheduler exactly once per completed round', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const scheduler = vi.mocked(aiRoundScheduler.processNonHumanMajorRound);
      scheduler.mockClear();

      const result = turnFlow.runCurrentCompletedRound(state);

      expect(scheduler).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(true);
      // Both `endTurn`'s solo branch and `beginHotSeatHandoff`'s completed-round
      // branch call this same closure (see the exhaustive-diff verification in
      // this phase's PR) -- there is no separate per-mode AI-scheduling path
      // left to regress back to.
      const controllerSource = readFileSync(
        resolve(__dirname, '../../../src/application/controllers/turn-flow-controller.ts'),
        'utf8',
      );
      expect(controllerSource).not.toContain('processAITurn(');
      expect(controllerSource).not.toContain('getAIPlayers(');
    });

    it('wires the strategic-warning postprocess into every completed round', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const postprocess = vi.mocked(strategicWarningSystem.applyStrategicWarningTransitions);
      postprocess.mockClear();

      turnFlow.runCurrentCompletedRound(state);

      expect(postprocess).toHaveBeenCalledTimes(1);
    });

    it('wires the supply-warning postprocess into every completed round (#544 MR2)', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const postprocess = vi.mocked(supplyWarningSystem.supplyWarningNotices);
      postprocess.mockClear();

      turnFlow.runCurrentCompletedRound(state);

      expect(postprocess).toHaveBeenCalledTimes(1);
    });
  });

  describe('hot-seat handoff — strategic-warning audio cue (was: "emits one warning cue...")', () => {
    it('emits the strategic-warning audio cue only after the viewer turn has already been entered', async () => {
      const state = makeHotSeatFixture();
      const aiCivId = state.hotSeat!.players.find(p => p.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, aiCivId);
      state.pendingEvents = {
        [aiCivId]: [{ type: 'ai:strategic-warning', message: 'Enemy buildup detected', turn: state.turn }],
      } as GameState['pendingEvents'];
      const deps = baseDeps(state);
      const order: string[] = [];
      deps.bus.on('currentPlayer:changed-after-handoff', () => order.push('enterViewerTurn'));
      deps.bus.on('ai:strategic-warning-audio', () => order.push('strategic-warning-audio'));
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks();
      await endTurnPromise;

      expect(order).toEqual(['enterViewerTurn', 'strategic-warning-audio']);
    });
  });

  describe('hot-seat handoff — completed-round anonymity (was: "keeps completed-round handoff anonymous...")', () => {
    it('shows an anonymous "preparing" screen before the round simulation resolves the recipient', async () => {
      const state = makeHotSeatFixture();
      const aiCivId = state.hotSeat!.players.find(p => p.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, aiCivId);
      // aiCivId is last in hotSeat.players, so ending its turn completes the round.
      state.currentPlayer = aiCivId;
      const deps = baseDeps(state);

      const endTurnPromise = createTurnFlowController(deps).endTurn();

      // showTurnHandoff mounts to document.body (not the uiLayer container --
      // see turn-handoff.ts), so query globally, matching the #handoff-confirm/
      // #handoff-start queries the other hot-seat tests in this file already use.
      // Synchronously after endTurn starts (before any round simulation can
      // resolve), the handoff screen must not yet name a recipient.
      expect(document.querySelector('#turn-handoff-title')?.textContent).toBe('Preparing next turn…');

      await flushMicrotasks(20);
      // Once the round simulation resolves, the handoff names the real next
      // recipient instead of staying anonymous.
      expect(document.querySelector('#turn-handoff-title')?.textContent).not.toBe('Preparing next turn…');

      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await flushMicrotasks();
      document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
      await flushMicrotasks(10);
      await endTurnPromise;
    });
  });

  // #787 Phase 12 (#794): Step 1's investigation found the originally-hypothesized
  // overlap (a ceremony presenting while a hot-seat handoff begins) unreachable
  // today -- every path into endTurn() is gated by isInteractionBlocked(), so
  // beginHotSeatHandoff can never start while something else is already blocking.
  // But the investigation surfaced a *different*, genuinely reachable hazard: when
  // a completed round ends the game, beginHotSeatHandoff tears down the
  // turn-handoff screen and hands off directly to the victory panel without ever
  // explicitly releasing 'turn-handoff' first. Under the old single-slot overlay
  // this was harmless (last write wins); under the new reference-counted overlay
  // it would leave a phantom depth-1 entry that never gets popped, permanently
  // blocking interaction after the player dismisses the victory panel. This test
  // proves the fix (explicit setBlockingOverlay(null) before handleVictoryIfNeeded)
  // against a real PanelHost, not a bare spy.
  describe('hot-seat handoff — victory does not leave a stale blocker (#794, phase 12)', () => {
    it('fully unblocks interaction after a completed round ends in victory during a hot-seat handoff', async () => {
      const state = makeHotSeatFixture();
      const aiCivId = state.hotSeat!.players.find(p => p.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, aiCivId);
      // aiCivId is last in hotSeat.players, so ending its turn completes the round.
      state.currentPlayer = aiCivId;

      // endTurn() itself bails out immediately if the state is *already*
      // gameOver, so the fixture must start with gameOver: false and become
      // gameOver only as a result of round processing -- fake that outcome at
      // the one seam that decides it (prepareCompletedState), rather than
      // simulating an actual domination victory through the real systems.
      vi.mocked(hotseatOutcome.resolveHotSeatPostSimulation).mockImplementationOnce(s => ({
        state: { ...s, gameOver: true, winner: 'player', gameOverReason: 'domination' },
        nextHumanId: null,
      }));

      const uiLayer = document.createElement('div');
      const host = createPanelHost(uiLayer);
      // #993: victory presentation now goes through the ceremony coordinator,
      // not a direct setBlockingOverlay('victory') + showVictoryPanel call --
      // use the real coordinator sharing this test's own `host`/`uiLayer` so
      // the overlay-depth interaction across 'turn-handoff' and the
      // coordinator's own victory overlay is genuinely exercised, not
      // stubbed away.
      const ceremonies = createCeremonyCoordinator({
        views: panelViews.ceremonies,
        host,
        reducedMotion: () => false,
        requestMapHighlight: vi.fn(),
        playDiscoveryAudio: vi.fn(),
        openAtlas: vi.fn(),
        openCity: vi.fn(),
        openJournal: vi.fn(),
      });
      const deps = baseDeps(state, { uiLayer, setBlockingOverlay: host.setBlockingOverlay, ceremonies });
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn();
      // beginHotSeatHandoff pushes 'turn-handoff' synchronously before any round
      // simulation can run.
      expect(host.isInteractionBlocked()).toBe(true);

      await flushMicrotasks(20);

      // The round resolved with the game already over: beginHotSeatHandoff hands
      // off straight to the victory panel instead of naming a next recipient.
      // Interaction must still be blocked -- now by 'victory', not stuck
      // double-blocked by an un-released 'turn-handoff'.
      expect(deps.uiLayer.querySelector('#victory-panel')).toBeTruthy();
      expect(host.isInteractionBlocked()).toBe(true);

      deps.uiLayer.querySelector<HTMLButtonElement>('#victory-new-game-btn')?.click();

      // If 'turn-handoff' had been silently overwritten instead of explicitly
      // released, this would still report blocked -- the whole game would stay
      // uninteractable after dismissing the victory panel.
      expect(host.isInteractionBlocked()).toBe(false);

      await endTurnPromise;
    });
  });

  describe('the end of a game is announced to audio', () => {
    function endsInDomination(winner: (state: GameState) => string): void {
      vi.mocked(aiRoundScheduler.processNonHumanMajorRound).mockImplementationOnce((current, eventBus) => {
        const result = actualRound(current, eventBus);
        return {
          ...result,
          state: { ...result.state, gameOver: true, winner: winner(result.state), gameOverReason: 'domination' as const },
        };
      });
    }
    let actualRound: typeof aiRoundScheduler.processNonHumanMajorRound;
    beforeEach(async () => {
      actualRound = (await vi.importActual<typeof aiRoundScheduler>('@/engine/ai/ai-round-scheduler')).processNonHumanMajorRound;
    });

    it('a solo round that wins the game emits game:over once, with the victory the panel shows', async () => {
      endsInDomination(state => state.currentPlayer);
      const deps = baseDeps(makeFixture());
      const over = vi.fn();
      deps.bus.on('game:over', over);
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(over).toHaveBeenCalledTimes(1);
      expect(over).toHaveBeenCalledWith({ outcome: 'victory' });
      expect(vi.mocked(deps.ceremonies.enqueueVictory).mock.calls[0]![0].outcome).toBe('victory');
    });

    it('a solo round lost to a rival emits a defeat', async () => {
      endsInDomination(state => Object.keys(state.civilizations).find(id => id !== state.currentPlayer)!);
      const deps = baseDeps(makeFixture());
      const over = vi.fn();
      deps.bus.on('game:over', over);

      await createTurnFlowController(deps).endTurn({ allowUnmovedUnits: true });

      expect(over).toHaveBeenCalledWith({ outcome: 'defeat' });
    });

    it('no game:over while the game is still running', async () => {
      const deps = baseDeps(makeFixture());
      const over = vi.fn();
      deps.bus.on('game:over', over);

      await createTurnFlowController(deps).endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().gameOver).toBeFalsy();
      expect(over).not.toHaveBeenCalled();
    });

    it('a hot-seat round that ends the game lifts the handoff mute and suppression before announcing it', async () => {
      const state = makeHotSeatFixture();
      const aiCivId = state.hotSeat!.players.find(p => p.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, aiCivId);
      state.currentPlayer = aiCivId;
      vi.mocked(hotseatOutcome.resolveHotSeatPostSimulation).mockImplementationOnce(s => ({
        state: { ...s, gameOver: true, winner: 'player', gameOverReason: 'domination' },
        nextHumanId: null,
      }));
      const deps = baseDeps(state);
      const heard: Array<{ outcome: string; suppressed: boolean }> = [];
      deps.bus.on('game:over', p => heard.push({ outcome: p.outcome, suppressed: deps.roundPresentationGate.isSuppressed() }));

      await createTurnFlowController(deps).endTurn();
      await flushMicrotasks(20);

      expect(deps.session.getState().gameOver).toBe(true);
      expect(deps.roundPresentationGate.isSuppressed()).toBe(false);
      expect(vi.mocked(deps.audio.setMasterVolume).mock.calls.at(-1)).toEqual([0.8]);
      expect(heard).toEqual([{ outcome: 'victory', suppressed: false }]);
    });
  });

  // #787 Phase 12 (#794) inline review finding: refreshRequiredChoicesAfterAction
  // re-enters showRequiredChoicesIfNeeded once per resolved choice. With 2+ idle
  // cities pending at once, resolving them one at a time re-pushes the overlay on
  // every resolution without ever popping the *previous* push -- under the old
  // single-slot overlay each re-push was a harmless overwrite of the same id, but
  // the reference-counted overlay nests them, and only the final resolution's
  // closeRequiredChoicePanel() call ever pops. This is a common midgame state (2+
  // cities with nothing queued at end of turn), not an edge case -- confirmed via
  // a real PanelHost, not a spy.
  describe('required choices — resolving multiple idle cities does not leak the blocking overlay (#794, phase 12)', () => {
    it('fully unblocks interaction after resolving two idle-city choices in sequence', () => {
      const state = makeFixture();
      // createNewGame starts 'player' with zero cities (settled only once a
      // settler founds one) -- borrow a minor-civ city's real map-position data
      // as a template and reassign ownership, rather than simulating a full
      // founding.
      const template = Object.values(state.cities)[0]!;
      const firstCityId = 'phase12-first-city';
      const secondCityId = 'phase12-second-city';
      state.cities[firstCityId] = { ...template, id: firstCityId, owner: 'player', name: 'First City', productionQueue: [] };
      state.cities[secondCityId] = { ...template, id: secondCityId, owner: 'player', name: 'Second City', productionQueue: [] };
      owned(state.civilizations, 'player').cities = [firstCityId, secondCityId];

      const host = createPanelHost(document.createElement('div'));
      // baseDeps' default getElementById reads from an unpopulated id->element
      // map, so it can never see panels this test's own code appends -- both
      // showRequiredChoicesIfNeeded's "existing" guard and
      // refreshRequiredChoicesAfterAction's removal need a getElementById that
      // actually reflects uiLayer's live DOM, matching production's
      // document.getElementById wiring (bootstrap.ts) closely enough for this
      // panel, which (like the victory panel above) mounts into uiLayer itself.
      const testUiLayer = document.createElement('div');
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        getElementById: id => testUiLayer.querySelector(`#${id}`),
        setBlockingOverlay: host.setBlockingOverlay,
      });
      const turnFlow = createTurnFlowController(deps);

      expect(turnFlow.showRequiredChoicesIfNeeded()).toBe(true);
      expect(host.isInteractionBlocked()).toBe(true);

      // Resolve the first city's choice (mirrors onChooseCityBuild's own
      // enqueueCityProduction mutation) -- the second city is still idle, so
      // exactly one blocker should remain, not zero and not two.
      editSessionState(deps.session, draft => { draft.cities[firstCityId] = { ...draft.cities[firstCityId]!, productionQueue: ['warrior'] }; });
      turnFlow.refreshRequiredChoicesAfterAction();
      expect(host.isInteractionBlocked()).toBe(true);
      expect(deps.uiLayer.querySelector('#required-choice-panel')).toBeTruthy();

      // Resolve the second (last) city's choice -- if the first resolution had
      // left a phantom push behind, this would still report blocked forever.
      editSessionState(deps.session, draft => { draft.cities[secondCityId] = { ...draft.cities[secondCityId]!, productionQueue: ['warrior'] }; });
      turnFlow.refreshRequiredChoicesAfterAction();
      expect(host.isInteractionBlocked()).toBe(false);
      expect(deps.uiLayer.querySelector('#required-choice-panel')).toBeFalsy();
    });
  });

  describe('showRequiredChoicesIfNeeded callbacks (#787 phase 3 -- single-owner commit)', () => {
    it('lets the player return to the map while still requiring the unresolved choice on End Turn', async () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      const uiLayer = document.createElement('div');
      const host = createPanelHost(uiLayer);
      const deps = baseDeps(state, {
        uiLayer,
        getElementById: id => uiLayer.querySelector(`#${id}`),
        setBlockingOverlay: host.setBlockingOverlay,
      });
      const turnFlow = createTurnFlowController(deps);
      const review = () => uiLayer.querySelector('#required-choice-panel');

      expect(turnFlow.showRequiredChoicesIfNeeded()).toBe(true);
      expect(review()?.textContent).toContain('Choose Research');
      expect(host.isInteractionBlocked()).toBe(true);
      const back = [...review()!.querySelectorAll('button')].find(button => button.textContent === 'Back to map');
      expect(back).toBeDefined();
      back!.click();

      expect(review()).toBeNull();
      expect(host.isInteractionBlocked()).toBe(false);
      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(deps.session.getState().turn).toBe(state.turn);
      expect(deps.session.getState().civilizations['player']!.techState.currentResearch).toBeNull();
      expect(review()?.textContent).toContain('Choose Research');
    });

    it('blocks End Turn for missing research until the player queues a real choice', async () => {
      const state = makeFixture();
      const initialTurn = state.turn;
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      const testUiLayer = document.createElement('div');
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        getElementById: id => testUiLayer.querySelector(`#${id}`),
      });
      const turnFlow = createTurnFlowController(deps);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      const panel = deps.uiLayer.querySelector('#required-choice-panel') as HTMLElement;
      expect(panel).toBeTruthy();
      expect(panel.textContent).toContain('Required before ending the turn.');
      expect(deps.session.getState().turn).toBe(initialTurn);
      findSectionButton(panel, 'Choose Research', 0).click();

      // currentResearch started null (needsResearchChoice's precondition), so
      // enqueueResearch sets currentResearch directly rather than appending to
      // researchQueue -- see enqueueResearch's `!state.currentResearch` branch.
      expect(deps.session.getState().civilizations['player']!.techState.currentResearch).not.toBeNull();
      expect(listener).toHaveBeenCalled();
    });

    it('onChooseCityBuild publishes the queued production through session subscribers', () => {
      const state = makeFixture();
      const template = Object.values(state.cities)[0]!;
      state.cities['idle-city'] = { ...template, id: 'idle-city', owner: 'player', name: 'Idle City', productionQueue: [] };
      owned(state.civilizations, 'player').cities = ['idle-city'];
      const testUiLayer = document.createElement('div');
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        getElementById: id => testUiLayer.querySelector(`#${id}`),
      });
      const turnFlow = createTurnFlowController(deps);
      const listener = vi.fn();
      deps.session.subscribe(listener);

      turnFlow.showRequiredChoicesIfNeeded();
      const panel = deps.uiLayer.querySelector('#required-choice-panel') as HTMLElement;
      expect(panel).toBeTruthy();
      findSectionButton(panel, 'Choose Production', 0).click();

      expect(deps.session.getState().cities['idle-city']!.productionQueue.length).toBe(1);
      expect(listener).toHaveBeenCalled();
    });
  });

  describe('finalizePendingCityCaptureChoice — shared emitter (was: "routes player and strategic AI capture transitions...")', () => {
    it('emits capture transitions through the shared city-capture emitter', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const emitter = vi.mocked(cityCaptureSystem.majorCityCaptureEvents);
      emitter.mockClear();

      const foreignCityId = Object.values(state.cities).find(city => city.owner !== 'player')!.id;
      const city = state.cities[foreignCityId]!;
      const pending: PendingCityCaptureChoice = {
        attackerId: 'irrelevant-for-this-resolution-step',
        cityId: foreignCityId,
        targetCoord: city.position,
        occupiedPopulation: 1,
        razeGold: 10,
      };
      deps.selection.setPendingIntent({ kind: 'city-capture', choice: pending });

      turnFlow.finalizePendingCityCaptureChoice('raze');

      expect(emitter).toHaveBeenCalledTimes(1);
      expect(deps.refreshVictoryProgressPanel).toHaveBeenCalledTimes(1);
      // ai-major-turn.ts's strategic-AI capture path calling the same shared
      // emitter (not a divergent AI-only implementation) is covered by
      // tests/engine/ai/ai-major-turn.test.ts, not re-asserted here.
    });

    it('#1199: naval-raiding occupy spoils are a committed transition, not an in-place civ mutation', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);
      const emitter = vi.mocked(cityCaptureSystem.majorCityCaptureEvents);
      emitter.mockClear();

      const foreignCityId = Object.values(state.cities).find(city => city.owner !== 'player')!.id;
      const city = state.cities[foreignCityId]!;
      deps.selection.setPendingIntent({ kind: 'city-capture', choice: {
        attackerId: 'irrelevant-for-this-resolution-step',
        cityId: foreignCityId,
        targetCoord: city.position,
        occupiedPopulation: 1,
        razeGold: 10,
      } });
      const goldBefore = fixtureValue(deps.session.getState().civilizations.player).gold;

      turnFlow.finalizePendingCityCaptureChoice('occupy', { type: 'naval_raiding' } as never);

      // The emitter runs inside the batch, after the assault commit and before the
      // spoils. Its snapshot is the player civ object as of the assault transition.
      const resultAtEmit = emitter.mock.calls[0]![1] as { state: GameState };
      const civAtEmit = resultAtEmit.state.civilizations.player;

      expect(fixtureValue(deps.session.getState().civilizations.player).gold).toBe(goldBefore + 30);
      // The spoils must be a new civilizations/civ object, not a mutation of the one
      // the assault already committed.
      expect(deps.session.getState().civilizations.player).not.toBe(civAtEmit);
    });
  });

  describe('captureAIMoves / replayAIMoves', () => {
    it('captureAIMoves observes unit:move events emitted during fn()', () => {
      const state = makeFixture();
      const unit = placeUnit(state, 'player', 'u1');
      const deps = baseDeps(state);
      const turnFlow = createTurnFlowController(deps);

      const moves = turnFlow.captureAIMoves(() => {
        deps.bus.emit('unit:move', {
          unitId: unit.id,
          from: unit.position,
          to: { q: 1, r: 0 },
          path: [unit.position, { q: 1, r: 0 }],
          presentationByViewer: {
            player: {
              unit,
              visibleSegments: [[{ q: 0, r: 0 }, { q: 1, r: 0 }]],
            },
          },
        });
      });

      expect(moves).toHaveLength(1);
      expect(moves[0]!.viewerId).toBe('player');
    });

    it('replayAIMoves animates only current-viewer moves, capped at 6', async () => {
      const state = makeFixture();
      const unit = placeUnit(state, 'player', 'u1');
      const animateUnitMove = vi.fn((_unit, _path, done) => done());
      const deps = baseDeps(state, { renderLoop: fakeRenderer({ animateUnitMove }) });
      const turnFlow = createTurnFlowController(deps);

      const moves = Array.from({ length: 8 }, (_, i) => ({
        unit,
        viewerId: 'player',
        visibleSegments: [[{ q: i, r: 0 }, { q: i + 1, r: 0 }]],
      }));
      // Interleave a move for a different viewer -- must be filtered out.
      moves.splice(3, 0, { unit, viewerId: 'other-civ', visibleSegments: [[{ q: 9, r: 9 }, { q: 9, r: 8 }]] });

      await turnFlow.replayAIMoves(moves);

      expect(animateUnitMove).toHaveBeenCalledTimes(6);
    });

    it('replayAIMoves aborts early once the presentation gate is suppressed', async () => {
      const state = makeFixture();
      const unit = placeUnit(state, 'player', 'u1');
      const gate = new RoundPresentationGate();
      const animateUnitMove = vi.fn((_unit, _path, done) => {
        gate.suppress();
        done();
      });
      const deps = baseDeps(state, {
        renderLoop: fakeRenderer({ animateUnitMove }),
        roundPresentationGate: gate,
      });
      const turnFlow = createTurnFlowController(deps);

      const moves = Array.from({ length: 4 }, (_, i) => ({
        unit,
        viewerId: 'player',
        visibleSegments: [[{ q: i, r: 0 }, { q: i + 1, r: 0 }]],
      }));

      await turnFlow.replayAIMoves(moves);

      expect(animateUnitMove).toHaveBeenCalledTimes(1);
    });

    it('replayAIMoves is a no-op if the gate is already suppressed', async () => {
      const state = makeFixture();
      const unit = placeUnit(state, 'player', 'u1');
      const animateUnitMove = vi.fn((_unit, _path, done) => done());
      const gate = new RoundPresentationGate();
      gate.suppress();
      const deps = baseDeps(state, {
        renderLoop: fakeRenderer({ animateUnitMove }),
        roundPresentationGate: gate,
      });
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.replayAIMoves([{ unit, viewerId: 'player', visibleSegments: [[{ q: 0, r: 0 }, { q: 1, r: 0 }]] }]);

      expect(animateUnitMove).not.toHaveBeenCalled();
    });
  });

  describe('turn-1 homeland choice offer (#1837)', () => {
    it('is offered when nothing required is blocking the screen', () => {
      const state = makeFixture();
      clearRequiredChoices(state, 'player');
      const deps = baseDeps(state);
      expect(createTurnFlowController(deps).showRequiredChoicesIfNeeded()).toBe(false);
      expect(deps.maybeShowHomelandChoice).toHaveBeenCalledTimes(1);
    });

    it('waits while a required choice (research) is on screen, so the two never fight for the screen', () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      const deps = baseDeps(state);
      expect(createTurnFlowController(deps).showRequiredChoicesIfNeeded()).toBe(true);
      expect(deps.maybeShowHomelandChoice).not.toHaveBeenCalled();
    });
  });

  describe('other public methods (smoke coverage)', () => {
    it('centerOnCurrentPlayer centers the camera on a current-player unit', () => {
      const state = makeFixture();
      placeUnit(state, 'player', 'u1', { position: { q: 3, r: 4 } });
      const centerOn = vi.fn();
      const deps = baseDeps(state, { renderLoop: fakeRenderer({ camera: { centerOn } }) });
      createTurnFlowController(deps).centerOnCurrentPlayer();
      expect(centerOn).toHaveBeenCalledWith({ q: 3, r: 4 });
    });

    it('handleVictoryIfNeeded returns false and does nothing when the game is not over', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      expect(createTurnFlowController(deps).handleVictoryIfNeeded()).toBe(false);
      expect(deps.setBlockingOverlay).not.toHaveBeenCalled();
    });

    it('handleVictoryIfNeeded shows the victory panel and blocks when the game is over', () => {
      const state = makeFixture();
      state.gameOver = true;
      state.winner = 'player';
      const deps = baseDeps(state);
      expect(createTurnFlowController(deps).handleVictoryIfNeeded()).toBe(true);
      expect(deps.setBlockingOverlay).toHaveBeenCalledWith('victory');
      expect(deps.closeVictoryProgressPanel).toHaveBeenCalledTimes(1);
      expect(deps.uiLayer.querySelector('#victory-panel')).toBeTruthy();
    });

    it('redacts the winner identity from a solo defeat', () => {
      const state = makeFixture();
      const rivalId = Object.keys(state.civilizations).find(id => id !== state.currentPlayer)!;
      state.gameOver = true;
      state.winner = rivalId;
      owned(state.civilizations, rivalId).name = 'Hidden Rival Name';
      const deps = baseDeps(state);

      createTurnFlowController(deps).handleVictoryIfNeeded();

      expect(deps.uiLayer.textContent).toContain('A rival empire');
      expect(deps.uiLayer.textContent).not.toContain('Hidden Rival Name');
    });

    it('shows a shared hot-seat conclusion without either seat identity', () => {
      const state = makeHotSeatFixture();
      const rivalId = state.hotSeat!.players.find(player => player.slotId !== state.currentPlayer)!.slotId;
      state.gameOver = true;
      state.winner = rivalId;
      owned(state.civilizations, state.currentPlayer).name = 'Outgoing Secret';
      owned(state.civilizations, rivalId).name = 'Winning Secret';
      const deps = baseDeps(state);

      createTurnFlowController(deps).handleVictoryIfNeeded();

      expect(deps.uiLayer.textContent).toContain('Campaign Finished');
      expect(deps.uiLayer.textContent).toContain('Alice: Not winner');
      expect(deps.uiLayer.textContent).toContain('Bob: Winner');
      expect(deps.uiLayer.textContent).not.toContain('Outgoing Secret');
      expect(deps.uiLayer.textContent).not.toContain('Winning Secret');
    });

    it('closes the Hall of Fame before the next hot-seat player can view the handoff', async () => {
      const state = makeHotSeatFixture();
      const nextPlayerId = state.hotSeat!.players.find(player => player.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, nextPlayerId);
      const hallOfFame = document.createElement('div');
      hallOfFame.id = 'hall-of-fame-panel';
      const router = {
        close: vi.fn(),
        open: vi.fn(),
        closeGroup: vi.fn((group: string) => {
          if (group === 'transient') hallOfFame.remove();
        }),
      };
      const deps = baseDeps(state, { router });
      deps.uiLayer.appendChild(hallOfFame);

      const handoff = createTurnFlowController(deps).beginHotSeatHandoff(state.hotSeat!, false);

      expect(deps.uiLayer.querySelector('#hall-of-fame-panel')).toBeNull();
      expect(router.closeGroup).toHaveBeenCalledWith('transient');
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await handoff;
    });

    it('closePanelsForHandoff closes every registry panel and removes the intent panel', () => {
      const state = makeFixture();
      const panel = document.createElement('div');
      const deps = baseDeps(state, { getNetworkIntentPanel: () => panel });
      createTurnFlowController(deps).closePanelsForHandoff();
      expect(deps.closeVictoryProgressPanel).toHaveBeenCalledTimes(1);
      expect(deps.router.closeGroup).toHaveBeenCalledWith('main');
      expect(deps.router.closeGroup).toHaveBeenCalledWith('transient');
      expect(panel.isConnected).toBe(false);
    });

    it('a hot-seat handoff closes every open registry panel, not only the hand-picked ones', async () => {
      const state = makeHotSeatFixture();
      const nextPlayerId = state.hotSeat!.players.find(player => player.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, nextPlayerId);
      const uiLayer = document.createElement('div');
      // The outgoing seat's private surfaces, left open at End Turn: their espionage
      // roster, their notification log, their council advice, a city's production
      // queue, and the rest of the registry. The handoff veil covers them while the
      // device changes hands; none may survive to the incoming seat's screen.
      const domIdsByGroup = {
        main: ['council-panel', 'tech-panel', 'city-panel', 'espionage-panel', 'diplomacy-panel', 'marketplace-panel', 'city-overview-panel', 'victory-progress-panel'],
        transient: ['network-panel', 'wonder-codex-panel', 'bestiary-panel', 'hall-of-fame-panel', 'pirate-waters-panel', 'notification-log', 'territory-inspection-panel', 'pacing-debug-panel', 'strategic-arsenal-panel', 'governance-panel'],
      } as const;
      for (const domId of [...domIdsByGroup.main, ...domIdsByGroup.transient]) {
        const panel = document.createElement('div');
        panel.id = domId;
        panel.textContent = 'outgoing seat private surface';
        uiLayer.appendChild(panel);
      }
      // The production router's close is DOM-derived by domId (panels opened through
      // the parameterized helpers close too); mirror it so the DOM assertions below
      // exercise the same teardown the real router performs.
      const closeGroup = vi.fn((group: 'main' | 'transient') => {
        for (const domId of domIdsByGroup[group]) uiLayer.querySelector(`#${domId}`)?.remove();
      });
      const router = { close: vi.fn(), open: vi.fn(), closeGroup };
      const deps = baseDeps(state, { uiLayer, router });

      const handoff = createTurnFlowController(deps).beginHotSeatHandoff(state.hotSeat!, false);

      expect(router.closeGroup).toHaveBeenCalledWith('main');
      expect(router.closeGroup).toHaveBeenCalledWith('transient');
      for (const domId of [...domIdsByGroup.main, ...domIdsByGroup.transient]) {
        expect(uiLayer.querySelector(`#${domId}`), domId).toBeNull();
      }
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await handoff;
    });

    it('a hot-seat handoff tears down the outgoing seat\'s open decision modals but keeps their pending records', async () => {
      const state = makeHotSeatFixture();
      const nextPlayerId = state.hotSeat!.players.find(player => player.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, nextPlayerId);
      const uiLayer = document.createElement('div');
      // The outgoing seat's deferrable decision modals, left open at End Turn: a
      // slain beast's hoard choice, a Great General candidate choice, and a
      // captured-spy verdict. The pending RECORDS are savable state that the
      // decision's owner sees again on their next turn; the MODALS are the
      // outgoing seat's private decision surfaces and must not survive the veil —
      // the incoming seat could read them and even click them (the espionage
      // verdict's handlers read currentPlayer at click time, so the click would
      // execute a mixed-identity action).
      const hoard = document.createElement('div');
      hoard.id = 'beast-hoard-panel';
      hoard.textContent = 'The Emerald Basilisk is slain! Gold Hoard — +640 gold';
      uiLayer.appendChild(hoard);
      const general = document.createElement('div');
      general.id = 'general-candidate-panel';
      general.textContent = 'Choose your Great General: Sun Tzu';
      uiLayer.appendChild(general);
      const verdict = document.createElement('div');
      verdict.id = 'capture-verdict-modal';
      verdict.textContent = 'You have captured Whisper, a spy_agent belonging to Rival.';
      document.body.appendChild(verdict);
      const deps = baseDeps(state, {
        uiLayer,
        getElementById: id => (id === 'capture-verdict-modal' ? verdict : null),
      });

      const handoff = createTurnFlowController(deps).beginHotSeatHandoff(state.hotSeat!, false);

      expect(uiLayer.querySelector('#beast-hoard-panel')).toBeNull();
      expect(uiLayer.querySelector('#general-candidate-panel')).toBeNull();
      expect(verdict.isConnected).toBe(false);
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await handoff;
    });

    it('a hot-seat handoff closes the outgoing seat\'s imperative action panels and extracted-intel modal', async () => {
      const state = makeHotSeatFixture();
      const nextPlayerId = state.hotSeat!.players.find(player => player.slotId !== 'player')!.slotId;
      clearRequiredChoices(state, nextPlayerId);
      const uiLayer = document.createElement('div');
      // Imperatively-opened action panels (no registry entry today): the outgoing
      // seat's war-declaration confirm — whose Continue button DECLARES WAR —
      // war goal / war conference / settlement terms, the trade-route planner,
      // unit-delete and worker confirms, the pirate HQ assault confirm, the
      // empire city grid, and the body-mounted extracted-intel modal. Nothing
      // gated End Turn on them, so the incoming seat could read the outgoing
      // seat's strategy and even click their decisions.
      const actionPanelIds = [
        'foreign-city-entry-panel',
        'war-goal-panel',
        'war-conference-panel',
        'settlement-offer-panel',
        'establish-route-panel',
        'unit-delete-confirmation-panel',
        'worker-task-warning-panel',
        'worker-replacement-confirm-panel',
        'pirate-headquarters-assault-panel',
        'city-grid',
      ];
      for (const domId of actionPanelIds) {
        const panel = document.createElement('div');
        panel.id = domId;
        panel.textContent = 'outgoing seat private surface';
        uiLayer.appendChild(panel);
      }
      const intelModal = document.createElement('div');
      intelModal.id = 'intel-modal';
      intelModal.textContent = 'Extracted Intel: Research hint: militarism';
      // The production router's closeGroup is DOM-derived by domId; mirror the
      // real registry's transient set (the ten registered action panels plus the
      // original transient panels) so these DOM assertions exercise the same
      // teardown the real router performs at the seat boundary.
      const transientDomIds = [
        ...actionPanelIds,
        'network-panel', 'wonder-codex-panel', 'bestiary-panel', 'hall-of-fame-panel',
        'pirate-waters-panel', 'notification-log', 'territory-inspection-panel',
        'pacing-debug-panel', 'strategic-arsenal-panel', 'governance-panel',
      ];
      const closeGroup = vi.fn((group: 'main' | 'transient') => {
        if (group !== 'transient') return;
        for (const domId of transientDomIds) uiLayer.querySelector(`#${domId}`)?.remove();
      });
      const deps = baseDeps(state, {
        uiLayer,
        router: { close: vi.fn(), open: vi.fn(), closeGroup },
        getElementById: id => (id === 'intel-modal' ? intelModal : null),
      });

      const handoff = createTurnFlowController(deps).beginHotSeatHandoff(state.hotSeat!, false);

      for (const domId of actionPanelIds) {
        expect(uiLayer.querySelector(`#${domId}`), domId).toBeNull();
      }
      expect(intelModal.isConnected).toBe(false);
      document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
      await handoff;
    });

    it('maybeShowCouncilInterrupt is silent when there is no interrupt', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      createTurnFlowController(deps).maybeShowCouncilInterrupt();
      expect(deps.showNotification).not.toHaveBeenCalled();
    });
  });

  describe('#1199 — publication reaches every subscriber with one state', () => {
    it('a single commit delivers the same state object to the renderer and the HUD', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const views = subscribeRecordingViews(deps.session);
      // A subscriber in the HUD's position records the state the HUD reads.
      const hudSeen: GameState[] = [];
      const off = deps.session.subscribe(next => hudSeen.push(next));

      const next: GameState = { ...deps.session.getState(), turn: deps.session.getState().turn + 7 };
      deps.session.commit(next);
      const committed = deps.session.getState();

      expect(views.renderer.setGameState).toHaveBeenCalledTimes(1);
      expect(views.hud.update).toHaveBeenCalledTimes(1);
      expect(hudSeen).toEqual([committed]);
      expect(committed.turn).toBe(next.turn);
      // No divergence: both views were handed/inspect the identical object.
      expect(views.renderer.setGameState.mock.calls[0]![0]).toBe(hudSeen[0]);
      expect(deps.session.getState()).toBe(hudSeen[0]);

      off();
      views.unsubscribe();
    });

    it('the viewer-not-yet-revealed adopt path publishes to neither subscriber', () => {
      const state = makeFixture();
      const deps = baseDeps(state);
      const views = subscribeRecordingViews(deps.session);

      deps.unpublished.adopt({ ...deps.session.getState(), turn: 99 }, 'viewer-not-yet-revealed');

      expect(deps.session.getState().turn).toBe(99);
      expect(views.renderer.setGameState).not.toHaveBeenCalled();
      expect(views.hud.update).not.toHaveBeenCalled();
      views.unsubscribe();
    });
  });

  describe('required-choice and religion-boon modal lifecycle guards', () => {
    it('pops the blocking overlay when showReligionBoonIfNeeded clears a stale modal and ignores duplicate boon choices', () => {
      const state = makeFixture();
      state.religions = {
        rel1: {
          id: 'rel1',
          name: 'Solar Faith',
          ownerCivId: 'player',
          boon: undefined,
          foundedTurn: 1,
        },
      };
      const uiLayer = document.createElement('div');
      document.body.appendChild(uiLayer);
      const host = createPanelHost(uiLayer);
      let capturedChoose: ((boon: 'tithes') => void) | undefined;
      const deps = baseDeps(state, {
        uiLayer,
        getElementById: id => uiLayer.querySelector<HTMLElement>(`#${id}`),
        setBlockingOverlay: host.setBlockingOverlay,
        panelViews: {
          ...panelViews,
          turnFlow: {
            ...panelViews.turnFlow,
            religionBoon: (container, opts) => {
              capturedChoose = boon => opts.onChooseBoon(boon);
              const modal = document.createElement('div');
              modal.id = 'religion-boon-modal';
              container.appendChild(modal);
              return modal;
            },
          },
        },
      });
      const turnFlow = createTurnFlowController(deps);

      expect(turnFlow.showReligionBoonIfNeeded()).toBe(true);
      expect(host.isInteractionBlocked()).toBe(true);

      // If the boon is resolved externally, re-checking must clear both modal and overlay refcount.
      deps.session.commit({
        ...deps.session.getState(),
        religions: {
          rel1: { ...deps.session.getState().religions!.rel1!, boon: 'tithes' },
        },
      });
      expect(turnFlow.showReligionBoonIfNeeded()).toBe(false);
      expect(host.isInteractionBlocked()).toBe(false);
      expect(uiLayer.querySelector('#religion-boon-modal')).toBeNull();

      // Re-open with pending boon and verify duplicate callback invocation commits only once.
      deps.session.commit({
        ...deps.session.getState(),
        religions: {
          rel1: { ...deps.session.getState().religions!.rel1!, boon: undefined },
        },
      });
      expect(turnFlow.showReligionBoonIfNeeded()).toBe(true);
      capturedChoose!('tithes');
      capturedChoose!('tithes');
      expect(deps.showNotification).toHaveBeenCalledTimes(1);
      expect(host.isInteractionBlocked()).toBe(false);
      uiLayer.remove();
    });

    it('invokes victory onNewGame only once if the button callback fires twice', () => {
      const state = makeFixture();
      state.gameOver = true;
      state.winner = 'player';
      let capturedNewGame: (() => void) | undefined;
      const deps = baseDeps(state);
      vi.spyOn(deps.ceremonies, 'enqueueVictory').mockImplementation(spec => {
        capturedNewGame = spec.onNewGame;
      });

      expect(createTurnFlowController(deps).handleVictoryIfNeeded()).toBe(true);
      capturedNewGame!();
      capturedNewGame!();

      expect(deps.showGameModeSelection).toHaveBeenCalledTimes(1);
    });

    it('ignores a stale hot-seat handoff ready callback and autosave completion after playthrough changes', async () => {
      const state = makeHotSeatFixture();
      state.playthroughId = 'hs-campaign-1';
      let resolveSave!: () => void;
      const setReady = vi.fn();
      let capturedOnReady: NonNullable<Parameters<typeof panelViews.turnFlow.handoff>[4]>['onReady'] | undefined;
      const deps = baseDeps(state, {
        saves: {
          autoSave: vi.fn(() => new Promise<void>(resolve => { resolveSave = resolve; })),
        },
        panelViews: {
          ...panelViews,
          turnFlow: {
            ...panelViews.turnFlow,
            handoff: (_layer, _s, _nextId, _nextName, opts) => {
              capturedOnReady = opts.onReady;
              return {
                setReady,
                setRecipient: vi.fn(),
                setError: vi.fn(),
                remove: vi.fn(),
              };
            },
          },
        },
      });
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.beginHotSeatHandoff(state.hotSeat!, false);
      // Switch to another campaign while the intermediate handoff autosave is still pending.
      deps.session.commit({ ...deps.session.getState(), playthroughId: 'hs-campaign-2' });
      resolveSave();
      await Promise.resolve();
      await Promise.resolve();

      expect(setReady).not.toHaveBeenCalled();

      // Even if a stale ready callback fires, it must not enter a viewer turn in campaign 2.
      await capturedOnReady!({ turn: state.turn, items: [], highlightCount: 0, hasStrategicWarning: false } as never);
      expect(deps.setBlockingOverlay).not.toHaveBeenCalledWith(null);
    });

    it('does not emit game:saved for a previous campaign when solo autoSave resolves after playthrough changes', async () => {
      const state = makeFixture();
      state.playthroughId = 'solo-1';
      clearRequiredChoices(state, 'player');
      let resolveSave!: () => void;
      const savedEvents: unknown[] = [];
      const deps = baseDeps(state, {
        saves: {
          autoSave: vi.fn(() => new Promise<void>(resolve => { resolveSave = resolve; })),
        },
      });
      deps.bus.on('game:saved', payload => { savedEvents.push(payload); });
      const turnFlow = createTurnFlowController(deps);

      const endTurnPromise = turnFlow.endTurn({ allowUnmovedUnits: true });
      await vi.waitFor(() => expect(deps.saves.autoSave).toHaveBeenCalledTimes(1));

      deps.session.commit({ ...deps.session.getState(), playthroughId: 'solo-2' });
      resolveSave();
      await endTurnPromise;

      expect(savedEvents).toHaveLength(0);
    });

    it('ignores a stale required-choice research click after playthroughId changes', () => {
      const state = makeFixture();
      state.playthroughId = 'req-pt-1';
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      const testUiLayer = document.createElement('div');
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        getElementById: id => testUiLayer.querySelector(`#${id}`),
      });
      const turnFlow = createTurnFlowController(deps);

      expect(turnFlow.showRequiredChoicesIfNeeded()).toBe(true);
      const panel = testUiLayer.querySelector('#required-choice-panel') as HTMLElement;
      const researchButton = findSectionButton(panel, 'Choose Research', 0);

      const next = { ...deps.session.getState(), playthroughId: 'req-pt-2' };
      deps.session.commit(next);
      researchButton.click();

      expect(deps.session.getState()).toBe(next);
      expect(deps.session.getState().civilizations.player?.techState.currentResearch).toBeNull();
    });

    it('unblocks endTurn in a new campaign after the previous campaign was left veiled mid-handoff', async () => {
      const hotSeat = makeHotSeatFixture();
      hotSeat.playthroughId = 'hs-old';
      const deps = baseDeps(hotSeat, {
        saves: {
          autoSave: vi.fn(() => new Promise<void>(() => {})),
        },
        panelViews: {
          ...panelViews,
          turnFlow: {
            ...panelViews.turnFlow,
            handoff: () => ({
              setReady: vi.fn(),
              setRecipient: vi.fn(),
              setError: vi.fn(),
              remove: vi.fn(),
            }),
          },
        },
      });
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.beginHotSeatHandoff(hotSeat.hotSeat!, false);

      const solo = makeFixture();
      solo.playthroughId = 'solo-fresh';
      clearRequiredChoices(solo, 'player');
      const saveSpy = vi.fn().mockResolvedValue(undefined);
      deps.saves.autoSave = saveSpy;
      deps.session.commit(solo);

      await turnFlow.endTurn({ allowUnmovedUnits: true });

      expect(deps.session.getState().turn).toBe(solo.turn + 1);
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });

    it('aborts endTurn when playthroughId changes while awaiting retryUnsavedSoloRound', async () => {
      const first = makeFixture();
      first.playthroughId = 'solo-a';
      clearRequiredChoices(first, 'player');
      let resolveRetrySave!: () => void;
      const autoSave = vi.fn()
        .mockRejectedValueOnce(new Error('disk full'))
        .mockImplementationOnce(() => new Promise<void>(resolve => { resolveRetrySave = resolve; }));
      const deps = baseDeps(first, {
        saves: { autoSave },
      });
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(autoSave).toHaveBeenCalledTimes(1);

      const second = makeFixture();
      second.playthroughId = 'solo-b';
      clearRequiredChoices(second, 'player');

      const retryEndTurn = turnFlow.endTurn({ allowUnmovedUnits: true });
      await vi.waitFor(() => expect(autoSave).toHaveBeenCalledTimes(2));

      deps.session.commit(second);
      resolveRetrySave();
      await retryEndTurn;

      expect(deps.session.getState()).toBe(second);
      expect(deps.session.getState().turn).toBe(second.turn);
    });

    it('rolls back the blocking overlay if mounting religion boon or required choices throws', () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      state.religions = {
        rel1: { id: 'rel1', name: 'Solarism', ownerCivId: 'player', foundedTurn: 1, holyCityId: 'c1', boon: undefined },
      } as unknown as GameState['religions'];
      const host = createPanelHost(document.createElement('div'));
      const deps = baseDeps(state, {
        setBlockingOverlay: host.setBlockingOverlay,
        panelViews: {
          ...panelViews,
          turnFlow: {
            ...panelViews.turnFlow,
            religionBoon: () => { throw new Error('boon mount failed'); },
            requiredChoice: () => { throw new Error('choice mount failed'); },
          },
        },
      });
      const turnFlow = createTurnFlowController(deps);

      expect(() => turnFlow.showReligionBoonIfNeeded()).toThrow('boon mount failed');
      expect(host.isInteractionBlocked()).toBe(false);

      expect(() => turnFlow.showRequiredChoicesIfNeeded()).toThrow('choice mount failed');
      expect(host.isInteractionBlocked()).toBe(false);
    });

    it('recovers cleanly instead of deadlocking when enqueueResearch throws from required choices', () => {
      const state = makeFixture();
      owned(owned(state.civilizations, 'player'), 'techState').currentResearch = null;
      const testUiLayer = document.createElement('div');
      const host = createPanelHost(testUiLayer);
      let capturedChooseResearch: ((techId: string) => void) | undefined;
      let capturedTechId: string | undefined;
      const deps = baseDeps(state, {
        uiLayer: testUiLayer,
        getElementById: id => testUiLayer.querySelector(`#${id}`),
        setBlockingOverlay: host.setBlockingOverlay,
        panelViews: {
          ...panelViews,
          turnFlow: {
            ...panelViews.turnFlow,
            requiredChoice: (layer, opts) => {
              capturedChooseResearch = opts.onChooseResearch;
              capturedTechId = opts.researchChoices[0]?.techId;
              return panelViews.turnFlow.requiredChoice(layer, opts);
            },
          },
        },
      });
      const turnFlow = createTurnFlowController(deps);

      expect(turnFlow.showRequiredChoicesIfNeeded()).toBe(true);
      expect(host.isInteractionBlocked()).toBe(true);
      expect(capturedTechId).toBeTruthy();

      // Fill currentResearch & queue externally so enqueueResearch throws Queue limit reached.
      editSessionState(deps.session, draft => {
        const tech = owned(owned(draft.civilizations, 'player'), 'techState');
        tech.currentResearch = 'external-active-tech';
        tech.researchQueue = ['external-queued-1', 'external-queued-2', 'external-queued-3'];
      });

      expect(() => capturedChooseResearch!(capturedTechId!)).not.toThrow();
      expect(deps.showNotification).toHaveBeenCalledWith('Queue limit reached', 'warning');
      expect(host.isInteractionBlocked()).toBe(false);
      expect(testUiLayer.querySelector('#required-choice-panel')).toBeNull();
    });
  });

  describe('#2457 (M1.3) — hot-seat handoff curtain, retry deduplication, and same-turn commandSequence', () => {
    it('keeps the curtain up, preserves unpublished state, rejects repeated clicks, and advances commandSequence across same-turn handoff and retry', async () => {
      document.body.replaceChildren();
      const state = makeHotSeatFixture();
      state.playthroughId = 'pt-handoff-m13';
      state.commandSequence = 4;
      const seatB = state.hotSeat!.players[1]!.slotId;
      clearRequiredChoices(state, 'player');
      clearRequiredChoices(state, seatB);

      const savedSnapshots: Array<{ turn: number; currentPlayer: string; commandSequence: number | undefined }> = [];
      let failNextSave = true;
      vi.mocked(saveManager.autoSave).mockImplementation(async (saved: GameState) => {
        savedSnapshots.push({
          turn: saved.turn,
          currentPlayer: saved.currentPlayer,
          commandSequence: saved.commandSequence,
        });
        if (failNextSave) {
          throw new DOMException('between-payload-and-pointer', 'AbortError');
        }
      });

      const deps = baseDeps(state);
      const published: GameState[] = [];
      deps.session.subscribe(next => published.push(next));
      const turnFlow = createTurnFlowController(deps);

      await turnFlow.endTurn({ allowUnmovedUnits: true });
      await flushMicrotasks(15);

      // Curtain is up in error state; Bob's seat must NOT be unlocked and Bob's state must NOT be published.
      expect(document.querySelector('#turn-handoff')).not.toBeNull();
      expect(document.querySelector('#handoff-confirm')).toBeNull();
      const retryBtn = document.querySelector<HTMLButtonElement>('[data-action="retry-handoff"]');
      expect(retryBtn).not.toBeNull();
      expect(published.every(snap => snap.currentPlayer === 'player')).toBe(true);
      expect(savedSnapshots).toHaveLength(1);
      expect(savedSnapshots[0]).toMatchObject({ turn: state.turn, currentPlayer: seatB });
      expect(savedSnapshots[0]!.commandSequence).toBeGreaterThan(4);

      // Repeated End Turn under the veil is a no-op and does not trigger another save.
      await turnFlow.endTurn({ allowUnmovedUnits: true });
      expect(savedSnapshots).toHaveLength(1);

      // Allow save to succeed, then click Retry twice rapidly -> single retry unlocks Bob's seat.
      failNextSave = false;
      retryBtn!.click();
      retryBtn!.click();
      await flushMicrotasks(15);

      expect(savedSnapshots).toHaveLength(2);
      const confirmBtn = document.querySelector<HTMLButtonElement>('#handoff-confirm');
      expect(confirmBtn).not.toBeNull();
      expect(confirmBtn!.disabled).toBe(false);
      expect(confirmBtn!.textContent).toContain('Bob');

      // Open Bob's turn -> summary acknowledgement advances commandSequence further on the SAME turn.
      confirmBtn!.click();
      await flushMicrotasks(5);
      const startBtn = document.querySelector<HTMLButtonElement>('#handoff-start');
      expect(startBtn).not.toBeNull();
      startBtn!.click();
      await flushMicrotasks(15);

      expect(savedSnapshots).toHaveLength(3);
      expect(savedSnapshots[2]!.turn).toBe(state.turn);
      expect(savedSnapshots[2]!.commandSequence).toBeGreaterThan(savedSnapshots[1]!.commandSequence!);
      expect(deps.session.getState().currentPlayer).toBe(seatB);
    });
  });
});

function session_getState(deps: TurnFlowControllerDeps): GameState {
  return deps.session.getState();
}

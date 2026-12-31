// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CombatResult, HotSeatPlayer, Unit } from '@/core/types';
import type { WorkingState } from '@/core/working-state';
import { createTurnFlowController } from '@/application/controllers/turn-flow-controller';
import { createCampaignEntryController } from '@/application/controllers/campaign-entry-controller';
import { createHudController } from '@/application/controllers/hud-controller';
import { installGlobalShortcuts } from '@/application/global-shortcuts';
import { createNotificationCenter } from '@/adapters/ui/notification-center';
import { RenderLoop } from '@/adapters/renderer/render-loop';
import { createPanelHost } from '@/application/panel-host';
import { createPanelRouter } from '@/application/panel-router';
import { createGameSession } from '@/application/game-session';
import { createSelectionStore } from '@/application/selection-store';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { EventBus } from '@/kernel/event-bus';
import { panelViews } from '@/adapters/ui/panel-views';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { eliminateCivilization } from '@/systems/civilization-elimination-system';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { buildCurtainView } from '@/engine/views';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { baseDeps, clearRequiredChoices, idCounters } from '../../helpers/turn-flow-harness';
import { createModuleBackedSaveRepository } from '../../helpers/module-backed-save-repository';
import { owned } from '../../helpers/owned-state';

function createMockCanvas(mountPoint: HTMLElement): {
  canvas: HTMLCanvasElement;
  clearRect: ReturnType<typeof vi.fn>;
} {
  const clearRect = vi.fn();
  const ctx = {
    clearRect,
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    scale: vi.fn(),
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    measureText: vi.fn(() => ({ width: 20 })),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  };
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getContext', { value: () => ctx });
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => ({ width: 640, height: 480 }) });
  mountPoint.appendChild(canvas);
  return { canvas, clearRect };
}

function makeThreeSeatHotSeat(): { state: WorkingState; seatA: string; seatB: string; seatC: string } {
  const seatA = 'player-1';
  const seatB = 'player-2';
  const seatC = 'player-3';
  const players: HotSeatPlayer[] = [
    { name: 'Alice', slotId: seatA, civType: 'egypt', isHuman: true },
    { name: 'Bob', slotId: seatB, civType: 'rome', isHuman: true },
    { name: 'Cara', slotId: seatC, civType: 'greece', isHuman: true },
  ];
  const state = createHotSeatGame({ playerCount: 3, mapSize: 'small', players }, 'm34-three-seat-curtain');
  owned(state.civilizations, seatA).name = 'Aurelia Prime';
  owned(state.civilizations, seatA).gold = 777;
  owned(state.civilizations, seatB).name = 'Borealis Hold';
  owned(state.civilizations, seatB).gold = 333;
  owned(state.civilizations, seatC).name = 'Caledon Reach';
  owned(state.civilizations, seatC).gold = 555;
  clearRequiredChoices(state, seatA);
  clearRequiredChoices(state, seatB);
  clearRequiredChoices(state, seatC);
  state.pendingEvents = {
    [seatB]: [{ type: 'info', message: 'Bob authorized arrival note', turn: state.turn }],
  };
  return { state, seatA, seatB, seatC };
}

async function flushMicrotasks(count = 20): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('hot-seat curtain teardown (#2471 / M3.4)', () => {
  it('tears down outgoing seat HUD, toasts, sprites, canvas pixels, caches, sounds, and shortcuts before async save finishes', async () => {
    const { state, seatA, seatB } = makeThreeSeatHotSeat();
    const unitA = createUnit('warrior', seatA, { q: 0, r: 1 }, idCounters);
    state.units[unitA.id] = unitA;
    owned(state.civilizations, seatA).units = [unitA.id];

    const root = document.createElement('div');
    root.id = 'game-shell';
    const uiLayer = document.createElement('div');
    uiLayer.id = 'ui-layer';
    const hudEl = document.createElement('div');
    hudEl.id = 'hud';
    const notificationsEl = document.createElement('div');
    notificationsEl.id = 'notifications';
    const nextUnitBtn = document.createElement('button');
    nextUnitBtn.id = 'btn-next-unit';
    const endTurnStatus = document.createElement('span');
    endTurnStatus.id = 'end-turn-status';
    const cursorStatus = document.createElement('div');
    cursorStatus.id = 'keyboard-cursor-status';
    const cursorLine = document.createElement('div');
    cursorLine.textContent = 'Seat A private tile caption';
    cursorStatus.appendChild(cursorLine);
    const infoPanel = document.createElement('div');
    infoPanel.id = 'info-panel';
    infoPanel.textContent = 'Seat A selected unit';
    uiLayer.append(hudEl, notificationsEl, nextUnitBtn, endTurnStatus, cursorStatus, infoPanel);
    root.appendChild(uiLayer);
    document.body.appendChild(root);

    const { canvas, clearRect } = createMockCanvas(root);
    const renderLoop = new RenderLoop(canvas);
    renderLoop.setRenderView(projectMapRenderView(state));
    renderLoop.setSelectedUnitId(unitA.id);
    renderLoop.setHighlights([{ coord: { q: 0, r: 1 }, type: 'move' }]);
    renderLoop.setJourneyPath([{ q: 0, r: 1 }, { q: 1, r: 1 }]);
    renderLoop.setKeyboardCursor({ q: 0, r: 1 });
    const staleMoveCallback = vi.fn();
    renderLoop.animateUnitMove(unitA, [{ q: 0, r: 1 }, { q: 1, r: 1 }], staleMoveCallback);
    const staleEffectCallback = vi.fn();
    renderLoop.playEffect('combat-flash', 500, { coord: { q: 0, r: 1 } }, staleEffectCallback);

    const sessionHandle = createGameSession(state);
    const host = createPanelHost(uiLayer);
    const router = createPanelRouter({
      host,
      registry: {
        'pacing-debug': {
          domId: 'pacing-debug-panel',
          group: 'transient',
          open: () => {
            const el = document.createElement('div');
            el.id = 'pacing-debug-panel';
            uiLayer.appendChild(el);
          },
        },
      },
      context: undefined as never,
    });
    const roundPresentationGate = new RoundPresentationGate();
    const notifier = createNotificationCenter({
      layer: notificationsEl,
      getState: () => sessionHandle.getState(),
      recordBookkeeping: next => sessionHandle.unpublished.adopt(next, 'presentation-bookkeeping'),
      isSuppressed: () => roundPresentationGate.isSuppressed(),
      playCue: vi.fn(),
      onFocusTarget: vi.fn(),
    });
    notifier.toast('Seat A private toast', 'info');
    expect(notificationsEl.textContent).toContain('Seat A private toast');

    const hud = createHudController({
      session: sessionHandle,
      renderLoop,
      canvas,
      router,
      getElementById: id => document.getElementById(id),
      getDrawerMountRoot: () => root,
      panelViews,
    });
    hud.update();
    expect(hudEl.textContent).toContain('Aurelia Prime');

    const selection = createSelectionStore();
    selection.setSelectedUnitId(unitA.id);
    selection.setPendingIntent({ kind: 'journey', unitId: unitA.id });
    const unsubShortcuts = installGlobalShortcuts({
      target: window,
      selection,
      router,
      notifier,
      isInteractionBlocked: () => host.isInteractionBlocked(),
    });

    let resolveSave: () => void = () => {};
    const savePromise = new Promise<void>(resolve => { resolveSave = resolve; });
    const autoSave = vi.fn(() => savePromise);
    const closeOutliner = vi.fn();
    const deps = baseDeps(state, {
      session: sessionHandle,
      unpublished: sessionHandle.unpublished,
      selection,
      renderLoop,
      uiLayer,
      router,
      roundPresentationGate,
      notifier,
      saves: { autoSave },
      clearHudForHandoff: curtain => hud.clearForHandoff(curtain),
      closeOutlinerForHandoff: closeOutliner,
      setBlockingOverlay: id => host.setBlockingOverlay(id),
      getElementById: id => document.getElementById(id),
      updateHUD: () => hud.update(),
    });
    sessionHandle.subscribe(next => renderLoop.setRenderView(projectMapRenderView(next)));
    sessionHandle.subscribe(() => hud.update());

    const seatRevBefore = renderLoop.getSeatRevision();
    clearRect.mockClear();

    const turnFlow = createTurnFlowController(deps);
    const endTurnPromise = turnFlow.endTurn({ allowUnmovedUnits: true });

    // BEFORE async autoSave resolves: outgoing seat is completely torn down and ONLY CurtainView is published
    const activeCurtain = turnFlow.getActiveCurtainView();
    expect(activeCurtain).toMatchObject({
      kind: 'curtain',
      incomingSeatId: seatB,
      incomingSeatName: 'Borealis Hold',
      tiles: {},
      knownCivs: {},
      cities: {},
      units: {},
      knownResources: [],
    });
    expect(renderLoop.getCurtainView()).toEqual(activeCurtain);
    expect(renderLoop.getSeatRevision()).toBeGreaterThan(seatRevBefore);
    expect(clearRect).toHaveBeenCalled();
    expect(hudEl.textContent).toBe('');
    expect(hudEl.dataset.viewKind).toBe('curtain');
    expect(nextUnitBtn.hidden).toBe(true);
    expect(endTurnStatus.textContent).toBe('');
    expect(cursorStatus.hidden).toBe(true);
    expect(cursorLine.textContent).toBe('');
    expect(infoPanel.textContent).toBe('');
    expect(notificationsEl.textContent).toBe('');
    expect(selection.getSelectedUnitId()).toBeNull();
    expect(selection.getPendingIntent()).toEqual({ kind: 'none' });
    expect(closeOutliner).toHaveBeenCalledTimes(1);
    expect(deps.audio.stopPirateAmbience).toHaveBeenCalledWith('player-changed');
    expect(deps.audio.stopNaturalWonderAmbient).toHaveBeenCalledWith('player-changed');
    expect(deps.audio.setMasterVolume).toHaveBeenCalledWith(0);

    // Simulation data and authorized next-turn records for Seat B are preserved
    expect(sessionHandle.getState().pendingEvents?.[seatB]?.[0]?.message).toBe('Bob authorized arrival note');

    // Global shortcuts are blocked while the curtain is up
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '`' }));
    expect(document.getElementById('pacing-debug-panel')).toBeNull();

    // Delayed visual writes and stale animation callbacks while veiled are dropped
    renderLoop.applyCombatVisual({
      attackerId: 'a', defenderId: unitA.id, attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 10, defenderStrength: 10,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 0, r: 1 },
    } as CombatResult);
    renderLoop.setSelectedUnitId(unitA.id);
    expect(renderLoop.visibleHexCopies({ q: 0, r: 1 })).toEqual([]);
    expect(staleMoveCallback).not.toHaveBeenCalled();
    expect(staleEffectCallback).not.toHaveBeenCalled();

    // Finish autosave -> readiness stays behind CurtainView until acknowledgement
    resolveSave();
    await endTurnPromise;
    await flushMicrotasks();
    expect(renderLoop.getCurtainView()?.kind).toBe('curtain');
    expect(hudEl.textContent).toBe('');

    // Acknowledge handoff (including duplicate click on #handoff-start)
    document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
    await flushMicrotasks();
    const startBtn = document.querySelector<HTMLButtonElement>('#handoff-start')!;
    startBtn.click();
    startBtn.click();
    await flushMicrotasks();

    // Seat B is now active; curtain is cleared; HUD shows ONLY Seat B
    expect(turnFlow.getActiveCurtainView()).toBeNull();
    expect(renderLoop.getCurtainView()).toBeNull();
    expect(hudEl.textContent).toContain('Borealis Hold');
    expect(hudEl.textContent).not.toContain('Aurelia Prime');
    expect(hudEl.dataset.viewKind).toBeUndefined();
    expect(autoSave).toHaveBeenCalledTimes(2); // 1 intermediate handoff save + 1 acknowledgement save (not 3!)

    unsubShortcuts();
    renderLoop.dispose();
  });

  it('skips an eliminated human seat, completes the last-seat round behind CurtainView, and refuses invalid incoming acknowledgement', async () => {
    const fixture = makeThreeSeatHotSeat();
    const { seatA, seatB, seatC } = fixture;
    // Eliminate Seat B canonically: A -> C (skips B), then C -> completed round -> A
    for (const cityId of fixture.state.civilizations[seatB]!.cities) delete fixture.state.cities[cityId];
    for (const unitId of fixture.state.civilizations[seatB]!.units) delete fixture.state.units[unitId];
    owned(fixture.state.civilizations, seatB).cities = [];
    owned(fixture.state.civilizations, seatB).units = [];
    const state = eliminateCivilization(fixture.state, seatB, null).state;

    const uiLayer = document.createElement('div');
    document.body.appendChild(uiLayer);
    const deps = baseDeps(state, {
      uiLayer,
      saves: { autoSave: vi.fn().mockResolvedValue(undefined) },
      getElementById: id => document.getElementById(id),
    });
    const turnFlow = createTurnFlowController(deps);

    await turnFlow.endTurn({ allowUnmovedUnits: true });
    await flushMicrotasks();
    // Curtain targets Seat C directly, never eliminated Seat B
    expect(turnFlow.getActiveCurtainView()?.incomingSeatId).toBe(seatC);
    expect(document.getElementById('turn-handoff')?.textContent).toContain('Cara');
    expect(document.getElementById('turn-handoff')?.textContent).not.toContain("I'm Bob");

    // Reveal Seat C
    document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
    await flushMicrotasks();
    document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
    await flushMicrotasks();
    expect(deps.session.getState().currentPlayer).toBe(seatC);

    // Last living human (Seat C) ends turn -> completes round behind curtain, then sets recipient to Seat A
    await turnFlow.endTurn({ allowUnmovedUnits: true });
    await flushMicrotasks();
    expect(turnFlow.getActiveCurtainView()).toMatchObject({
      kind: 'curtain',
      incomingSeatId: seatA,
      incomingSeatName: 'Aurelia Prime',
    });
    expect(deps.session.getState().turn).toBe(state.turn + 1);

    // If Seat A becomes eliminated before clicking Start Turn, acknowledgement refuses to reveal it
    const liveBeforeAck = deps.session.getState();
    deps.unpublished.adopt({
      ...liveBeforeAck,
      civilizations: {
        ...liveBeforeAck.civilizations,
        [seatA]: { ...liveBeforeAck.civilizations[seatA]!, isEliminated: true },
      },
    }, 'viewer-not-yet-revealed');
    document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
    await flushMicrotasks();
    const commitSpy = vi.spyOn(deps.session, 'commit');
    document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
    await flushMicrotasks();
    expect(commitSpy).not.toHaveBeenCalled();
    expect(turnFlow.getActiveCurtainView()?.kind).toBe('curtain');
    expect(document.getElementById('turn-handoff')?.textContent).toContain('Seat unavailable');
  });

  it('keeps CurtainView active across an interrupted save and recovers cleanly on Retry', async () => {
    const { state, seatB } = makeThreeSeatHotSeat();
    const uiLayer = document.createElement('div');
    document.body.appendChild(uiLayer);
    let saveAttempt = 0;
    const autoSave = vi.fn(async () => {
      saveAttempt += 1;
      if (saveAttempt === 1) throw new Error('QuotaExceededError');
    });
    const deps = baseDeps(state, {
      uiLayer,
      saves: { autoSave },
      getElementById: id => document.getElementById(id),
    });
    const turnFlow = createTurnFlowController(deps);

    await turnFlow.endTurn({ allowUnmovedUnits: true });
    await flushMicrotasks();

    // Curtain stays up with Retry control on save failure; no reveal happened
    expect(turnFlow.getActiveCurtainView()?.kind).toBe('curtain');
    const retryButton = document.querySelector<HTMLButtonElement>('[data-action="retry-handoff"]')!;
    expect(retryButton.textContent).toBe('Retry');

    // Retry succeeds -> transitions to ready behind CurtainView -> acknowledge opens Seat B
    retryButton.click();
    await flushMicrotasks();
    expect(turnFlow.getActiveCurtainView()?.incomingSeatId).toBe(seatB);
    document.querySelector<HTMLButtonElement>('#handoff-confirm')?.click();
    await flushMicrotasks();
    document.querySelector<HTMLButtonElement>('#handoff-start')?.click();
    await flushMicrotasks();
    expect(turnFlow.getActiveCurtainView()).toBeNull();
    expect(deps.session.getState().currentPlayer).toBe(seatB);
  });

  it('cancels an in-flight handoff when loading a save (even with the same playthroughId) and never flashes stale readiness', async () => {
    const { state } = makeThreeSeatHotSeat();
    const savedCopy = {
      ...structuredClone(state),
      turn: 1,
      // Same playthroughId as the active handoff!
      playthroughId: state.playthroughId,
    };

    const uiLayer = document.createElement('div');
    document.body.appendChild(uiLayer);
    let resolveInFlightSave: () => void = () => {};
    const inFlightSave = new Promise<void>(resolve => { resolveInFlightSave = resolve; });
    const sessionHandle = createGameSession(state);
    const host = createPanelHost(uiLayer);
    const roundPresentationGate = new RoundPresentationGate();
    const turnDeps = baseDeps(state, {
      session: sessionHandle,
      unpublished: sessionHandle.unpublished,
      uiLayer,
      roundPresentationGate,
      saves: { autoSave: vi.fn(() => inFlightSave) },
      setBlockingOverlay: id => host.setBlockingOverlay(id),
      getElementById: id => document.getElementById(id),
    });
    const turnFlow = createTurnFlowController(turnDeps);
    const campaignEntry = createCampaignEntryController({
      session: sessionHandle,
      saves: createModuleBackedSaveRepository(),
      unpublished: sessionHandle.unpublished,
      uiLayer,
      panelViews,
      audio: { setMasterVolume: vi.fn() },
      bus: new EventBus(),
      roundPresentationGate,
      host,
      turnFlow,
      userSettingsStore: {
        getPersisted: () => undefined,
        refresh: vi.fn().mockResolvedValue({}),
        getMasterVolume: () => 0.8,
        setCustomCivilizations: vi.fn(),
        getOverrides: () => ({}),
      },
      getElementById: id => document.getElementById(id),
      showNotification: vi.fn(),
      startGame: vi.fn().mockResolvedValue(undefined),
      reloadPage: vi.fn(),
    });

    // Start handoff; autosave is pending
    const handoffPromise = turnFlow.endTurn({ allowUnmovedUnits: true });
    expect(turnFlow.getActiveCurtainView()?.kind).toBe('curtain');

    // Load a save with the SAME playthroughId mid-handoff
    campaignEntry.enterCampaign(savedCopy, 'Loaded during handoff');
    await flushMicrotasks();

    // Now the old handoff's save resolves: it must NOT clobber the newly loaded campaign's handoff!
    resolveInFlightSave();
    await handoffPromise;
    await flushMicrotasks();
    expect(sessionHandle.getState().currentPlayer).toBe(savedCopy.currentPlayer);
    expect(document.querySelectorAll('#turn-handoff')).toHaveLength(1);
    expect(document.getElementById('turn-handoff')?.textContent).toContain('Alice');
  });

  it('drops CurtainView cleanly via RenderLoop and never exposes buildCurtainView map or actor fields', () => {
    const { state, seatB } = makeThreeSeatHotSeat();
    const curtain = buildCurtainView(state, seatB);
    expect(curtain).toMatchObject({
      kind: 'curtain',
      incomingSeatId: seatB,
      incomingSeatName: 'Borealis Hold',
      tiles: {},
      knownCivs: {},
      cities: {},
      units: {},
      knownResources: [],
    });
    expect(Object.isFrozen(curtain)).toBe(true);
    // Verify a unit from Seat A is never present in CurtainView JSON
    const unitA: Unit = createUnit('warrior', 'player-1', { q: 0, r: 1 }, idCounters);
    expect(JSON.stringify(curtain)).not.toContain(unitA.id);
    expect(JSON.stringify(curtain)).not.toContain('Aurelia Prime');
  });
});

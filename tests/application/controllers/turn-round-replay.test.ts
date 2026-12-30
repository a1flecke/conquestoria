import { published } from '@/kernel/event-bus';
import { publish } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { buildMovePresentationByViewer } from '@/domain/visibility/viewer-events.view';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processTurn } from '@/engine/turn/turn-manager';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { supplyWarningNotices } from '@/domain/logistics/supply-warning.view';
import { reconcileMinorCivLeagues } from '@/domain/minor-civs/minor-civ-league.queries';
import { emitMinorCivLeagueNotices } from '@/domain/minor-civs/minor-civ-league.view';
import { createTurnRoundReplay, runCampaignRound } from '@/application/controllers/turn-round-replay';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { simTimeout } from '../../helpers/sim-timeout';
import { isWholeState } from '../../helpers/whole-state';
import { owned } from '../../helpers/owned-state';

/** The campaign round built from its steps by hand, one after the other, with no round runner around them. */
function runPhasesRound(state: ReturnType<typeof createNewGame>, bus: EventBus) {
  return runCompletedRound(state, bus, {
    improvements: (current, eventBus) => published(eventBus, processImprovementTurns(current)),
    majors: (current, eventBus) => processNonHumanMajorRound(current, eventBus).state,
    world: (current, eventBus) => processTurn(current, eventBus),
    postprocess: (beforeRound, current, eventBus) => {
      const afterStrategic = published(eventBus, applyStrategicWarningTransitions(beforeRound, current));
      const afterCompacts = reconcileMinorCivLeagues(afterStrategic);
      publish(eventBus, supplyWarningNotices(beforeRound, afterCompacts));
      emitMinorCivLeagueNotices(beforeRound, afterCompacts, eventBus);
      return afterCompacts;
    },
  });
}

/** Records every event a round's buffer delivers, in order. */
class RecordingBus extends EventBus {
  readonly seen: Array<[string, unknown]> = [];
  override emit(event: string, data: unknown): void {
    this.seen.push([event, data]);
  }
}

function deliveredEvents(result: Extract<ReturnType<typeof runCompletedRound>, { ok: true }>) {
  const recorder = new RecordingBus();
  result.events.commitTo(recorder);
  return recorder.seen;
}

describe('campaign round (#1934)', () => {
  it('leaves the caller\'s state alone and plays the same round as its phases called one by one', () => {
    let state = createNewGame({
      civType: 'egypt', mapSize: 'small', opponentCount: 3, gameTitle: 'Owned round', seed: 'owned-campaign-round',
    });
    for (let round = 0; round < 8; round += 1) {
      const expected = runPhasesRound(structuredClone(state), new EventBus());
      const before = structuredClone(state);
      const clone = vi.spyOn(globalThis, 'structuredClone');
      const result = runCampaignRound(state, new EventBus());
      const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
      clone.mockRestore();
      expect(wholeStateCopies, `round ${round}: whole-state copies`).toBe(0);
      if (!expected.ok || !result.ok) throw new Error(`round ${round} failed`);
      assertSimulationEquivalent(state, before, `round ${round}: caller's state untouched`);
      assertSimulationEquivalent(result.state, expected.state, `round ${round}: same result`);
      expect(deliveredEvents(result)).toEqual(deliveredEvents(expected));
      state = workingStateOf(result.state);
    }
  }, simTimeout(2_300));
});

describe('createTurnRoundReplay lifecycle guards', () => {
  it('unsubscribes unit:move listener when captureAIMoves callback throws', async () => {
    const { createTurnRoundReplay } = await import('@/application/controllers/turn-round-replay');
    const bus = new EventBus();
    const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Replay Throw', seed: 'replay-throw' });
    const replay = createTurnRoundReplay({
      session: { getState: () => state } as never,
      renderLoop: { animateUnitMove: vi.fn() } as never,
      bus,
      roundPresentationGate: { isSuppressed: () => false } as never,
    } as never);

    expect(() => replay.captureAIMoves(() => {
      throw new Error('boom');
    })).toThrow('boom');

    // Subsequent unit:move events must not invoke a leaked capture listener.
    const spy = vi.spyOn(globalThis, 'structuredClone');
    bus.emit('unit:move', {
      unitId: 'u1',
      from: { q: 0, r: 0 },
      to: { q: 1, r: 0 },
      path: [{ q: 0, r: 0 }, { q: 1, r: 0 }],
      presentationByViewer: {
        player: { unit: Object.values(state.units)[0]!, visibleSegments: [[{ q: 0, r: 0 }, { q: 1, r: 0 }]] },
      },
    });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('aborts replayAIMoves immediately when a different campaign is loaded mid-replay', async () => {
    const { createTurnRoundReplay } = await import('@/application/controllers/turn-round-replay');
    let currentState = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Replay A', seed: 'replay-a' });
    const otherCampaign = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 1, gameTitle: 'Replay B', seed: 'replay-b' });
    const unit = Object.values(currentState.units)[0]!;
    const animateUnitMove = vi.fn((_u, _path, onDone: () => void) => {
      // Switch to a different campaign while segment 1 is animating.
      currentState = otherCampaign;
      onDone();
    });
    const replay = createTurnRoundReplay({
      session: { getState: () => currentState } as never,
      renderLoop: { animateUnitMove } as never,
      bus: new EventBus(),
      roundPresentationGate: { isSuppressed: () => false } as never,
    } as never);

    await replay.replayAIMoves([
      {
        unit,
        viewerId: currentState.currentPlayer,
        visibleSegments: [
          [{ q: 0, r: 0 }, { q: 1, r: 0 }],
          [{ q: 1, r: 0 }, { q: 2, r: 0 }],
        ],
      },
    ]);

    expect(animateUnitMove).toHaveBeenCalledTimes(1);
  });

  it('supersedes an in-flight replayAIMoves when a newer replay starts', async () => {
    const { createTurnRoundReplay } = await import('@/application/controllers/turn-round-replay');
    const state = createNewGame({ civType: 'egypt', mapSize: 'small', opponentCount: 1, gameTitle: 'Replay Overlap', seed: 'replay-overlap' });
    const unit = Object.values(state.units)[0]!;
    const callbacks: Array<() => void> = [];
    const animateUnitMove = vi.fn((_u, _path, onDone: () => void) => {
      callbacks.push(onDone);
    });
    const replay = createTurnRoundReplay({
      session: { getState: () => state } as never,
      renderLoop: { animateUnitMove } as never,
      bus: new EventBus(),
      roundPresentationGate: { isSuppressed: () => false } as never,
    } as never);

    const first = replay.replayAIMoves([
      {
        unit,
        viewerId: state.currentPlayer,
        visibleSegments: [
          [{ q: 0, r: 0 }, { q: 1, r: 0 }],
          [{ q: 1, r: 0 }, { q: 2, r: 0 }],
        ],
      },
    ]);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);

    // Start a second replay while the first is still on segment 1.
    const second = replay.replayAIMoves([
      {
        unit,
        viewerId: state.currentPlayer,
        visibleSegments: [[{ q: 2, r: 0 }, { q: 3, r: 0 }]],
      },
    ]);
    expect(animateUnitMove).toHaveBeenCalledTimes(2);

    // Completing the first replay's segment 1 must NOT animate its stale segment 2.
    callbacks[0]!();
    callbacks[1]!();
    await Promise.all([first, second]);
    expect(animateUnitMove).toHaveBeenCalledTimes(2);
  });

  it('replays observed moves after losing sight, suppresses unobserved after gaining sight, enforces observer restriction, and deduplicates duplicate replays (#2470)', async () => {
    const state = createHotSeatGame({
      playerCount: 2,
      mapSize: 'small',
      players: [
        { slotId: 'p1', name: 'Alice', civType: 'egypt', isHuman: true },
        { slotId: 'p2', name: 'Bob', civType: 'rome', isHuman: true },
      ],
    }, 'm33-replay-isolation');
    const movingUnit = Object.values(state.units).find(u => u.owner === 'p2')!;
    const path = [{ q: 0, r: 0 }, { q: 1, r: 0 }];

    // Event-time: p1 sees the move; then p1 LOSES sight before replay.
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible' };
    const bus = new EventBus();
    const animateUnitMove = vi.fn((_u, _path, onDone: () => void) => { onDone(); });
    const replay = createTurnRoundReplay({
      session: { getState: () => state } as never,
      renderLoop: { animateUnitMove } as never,
      bus,
      roundPresentationGate: { isSuppressed: () => false } as never,
    } as never);

    const captured = replay.captureAIMoves(() => {
      bus.emit('unit:move', {
        unitId: movingUnit.id,
        from: path[0]!,
        to: path[1]!,
        path,
        presentationByViewer: buildMovePresentationByViewer(state, movingUnit, path),
      });
    });

    // p1 loses sight of the tiles after the event
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '0,0': 'fog', '1,0': 'fog' };
    state.currentPlayer = 'p1';
    await replay.replayAIMoves(captured);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);

    // Duplicate replay of the exact same move for the same (turn, viewer) is suppressed
    await replay.replayAIMoves(captured);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);

    // Unobserved move: p1 had fog at event time, then gains sight later -> stays suppressed
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '2,0': 'fog', '3,0': 'fog' };
    const hiddenPath = [{ q: 2, r: 0 }, { q: 3, r: 0 }];
    const hiddenCaptured = replay.captureAIMoves(() => {
      bus.emit('unit:move', {
        unitId: movingUnit.id,
        from: hiddenPath[0]!,
        to: hiddenPath[1]!,
        path: hiddenPath,
        presentationByViewer: buildMovePresentationByViewer(state, movingUnit, hiddenPath),
      });
    });
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '2,0': 'visible', '3,0': 'visible' };
    await replay.replayAIMoves(hiddenCaptured);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);

    // Observer / unknown viewer restriction: 0 animations
    state.currentPlayer = 'observer';
    await replay.replayAIMoves(captured);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);

    // Eliminated human viewer restriction: 0 animations
    state.currentPlayer = 'p2';
    owned(state.civilizations, 'p2').isEliminated = true;
    await replay.replayAIMoves(captured);
    expect(animateUnitMove).toHaveBeenCalledTimes(1);
  });
});

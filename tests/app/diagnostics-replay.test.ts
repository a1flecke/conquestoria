import { describe, expect, it } from 'vitest';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';
import { processTurn } from '@/core/turn-manager';
import type { GameState } from '@/core/types';
import { createDiagnosticsJournal, type DiagnosticsBundle } from '@/app/diagnostics-journal';
import { createIntentJournal } from '@/app/intent-journal';
import { applyRecordedIntent, replayIntentWindow } from '@/app/diagnostics-replay';
import { getAvailableTechs } from '@/systems/tech-system';
import { hexNeighbors } from '@/systems/deterministic-hex-plane';
import { resolveUnitMoveIntent } from '@/systems/unit-movement-validation';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { generateReplayFixtureSource } from '../../scripts/replay-diagnostics';
import { fixtureValue } from '../helpers/fixture-value';
import { simTimeout } from '../helpers/sim-timeout';

describe('#1998 intent journal & deterministic replay from a diagnostics bundle', () => {
  it('replays a recorded multi-round diagnostics bundle to a byte-identical state', () => {
    const bus = new EventBus();
    let state: GameState = createNewGame({
      civType: 'generic',
      seed: 'replay-1998-deterministic',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Replay Proof',
    });

    const intentJournal = createIntentJournal({ maxRounds: 5 });
    intentJournal.reset(state);

    const recordAndApply = (payload: Parameters<typeof intentJournal.recordIntent>[1]): void => {
      const intent = intentJournal.recordIntent(state, payload);
      const outcome = applyRecordedIntent(state, intent, bus);
      expect(outcome.applied).toBe(true);
      state = outcome.state;
    };

    // Round 1: choose research + move a player unit if a legal adjacent move exists, then end turn
    const playerCiv = fixtureValue(state.civilizations.player);
    const firstTech = fixtureValue(getAvailableTechs(playerCiv.techState)[0]);
    recordAndApply({ kind: 'set-research', civId: 'player', techId: firstTech.id });

    const playerUnit = Object.values(state.units).find(u => u.owner === 'player');
    if (playerUnit) {
      const legalDest = hexNeighbors(playerUnit.position).find(
        dest => resolveUnitMoveIntent(state, playerUnit.id, dest, { actor: 'player', civId: 'player' }).ok,
      );
      if (legalDest) {
        recordAndApply({ kind: 'unit-move', unitId: playerUnit.id, to: legalDest });
      }
    }

    // End turn 1 -> turn 2
    recordAndApply({ kind: 'end-turn' });
    intentJournal.captureRoundBase(state);

    // Round 2: end turn 2 -> turn 3
    recordAndApply({ kind: 'end-turn' });
    intentJournal.captureRoundBase(state);

    const diagnostics = createDiagnosticsJournal({
      buildId: 'test-1998',
      clock: () => 1_700_000_000_000,
    });
    const bundleText = diagnostics.exportBundleText({
      save: state,
      replayWindow: intentJournal.exportReplayWindow(),
    });

    // Simulate exporting to disk and loading back from JSON in a bug report
    const parsed = JSON.parse(bundleText) as DiagnosticsBundle;
    expect(parsed.replayWindow).not.toBeNull();
    const replayWindow = parsed.replayWindow!;
    expect(replayWindow.baseTurn).toBe(1);
    expect(replayWindow.intents.length).toBeGreaterThanOrEqual(3);

    const replayed = replayIntentWindow(replayWindow);
    expect(replayed.appliedCount).toBe(replayWindow.intents.length);
    assertSimulationEquivalent(replayed.finalState, state);
    expect(replayed.finalState).toEqual(state);
  }, simTimeout(4000));

  it('retains only the last K rounds in the rolling ring buffer', () => {
    const bus = new EventBus();
    let state = createNewGame({
      civType: 'generic',
      seed: 'replay-1998-window',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Replay Window Proof',
    });
    const journal = createIntentJournal({ maxRounds: 2 });
    journal.reset(state);

    for (let i = 0; i < 3; i++) {
      journal.recordIntent(state, { kind: 'end-turn' });
      state = processTurn(state, bus);
      journal.captureRoundBase(state);
    }

    expect(journal.getRoundCount()).toBe(2);
    const window = journal.exportReplayWindow()!;
    expect(window.baseTurn).toBe(3);
    expect(window.intents.map(i => i.turn)).toEqual([3]);

    const replayed = replayIntentWindow(window);
    assertSimulationEquivalent(replayed.finalState, state);
  }, simTimeout(4000));

  it('scripts/replay-diagnostics.ts generates a valid Vitest reproduction fixture from a bundle', () => {
    const state = createNewGame({
      civType: 'generic',
      seed: 'replay-1998-fixture-gen',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Replay Fixture Gen Proof',
    });
    const journal = createIntentJournal({ maxRounds: 2 });
    journal.reset(state);
    const diagnostics = createDiagnosticsJournal({
      buildId: 'test-1998',
      clock: () => 1_700_000_000_000,
    });
    const bundle = diagnostics.buildBundle({
      save: state,
      replayWindow: journal.exportReplayWindow(),
    });

    const source = generateReplayFixtureSource(bundle, 'sample-bug-1998');
    expect(source).toContain("describe('diagnostics replay: sample-bug-1998'");
    expect(source).toContain('replayIntentWindow(REPLAY_WINDOW)');
    expect(source).toContain('assertSimulationEquivalent(result.finalState, EXPECTED_END_STATE)');
  });
});

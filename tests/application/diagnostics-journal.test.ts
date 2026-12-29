// @vitest-environment jsdom
import { workingStateOf } from '@/core/working-state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDiagnosticsJournal,
  normalizeDiagnosticsEntry,
  reportHandledFailure,
  sanitizeDiagnosticsText,
  setActiveDiagnosticsJournal,
  type DiagnosticsBundle,
  type DiagnosticsEventTarget,
  type DiagnosticsJournalEntry,
} from '@/application/diagnostics-journal';
import { createIntentJournal } from '@/application/intent-journal';
import { applyRecordedIntent, replayIntentWindow } from '@/application/diagnostics-replay';
import { processTurn } from '@/engine/turn/turn-manager';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { hexNeighbors } from '@/kernel/deterministic-hex-plane';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { generateReplayFixtureSource } from '../../scripts/replay-diagnostics';
import { fixtureValue } from '../helpers/fixture-value';
import { simTimeout } from '../helpers/sim-timeout';
import {
  clearRecordedInvariantViolations,
  invariant,
  setInvariantThrowOverride,
  setInvariantViolationSink,
} from '@/kernel/invariant';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import { createSelectionStore } from '@/application/selection-store';
import { createUserSettingsStore } from '@/application/user-settings-store';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import { createAppComposition } from '@/application/bootstrap';
import type { RenderLoop } from '@/adapters/renderer/render-loop';
import type { AudioSystem } from '@/adapters/audio/audio-system';
import type { Notifier } from '@/application/ports';
import { mapInputDevices } from '@/adapters/input/map-input-devices';
import { panelViews } from '@/adapters/ui/panel-views';
import { createPlaytestExportButton } from '@/adapters/ui/playtest-export-button';
import { createFakeSaveRepository } from '../helpers/fake-save-repository';
import { spriteArt } from '../helpers/sprite-art';
import { createFakeIndexedDb } from '../helpers/fake-indexeddb';

afterEach(() => {
  setActiveDiagnosticsJournal(null);
  setInvariantViolationSink(null);
  setInvariantThrowOverride(null);
  clearRecordedInvariantViolations();
});

function createFakeEventTarget(): {
  target: DiagnosticsEventTarget;
  emit: (type: string, event: unknown) => void;
  listenerCount: (type: string) => number;
} {
  const map = new Map<string, Set<(event: unknown) => void>>();
  return {
    target: {
      addEventListener(type, listener) {
        const set = map.get(type) ?? new Set();
        set.add(listener);
        map.set(type, set);
      },
      removeEventListener(type, listener) {
        map.get(type)?.delete(listener);
      },
    },
    emit(type, event) {
      for (const listener of map.get(type) ?? []) {
        listener(event);
      }
    },
    listenerCount(type) {
      return map.get(type)?.size ?? 0;
    },
  };
}

describe('diagnostics-journal (#1997)', () => {
  it('enforces bounded ring buffer and preserves newest entries in order', () => {
    let now = 1_000;
    const journal = createDiagnosticsJournal({
      buildId: 'web-production',
      maxEntries: 3,
      clock: () => now++,
      getContext: () => ({ seed: 'seed-alpha', turn: 7 }),
    });

    for (let i = 1; i <= 5; i++) {
      journal.record('handled-failure', `ctx-${i}`, new Error(`err-${i}`));
    }

    const entries = journal.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries.map(e => e.message)).toEqual(['err-3', 'err-4', 'err-5']);
    expect(entries.map(e => e.seq)).toEqual([3, 4, 5]);
    expect(entries[0]?.seed).toBe('seed-alpha');
    expect(entries[0]?.turn).toBe(7);
    expect(entries[0]?.buildId).toBe('web-production');
  });

  it('sanitizes control characters, caps text length, and strips unexpected fields on normalization', () => {
    expect(sanitizeDiagnosticsText('line1\n\t\u0000line2', 50)).toBe('line1 line2');
    expect(sanitizeDiagnosticsText('a'.repeat(40), 10)).toBe('aaaaaaaaa…');

    const normalized = normalizeDiagnosticsEntry({
      seq: 2,
      recordedAt: 123456,
      kind: 'save-failure',
      context: 'save-panel:save-slot',
      errorName: 'QuotaExceededError',
      message: 'Storage full',
      turn: 9,
      buildId: 'web-production',
      seed: 'seed-xyz',
      // Extra fields that must never survive normalization
      playerName: 'Private Player',
      civName: 'Secret Empire',
    });
    expect(normalized).toEqual({
      seq: 2,
      recordedAt: 123456,
      kind: 'save-failure',
      context: 'save-panel:save-slot',
      errorName: 'QuotaExceededError',
      message: 'Storage full',
      turn: 9,
      buildId: 'web-production',
      seed: 'seed-xyz',
    });
    expect(normalizeDiagnosticsEntry({ seq: -1, recordedAt: 1, kind: 'save-failure' })).toBeNull();
    expect(normalizeDiagnosticsEntry({ seq: 1, recordedAt: 1, kind: 'unknown-kind', context: 'x', errorName: 'E', message: 'm' })).toBeNull();
  });

  it('captures global error and unhandledrejection events and removes listeners on cleanup', () => {
    const fakeTarget = createFakeEventTarget();
    const journal = createDiagnosticsJournal({ buildId: 'tauri-production', clock: () => 5_000 });
    const cleanup = journal.installGlobalListeners(fakeTarget.target);

    expect(fakeTarget.listenerCount('error')).toBe(1);
    expect(fakeTarget.listenerCount('unhandledrejection')).toBe(1);

    fakeTarget.emit('error', { error: new TypeError('listener boom') });
    fakeTarget.emit('unhandledrejection', { reason: new RangeError('async boom') });

    const entries = journal.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: 'uncaught-error',
      context: 'window:error',
      errorName: 'TypeError',
      message: 'listener boom',
    });
    expect(entries[1]).toMatchObject({
      kind: 'unhandled-rejection',
      context: 'window:unhandledrejection',
      errorName: 'RangeError',
      message: 'async boom',
    });

    cleanup();
    expect(fakeTarget.listenerCount('error')).toBe(0);
    expect(fakeTarget.listenerCount('unhandledrejection')).toBe(0);
  });

  it('routes reportHandledFailure and production invariant() violations into the active journal', () => {
    // Safe no-op when no active journal is registered
    expect(() => reportHandledFailure(new Error('ignored'), 'test')).not.toThrow();

    const journal = createDiagnosticsJournal({ buildId: 'web-production', clock: () => 2_000 });
    setActiveDiagnosticsJournal(journal);
    setInvariantViolationSink(record => {
      journal.record('invariant-violation', 'invariant', new Error(record.message));
    });
    setInvariantThrowOverride(false);

    reportHandledFailure(new Error('load failed'), 'save-panel:load-campaign');
    reportHandledFailure(new Error('quota exceeded'), 'save-panel:save-slot', 'save-failure');
    invariant(false, 'unit hp must stay non-negative', { unitId: 'u-1' });

    const entries = journal.getEntries();
    expect(entries.map(e => e.kind)).toEqual(['handled-failure', 'save-failure', 'invariant-violation']);
    expect(entries[2]?.message).toBe('unit hp must stay non-negative');
  });

  it('persists and rehydrates the ring buffer across sessions via real IndexedDB storage', async () => {
    const fakeIdb = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', fakeIdb.factory);
    vi.resetModules();

    try {
      const saveManager = await import('../helpers/saves');
      const storage = {
        read: saveManager.readDiagnosticsJournal,
        write: saveManager.writeDiagnosticsJournal,
        clear: saveManager.clearDiagnosticsJournal,
      };

      const first = createDiagnosticsJournal({
        buildId: 'web-production',
        storage,
        clock: () => 10_000,
        getContext: () => ({ seed: 'persist-seed', turn: 4 }),
      });
      first.record('save-failure', 'turn-flow:solo-autosave', new Error('IDB transaction aborted'));
      await first.flush();

      // Simulate a fresh reload with a second journal instance
      const second = createDiagnosticsJournal({
        buildId: 'web-production',
        storage,
        clock: () => 20_000,
        getContext: () => ({ seed: 'persist-seed', turn: 5 }),
      });
      second.record('handled-failure', 'early-boot', new Error('early error'));
      await second.hydrate();
      await second.flush();

      const entries = second.getEntries();
      expect(entries).toHaveLength(2);
      expect(entries[0]).toMatchObject({
        seq: 1,
        kind: 'save-failure',
        context: 'turn-flow:solo-autosave',
        message: 'IDB transaction aborted',
      });
      expect(entries[1]).toMatchObject({
        seq: 2,
        kind: 'handled-failure',
        context: 'early-boot',
        message: 'early error',
      });

      await second.clear();
      expect(second.getEntries()).toEqual([]);
      expect(await saveManager.readDiagnosticsJournal()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not resurrect cleared entries when clear() runs during an in-flight hydrate() and coalesces concurrent hydrations', async () => {
    let resolveRead!: (items: readonly DiagnosticsJournalEntry[]) => void;
    const storedEntry: DiagnosticsJournalEntry = {
      seq: 1,
      recordedAt: 1_000,
      kind: 'handled-failure',
      context: 'old',
      errorName: 'Error',
      message: 'stale stored error',
      buildId: 'test',
    };
    const read = vi.fn(() => new Promise<readonly DiagnosticsJournalEntry[]>(resolve => {
      resolveRead = resolve;
    }));
    const journal = createDiagnosticsJournal({
      buildId: 'test',
      storage: {
        read,
        write: vi.fn(async () => {}),
        clear: vi.fn(async () => {}),
      },
    });

    const firstHydrate = journal.hydrate();
    const secondHydrate = journal.hydrate();
    expect(read).toHaveBeenCalledTimes(1);

    await journal.clear();
    resolveRead([storedEntry]);
    await Promise.all([firstHydrate, secondHydrate]);

    expect(journal.getEntries()).toEqual([]);
  });

  it('defers persistence while hydrate() is in flight so pre-hydration records do not overwrite stored history', async () => {
    let resolveRead!: (items: readonly DiagnosticsJournalEntry[]) => void;
    const storedEntry: DiagnosticsJournalEntry = {
      seq: 1,
      recordedAt: 1_000,
      kind: 'save-failure',
      context: 'prior-session',
      errorName: 'Error',
      message: 'prior stored failure',
      buildId: 'test',
    };
    const read = vi.fn(() => new Promise<readonly DiagnosticsJournalEntry[]>(resolve => {
      resolveRead = resolve;
    }));
    const write = vi.fn(async () => {});
    const journal = createDiagnosticsJournal({
      buildId: 'test',
      clock: () => 2_000,
      storage: {
        read,
        write,
        clear: vi.fn(async () => {}),
      },
    });

    const hydratePromise = journal.hydrate();
    journal.record('handled-failure', 'early-boot', new Error('early boot failure'));

    // Must not overwrite storage before hydrate() finishes reading prior entries.
    await journal.flush();
    expect(write).not.toHaveBeenCalled();

    resolveRead([storedEntry]);
    await hydratePromise;
    await journal.flush();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith([
      storedEntry,
      expect.objectContaining({
        seq: 2,
        context: 'early-boot',
        message: 'early boot failure',
      }),
    ]);
  });

  it('skips queued pre-clear persist writes after clear() bumps the generation', async () => {
    let resolveFirstWrite!: () => void;
    let writeCount = 0;
    const write = vi.fn(() => {
      writeCount += 1;
      if (writeCount === 1) {
        return new Promise<void>(resolve => {
          resolveFirstWrite = resolve;
        });
      }
      return Promise.resolve();
    });
    const clear = vi.fn(async () => {});
    const journal = createDiagnosticsJournal({
      buildId: 'test',
      clock: () => 3_000,
      storage: {
        read: vi.fn(async () => []),
        write,
        clear,
      },
    });

    journal.record('handled-failure', 'first', new Error('first'));
    await Promise.resolve();
    journal.record('handled-failure', 'second', new Error('second'));
    const clearPromise = journal.clear();

    resolveFirstWrite();
    await clearPromise;
    await journal.flush();

    // Only the first already-running write should have invoked storage.write; the queued second snapshot is skipped.
    expect(write).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(journal.getEntries()).toEqual([]);
  });

  it('forces a save failure and a throwing listener and exports both in the diagnostics bundle', async () => {
    document.body.innerHTML = '<canvas id="game-canvas"></canvas><div id="ui-layer"></div>';
    const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
    const uiLayer = document.getElementById('ui-layer') as HTMLDivElement;
    const bus = new EventBus();
    const state = createNewGame(undefined, 'diag-integration-seed', 'small');
    const sessionHandle = createGameSession(state);

    let persistedEntries: DiagnosticsJournalEntry[] = [];
    const saves = createFakeSaveRepository({
      autoSave: vi.fn(async () => {
        throw new Error('Forced IndexedDB write failure');
      }),
      readDiagnosticsJournal: vi.fn(async () => [...persistedEntries]),
      writeDiagnosticsJournal: vi.fn(async (next) => {
        persistedEntries = [...next];
      }),
      clearDiagnosticsJournal: vi.fn(async () => {
        persistedEntries = [];
      }),
      readInvariantJournal: vi.fn(async () => [
        { turn: 1, recordedAt: 1_700_000_000_000, violations: [{ invariant: 'unit-rosters', count: 1 }] },
      ]),
    });

    const renderLoop = {
      setGameState: vi.fn(),
      requestWonderDiscoveryHighlight: vi.fn(),
      applyDeliveryVisual: vi.fn(),
      applyCombatVisual: vi.fn(),
      playEffect: vi.fn(),
      isAirDefenseOverlayEnabled: vi.fn().mockReturnValue(false),
      toggleAirDefenseOverlay: vi.fn().mockReturnValue(false),
      resizeCanvas: vi.fn(),
    } as unknown as RenderLoop;
    const audio = {
      playNaturalWonderDiscovery: vi.fn().mockResolvedValue(undefined),
    } as unknown as AudioSystem;
    let notifier: Notifier | undefined;

    const composition = createAppComposition({
      canvas,
      uiLayer,
      renderLoop,
      audio,
      bus,
      roundPresentationGate: new RoundPresentationGate(),
      session: sessionHandle,
      unpublished: sessionHandle.unpublished,
      selection: createSelectionStore(),
      userSettingsStore: createUserSettingsStore({ load: saves.loadSettings }),
      saves,
      art: spriteArt,
      warmMapAssets: vi.fn().mockResolvedValue(undefined),
      inputDevices: mapInputDevices,
      initializePlatform: () => Promise.resolve(),
      panelViews,
      playtestExportButton: createPlaytestExportButton,
      getNotifier: () => notifier!,
      setNotifier: n => { notifier = n; },
    });

    // 1. Force a save failure through the canonical handled-failure reporter
    try {
      await saves.autoSave(state);
    } catch (error) {
      reportHandledFailure(error, 'turn-flow:solo-autosave', 'save-failure');
    }

    // 2. Force a throwing window error listener event
    const errorEvent = new ErrorEvent('error', {
      error: new Error('Throwing listener kaboom'),
      message: 'Throwing listener kaboom',
    });
    window.dispatchEvent(errorEvent);

    await composition.diagnosticsJournal.flush();

    // 3. Export the diagnostics bundle and verify all required contents
    const invariantJournal = await saves.readInvariantJournal();
    const rawJson = composition.diagnosticsJournal.exportBundleText({
      save: sessionHandle.getState(),
      invariantJournal,
    });
    const parsed = JSON.parse(rawJson) as {
      schema: string;
      schemaVersion: number;
      buildId: string;
      seed: string | null;
      turn: number | null;
      entries: DiagnosticsJournalEntry[];
      invariantJournal: unknown[];
      save: { gameId?: string; turn?: number } | null;
    };

    expect(parsed.schema).toBe('conquestoria-diagnostics-bundle');
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.buildId).toBeTruthy();
    expect(parsed.seed).toBe(state.gameId);
    expect(parsed.turn).toBe(state.turn);
    expect(parsed.save?.gameId).toBe(state.gameId);
    expect(parsed.invariantJournal).toHaveLength(1);
    expect(parsed.entries.some(e => e.kind === 'save-failure' && e.message.includes('Forced IndexedDB write failure'))).toBe(true);
    expect(parsed.entries.some(e => e.kind === 'uncaught-error' && e.message.includes('Throwing listener kaboom'))).toBe(true);
  });
});

describe('#1998 intent journal & deterministic replay from a diagnostics bundle', () => {
  it('replays a recorded multi-round diagnostics bundle to a byte-identical state', () => {
    const bus = new EventBus();
    let state = createNewGame({
      civType: 'generic',
      seed: 'replay-1998-deterministic',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'Replay Proof',
    });

    const intentJournal = createIntentJournal<typeof state>({ maxRounds: 5 });
    intentJournal.reset(state);

    const recordAndApply = (payload: Parameters<typeof intentJournal.recordIntent>[1]): void => {
      const intent = intentJournal.recordIntent(state, payload);
      const outcome = applyRecordedIntent(state, intent, bus);
      expect(outcome.applied).toBe(true);
      state = workingStateOf(outcome.state);
    };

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

    recordAndApply({ kind: 'end-turn' });
    intentJournal.captureRoundBase(state);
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

    const parsed = JSON.parse(bundleText) as DiagnosticsBundle;
    expect(parsed.replayWindow).not.toBeNull();
    const replayWindow = parsed.replayWindow as Parameters<typeof replayIntentWindow>[0];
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
    const journal = createIntentJournal<typeof state>({ maxRounds: 2 });
    journal.reset(state);

    for (let i = 0; i < 3; i++) {
      journal.recordIntent(state, { kind: 'end-turn' });
      state = workingStateOf(processTurn(state, bus));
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
    const journal = createIntentJournal<typeof state>({ maxRounds: 2 });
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

  it('persists entries recorded after clear() even while an earlier hydrate() read is still pending', async () => {
    let resolveRead!: (items: readonly DiagnosticsJournalEntry[]) => void;
    const write = vi.fn(async () => {});
    const journal = createDiagnosticsJournal({
      buildId: 'test',
      clock: () => 5_000,
      storage: {
        read: vi.fn(() => new Promise<readonly DiagnosticsJournalEntry[]>(resolve => {
          resolveRead = resolve;
        })),
        write,
        clear: vi.fn(async () => {}),
      },
    });

    const staleHydrate = journal.hydrate();
    await journal.clear();
    journal.record('handled-failure', 'after-clear', new Error('must persist'));
    await journal.flush();

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith([
      expect.objectContaining({ context: 'after-clear', message: 'must persist' }),
    ]);

    resolveRead([]);
    await staleHydrate;
    expect(journal.getEntries()).toHaveLength(1);
  });

  it('IntentJournal resets its rolling window when captureRoundBase receives an earlier turn', () => {
    const journal = createIntentJournal<{ turn: number; currentPlayer: string }>({ maxRounds: 5 });
    journal.captureRoundBase({ turn: 8, currentPlayer: 'player' });
    journal.recordIntent({ turn: 8, currentPlayer: 'player' }, { kind: 'end-turn' });
    journal.captureRoundBase({ turn: 9, currentPlayer: 'player' });

    // Loading an earlier save (turn 3 < turn 9) must start a fresh replay window instead of splicing timelines.
    journal.captureRoundBase({ turn: 3, currentPlayer: 'player' });
    const window = journal.exportReplayWindow()!;
    expect(journal.getRoundCount()).toBe(1);
    expect(window.baseTurn).toBe(3);
    expect(window.intents).toEqual([]);
  });
});

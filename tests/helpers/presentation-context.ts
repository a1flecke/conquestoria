import { vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { SelectionStore, SoundCue } from '@/application/ports';
import type { PresentationContext } from '@/application/presentation/register-all';
import { NO_LAND_UNIT_WATER_RECOVERY } from '@/domain/units/water-recovery.queries';
import type { NotificationSink } from '@/application/notification-routes/notification-sink';
import { showBeastSightingBanner } from '@/adapters/ui/beast-sighting-banner';
import { showBeastSlayCeremony } from '@/adapters/ui/beast-slay-ceremony';
import { spriteArt } from './sprite-art';

function makeSelectionStoreDouble(): SelectionStore {
  return {
    snapshot: () => ({
      selectedUnitId: null,
      waterRecovery: NO_LAND_UNIT_WATER_RECOVERY,
      movementRange: [],
      attackRange: [],
      pendingIntent: { kind: 'none' },
    }),
    getSelectedUnitId: () => null,
    setSelectedUnitId: vi.fn(),
    getWaterRecovery: () => NO_LAND_UNIT_WATER_RECOVERY,
    setWaterRecovery: vi.fn(),
    getMovementRange: () => [],
    getAttackRange: () => [],
    setRanges: vi.fn(),
    getPirateSelection: () => ({ factionId: null, historyId: null }),
    setPirateSelection: vi.fn(),
    getPendingIntent: () => ({ kind: 'none' }),
    setPendingIntent: vi.fn(),
    shouldWarnOnMistap: () => false,
    clear: vi.fn(),
  };
}

/**
 * A fake `PresentationContext` for the twelve-plus registrar test suites
 * (#787 phase 7). `deliver` is exposed both standalone and inside `notifier`
 * so a test can assert on it without reaching through `ctx.notifier.deliver`.
 */
export function makePresentationContext(overrides: {
  state?: Partial<GameState>;
  deliver?: ReturnType<typeof vi.fn<NotificationSink>>;
  log?: ReturnType<typeof vi.fn<NotificationSink>>;
  uiLayer?: HTMLElement;
} = {}): PresentationContext & {
  deliver: ReturnType<typeof vi.fn<NotificationSink>>;
  log: ReturnType<typeof vi.fn<NotificationSink>>;
} {
  const deliver = overrides.deliver ?? vi.fn<NotificationSink>();
  const log = overrides.log ?? vi.fn<NotificationSink>();
  const state = {
    turn: 1,
    currentPlayer: 'player',
    civilizations: {},
    cities: {},
    units: {},
    ...overrides.state,
  } as GameState;

  return {
    deliver,
    log,
    session: {
      getState: () => state,
      getStateIfPresent: () => state,
      subscribe: () => () => {},
    },
    notifier: {
      toast: vi.fn(),
      deliver,
      log,
      choice: vi.fn(),
      withHappenedTurn: (_turn, fn) => fn(),
    },
    router: {
      toggle: vi.fn(),
      open: vi.fn(),
      close: vi.fn(),
      closeGroup: vi.fn(),
      isOpen: () => false,
    },
    ceremonies: {
      enqueueWonderDiscovery: vi.fn(),
      enqueueLegendaryCompletion: vi.fn(),
      enqueueEventChainConclusion: vi.fn(),
      enqueueWorldRaceConclusion: vi.fn(),
      enqueueGeneralRetirement: vi.fn(),
      enqueueGrandContestMedal: vi.fn(),
      enqueueVictory: vi.fn(),
      beginDeferredAction: vi.fn(),
      endAction: vi.fn(),
      clearForHandoff: vi.fn(),
      clearForNewGame: vi.fn(),
    },
    selection: makeSelectionStoreDouble(),
    requestDeliveryVisual: vi.fn(),
    applyCombatVisual: vi.fn(),
    playGeneralAbility: vi.fn(),
    showEspionageCaptureChoice: vi.fn(),
    // Not `document.createElement` -- most test files that use this helper
    // don't declare `@vitest-environment jsdom`, and this must stay safe to
    // call from a plain node environment. Pass a real element explicitly
    // (from a jsdom-enabled test) if a registrar actually touches it.
    uiLayer: overrides.uiLayer ?? ({} as HTMLElement),
    panelViews: { ceremonies: { beastSlay: showBeastSlayCeremony, beastSighting: showBeastSightingBanner } },
    art: spriteArt,
    playCue: vi.fn(),
    maybeShowPendingHoardChoice: vi.fn(),
    isPresentationSuppressed: () => false,
    resetAdvisorMessage: vi.fn(),
    checkAdvisors: vi.fn(),
    showNotification: vi.fn(),
  };
}

/** #2056 B4: how many times a registrar played `cue` through the context's injected `playCue`. */
export function timesCuePlayed(ctx: { readonly playCue: (cue: SoundCue) => void }, cue: SoundCue): number {
  return vi.mocked(ctx.playCue).mock.calls.filter(([played]) => played === cue).length;
}

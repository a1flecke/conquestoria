import { EventBus } from '@/kernel/event-bus';
import { RenderLoop } from '@/adapters/renderer/render-loop';
import { createSaveStore } from '@/adapters/storage/save-file-transfer';
import { createSaveRepository } from '@/application/save-repository';
import { spriteArt } from '@/adapters/renderer/sprites/sprite-art';
import { mapInputDevices } from '@/adapters/input/map-input-devices';
import { panelViews } from '@/adapters/ui/panel-views';
import { createPlaytestExportButton } from '@/adapters/ui/playtest-export-button';
import { registerMinorCivNotificationListeners } from '@/adapters/ui/minor-civ-notification-listeners';
import { warmCampaignAssets } from '@/adapters/renderer/campaign-asset-warmup';
import { getSaveFileAdapter } from '@/adapters/platform/save-file-adapter';
import { registerConquestoriaServiceWorker } from '@/adapters/platform/service-worker';
import { initializeDesktopMenu } from '@/adapters/platform/desktop-menu';
import { AudioSystem } from '@/adapters/audio/audio-system';
import { createSelectionStore } from '@/application/selection-store';
import { createUserSettingsStore } from '@/application/user-settings-store';
import type { Notifier } from '@/application/ports';
import { bootstrap, createAppComposition, type AppComposition } from '@/application/bootstrap';
import { RoundPresentationGate } from '@/application/presentation/round-presentation-gate';
import type { GameSession } from '@/application/ports';
import { createGameSession } from '@/application/game-session';
// DOM sprite overlay animation stylesheets. The v2 SVG sprites are animated purely by these
// rules, so dropping an import silently freezes every sprite (regressed once in #787 phase 10);
// pinned by tests/application/sprite-stylesheets-loaded.test.ts.
import '@/assets/sprite-animations-v2.css';
import '@/assets/boar-animations.css';
import '@/assets/wolf-animations.css';
import '@/assets/basilisk-animations.css';
import '@/assets/hydra-animations.css';
import '@/assets/sea-serpent-animations.css';
import '@/assets/wurm-animations.css';
import '@/assets/roc-animations.css';
import '@/assets/dragon-animations.css';

// --- App State ---
// Campaign entry installs the first state before publishing it to the renderer and HUD.
const sessionHandle = createGameSession();
const session: GameSession = sessionHandle;
/**
 * Owns the selected unit, its highlight ranges, the pirate-panel focus, and the
 * pending-map-intent union that replaced four independent nullable flags.
 */
const selection = createSelectionStore();
/** Owns persisted A/V settings + master volume, moved out of module scope (#787 phase 4). */
const saves = createSaveRepository(createSaveStore(getSaveFileAdapter));
const userSettingsStore = createUserSettingsStore({ load: saves.loadSettings });
/**
 * The single source of player-facing notifications (#787 phase 4).
 *
 * Constructed in `GameSessionController.init()`, once `createUI()` has
 * created the `#notifications` element `NotificationCenterDeps.layer`
 * needs, then published back here via `setNotifier` (#787 phase 10),
 * threaded through `createAppComposition`'s `setNotifier` dep (#787 phase
 * 10b-g, since `GameSessionController` now lives in `bootstrap.ts`).
 *
 * A `{ current }` box, not a bare `let` (#787 phase 11): the
 * `architecture-boundaries.test.ts` boundary test bans module-scope `let`
 * outright, but the deferred-assignment semantics below are unchanged --
 * `getNotifier`/`setNotifier` still cross the `main.ts`/`bootstrap.ts`
 * boundary exactly as before, just reading/writing a field instead of a
 * bare binding. The non-null assertion in `getNotifier` reproduces the same
 * "trust it's assigned by call time" contract the old `let notifier: Notifier`
 * (implicitly `undefined` pre-assignment) already had -- nothing in
 * `bootstrap.ts` calls `getNotifier()` until real gameplay, well after
 * `init()` completes.
 */
const notifierBox: { current: Notifier | undefined } = { current: undefined };

const bus = new EventBus();
const audioCtx = new AudioContext();
const audio = new AudioSystem(audioCtx);
const roundPresentationGate = new RoundPresentationGate();

// --- Canvas Setup ---
const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
const uiLayer = document.getElementById('ui-layer') as HTMLDivElement;
const renderLoop = new RenderLoop(canvas);

/**
 * Constructs every controller `main.ts` used to build at module scope --
 * `host`, `ceremonies`, `diplomacyActions`, `panelActions`,
 * `selectionController`, `turnFlow`, `playerActions`, `mapInteraction`,
 * `hud`, `campaignEntry`, `gameSession`, `presentationContext`,
 * `panelRegistry`, `router`, and (#787 phase 11) `showNotification`/
 * `maybeShowPendingHoardChoice` themselves -- both were the last two
 * `main.ts`-local functions, and neither needed to live outside
 * `bootstrap.ts`; they only did because they predated the composition split.
 */
const composition: AppComposition = createAppComposition({
  canvas,
  uiLayer,
  renderLoop,
  audio,
  bus,
  roundPresentationGate,
  session,
  unpublished: sessionHandle.unpublished,
  selection,
  userSettingsStore,
  saves,
  art: spriteArt,
  warmMapAssets: warmCampaignAssets,
  inputDevices: mapInputDevices,
  initializePlatform: async () => {
    await registerConquestoriaServiceWorker();
    await initializeDesktopMenu();
  },
  panelViews,
  getNotifier: () => notifierBox.current!,
  setNotifier: n => { notifierBox.current = n; },
  // #1244: `?playtest=1` builds the local-only playtest recorder; any other query leaves it off.
  playtestSearch: window.location.search,
  playtestExportButton: createPlaytestExportButton,
  // #846 / #2056 B4: the developer scenario loader and the e2e autosave entry. Both build flags are Vite
  // compile-time constants, so a production build folds this to `undefined` and bundles none of the harness.
  devHarness: import.meta.env.DEV || import.meta.env.MODE === 'e2e'
    ? async () => {
      const { createDevHarness } = await import('@/adapters/devtools/e2e-dev-harness');
      const { devPanelKit } = await import('@/adapters/ui/dev-panel-kit');
      return createDevHarness({ saves, kit: devPanelKit });
    }
    : undefined,
});

// --- Bootstrap ---
// registerAllPresentation and the UI's own listeners used to run
// as bare module-scope statements here, immediately followed by a bare
// init() call. bootstrap() (#787 phase 10) sequences the same three steps
// explicitly instead of as an import side effect -- see src/application/bootstrap.ts,
// which now also constructs session/selection/host/ceremonies/router/
// panelRegistry via createAppComposition above (#787 phase 10b-g finished
// the composition-root move Phase 10's own docblock had deferred).
void bootstrap({
  bus,
  presentationContext: composition.presentationContext,
  registerUiListeners: () => registerMinorCivNotificationListeners(bus, () => session.getState(), {
    // Thunked, not `notifierBox.current!.deliver` directly -- the box isn't
    // populated until init() runs, after this module-scope call (#787 phase
    // 10b-f; box-wrapped in #787 phase 11).
    appendToCivLog: (...args) => notifierBox.current!.deliver(...args),
  }),
  gameSession: composition.gameSession,
});

/**
 * Shared vocabulary for the use-case split of the former monolithic
 * `panel-actions-controller.ts` (#1242).
 *
 * The one `PanelActionsController` used to own every panel opener plus the
 * callbacks behind it. It is now four use-case controllers
 * (`city-panel-actions`, `knowledge-panel-actions`,
 * `diplomacy-trade-panel-actions`, `world-threat-panel-actions`) that share
 * these ports. `panel-actions-controller.ts` is the thin composite that builds
 * them and re-exposes the unchanged public interface.
 *
 * `PanelActionsCommonDeps` is the slice every group needs; each group's own
 * factory takes that plus a small `PanelActionsCrossCalls` handle for the few
 * openers that legitimately cross use cases (a City overview opens the City
 * panel; a Council card opens Wonder/Diplomacy; a notification opens a City or
 * the Pirate waters). Cross-calls go through this indirection rather than one
 * group importing another, so construction order stays linear and no group
 * depends on a peer's concrete module.
 */
import type { EventBus } from '@/kernel/event-bus';
import { entryOf } from '@/kernel/record-entry';
import type { GameAudio, GameSession, MapRenderer, SaveRepository, SelectionStore, SpriteArt } from '@/application/ports';
import type { PanelViews } from '@/application/panel-views-port';
import type { HudController } from '@/application/controllers/hud-controller';
import type { SelectionController } from '@/application/controllers/selection-controller';
import type { DiplomacyActionsController } from '@/application/controllers/diplomacy-actions-controller';
import type { PanelRouter } from '@/application/panel-router';
import type { City, CivDefinition, Civilization, UnitType } from '@/core/types';
import type { NotificationEntry } from '@/core/notification-log';
import type { PirateFocusTarget } from '@/systems/pirate-presentation';
import type { PirateActionResult } from '@/systems/pirate-actions';
import { ROUTE_CONTROL_DENIAL_MESSAGES, ROUTE_CONTROL_NOTIFICATIONS, type RouteControlAction } from '@/systems/trade-route-lifecycle';
import { dispatchPlayerEmpireActionCommand } from './command-empire-action-dispatch';
import { saveTradeRouteChange } from './trade-route-save';

export function controlTradeRoute(
  deps: Pick<PanelActionsCommonDeps, 'session' | 'saves' | 'bus' | 'showNotification'>,
  routeId: string,
  action: RouteControlAction,
): void {
  const result = dispatchPlayerEmpireActionCommand(deps, {
    action: { kind: 'control-trade-route', routeId, control: action },
  });
  if (!result.ok) {
    const msg = entryOf(ROUTE_CONTROL_DENIAL_MESSAGES, result.reason)
      ?? result.message
      ?? 'Trade route cannot be updated.';
    deps.showNotification(msg, 'warning');
    return;
  }
  saveTradeRouteChange(deps, result.state, ROUTE_CONTROL_NOTIFICATIONS[action], 'info');
}

/**
 * Tracks whether a rendered panel is still mounted where it was placed:
 * - live document (`isConnected` at mount time) -> checks `panel.isConnected`
 * - detached `uiLayer` (jsdom / offscreen test container) -> checks `uiLayer.contains(panel)`
 * - untracked (mocked view returning null/undefined or an unattached element) -> always true
 */
export function createPanelMountProbe(
  uiLayer: HTMLElement,
  panelOrGetter: HTMLElement | null | undefined | (() => HTMLElement | null | undefined),
): () => boolean {
  const resolve = typeof panelOrGetter === 'function' ? panelOrGetter : () => panelOrGetter;
  const initial = resolve();
  if (!initial) return () => true;
  if (initial.isConnected) return () => Boolean(resolve()?.isConnected);
  if (uiLayer.contains(initial)) {
    return () => {
      const current = resolve();
      return Boolean(current && uiLayer.contains(current));
    };
  }
  return () => true;
}

/** The narrow slice of `MapRenderer` these controllers need. */
export type PanelActionsRenderer = Pick<
  MapRenderer,
  'setSelectedPirateFactionId' | 'applyPirateHeadquartersAssaultVisual' | 'setGameState' | 'setHighlights' | 'setStrategicLaunchPreview'
> & { readonly camera: Pick<MapRenderer['camera'], 'centerOn'> };

/** The narrow slice of `GameAudio` these controllers need. */
export type PanelActionsAudio = Pick<
  GameAudio,
  'playCue' | 'stopNaturalWonderAmbient' | 'startNaturalWonderCodexAmbient' | 'playNaturalWonderReplay'
  | 'stopPirateAmbience' | 'startPirateHeadquartersAmbience'
>;

/**
 * Ports shared by every use-case controller. This is exactly the original
 * `PanelActionsControllerDeps` minus nothing — the composite still receives the
 * full dep set and distributes it, so `bootstrap.ts` is unchanged.
 */
export interface PanelActionsCommonDeps {
  readonly session: GameSession;
  readonly saves: Pick<SaveRepository, 'autoSave' | 'saveSettings'>;
  readonly bus: EventBus;
  readonly uiLayer: HTMLDivElement;
  /** #2056 B4: the DOM panels this family opens, the UI adapter's, from `main.ts`. */
  readonly panelViews: PanelViews;
  /** #2056 B4: the sprite art the bestiary and city panel draw, from `main.ts`. */
  readonly art: SpriteArt;
  readonly getElementById: (id: string) => HTMLElement | null;
  readonly selection: Pick<SelectionStore, 'setPirateSelection' | 'getPirateSelection' | 'getSelectedUnitId'>;
  readonly selectionController: Pick<SelectionController, 'selectUnit' | 'deselectUnit' | 'startAutoExplore'>;
  readonly hud: Pick<HudController, 'closeDrawer' | 'update'>;
  readonly audio: PanelActionsAudio;
  readonly renderLoop: PanelActionsRenderer;
  readonly showNotification: (message: string, type?: 'info' | 'success' | 'warning') => void;
  /** Reuses the established capture verdict dialog for a captured agent selected in the Espionage panel. */
  readonly showEspionageCaptureChoice: (spyId: string, spyOwner: string) => void;
  readonly focusNotificationTarget: (target: NotificationEntry['target']) => void;
  readonly focusPirateTarget: (target: PirateFocusTarget) => void;
  readonly applyPirateActionResult: (result: PirateActionResult, successMessage: string) => void;
  readonly currentCiv: () => Civilization;
  readonly currentCivDef: () => CivDefinition | undefined;
  readonly diplomacyActions: Pick<
    DiplomacyActionsController,
    | 'handleDiplomaticAction' | 'handleAcceptPeaceRequest' | 'handleRejectPeaceRequest'
    | 'handleAcceptTreatyProposal' | 'handleDeclineTreatyProposal' | 'handleBreakTreaty'
    | 'handleGiftGold' | 'handleSponsorFestival' | 'handleMinorCivReparations' | 'handleSendAid'
    | 'handleMinorCivWarPeace' | 'handleAppeaseFaction' | 'handleConcedeToMovement' | 'handleEstablishRoute'
    | 'handleDeclareWarGoal' | 'handleProposeSettlement' | 'handleAcceptSettlementOffer' | 'handleRejectSettlementOffer'
  >;
  /** `main.ts`-local function (phase 13's `PlayerActionController` domain) -- injected to avoid a forward reference. */
  readonly executeUpgrade: (unitId: string, targetType: UnitType) => boolean;
  /**
   * Lazy wrapper, not a direct reference -- `router` is a `let` not assigned
   * until `createPanelRouter(...)` much later in `main.ts` module evaluation.
   * Same deferred-but-eager pattern `turnFlow`'s own `router` dep already uses.
   */
  readonly router: Pick<PanelRouter, 'open'>;
}

/**
 * The few openers one use-case group legitimately calls on another. The
 * composite supplies these after building every group, so the groups never
 * import each other.
 */
export interface PanelActionsCrossCalls {
  openCityPanelForCity(city: City): void;
  openWonderPanelForCityId(cityId: string): void;
  /** `undefined` keeps the group's default focus; a faction/history id focuses it. */
  openPirateWaters(focus?: { factionId?: string; historyId?: string }): void;
  openDiplomacyPanel(focusMinorCivId?: string): void;
  openNetworkPanel(): void;
  /** Opens the lone-assault panel for `factionId`/`unitId`; used by Pirate waters. */
  openPirateHeadquartersAssault(factionId: string, unitId: string): void;
}

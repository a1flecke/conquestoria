/**
 * #2056 B4: the panel port. The panels the application opens, one group per controller family. The UI adapter
 * implements them (`src/ui/panel-views.ts`) and `src/main.ts` hands them in, so controllers construct no DOM panel
 * themselves and never import `src/ui`. The callback and option types live here, on the application side of the
 * port, and the panels implement them. Split from `ports.ts` to keep both files focused; this module imports from
 * `ports.ts`, never the reverse.
 */
import type {
  AirBaseRef, BuildableImprovementType, City, CityFocus, CustomCivDefinition, DisguiseType, GameOverReason, GameState, HexCoord,
  HotSeatConfig, MapScript, ReligionBoon, ResourceType, SoloSetupConfig, TradeRouteModeId, WorkerActionType,
} from '@/core/types';
import type { TurnSummary } from '@/core/hotseat-events';
import type { LandUnitWaterRecovery } from '@/systems/unit-water-recovery';
import type { PropagandistAction } from '@/systems/propagandist-system';
import type { UiInteractionState } from '@/app/ui-interaction-state';
import type { NotificationCityAction, NotificationEntry, NotificationMapTarget, PirateNotificationReview } from '@/core/notification-log';
import type { CouncilCardAction, CouncilTalkLevel } from '@/core/types/council';
import type { DiplomaticAction, SettlementTerm, TreatyType, WarGoalKind } from '@/core/types/diplomacy';
import type { CommerceResourcePolicy, ResourceProcurementTerms } from '@/core/types/commerce';
import type { HomelandChoice } from '@/core/types/homeland';
import type { OpponentChallenge } from '@/core/types/ai';
import type { RouteControlAction } from '@/systems/trade-route-lifecycle';
import type { EspionagePanelCallbacks } from '@/app/view-models/espionage-panel-model';
import type { NetworkPanelCallbacks, NetworkPanelModel } from '@/app/view-models/network-panel-model';
import type { NetworkPlanDefinitionId } from '@/core/autonomy-state';
import type { DonateCheck } from '@/systems/grand-contest-actions';
import type { GrandContestPanelView, GrandContestMedalMomentItem, GrandContestMedalCaseEntry } from '@/systems/grand-contest-presentation';
import type { PirateFocusTarget, PirateWatersPresentation } from '@/systems/pirate-presentation';
import type { PirateActionResult } from '@/systems/pirate-actions';
import type { PendingPirateHeadquartersAssault } from '@/app/map-intents/pirate-headquarters-assault';
import type { GovernancePresentation } from '@/systems/governance-presentation';
import type { GovernancePolicyId } from '@/systems/governance-types';
import type { StrategicArsenalSummaryPresentation } from '@/systems/strategic-arsenal-summary-presentation';
import type { StrategicLaunchPreviewPresentation } from '@/systems/strategic-launch-preview-presentation';
import type { DominationPanelModel } from '@/systems/domination-types';
import type { LegacyVictoryHubModel } from '@/systems/legacy-victory-presentation';
import type { LegacyActionRoute } from '@/systems/legacy-victory-definitions';
import type { GeneralPresentation } from '@/systems/great-general-presentation';
import type { EventChainConclusionMomentItem } from '@/systems/event-chain-presentation';
import type { WorldRaceConclusionMomentItem } from '@/systems/world-race-presentation';
import type { WonderDiscoveryRevealItem } from '@/systems/wonder-discovery-reveal';
import type { LegendaryWonderCompletionCeremonyItem } from '@/systems/legendary-wonder-completion-presentation';
import type { BestiaryEntry } from '@/systems/beast-presentation';
import type { HallOfFameEntry } from '@/systems/great-general-hall-of-fame';
import type { LoadedSaveEntry, SaveEntrySource, SaveRepository, SpriteArt } from '@/app/ports';
import type { BattleForecastView } from '@/app/view-models/battle-forecast-projection';
import type { CityInteraction } from '@/systems/city-interaction';
import type { BreachPreview, LastStandPreview, RallyPreview, SeizeEligibleUnit } from '@/systems/great-general-abilities';
import type { GeneralIdentity } from '@/systems/great-general-presentation';

export interface BestiaryPanelCallbacks {
  onClose: () => void;
  slayerNameFor: (civId: string) => string;
  /** Each beast's sprite (#2056 B4): the renderer's catalog, handed in, never imported. */
  art: SpriteArt;
}

export interface HallOfFamePanelCallbacks {
  onClose: () => void;
}

export interface WonderAtlasCallbacks {
  onViewOnMap: (coord: HexCoord, wonderId: string) => void;
  onClose: () => void;
  onOpenCity?: (cityId: string) => void;
  initialWonderId?: string;
  reducedMotion?: boolean;
  onNaturalWonderPageShown?: (wonderId: string) => void;
  onNaturalWonderPageHidden?: (wonderId: string) => void;
  onNaturalWonderReplay?: (wonderId: string) => void;
}

export interface NotificationLogPanelOptions {
  currentTurn?: number;
  onClose: () => void;
  onFocusTarget: (target: NotificationMapTarget) => void;
  onOpenCity?: (cityId: string) => void;
  onOpenWonderCity?: (action: NotificationCityAction) => void;
  onReviewPirate?: (review: PirateNotificationReview) => void;
  onMarkRead?: (notificationId: string) => void;
}

export interface CouncilPanelCallbacks {
  onClose: () => void;
  onTalkLevelChange: (level: CouncilTalkLevel) => void;
  /** Fired when the player clicks a card's action button, with that card's
   * `id` and (for a non-event-chain card) its typed `action` context. An
   * event-chain decision card (`EVENT_CHAIN_CARD_ID_PREFIX`) has no `action`
   * field — its id alone is parsed by the caller (`parseEventChainCardId`,
   * unchanged from #990). Every other card with `actionLabel` carries a
   * matching `action` (#1237: informational cards -- World Race, gold,
   * supply, research -- have neither); `createBucket` below only renders a
   * button when one of the two is present, so a card never shows a dead
   * button. */
  onCardAction?: (cardId: string, action?: CouncilCardAction) => void;
}

export interface TechPanelCallbacks {
  /**
   * Queue/reorder/remove handlers may return the post-commit {@link GameState}.
   * The controller routes these through `session.commit()`, which installs a
   * brand-new state object, so the panel must reopen from the returned value
   * rather than the reference captured at creation time (#915). Returning
   * nothing (e.g. a rejected queue-limit path) keeps the panel as-is.
   */
  onQueueResearch: (techId: string) => GameState | void;
  onMoveQueuedResearch: (fromIndex: number, toIndex: number) => GameState | void;
  onRemoveQueuedResearch: (index: number) => GameState | void;
  onClose: () => void;
}

/** Each opener replaces any open copy of its panel and returns the panel's root element. */
export interface KnowledgePanelViews {
  pacingDebug(container: HTMLElement, state: GameState): HTMLElement;
  bestiary(container: HTMLElement, entries: BestiaryEntry[], callbacks: BestiaryPanelCallbacks): HTMLElement;
  hallOfFame(
    container: HTMLElement,
    entries: HallOfFameEntry[],
    callbacks: HallOfFamePanelCallbacks,
    medals?: readonly GrandContestMedalCaseEntry[],
  ): HTMLElement;
  wonderAtlas(container: HTMLElement, state: GameState, callbacks: WonderAtlasCallbacks): HTMLElement;
  /** Builds the log detached: the caller places it. */
  notificationLog(entries: readonly NotificationEntry[], options: NotificationLogPanelOptions): HTMLElement;
  council(container: HTMLElement, state: GameState, callbacks: CouncilPanelCallbacks): HTMLDivElement;
  tech(container: HTMLElement, state: GameState, callbacks: TechPanelCallbacks): HTMLElement;
}

export interface DiplomacyPanelCallbacks {
  onAction: (targetCivId: string, action: DiplomaticAction) => void;
  onAcceptPeaceRequest?: (requestId: string) => void;
  onRejectPeaceRequest?: (requestId: string) => void;
  onAcceptTreatyProposal?: (requestId: string) => void;
  onDeclineTreatyProposal?: (requestId: string) => void;
  onBreakTreaty?: (civId: string, treatyType: TreatyType) => void;
  onGiftGold?: (mcId: string) => void;
  onSponsorFestival?: (mcId: string) => void;
  onMinorCivReparations?: (mcId: string) => void;
  onMinorCivWarPeace?: (mcId: string, currentlyAtWar: boolean) => void;
  onSendAid?: (crisisId: string) => void;
  onDeclareWarGoal?: (targetCivId: string, kind: WarGoalKind, targetCityId?: string) => void;
  onProposeSettlement?: (targetCivId: string, terms: SettlementTerm[]) => void;
  onAcceptSettlementOffer?: (requestId: string) => void;
  onRejectSettlementOffer?: (requestId: string) => void;
  /** #1766: the player demands that an AI pull its armed units back from the player's cities. */
  onDemandWithdrawal?: (targetCivId: string) => void;
  /** #1766: the player answers an incoming withdrawal demand. */
  onAcceptWithdrawalDemand?: (requestId: string) => void;
  onRefuseWithdrawalDemand?: (requestId: string) => void;
  onClose: () => void;
  /** A minor civ id to scroll to and highlight on open (e.g. the Council's
   * "Review quest" card action) -- matches `WonderAtlasCallbacks.initialWonderId`'s
   * precedent of carrying a render-time focus target alongside the callbacks. */
  focusMinorCivId?: string;
}

export interface MarketplaceCallbacks {
  onClose: () => void;
  onSelectUnit?: (unitId: string) => void;
  /** #1502 MR05: the owner's pause / resume / cancel-and-return controls on a route row. */
  onRouteControl?: (routeId: string, action: RouteControlAction) => void;
  /** #1509 MR12: the seller's protected reserve and partner grants. */
  onSetResourcePolicy?: (policy: CommerceResourcePolicy) => void;
  /** #1512 MR15: national fuel-conservation posture. */
  onSetFuelConservation?: (policy: 'balanced' | 'conserve') => void;
}

/** The Diplomacy and Marketplace panels (`diplomacy-trade-panel-actions-controller`). */
/** The procurement terms a trade route is created with (#1504). */
export interface RouteProcurementDraft {
  procurement: ResourceProcurementTerms;
  /** Omitted when unchanged; null explicitly removes the limit. */
  roundBudget?: number | null;
  treasuryFloor?: number;
  detourRounds: number;
}

export type EstablishRouteHandler = (
  toCityId: string,
  originCityId: string,
  mode: TradeRouteModeId,
  procurement?: RouteProcurementDraft,
) => void;

export interface DiplomacyTradePanelViews {
  diplomacy(container: HTMLElement, state: GameState, callbacks: DiplomacyPanelCallbacks): HTMLElement;
  /** Null when the viewer has nothing to trade, so no panel opened. */
  marketplace(container: HTMLElement, state: GameState, callbacks: MarketplaceCallbacks): HTMLElement | null;
  /** The trade-route chooser for `caravanUnitId`; shows only destinations the viewer has discovered. */
  establishRoute(container: HTMLElement, state: GameState, caravanUnitId: string, onEstablish: EstablishRouteHandler): void;
}

/**
 * The target choice for a remote-capable espionage mission (#1780). It replaced a
 * `window.prompt` that listed raw ids of every foreign city in the world.
 *
 * It renders only what it is given: the controller passes the viewer-scoped list from
 * `getRemoteMissionTargetsForViewer`, so this module never reads game state.
 */
export interface EspionageTargetOption {
  civId: string;
  civName: string;
  cityId: string;
  cityName: string;
}

export interface EspionageTargetPickerConfig {
  missionLabel: string;
  /** `empire`: one row per empire. `city`: one row per city. */
  mode: 'empire' | 'city';
  targets: readonly EspionageTargetOption[];
  onChoose: (target: EspionageTargetOption) => void;
  onCancel: () => void;
}

/** The Espionage panel and its mission-target picker (`espionage-panel-actions-controller`). */
export interface EspionagePanelViews {
  /** Builds the panel detached: the caller places it. */
  panel(state: GameState, callbacks: EspionagePanelCallbacks): HTMLDivElement;
  targetPicker(container: HTMLElement, config: EspionageTargetPickerConfig): HTMLElement;
}

export interface GrandContestPanelCallbacks {
  /** The donation contract for the viewer (`canDonateToContest`); the panel offers nothing it refuses. */
  checkDonation(amount: number): DonateCheck;
  onDonate(amount: number): void;
  onClose(): void;
}

export interface NetworkIntentPanelCallbacks {
  onAssign: (definitionId: NetworkPlanDefinitionId, cityId: string) => void;
  onHold: () => void;
  onClose: () => void;
}

export interface PirateHeadquartersAssaultPanelCallbacks {
  onConfirm(): void;
  onCancel(): void;
}

export interface PirateWatersCallbacks {
  onClose(): void;
  onSelectFaction(factionId: string): void;
  onSelectHistory?(historyId: string): void;
  onFocus(target: PirateFocusTarget): void;
  onPayTribute(factionId: string): PirateActionResult | unknown;
  onHireFlotilla(factionId: string, targetId: string): PirateActionResult | unknown;
  onOpenAssault(factionId: string): void;
}

/** The Pirate Waters, pirate-headquarters assault, Network, Network intent and Grand Contest panels
 * (`world-threat-panel-actions-controller`). */
export interface WorldThreatPanelViews {
  pirateWaters(container: HTMLElement, presentation: PirateWatersPresentation, callbacks: PirateWatersCallbacks): HTMLElement;
  pirateHeadquartersAssault(
    container: HTMLElement,
    pending: PendingPirateHeadquartersAssault,
    callbacks: PirateHeadquartersAssaultPanelCallbacks,
  ): HTMLElement;
  /** Builds the panel detached: the caller places it. */
  network(model: NetworkPanelModel, callbacks: NetworkPanelCallbacks): HTMLElement;
  /** Builds the panel detached: the caller places it. */
  networkIntent(state: GameState, ownerCivId: string, sourceUnitId: string, callbacks: NetworkIntentPanelCallbacks): HTMLElement;
  /** Replaces any open copy, which carries `GRAND_CONTEST_PANEL_ID` (`src/app/panel-dom-ids.ts`). */
  grandContest(container: HTMLElement, view: GrandContestPanelView, callbacks: GrandContestPanelCallbacks): HTMLElement;
  /** Removes the Pirate Waters panel and the headquarters-assault panel opened from it, if either is open. */
  closePirateWaters(root: ParentNode): void;
}

export interface CityPanelCallbacks {
  /** Not a callback: the production-icon sprites (#2056 B4), the renderer's catalog handed in, never imported. */
  art: SpriteArt;
  onBuild: (cityId: string, itemId: string) => GameState | void;
  onMoveQueueItem?: (cityId: string, fromIndex: number, toIndex: number) => GameState | void;
  onRemoveQueueItem?: (cityId: string, index: number) => GameState | void;
  onOpenWonderPanel: (cityId: string) => void;
  onSetCityFocus?: (cityId: string, focus: Exclude<CityFocus, 'custom'>) => GameState | void;
  onToggleWorkedTile?: (cityId: string, coord: HexCoord, worked: boolean) => GameState | void;
  onPlaceBuilding?: (cityId: string, buildingId: string, row: number, col: number) => void;
  onClose: () => void;
  /** Called when a locked-item frustration tip fires (5 s of looking at locked items). */
  onTip?: (message: string) => void;
  onPrevCity?: () => void;
  onNextCity?: () => void;
  onUpgradeUnit?: (unitId: string) => void;
  /** Selects a unit (e.g. clicking a committed trade route row). */
  onSelectUnit?: (unitId: string) => void;
  /** #1502 MR05: the owner's pause / resume / cancel-and-return controls on a route row. */
  onRouteControl?: (routeId: string, action: RouteControlAction) => void;
  /** Opens the destination-city picker for an idle trade unit — same path as
   *  selected-unit-info.ts's Establish Route button. */
  onEstablishRoute?: (caravanId: string) => void;
  onSetIdleProduction?: (cityId: string, mode: 'gold' | 'science' | null) => GameState | void;
  onRushBuyActiveProduction?: (cityId: string) => GameState | void;
  /** #1338: place or end the light Imperial Levy on a city held by recent conquest. */
  onSetCityLevy?: (cityId: string, enabled: boolean) => GameState | void;
  onAppeaseFaction?: (cityId: string) => GameState | void;
  onConcedeToMovement?: (cityId: string) => GameState | void;
  onQuarantineCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onRemedyCrisis?: (crisisId: string, cityId: string) => GameState | void;
  onEmpireContainment?: (crisisId: string) => GameState | void; // #919 MR1: Medicine-gated nationwide remedy
  onFindResources?: (
    highlights: HexCoord[],
    toasts: Array<{ message: string; type: 'info' | 'warning' }>,
  ) => void;
  /** Resolves the current human empire's pending Circular Manufacturing choice. */
  onChooseCircularManufacturingMaterial?: (material: ResourceType) => void;
  /** #545 MR4 §14 stage 1: opens the strategic-launch flow for this city's Missile Silo. */
  onPrepareStrategicLaunch?: (cityId: string) => void;
}

export type CityPanelTab = 'list' | 'districts' | 'citizens' | 'wonders';

export interface CityPanelView {
  /** The currently mounted city-panel element (replaced on each internal rerender). */
  element: HTMLElement;
  /** Re-render from a committed state, preserving the open tab. No-op once the panel is closed. */
  update(state: GameState): void;
  /** Remove the panel. The caller owns any subscription lifecycle. */
  close(): void;
}

export interface CityOverviewPanelCallbacks {
  onOpenCity: (cityId: string) => void;
  onFocusCity?: (cityId: string) => void;
  onAppeaseFaction: (cityId: string) => void;
  onConcedeToMovement: (cityId: string) => void;
  onClose: () => void;
}

export interface StrategicLaunchFlowCallbacks {
  /** Drives the map overlay -- called with a non-null presentation the moment
   * a target is selected (stage 2), and with null on advancing to stage 3,
   * cancelling, or closing. */
  onSetPreview: (presentation: StrategicLaunchPreviewPresentation | null) => void;
  onConfirmLaunch: (targetCityId: string) => void;
  onClose: () => void;
}

export interface UnitStackPanelCallbacks {
  onSelectUnit: (unitId: string) => void;
  onOpenCity?: (cityId: string) => void;
  onClose?: () => void;
}

export interface UnitStackPanelOptions {
  selectedUnitId?: string | null;
}

export interface DominationPanelCallbacks {
  onClose(): void;
  onOpenDiplomacy(): void;
  onOpenCity(cityId: string): void;
  onOpenEspionage(): void;
  onOpenTech?: () => void;
  onOpenLegacyRoute?: (route: LegacyActionRoute) => void;
}

export interface VictoryProgressSection {
  readonly title: string;
  readonly subtitle: string;
  readonly rows: readonly { label: string; status: string }[];
}

export interface WonderPanelCallbacks {
  onStartBuild: (cityId: string, wonderId: string) => void;
  onClose: () => void;
}

/** The city panel and the panels reached from it or from the city/empire toolbar (`city-panel-actions-controller`):
 * City overview, Governance, Strategic arsenal, Strategic launch, Unit stack, Victory progress and Wonder. */
export interface CityPanelViews {
  overview(container: HTMLElement, state: GameState, callbacks: CityOverviewPanelCallbacks): HTMLDivElement;
  /** Opens the city panel, or re-targets `sharedView` (the one already open) at `city`. */
  cityPanel(
    container: HTMLElement,
    city: City,
    state: GameState,
    callbacks: CityPanelCallbacks,
    initialTab?: CityPanelTab,
    sharedView?: CityPanelView,
  ): CityPanelView;
  governance(
    container: HTMLElement,
    presentation: GovernancePresentation,
    onTogglePolicy: (policyId: GovernancePolicyId, enabled: boolean) => void,
    onToggleGovernor: (cityId: string, assign: boolean) => void,
    onMoveGovernor: (fromCityId: string, toCityId: string) => void,
    onClose: () => void,
  ): HTMLElement;
  strategicArsenal(container: HTMLElement, presentation: StrategicArsenalSummaryPresentation, onClose: () => void): HTMLElement;
  strategicLaunch(container: HTMLElement, state: GameState, actorCivId: string, callbacks: StrategicLaunchFlowCallbacks): HTMLElement;
  /** Removes the strategic launch flow, if it is open. */
  closeStrategicLaunch(root: ParentNode): void;
  unitStack(
    container: HTMLElement,
    state: GameState,
    coord: HexCoord,
    unitIds: string[],
    callbacks: UnitStackPanelCallbacks,
    options?: UnitStackPanelOptions,
  ): void;
  /** Builds the panel detached: the caller places it. */
  victoryProgress(
    model: DominationPanelModel,
    callbacks: DominationPanelCallbacks,
    additionalProgress?: VictoryProgressSection,
    legacyHub?: LegacyVictoryHubModel,
  ): HTMLElement;
  wonder(container: HTMLElement, state: GameState, cityId: string, callbacks: WonderPanelCallbacks): HTMLElement;
}

export interface EndTurnWarningUnit {
  unitId: string;
  label: string;
  positionLabel: string;
  health?: number;
}

export interface EndTurnWarningConfig {
  unmovedUnits: EndTurnWarningUnit[];
  onGoToUnit: (unitId: string) => void;
  onEndTurnAnyway: () => void;
  onCancel: () => void;
}

export interface UnitDeleteConfirmationConfig {
  unitName: string;
  /** Overrides the default `Delete ${unitName}?` title — use for non-destructive but
   * final actions (e.g. a missionary consumed by a successful preach) so the framing
   * doesn't read as a warning about an accidental/destructive action. */
  title?: string;
  bodyText?: string;
  /** Overrides the default "Delete Unit" confirm-button label — pair with `hideCancel`
   * for actions where the removal already happened and this panel is acknowledging it,
   * not gating it. */
  confirmLabel?: string;
  /** Hides the Cancel button — use when the unit removal already occurred (e.g. a
   * missionary consumed by its own last preach charge) so there is nothing left to
   * cancel; onConfirm becomes the single "OK" dismissal. */
  hideCancel?: boolean;
  /** 'danger' (default) is the destructive-action red styling. 'neutral' swaps the title
   * color and the confirm button to a calm, non-alarming palette — use for acknowledgment
   * dialogs (like a missionary consumed by a successful preach) where nothing bad
   * happened; a red "OK" button after good news reads as a warning to younger players. */
  tone?: 'danger' | 'neutral';
  onConfirm: () => void;
  onCancel: () => void;
}

/** The decision modals of the unit turn (`unit-turn-flow`, `player-unit-actions`): the unmoved-units warning at
 * End Turn and the delete / consumed-unit confirmation. */
export interface UnitTurnPanelViews {
  endTurnWarning(container: HTMLElement, config: EndTurnWarningConfig): HTMLElement;
  unitDeleteConfirmation(container: HTMLElement, config: UnitDeleteConfirmationConfig): HTMLElement;
}

export interface ForeignCityEntryPanelConfig {
  cityName: string;
  defenderName: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface CityCapturePanelOptions {
  cityName: string;
  occupiedPopulation: number;
  razeGold: number;
  onOccupy: () => void;
  onRaze: () => void;
}

export interface WorkerTaskWarningPanelConfig {
  improvementName: string;
  turnsLeft: number;
  onConfirm: () => void;
  onCancel: () => void;
}

export interface WorkerReplacementConfirmPanelConfig {
  existingName: string;
  newName: string;
  existingYield?: string;
  newYield?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** The decisions a map tap or long press opens (`map-engagements`, `map-long-press`, `player-combat-actions`,
 * `selection-commands-unit-actions`): entering a neutral city, a city capture, the busy-worker and
 * replacement confirmations, and the territory inspection card. */
export interface MapEngagementPanelViews {
  foreignCityEntry(container: HTMLElement, config: ForeignCityEntryPanelConfig): HTMLElement;
  cityCapture(container: HTMLElement, options: CityCapturePanelOptions): HTMLElement;
  workerTaskWarning(container: HTMLElement, config: WorkerTaskWarningPanelConfig): HTMLElement;
  workerReplacementConfirm(container: HTMLElement, config: WorkerReplacementConfirmPanelConfig): HTMLElement;
  territoryInspection(state: GameState, coord: HexCoord, viewerId: string, onClose?: () => void): HTMLElement;
}

export interface BattleForecastCardInput {
  view: BattleForecastView;
  /** Extra always-visible notes (beast traits, stack info) the controller already knows. */
  notes: Array<{ text: string; emphasis: 'warning' | 'info' }>;
  /** Confirm button label and card title; defaults to the ordinary-attack wording. Air strikes (#1213) use "Strike". */
  action?: { label: string; title: string };
}

export interface BattleForecastCardCallbacks {
  onAttack: () => void;
  onCancel: () => void;
}

export interface CityActionPreviewInput {
  attackerName: string;
  attackerStrength: number;
  cityName: string;
  /** Current city HP out of 100, shown so "−12 HP" means something to the player. */
  cityHp: number;
  interaction: CityInteraction;
  /** Extra explanatory line, e.g. the amphibious-landing penalty note. */
  infoText: string;
}

export interface CityActionPreviewCallbacks {
  onCapture: () => void;
  onBombard: () => void;
  /** Bombard now AND keep bombarding each turn until something stops it (#974). */
  onHoldSiege: () => void;
  onAttackDefender: () => void;
  onCancel: () => void;
}

/** What the viewer may know about a foreign unit they tapped; built by the map-preview controller. */
export interface EnemyUnitInfoView {
  ownerName: string;
  ownerColor: string;
  relationship: 'Hostile' | 'At War' | 'Neutral';
  unitName: string;
  health: number;
  strength: number;
  description: string;
  /** Set for a pirate unit: the card offers "Open Pirate Waters" for this faction. */
  pirateFactionId?: string;
  /** Shown when the tapped unit defends a stack of several visible enemy units. */
  stackNote?: string;
}

export interface EnemyUnitInfoCallbacks {
  onClose: () => void;
  onOpenPirateWaters: (factionId: string) => void;
}

/** The tap previews drawn into the info panel: unit and air-strike forecasts, the city action preview, enemy unit info. */
export interface MapPreviewPanelViews {
  battleForecast(panel: HTMLElement, input: BattleForecastCardInput, callbacks: BattleForecastCardCallbacks): void;
  cityAction(panel: HTMLElement, input: CityActionPreviewInput, callbacks: CityActionPreviewCallbacks): void;
  enemyUnitInfo(panel: HTMLElement, view: EnemyUnitInfoView, callbacks: EnemyUnitInfoCallbacks): void;
}

/** The Great General command panels (#885, #889). */
export interface GeneralCommandPanelViews {
  rally(container: HTMLElement, preview: RallyPreview, onConfirm: () => void, onCancel: () => void, identity?: GeneralIdentity): HTMLElement;
  seizeTheMoment(
    container: HTMLElement,
    generalUnitId: string,
    eligible: SeizeEligibleUnit[],
    capacity: number,
    onConfirm: (selectedUnitIds: string[]) => void,
    onCancel: () => void,
    identity?: GeneralIdentity,
  ): HTMLElement;
  breach(
    container: HTMLElement,
    previews: readonly BreachPreview[],
    onConfirm: (cityId: string) => void,
    onCancel: () => void,
    identity?: GeneralIdentity,
  ): HTMLElement;
  lastStand(container: HTMLElement, preview: LastStandPreview, onConfirm: () => void, onCancel: () => void, identity?: GeneralIdentity): HTMLElement;
}

export interface EventChainConclusionCeremonyCallbacks {
  onResolve: () => void;
}

/**
 * #889: the retirement moment (presented through the ceremony coordinator's big-moment queue). A Great General's career ends at the end of the owner's round after
 * Final Command, silently, so this is the player's one chance to see who left and that their story
 * was kept. It is deliberately short: crest, one line of who, the existing end-of-career sentence
 * (the system already wrote it, with the career's real numbers), and two buttons. No animation
 * (so nothing to gate on reduced motion) and no audio of its own (mute is untouched).
 *
 * Sequencing is not this file's job: `CeremonyCoordinator.enqueueGeneralRetirement` queues it behind any other
 * ceremony, one at a time, dropped on a hot-seat handoff, and calls `onResolve` when the player is done.
 */
export interface GeneralRetirementCeremonyOptions {
  name: string;
  /** Undefined only when the definition cannot be resolved; the card then shows the name without a crest. */
  presentation?: GeneralPresentation;
  /** The end-of-career line written by the system. */
  careerLine: string;
  onOpenHallOfFame?: () => void;
  /** Fired once, after the card is gone (Continue, Enter, Escape or View Hall of Fame). */
  onResolve: () => void;
}

export interface GrandContestMedalCeremonyCallbacks {
  onResolve: () => void;
}

export interface VictoryPanelOptions {
  winnerName: string;
  victoryType: string;
  outcome?: 'victory' | 'defeat';
  reason?: GameOverReason;
  /** A hot-seat conclusion is public, but must not disclose a private winner. */
  sharedResult?: boolean;
  /** Already recipient-safe explanation from the outcome projection. */
  summary?: string;
  /** Configured human standings for a shared hot-seat result. */
  standings?: string[];
  turn: number;
  onNewGame: () => void;
}

export interface WorldRaceConclusionCeremonyCallbacks {
  onResolve: () => void;
}

export type WonderDiscoveryCeremonyAction = 'continue' | 'skip' | 'open-atlas';

export interface WonderDiscoveryCeremonyCallbacks {
  onResolve: (action: WonderDiscoveryCeremonyAction) => void;
}

export interface WonderDiscoveryCeremonyOptions {
  reducedMotion?: boolean;
  revealDurationMs?: number;
}

export type LegendaryWonderCompletionCeremonyAction = 'continue' | 'skip' | 'open-city' | 'open-journal';

export interface LegendaryWonderCompletionCeremonyCallbacks {
  onResolve: (action: LegendaryWonderCompletionCeremonyAction) => void;
}

export interface LegendaryWonderCompletionCeremonyOptions {
  reducedMotion?: boolean;
}

/** The big moments the ceremony coordinator sequences (`ceremony-coordinator`, its two queues): each opener only
 * renders; when and in which order they play is the coordinator's. */
export interface CeremonyPanelViews {
  wonderDiscovery(
    container: HTMLElement,
    item: WonderDiscoveryRevealItem,
    callbacks: WonderDiscoveryCeremonyCallbacks,
    options?: WonderDiscoveryCeremonyOptions,
  ): HTMLElement;
  legendaryWonderCompletion(
    container: HTMLElement,
    item: LegendaryWonderCompletionCeremonyItem,
    callbacks: LegendaryWonderCompletionCeremonyCallbacks,
    options?: LegendaryWonderCompletionCeremonyOptions,
  ): HTMLElement;
  eventChainConclusion(
    container: HTMLElement,
    item: EventChainConclusionMomentItem,
    callbacks: EventChainConclusionCeremonyCallbacks,
  ): HTMLElement;
  worldRaceConclusion(
    container: HTMLElement,
    item: WorldRaceConclusionMomentItem,
    callbacks: WorldRaceConclusionCeremonyCallbacks,
  ): HTMLElement;
  generalRetirement(container: HTMLElement, options: GeneralRetirementCeremonyOptions): HTMLElement;
  grandContestMedal(container: HTMLElement, item: GrandContestMedalMomentItem, callbacks: GrandContestMedalCeremonyCallbacks): HTMLElement;
  victory(container: HTMLElement, options: VictoryPanelOptions): void;
}

export interface TurnHandoffOptions {
  initiallyReady: boolean;
  preparingLabel?: 'Preparing next turn…' | 'Saving campaign…';
  onReady: (summary: TurnSummary) => Promise<void> | void;
}

/** The open hot-seat handoff screen: the turn flow binds its recipient and readiness as the round settles. */
export interface TurnHandoffController {
  setRecipient(state: GameState, nextCivId: string, playerName: string): void;
  setReady(state: GameState): void;
  setError(
    message: string,
    callbacks: { onRetry: () => void; onReturnToSaves: () => void },
  ): void;
  remove(): void;
}

/** The idle-city / research quick pick that blocks ending a turn. */
export interface RequiredChoiceConfig {
  researchChoices: Array<{ techId: string; label: string; turns: number; detail?: string }>;
  cityChoices: Array<{ cityId: string; cityName: string; itemId: string; label: string; turns: number }>;
  onChooseResearch: (techId: string) => void;
  onChooseCityBuild: (cityId: string, itemId: string) => void;
  onOpenTech: () => void;
  onOpenCity: (cityId: string) => void;
  onBackToMap: () => void;
}

export interface ReligionBoonModalConfig {
  religionName: string;
  onChooseBoon: (boon: ReligionBoon) => void;
}

export interface HomelandPanelHandlers {
  /** The player picked a homeland other than the current one. */
  onChoose: (index: number) => void;
  onClose: () => void;
}

/** The screens the turn flow and campaign entry raise between turns (`turn-flow-controller`, `turn-required-choices`,
 * `campaign-entry-controller`). */
export interface TurnFlowPanelViews {
  /** The hot-seat pass-the-device screen. `nextCivId`/`playerName` are null while the recipient is still unknown. */
  handoff(
    container: HTMLElement,
    state: GameState,
    nextCivId: string | null,
    playerName: string | null,
    options: TurnHandoffOptions,
  ): TurnHandoffController;
  requiredChoice(container: HTMLElement, config: RequiredChoiceConfig): HTMLElement;
  /** Removes the Tech and City panels, so a required choice is never stacked over them. */
  closePlanningPanels(root: ParentNode): void;
  religionBoon(container: HTMLElement, config: ReligionBoonModalConfig): HTMLElement;
  /** The turn-1 homeland choice (#1837). */
  homelandChoice(container: HTMLElement, choice: HomelandChoice, handlers: HomelandPanelHandlers): HTMLElement;
}

export interface TransportLoadOption {
  transportId: string;
  label: string;
  disabled?: boolean;
  tooltip?: string;
}

/** One entry in the cargo manifest shown in Stage 1 of the unload UX. */
export interface CargoBoardItem {
  cargoUnitId: string;
  /** Display name of the cargo unit. */
  label: string;
  /** Number of cargo slots this unit occupies. */
  slotCost: number;
  /** Whether this unit can be unloaded this turn. */
  canUnload: boolean;
}

export interface SelectedUnitInfoCallbacks {
  onClose?: () => void;
  onFocusMove?: () => boolean;
  /** #544 MR2: reopens the first-time supply tutorial message on demand. */
  onReopenSupplyTutorial?: () => void;
  /** #544 MR4: opens the Rally auto-preview/confirm panel. */
  onOpenRally?: (generalUnitId: string) => void;
  /** #544 MR4: opens the Seize the Moment eligible-unit picker. */
  onOpenSeize?: (generalUnitId: string) => void;
  onOpenBreach?: (generalUnitId: string) => void;
  /** #544 MR4: begins Last Stand's hex-targeting mode. */
  onStartLastStandTargeting?: (generalUnitId: string) => void;
  /** #544 MR4: reopens the first-time General command tutorial on demand. */
  onReopenGeneralTutorial?: () => void;
  /** #887 Phase B: opens the Great General Hall of Fame. */
  onOpenHallOfFame?: () => void;
  onFoundCity?: () => void;
  onWorkerAction?: (action: WorkerActionType) => void;
  onPreach?: (unitId: string, cityId: string) => void;
  onRest?: () => void;
  onSkipTurn?: (unitId: string) => void;
  onDeleteUnit?: (unitId: string) => void;
  onFortify?: (unitId: string) => void;
  onPillage?: (unitId: string) => void;
  /** #545 MR4 §14 stage 1: opens the strategic-launch flow for this Missile Submarine. */
  onPrepareStrategicLaunch?: (unitId: string) => void;
  onStartAutoExplore?: (unitId: string) => void;
  onCancelAutoExplore?: () => void;
  onCancelJourney?: () => void;
  onSetDisguise?: (unitId: string, disguise: DisguiseType | null) => void;
  onInfiltrate?: (unitId: string) => void;
  onEmbed?: (unitId: string) => void;
  onUpgradeUnit?: (unitId: string, cityId: string) => void;
  onOpenStack?: (coord: HexCoord) => void;
  onEstablishRoute?: (caravanId: string) => void;
  onEstablishOutpost?: (unitId: string) => void;
  onReplaceImprovement?: (action: BuildableImprovementType) => void;
  getTransportOptions?: (unitId: string) => TransportLoadOption[];
  onLoadTransport?: (unitId: string, transportId: string) => void;
  onUnloadTransport?: (transportId: string, cargoUnitId: string, destination: HexCoord) => void;
  /** Returns the cargo manifest for a transport unit (Stage 1 unload UX). */
  getCargoBoardInfo?: (transportId: string) => CargoBoardItem[];
  /** Called when the player clicks Unload for a specific cargo unit (enters Stage 2). */
  onSelectCargoToUnload?: (transportId: string, cargoUnitId: string) => void;
  /** Called when the player cancels an in-progress unload (Stage 2 → deselect). */
  onCancelUnload?: () => void;
  /**
   * When set, the panel renders Stage 2: an instruction banner with the named
   * unit and a Cancel button, instead of the normal cargo list.
   */
  pendingUnloadUnitName?: string;
  getPirateAssaultAction?: (unitId: string) => { factionId: string; label: string } | null;
  onOpenPirateAssault?: (factionId: string, unitId: string) => void;
  /** Opens the persistent-network intent surface for an activated Cyber Unit. */
  onOpenNetworkIntent?: (unitId: string) => void;
  onUsePropagandistAction?: (unitId: string, action: PropagandistAction, cityId: string) => void;
  onStartIntercept?: (unitId: string) => void;
  getAirRebaseDestinations?: (unitId: string) => Array<{ base: AirBaseRef; label: string }>;
  onRebaseAircraft?: (unitId: string, base: AirBaseRef) => void;
  onStartAirMission?: (unitId: string, mission: 'strike' | 'recon' | 'patrol') => void;
  onCancelAirMission?: (unitId: string) => void;
  onStartParadrop?: (unitId: string) => void;
  onCancelParadrop?: (unitId: string) => void;
  onStartAirAssault?: (unitId: string) => void;
  onCancelAirAssault?: (unitId: string) => void;
}

export interface SelectedUnitInfoPresentation {
  waterRecovery?: LandUnitWaterRecovery;
  hasZoneOfControlWarning?: boolean;
  airMissionPending?: 'strike' | 'recon' | 'patrol';
  paradropPending?: boolean;
  airAssaultPending?: boolean;
}

export interface ContextMenuTarget {
  unitId?: string;
  cityId?: string;
}

export interface ContextMenuCallbacks {
  onStartAutoExplore?: (unitId: string) => void;
  onCancelAutoExplore?: (unitId: string) => void;
  onCancelHoldSiege?: (unitId: string) => void;
}

/** The selected unit's info panel and its context menu (`selection-unit-commands`, `selection-automation`). */
export interface UnitSelectionPanelViews {
  /** Renders `unitId` into `container` (hidden when the unit is gone), wiring each command to `callbacks`. */
  selectedUnitInfo(
    container: HTMLElement,
    state: GameState,
    unitId: string,
    callbacks: SelectedUnitInfoCallbacks,
    presentation?: SelectedUnitInfoPresentation,
  ): void;
  contextMenu(
    container: HTMLElement,
    state: GameState,
    target: ContextMenuTarget,
    callbacks?: ContextMenuCallbacks,
    interactions?: UiInteractionState,
  ): HTMLElement;
}

export type SavePanelStorage = Pick<
  SaveRepository,
  'listSaves' | 'listSaveEpics' | 'deleteSaveEntry' | 'hasAutoSave' | 'exportMostRecentAutoSaveToFile' | 'importSaveFromFile'
>;

export interface SavePanelCallbacks {
  onNewGame: () => void;
  onContinue: (invoker: HTMLButtonElement) => Promise<void> | void;
  onLoadEntry: (source: SaveEntrySource, invoker: HTMLButtonElement) => Promise<void> | void;
  /**
   * Persists the save. The panel stays open while this is pending, shows a
   * retryable error if it rejects, and is closed by the panel itself (the one
   * owner) when it fulfils. Callers must NOT dismiss the panel.
   */
  onSaveToSlot?: (slotId: string, name: string) => Promise<void> | void;
  onImportSave?: (state: GameState, invoker: HTMLButtonElement) => Promise<void> | void;
}

export interface GameModeSelectCallbacks {
  initialTitle?: string;
  onChooseSolo: (title: string) => void;
  onChooseHotSeat: (title: string) => void;
  onCancel?: () => void;
}

export interface CampaignSetupCallbacks {
  settings: Pick<SaveRepository, 'loadSettings' | 'saveSettings'>;
  /** May return a promise while geographic map data loads (#1456); the screen shows the busy/error state. */
  onStartSolo: (config: SoloSetupConfig) => void | Promise<void>;
  /**
   * The map the player currently has selected (called once for the default and on every change). A hint so the
   * owner can prepare in the background, e.g. prefetch a geographic map's data (#1456); it never blocks or fails.
   */
  onMapScriptChosen?: (mapScript: MapScript) => void;
  onCancel: () => void;
  onCustomCivilizationsChanged?: (customCivilizations: CustomCivDefinition[]) => void;
  initialTitle?: string;
}

export interface CampaignSetupOptions {
  initialCustomCivilizations?: CustomCivDefinition[];
}

export interface HotSeatSetupCallbacks {
  settings: Pick<SaveRepository, 'loadSettings' | 'saveSettings'>;
  /** May return a promise while geographic map data loads (#1456); the review screen shows the busy/error state. */
  onComplete: (config: HotSeatConfig, opponentChallenge?: OpponentChallenge) => void | Promise<void>;
  /** The map currently selected (the default on open, then each change): a background-prepare hint, see campaign-setup (#1456). */
  onMapScriptChosen?: (mapScript: MapScript) => void;
  onCancel: () => void;
  onCustomCivilizationsChanged?: (customCivilizations: CustomCivDefinition[]) => void;
}

export interface HotSeatSetupOptions {
  initialCustomCivilizations?: CustomCivDefinition[];
}

export type CampaignEntryCandidate =
  | { kind: 'stored'; loaded: LoadedSaveEntry }
  | { kind: 'import'; state: GameState };

/** What entering a loaded or imported campaign needs from its caller; the UI asks the legacy opponent-challenge question itself. */
export interface CampaignEntryHandlers {
  persistStoredChoice: SaveRepository['rewriteLoadedSaveEntry'];
  persistImport: SaveRepository['autoSave'];
  onReady: (state: GameState) => void;
}

/** The main menu and new-campaign setup screens, and entry into a stored or imported campaign. */
export interface CampaignEntryPanelViews {
  savePanel(container: HTMLElement, storage: SavePanelStorage, callbacks: SavePanelCallbacks): Promise<void>;
  gameModeSelect(container: HTMLElement, callbacks: GameModeSelectCallbacks): HTMLElement;
  campaignSetup(container: HTMLElement, callbacks: CampaignSetupCallbacks, options?: CampaignSetupOptions): HTMLElement;
  hotSeatSetup(container: HTMLElement, callbacks: HotSeatSetupCallbacks, options?: HotSeatSetupOptions): void;
  /** Normalizes the save and enters it, first asking for an opponent challenge when a legacy save has none. */
  beginEntry(candidate: CampaignEntryCandidate, invoker: HTMLButtonElement, handlers: CampaignEntryHandlers): Promise<'entered' | 'cancelled'>;
}

export interface PanelViews {
  /** The pacing-debug overlay, Bestiary, Hall of Fame, Wonder atlas, Notification log, Council and Tech panels. */
  readonly knowledge: KnowledgePanelViews;
  readonly diplomacyTrade: DiplomacyTradePanelViews;
  readonly espionage: EspionagePanelViews;
  readonly worldThreat: WorldThreatPanelViews;
  readonly city: CityPanelViews;
  readonly unitTurn: UnitTurnPanelViews;
  readonly mapEngagements: MapEngagementPanelViews;
  readonly mapPreviews: MapPreviewPanelViews;
  readonly generalCommands: GeneralCommandPanelViews;
  readonly ceremonies: CeremonyPanelViews;
  readonly turnFlow: TurnFlowPanelViews;
  readonly unitSelection: UnitSelectionPanelViews;
  readonly campaignEntry: CampaignEntryPanelViews;
}

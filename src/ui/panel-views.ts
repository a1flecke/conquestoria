/**
 * The UI adapter for the {@link PanelViews} port (#2056 B4): maps each panel the application
 * opens to the DOM factory that renders it. `src/main.ts` hands this object in.
 *
 * An opener with optional parameters forwards `...args`, so the factory sees exactly the arguments
 * the controller passed (an omitted optional stays omitted, not an explicit `undefined`).
 */
import type { PanelViews } from '@/app/panel-views-port';
import { createPacingDebugPanel } from '@/ui/pacing-debug-panel';
import { createBestiaryPanel } from '@/ui/bestiary-panel';
import { createHallOfFamePanel } from '@/ui/hall-of-fame-panel';
import { createWonderAtlasPanel } from '@/ui/wonder-atlas-panel';
import { createNotificationLogPanel } from '@/ui/notification-log-panel';
import { createCouncilPanel } from '@/ui/council-panel';
import { createTechPanel } from '@/ui/tech-panel';
import { createDiplomacyPanel } from '@/ui/diplomacy-panel';
import { createMarketplacePanel } from '@/ui/marketplace-panel';
import { createEspionagePanel } from '@/ui/espionage-panel';
import { createEspionageTargetPicker } from '@/ui/espionage-target-picker';
import { closePirateWatersPanels, createPirateWatersPanel } from '@/ui/pirate-waters-panel';
import { createPirateHeadquartersAssaultPanel } from '@/ui/pirate-headquarters-assault-panel';
import { createNetworkPanel } from '@/ui/network-panel';
import { createNetworkIntentPanel } from '@/ui/network-intent-panel';
import { createGrandContestPanel } from '@/ui/grand-contest-panel';
import { createCityOverviewPanel } from '@/ui/city-overview-panel';
import { createCityPanelView } from '@/ui/city-panel';
import { createGovernancePanel } from '@/ui/governance-panel';
import { createStrategicArsenalPanel } from '@/ui/strategic-arsenal-panel';
import { closeStrategicLaunchFlow, createStrategicLaunchFlow } from '@/ui/strategic-launch-flow';
import { showTurnHandoff } from '@/ui/turn-handoff';
import { closePlanningPanels, createRequiredChoicePanel } from '@/ui/required-choice-panel';
import { createReligionBoonModal } from '@/ui/religion-boon-modal';
import { renderSelectedUnitInfo } from '@/ui/selected-unit-info';
import { createContextMenu } from '@/ui/context-menu';
import { createSavePanel } from '@/ui/save-panel';
import { showGameModeSelect } from '@/ui/game-mode-select';
import { showCampaignSetup } from '@/ui/campaign-setup';
import { showHotSeatSetup } from '@/ui/hotseat-setup';
import { showLegacyOpponentChallengePrompt } from '@/ui/legacy-opponent-challenge-prompt';
import { beginCampaignEntry } from '@/ui/campaign-entry-flow';
import { createBeastHoardPanel } from '@/ui/beast-hoard-panel';
import { createGeneralCandidatePanel } from '@/ui/general-candidate-panel';
import { createAirDefenseControl, createResearchButton } from '@/ui/hud-controls';
import { createResearchBreakdown } from '@/ui/research-breakdown';
import { createTreasuryDrawer } from '@/ui/treasury-drawer';
import { createGameShell } from '@/ui/game-shell';
import { createIconLegendOverlay } from '@/ui/icon-legend';
import { createKeyboardCursorStatus } from '@/ui/keyboard-cursor-status';
import { createNotificationCenter } from '@/ui/notification-center';
import { showPauseMenu } from '@/ui/pause-menu-panel';
import { openEstablishRoutePanel } from '@/ui/establish-route-panel';
import { createHomelandPanel } from '@/ui/homeland-panel';
import { renderUnitStackPanel } from '@/ui/unit-stack-panel';
import { createVictoryProgressPanel } from '@/ui/victory-progress-panel';
import { createWonderPanel } from '@/ui/wonder-panel';
import { createEndTurnWarningPanel } from '@/ui/end-turn-warning-panel';
import { createUnitDeleteConfirmationPanel } from '@/ui/unit-delete-confirmation-panel';
import { createWonderDiscoveryCeremony } from '@/ui/wonder-discovery-ceremony';
import { createLegendaryWonderCompletionCeremony } from '@/ui/legendary-wonder-completion-ceremony';
import { createEventChainConclusionCeremony } from '@/ui/event-chain-conclusion-ceremony';
import { createWorldRaceConclusionCeremony } from '@/ui/world-race-conclusion-ceremony';
import { showGeneralRetirementCeremony } from '@/ui/general-retirement-ceremony';
import { createGrandContestMedalCeremony } from '@/ui/grand-contest-medal-ceremony';
import { showVictoryPanel } from '@/ui/victory-panel';
import { showBeastSightingBanner } from '@/ui/beast-sighting-banner';
import { showBeastSlayCeremony } from '@/ui/beast-slay-ceremony';
import { createForeignCityEntryPanel } from '@/ui/foreign-city-entry-panel';
import { createCityCapturePanel } from '@/ui/city-capture-panel';
import { createWorkerReplacementConfirmPanel, createWorkerTaskWarningPanel } from '@/ui/worker-task-warning-panel';
import { createTerritoryInspectionPanel } from '@/ui/territory-inspection-panel';
import { renderBattleForecastCard } from '@/ui/battle-forecast-card';
import { renderCityActionPreview } from '@/ui/city-action-preview';
import { renderEnemyUnitInfo } from '@/ui/enemy-unit-info-panel';
import { createBreachPanel, createLastStandPanel, createRallyPanel, createSeizeThePanelMoment } from '@/ui/general-command-panel';

export const panelViews: PanelViews = {
  knowledge: {
    pacingDebug: (container, state) => createPacingDebugPanel(container, state),
    bestiary: (container, entries, callbacks) => createBestiaryPanel(container, entries, callbacks),
    hallOfFame: (...args) => createHallOfFamePanel(...args),
    wonderAtlas: (container, state, callbacks) => createWonderAtlasPanel(container, state, callbacks),
    notificationLog: (entries, options) => createNotificationLogPanel(entries, options),
    council: (container, state, callbacks) => createCouncilPanel(container, state, callbacks),
    tech: (container, state, callbacks) => createTechPanel(container, state, callbacks),
  },
  diplomacyTrade: {
    diplomacy: (container, state, callbacks) => createDiplomacyPanel(container, state, callbacks),
    marketplace: (container, state, callbacks) => createMarketplacePanel(container, state, callbacks),
    establishRoute: (container, state, caravanUnitId, onEstablish) => openEstablishRoutePanel(container, state, caravanUnitId, onEstablish),
  },
  espionage: {
    panel: (state, callbacks) => createEspionagePanel(state, callbacks),
    targetPicker: (container, config) => createEspionageTargetPicker(container, config),
  },
  worldThreat: {
    pirateWaters: (container, presentation, callbacks) => createPirateWatersPanel(container, presentation, callbacks),
    pirateHeadquartersAssault: (container, pending, callbacks) =>
      createPirateHeadquartersAssaultPanel(container, pending, callbacks),
    network: (model, callbacks) => createNetworkPanel(model, callbacks),
    networkIntent: (state, ownerCivId, sourceUnitId, callbacks) =>
      createNetworkIntentPanel(state, ownerCivId, sourceUnitId, callbacks),
    grandContest: (container, view, callbacks) => createGrandContestPanel(container, view, callbacks),
    closePirateWaters: root => closePirateWatersPanels(root),
  },
  city: {
    overview: (container, state, callbacks) => createCityOverviewPanel(container, state, callbacks),
    cityPanel: (...args) => createCityPanelView(...args),
    governance: (container, presentation, onTogglePolicy, onToggleGovernor, onMoveGovernor, onClose) =>
      createGovernancePanel(container, presentation, onTogglePolicy, onToggleGovernor, onMoveGovernor, onClose),
    strategicArsenal: (container, presentation, onClose) => createStrategicArsenalPanel(container, presentation, onClose),
    strategicLaunch: (container, state, actorCivId, callbacks) => createStrategicLaunchFlow(container, state, actorCivId, callbacks),
    closeStrategicLaunch: root => closeStrategicLaunchFlow(root),
    unitStack: (...args) => renderUnitStackPanel(...args),
    victoryProgress: (...args) => createVictoryProgressPanel(...args),
    wonder: (container, state, cityId, callbacks) => createWonderPanel(container, state, cityId, callbacks),
  },
  unitTurn: {
    endTurnWarning: (container, config) => createEndTurnWarningPanel(container, config),
    unitDeleteConfirmation: (container, config) => createUnitDeleteConfirmationPanel(container, config),
  },
  mapEngagements: {
    foreignCityEntry: (container, config) => createForeignCityEntryPanel(container, config),
    cityCapture: (container, options) => createCityCapturePanel(container, options),
    workerTaskWarning: (container, config) => createWorkerTaskWarningPanel(container, config),
    workerReplacementConfirm: (container, config) => createWorkerReplacementConfirmPanel(container, config),
    territoryInspection: (...args) => createTerritoryInspectionPanel(...args),
  },
  mapPreviews: {
    battleForecast: (panel, input, callbacks) => renderBattleForecastCard(panel, input, callbacks),
    cityAction: (panel, input, callbacks) => renderCityActionPreview(panel, input, callbacks),
    enemyUnitInfo: (panel, view, callbacks) => renderEnemyUnitInfo(panel, view, callbacks),
  },
  generalCommands: {
    rally: (...args) => createRallyPanel(...args),
    seizeTheMoment: (...args) => createSeizeThePanelMoment(...args),
    breach: (...args) => createBreachPanel(...args),
    lastStand: (...args) => createLastStandPanel(...args),
  },
  ceremonies: {
    wonderDiscovery: (...args) => createWonderDiscoveryCeremony(...args),
    legendaryWonderCompletion: (...args) => createLegendaryWonderCompletionCeremony(...args),
    eventChainConclusion: (container, item, callbacks) => createEventChainConclusionCeremony(container, item, callbacks),
    worldRaceConclusion: (container, item, callbacks) => createWorldRaceConclusionCeremony(container, item, callbacks),
    generalRetirement: (container, options) => showGeneralRetirementCeremony(container, options),
    grandContestMedal: (container, item, callbacks) => createGrandContestMedalCeremony(container, item, callbacks),
    victory: (container, options) => showVictoryPanel(container, options),
    beastSlay: (container, options) => showBeastSlayCeremony(container, options),
    beastSighting: (container, options) => showBeastSightingBanner(container, options),
  },
  turnFlow: {
    handoff: (container, state, nextCivId, playerName, options) => showTurnHandoff(container, state, nextCivId, playerName, options),
    requiredChoice: (container, config) => createRequiredChoicePanel(container, config),
    closePlanningPanels: root => closePlanningPanels(root),
    religionBoon: (container, config) => createReligionBoonModal(container, config),
    homelandChoice: (container, choice, handlers) => createHomelandPanel(container, choice, handlers),
  },
  unitSelection: {
    selectedUnitInfo: (...args) => renderSelectedUnitInfo(...args),
    contextMenu: (...args) => createContextMenu(...args),
  },
  campaignEntry: {
    savePanel: (container, storage, callbacks) => createSavePanel(container, storage, callbacks),
    gameModeSelect: (container, callbacks) => showGameModeSelect(container, callbacks),
    campaignSetup: (...args) => showCampaignSetup(...args),
    hotSeatSetup: (...args) => showHotSeatSetup(...args),
    beginEntry: (candidate, invoker, handlers) => beginCampaignEntry(candidate, invoker, {
      ...handlers,
      showChallengePrompt: showLegacyOpponentChallengePrompt,
    }),
  },
  rewardChoices: {
    beastHoard: (container, preview, onChoose) => createBeastHoardPanel(container, preview, onChoose),
    generalCandidates: (container, candidates, onChoose) => createGeneralCandidatePanel(container, candidates, onChoose),
  },
  hud: {
    treasuryDrawer: () => createTreasuryDrawer(),
    researchBreakdown: (breakdown, options) => createResearchBreakdown(breakdown, options),
    airDefenseControl: onToggle => createAirDefenseControl(onToggle),
    researchButton: (researchName, science, onOpen) => createResearchButton(researchName, science, onOpen),
  },
  shell: {
    gameShell: (container, callbacks) => createGameShell(container, callbacks),
    notificationCenter: deps => createNotificationCenter(deps),
    iconLegend: viewerTechs => createIconLegendOverlay(viewerTechs),
    pauseMenu: (container, callbacks) => showPauseMenu(container, callbacks),
    keyboardCursorStatus: layer => createKeyboardCursorStatus(layer),
  },
};

// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { PanelViews } from '@/application/panel-views-port';
import { panelViews } from '@/adapters/ui/panel-views';
import { createPacingDebugPanel } from '@/adapters/ui/pacing-debug-panel';
import { createBestiaryPanel } from '@/adapters/ui/bestiary-panel';
import { createHallOfFamePanel } from '@/adapters/ui/hall-of-fame-panel';
import { createWonderAtlasPanel } from '@/adapters/ui/wonder-atlas-panel';
import { createNotificationLogPanel } from '@/adapters/ui/notification-log-panel';
import { createCouncilPanel } from '@/adapters/ui/council-panel';
import { createTechPanel } from '@/adapters/ui/tech-panel';
import { createDiplomacyPanel } from '@/adapters/ui/diplomacy-panel';
import { createMarketplacePanel } from '@/adapters/ui/marketplace-panel';
import { createEspionagePanel } from '@/adapters/ui/espionage-panel';
import { createEspionageTargetPicker } from '@/adapters/ui/espionage-target-picker';
import { closePirateWatersPanels, createPirateWatersPanel } from '@/adapters/ui/pirate-waters-panel';
import { createPirateHeadquartersAssaultPanel } from '@/adapters/ui/pirate-headquarters-assault-panel';
import { createNetworkPanel } from '@/adapters/ui/network-panel';
import { createNetworkIntentPanel } from '@/adapters/ui/network-intent-panel';
import { createGrandContestPanel } from '@/adapters/ui/grand-contest-panel';
import { createCityOverviewPanel } from '@/adapters/ui/city-overview-panel';
import { createCityPanelView } from '@/adapters/ui/city-panel';
import { createGovernancePanel } from '@/adapters/ui/governance-panel';
import { createStrategicArsenalPanel } from '@/adapters/ui/strategic-arsenal-panel';
import { closeStrategicLaunchFlow, createStrategicLaunchFlow } from '@/adapters/ui/strategic-launch-flow';
import { renderUnitStackPanel } from '@/adapters/ui/unit-stack-panel';
import { createVictoryProgressPanel } from '@/adapters/ui/victory-progress-panel';
import { createWonderPanel } from '@/adapters/ui/wonder-panel';
import { createEndTurnWarningPanel } from '@/adapters/ui/end-turn-warning-panel';
import { createUnitDeleteConfirmationPanel } from '@/adapters/ui/unit-delete-confirmation-panel';
import { createWonderDiscoveryCeremony } from '@/adapters/ui/wonder-discovery-ceremony';
import { createLegendaryWonderCompletionCeremony } from '@/adapters/ui/legendary-wonder-completion-ceremony';
import { createEventChainConclusionCeremony } from '@/adapters/ui/event-chain-conclusion-ceremony';
import { createWorldRaceConclusionCeremony } from '@/adapters/ui/world-race-conclusion-ceremony';
import { showGeneralRetirementCeremony } from '@/adapters/ui/general-retirement-ceremony';
import { createGrandContestMedalCeremony } from '@/adapters/ui/grand-contest-medal-ceremony';
import { showVictoryPanel } from '@/adapters/ui/victory-panel';
import { showBeastSightingBanner } from '@/adapters/ui/beast-sighting-banner';
import { showBeastSlayCeremony } from '@/adapters/ui/beast-slay-ceremony';
import { createForeignCityEntryPanel } from '@/adapters/ui/foreign-city-entry-panel';
import { createCityCapturePanel } from '@/adapters/ui/city-capture-panel';
import { createWorkerReplacementConfirmPanel, createWorkerTaskWarningPanel } from '@/adapters/ui/worker-task-warning-panel';
import { createTerritoryInspectionPanel } from '@/adapters/ui/territory-inspection-panel';
import { renderBattleForecastCard } from '@/adapters/ui/battle-forecast-card';
import { renderCityActionPreview } from '@/adapters/ui/city-action-preview';
import { renderEnemyUnitInfo } from '@/adapters/ui/enemy-unit-info-panel';
import { createBreachPanel, createLastStandPanel, createRallyPanel, createSeizeThePanelMoment } from '@/adapters/ui/general-command-panel';
import { showTurnHandoff } from '@/adapters/ui/turn-handoff';
import { closePlanningPanels, createRequiredChoicePanel } from '@/adapters/ui/required-choice-panel';
import { createReligionBoonModal } from '@/adapters/ui/religion-boon-modal';
import { renderSelectedUnitInfo } from '@/adapters/ui/selected-unit-info';
import { createContextMenu } from '@/adapters/ui/context-menu';
import { openEstablishRoutePanel } from '@/adapters/ui/establish-route-panel';
import { createHomelandPanel } from '@/adapters/ui/homeland-panel';
import { createSavePanel } from '@/adapters/ui/save-panel';
import { showGameModeSelect } from '@/adapters/ui/game-mode-select';
import { showCampaignSetup } from '@/adapters/ui/campaign-setup';
import { showHotSeatSetup } from '@/adapters/ui/hotseat-setup';
import { showLegacyOpponentChallengePrompt } from '@/adapters/ui/legacy-opponent-challenge-prompt';
import { createBeastHoardPanel } from '@/adapters/ui/beast-hoard-panel';
import { createGeneralCandidatePanel } from '@/adapters/ui/general-candidate-panel';
import { createAirDefenseControl, createResearchButton } from '@/adapters/ui/hud-controls';
import { createResearchBreakdown } from '@/adapters/ui/research-breakdown';
import { createTreasuryDrawer } from '@/adapters/ui/treasury-drawer';
import { createGameShell } from '@/adapters/ui/game-shell';
import { createIconLegendOverlay } from '@/adapters/ui/icon-legend';
import { createKeyboardCursorStatus } from '@/adapters/ui/keyboard-cursor-status';
import { createNotificationCenter } from '@/adapters/ui/notification-center';
import { showPauseMenu } from '@/adapters/ui/pause-menu-panel';

vi.mock('@/adapters/ui/pacing-debug-panel', () => ({ createPacingDebugPanel: vi.fn() }));
vi.mock('@/adapters/ui/bestiary-panel', () => ({ createBestiaryPanel: vi.fn() }));
vi.mock('@/adapters/ui/hall-of-fame-panel', () => ({ createHallOfFamePanel: vi.fn() }));
vi.mock('@/adapters/ui/wonder-atlas-panel', () => ({ createWonderAtlasPanel: vi.fn() }));
vi.mock('@/adapters/ui/notification-log-panel', () => ({ createNotificationLogPanel: vi.fn() }));
vi.mock('@/adapters/ui/council-panel', () => ({ createCouncilPanel: vi.fn() }));
vi.mock('@/adapters/ui/tech-panel', () => ({ createTechPanel: vi.fn() }));
vi.mock('@/adapters/ui/diplomacy-panel', () => ({ createDiplomacyPanel: vi.fn() }));
vi.mock('@/adapters/ui/marketplace-panel', () => ({ createMarketplacePanel: vi.fn() }));
vi.mock('@/adapters/ui/espionage-panel', () => ({ createEspionagePanel: vi.fn() }));
vi.mock('@/adapters/ui/espionage-target-picker', () => ({ createEspionageTargetPicker: vi.fn() }));
vi.mock('@/adapters/ui/pirate-waters-panel', () => ({ createPirateWatersPanel: vi.fn(), closePirateWatersPanels: vi.fn() }));
vi.mock('@/adapters/ui/pirate-headquarters-assault-panel', () => ({ createPirateHeadquartersAssaultPanel: vi.fn() }));
vi.mock('@/adapters/ui/network-panel', () => ({ createNetworkPanel: vi.fn() }));
vi.mock('@/adapters/ui/network-intent-panel', () => ({ createNetworkIntentPanel: vi.fn() }));
vi.mock('@/adapters/ui/grand-contest-panel', () => ({ createGrandContestPanel: vi.fn() }));
vi.mock('@/adapters/ui/city-overview-panel', () => ({ createCityOverviewPanel: vi.fn() }));
vi.mock('@/adapters/ui/city-panel', () => ({ createCityPanelView: vi.fn() }));
vi.mock('@/adapters/ui/governance-panel', () => ({ createGovernancePanel: vi.fn() }));
vi.mock('@/adapters/ui/strategic-arsenal-panel', () => ({ createStrategicArsenalPanel: vi.fn() }));
vi.mock('@/adapters/ui/strategic-launch-flow', () => ({ createStrategicLaunchFlow: vi.fn(), closeStrategicLaunchFlow: vi.fn() }));
vi.mock('@/adapters/ui/turn-handoff', () => ({ showTurnHandoff: vi.fn() }));
vi.mock('@/adapters/ui/required-choice-panel', () => ({ createRequiredChoicePanel: vi.fn(), closePlanningPanels: vi.fn() }));
vi.mock('@/adapters/ui/religion-boon-modal', () => ({ createReligionBoonModal: vi.fn() }));
vi.mock('@/adapters/ui/selected-unit-info', () => ({ renderSelectedUnitInfo: vi.fn() }));
vi.mock('@/adapters/ui/context-menu', () => ({ createContextMenu: vi.fn() }));
vi.mock('@/adapters/ui/establish-route-panel', () => ({ openEstablishRoutePanel: vi.fn() }));
vi.mock('@/adapters/ui/homeland-panel', () => ({ createHomelandPanel: vi.fn() }));
vi.mock('@/adapters/ui/save-panel', () => ({ createSavePanel: vi.fn() }));
vi.mock('@/adapters/ui/game-mode-select', () => ({ showGameModeSelect: vi.fn() }));
vi.mock('@/adapters/ui/campaign-setup', () => ({ showCampaignSetup: vi.fn() }));
vi.mock('@/adapters/ui/hotseat-setup', () => ({ showHotSeatSetup: vi.fn() }));
vi.mock('@/adapters/ui/legacy-opponent-challenge-prompt', () => ({ showLegacyOpponentChallengePrompt: vi.fn() }));
vi.mock('@/adapters/ui/beast-hoard-panel', () => ({ createBeastHoardPanel: vi.fn() }));
vi.mock('@/adapters/ui/general-candidate-panel', () => ({ createGeneralCandidatePanel: vi.fn() }));
vi.mock('@/adapters/ui/hud-controls', () => ({ createAirDefenseControl: vi.fn(), createResearchButton: vi.fn() }));
vi.mock('@/adapters/ui/research-breakdown', () => ({ createResearchBreakdown: vi.fn() }));
vi.mock('@/adapters/ui/treasury-drawer', () => ({ createTreasuryDrawer: vi.fn() }));
vi.mock('@/adapters/ui/game-shell', () => ({ createGameShell: vi.fn() }));
vi.mock('@/adapters/ui/icon-legend', () => ({ createIconLegendOverlay: vi.fn() }));
vi.mock('@/adapters/ui/keyboard-cursor-status', () => ({ createKeyboardCursorStatus: vi.fn() }));
vi.mock('@/adapters/ui/notification-center', () => ({ createNotificationCenter: vi.fn() }));
vi.mock('@/adapters/ui/pause-menu-panel', () => ({ showPauseMenu: vi.fn() }));
vi.mock('@/adapters/ui/unit-stack-panel', () => ({ renderUnitStackPanel: vi.fn() }));
vi.mock('@/adapters/ui/victory-progress-panel', () => ({ createVictoryProgressPanel: vi.fn() }));
vi.mock('@/adapters/ui/wonder-panel', () => ({ createWonderPanel: vi.fn() }));
vi.mock('@/adapters/ui/end-turn-warning-panel', () => ({ createEndTurnWarningPanel: vi.fn() }));
vi.mock('@/adapters/ui/unit-delete-confirmation-panel', () => ({ createUnitDeleteConfirmationPanel: vi.fn() }));
vi.mock('@/adapters/ui/wonder-discovery-ceremony', () => ({ createWonderDiscoveryCeremony: vi.fn() }));
vi.mock('@/adapters/ui/legendary-wonder-completion-ceremony', () => ({ createLegendaryWonderCompletionCeremony: vi.fn() }));
vi.mock('@/adapters/ui/event-chain-conclusion-ceremony', () => ({ createEventChainConclusionCeremony: vi.fn() }));
vi.mock('@/adapters/ui/world-race-conclusion-ceremony', () => ({ createWorldRaceConclusionCeremony: vi.fn() }));
vi.mock('@/adapters/ui/general-retirement-ceremony', () => ({ showGeneralRetirementCeremony: vi.fn() }));
vi.mock('@/adapters/ui/grand-contest-medal-ceremony', () => ({ createGrandContestMedalCeremony: vi.fn() }));
vi.mock('@/adapters/ui/victory-panel', () => ({ showVictoryPanel: vi.fn() }));
vi.mock('@/adapters/ui/beast-sighting-banner', () => ({ showBeastSightingBanner: vi.fn() }));
vi.mock('@/adapters/ui/beast-slay-ceremony', () => ({ showBeastSlayCeremony: vi.fn() }));
vi.mock('@/adapters/ui/foreign-city-entry-panel', () => ({ createForeignCityEntryPanel: vi.fn() }));
vi.mock('@/adapters/ui/city-capture-panel', () => ({ createCityCapturePanel: vi.fn() }));
vi.mock('@/adapters/ui/worker-task-warning-panel', () => ({ createWorkerTaskWarningPanel: vi.fn(), createWorkerReplacementConfirmPanel: vi.fn() }));
vi.mock('@/adapters/ui/territory-inspection-panel', () => ({ createTerritoryInspectionPanel: vi.fn() }));
vi.mock('@/adapters/ui/battle-forecast-card', () => ({ renderBattleForecastCard: vi.fn() }));
vi.mock('@/adapters/ui/city-action-preview', () => ({ renderCityActionPreview: vi.fn() }));
vi.mock('@/adapters/ui/enemy-unit-info-panel', () => ({ renderEnemyUnitInfo: vi.fn() }));
vi.mock('@/adapters/ui/general-command-panel', () => ({
  createRallyPanel: vi.fn(), createSeizeThePanelMoment: vi.fn(), createBreachPanel: vi.fn(), createLastStandPanel: vi.fn(),
}));

// Each port opener must hand its arguments to the panel unchanged and return the panel it built.
describe('the UI adapter for the PanelViews port (#2056 B4)', () => {
  const container = document.createElement('div');
  const state = { turn: 7 } as unknown as GameState;
  const callbacks = { onClose: () => {} };
  const onChoose = () => {};
  const noop = (): void => {};

  const picker = { missionLabel: 'Steal Tech', mode: 'city' as const, targets: [], onChoose: () => {}, onCancel: () => {} };

  const cases: Array<[keyof PanelViews, string, (...args: never[]) => unknown, unknown[]]> = [
    ['knowledge', 'pacingDebug', createPacingDebugPanel, [container, state]],
    ['knowledge', 'bestiary', createBestiaryPanel, [container, [], callbacks]],
    ['knowledge', 'hallOfFame', createHallOfFamePanel, [container, [], callbacks, []]],
    ['knowledge', 'wonderAtlas', createWonderAtlasPanel, [container, state, callbacks]],
    ['knowledge', 'notificationLog', createNotificationLogPanel, [[], callbacks]],
    ['knowledge', 'council', createCouncilPanel, [container, state, callbacks]],
    ['knowledge', 'tech', createTechPanel, [container, state, callbacks]],
    ['diplomacyTrade', 'diplomacy', createDiplomacyPanel, [container, state, callbacks]],
    ['diplomacyTrade', 'marketplace', createMarketplacePanel, [container, state, callbacks]],
    ['diplomacyTrade', 'establishRoute', openEstablishRoutePanel, [container, state, 'caravan-1', noop]],
    ['espionage', 'panel', createEspionagePanel, [state, callbacks]],
    ['espionage', 'targetPicker', createEspionageTargetPicker, [container, picker]],
    ['worldThreat', 'pirateWaters', createPirateWatersPanel, [container, { factions: [] }, callbacks]],
    ['worldThreat', 'pirateHeadquartersAssault', createPirateHeadquartersAssaultPanel, [container, { factionId: 'p1' }, callbacks]],
    ['worldThreat', 'network', createNetworkPanel, [{ active: true }, callbacks]],
    ['worldThreat', 'networkIntent', createNetworkIntentPanel, [state, 'rome', 'unit-1', callbacks]],
    ['worldThreat', 'grandContest', createGrandContestPanel, [container, { contestName: 'Games' }, callbacks]],
    ['worldThreat', 'closePirateWaters', closePirateWatersPanels, [container]],
    ['city', 'overview', createCityOverviewPanel, [container, state, callbacks]],
    ['city', 'cityPanel', createCityPanelView, [container, { id: 'c1' }, state, callbacks, 'citizens', { element: container }]],
    ['city', 'governance', createGovernancePanel, [container, { policies: [] }, noop, noop, noop, noop]],
    ['city', 'strategicArsenal', createStrategicArsenalPanel, [container, { rows: [] }, noop]],
    ['city', 'strategicLaunch', createStrategicLaunchFlow, [container, state, 'rome', callbacks]],
    ['city', 'closeStrategicLaunch', closeStrategicLaunchFlow, [container]],
    ['city', 'unitStack', renderUnitStackPanel, [container, state, { q: 1, r: 2 }, ['u1', 'u2'], callbacks, { selectedUnitId: 'u1' }]],
    ['city', 'victoryProgress', createVictoryProgressPanel, [{ rows: [] }, callbacks, { title: 'Science' }, { routes: [] }]],
    ['city', 'wonder', createWonderPanel, [container, state, 'c1', callbacks]],
    ['unitTurn', 'endTurnWarning', createEndTurnWarningPanel, [container, { unmovedUnits: [] }]],
    ['unitTurn', 'unitDeleteConfirmation', createUnitDeleteConfirmationPanel, [container, { unitName: 'Warrior' }]],
    ['mapEngagements', 'foreignCityEntry', createForeignCityEntryPanel, [container, { cityName: 'Ur' }]],
    ['mapEngagements', 'cityCapture', createCityCapturePanel, [container, { cityName: 'Ur', razeGold: 5 }]],
    ['mapEngagements', 'workerTaskWarning', createWorkerTaskWarningPanel, [container, { improvementName: 'Farm' }]],
    ['mapEngagements', 'workerReplacementConfirm', createWorkerReplacementConfirmPanel, [container, { newName: 'Mine' }]],
    ['mapEngagements', 'territoryInspection', createTerritoryInspectionPanel, [state, { q: 1, r: 2 }, 'rome', noop]],
    ['mapPreviews', 'battleForecast', renderBattleForecastCard, [container, { notes: [] }, callbacks]],
    ['mapPreviews', 'cityAction', renderCityActionPreview, [container, { cityName: 'Ur' }, callbacks]],
    ['mapPreviews', 'enemyUnitInfo', renderEnemyUnitInfo, [container, { unitName: 'Warrior' }, callbacks]],
    ['generalCommands', 'rally', createRallyPanel, [container, { targets: [] }, noop, noop, { name: 'Ada' }]],
    ['generalCommands', 'seizeTheMoment', createSeizeThePanelMoment, [container, 'g1', [], 2, noop, noop, { name: 'Ada' }]],
    ['generalCommands', 'breach', createBreachPanel, [container, [], noop, noop, { name: 'Ada' }]],
    ['generalCommands', 'lastStand', createLastStandPanel, [container, { durationTurns: 1 }, noop, noop, { name: 'Ada' }]],
    ['ceremonies', 'wonderDiscovery', createWonderDiscoveryCeremony, [container, { wonderId: 'w1' }, callbacks, { reducedMotion: true }]],
    ['ceremonies', 'legendaryWonderCompletion', createLegendaryWonderCompletionCeremony, [container, { wonderId: 'w2' }, callbacks, { reducedMotion: true }]],
    ['ceremonies', 'eventChainConclusion', createEventChainConclusionCeremony, [container, { chainId: 'c1' }, callbacks]],
    ['ceremonies', 'worldRaceConclusion', createWorldRaceConclusionCeremony, [container, { kind: 'race' }, callbacks]],
    ['ceremonies', 'generalRetirement', showGeneralRetirementCeremony, [container, { name: 'Ada' }]],
    ['ceremonies', 'grandContestMedal', createGrandContestMedalCeremony, [container, { contestId: 'g1' }, callbacks]],
    ['ceremonies', 'victory', showVictoryPanel, [container, { winnerName: 'Rome' }]],
    ['ceremonies', 'beastSlay', showBeastSlayCeremony, [container, { beastName: 'Hydra' }]],
    ['ceremonies', 'beastSighting', showBeastSightingBanner, [container, { name: 'Hydra' }]],
    ['turnFlow', 'handoff', showTurnHandoff, [container, state, null, null, { initiallyReady: false }]],
    ['turnFlow', 'requiredChoice', createRequiredChoicePanel, [container, { researchChoices: [] }]],
    ['turnFlow', 'closePlanningPanels', closePlanningPanels, [container]],
    ['turnFlow', 'religionBoon', createReligionBoonModal, [container, { religionName: 'Sunfire' }]],
    ['turnFlow', 'homelandChoice', createHomelandPanel, [container, { options: [] }, callbacks]],
    ['unitSelection', 'selectedUnitInfo', renderSelectedUnitInfo, [container, state, 'u1', callbacks, { paradropPending: true }]],
    ['unitSelection', 'contextMenu', createContextMenu, [container, state, { unitId: 'u1' }, callbacks, { isInteractionBlocked: () => false }]],
    ['campaignEntry', 'savePanel', createSavePanel, [container, {}, callbacks]],
    ['campaignEntry', 'gameModeSelect', showGameModeSelect, [container, callbacks]],
    ['campaignEntry', 'campaignSetup', showCampaignSetup, [container, callbacks, { initialCustomCivilizations: [] }]],
    ['campaignEntry', 'hotSeatSetup', showHotSeatSetup, [container, callbacks, { initialCustomCivilizations: [] }]],
    ['rewardChoices', 'beastHoard', createBeastHoardPanel, [container, { lairId: 'lair-1' }, onChoose]],
    ['rewardChoices', 'generalCandidates', createGeneralCandidatePanel, [container, [], onChoose]],
    ['hud', 'treasuryDrawer', createTreasuryDrawer, []],
    ['hud', 'researchBreakdown', createResearchBreakdown, [{ rows: [] }, { researchName: 'Fire' }]],
    ['hud', 'airDefenseControl', createAirDefenseControl, [noop]],
    ['hud', 'researchButton', createResearchButton, ['Fire', 3, noop]],
    ['shell', 'gameShell', createGameShell, [container, callbacks]],
    ['shell', 'notificationCenter', createNotificationCenter, [{ layer: container }]],
    ['shell', 'iconLegend', createIconLegendOverlay, [new Set(['fire'])]],
    ['shell', 'pauseMenu', showPauseMenu, [container, { turn: 3 }]],
    ['shell', 'keyboardCursorStatus', createKeyboardCursorStatus, [container]],
  ];

  it.each(cases)('%s.%s forwards to its panel factory', (group, method, factory, args) => {
    const built = document.createElement('div');
    vi.mocked(factory).mockReturnValueOnce(built as never);
    const open = (panelViews[group] as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    expect(open?.(...args)).toBe(built);
    expect(factory).toHaveBeenCalledWith(...args);
  });

  it('forwards exactly the arguments given: an omitted optional parameter stays omitted', () => {
    panelViews.city.cityPanel(container, { id: 'c1' } as never, state, callbacks as never);
    expect(vi.mocked(createCityPanelView).mock.lastCall).toHaveLength(4);
    panelViews.knowledge.hallOfFame(container, [], callbacks);
    expect(vi.mocked(createHallOfFamePanel).mock.lastCall).toHaveLength(3);
    panelViews.mapEngagements.territoryInspection(state, { q: 1, r: 2 }, 'rome');
    expect(vi.mocked(createTerritoryInspectionPanel).mock.lastCall).toHaveLength(3);
    panelViews.generalCommands.rally(container, { targets: [] } as never, noop, noop);
    expect(vi.mocked(createRallyPanel).mock.lastCall).toHaveLength(4);
    panelViews.unitSelection.selectedUnitInfo(container, state, 'u1', {});
    expect(vi.mocked(renderSelectedUnitInfo).mock.lastCall).toHaveLength(4);
    panelViews.unitSelection.contextMenu(container, state, { unitId: 'u1' });
    expect(vi.mocked(createContextMenu).mock.lastCall).toHaveLength(3);
    panelViews.campaignEntry.campaignSetup(container, callbacks as never);
    expect(vi.mocked(showCampaignSetup).mock.lastCall).toHaveLength(2);
    panelViews.campaignEntry.hotSeatSetup(container, callbacks as never);
    expect(vi.mocked(showHotSeatSetup).mock.lastCall).toHaveLength(2);
  });

  it('campaignEntry.legacyChallengePrompt opens the legacy opponent-challenge prompt', () => {
    const container = document.createElement('div');
    const options = { hotSeat: false, onContinue: vi.fn(), onCancel: vi.fn() };
    panelViews.campaignEntry.legacyChallengePrompt(container, options);
    expect(showLegacyOpponentChallengePrompt).toHaveBeenCalledWith(container, options);
  });

  it('covers every opener in every group', () => {
    const adapter = Object.entries(panelViews).flatMap(([group, views]) => Object.keys(views).map(method => `${group}.${method}`));
    expect(adapter.sort()).toEqual([...cases.map(([group, method]) => `${group}.${method}`), 'campaignEntry.legacyChallengePrompt'].sort());
  });
});

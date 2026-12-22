// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { PanelViews } from '@/app/panel-views-port';
import { panelViews } from '@/ui/panel-views';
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
import { showTurnHandoff } from '@/ui/turn-handoff';
import { closePlanningPanels, createRequiredChoicePanel } from '@/ui/required-choice-panel';
import { createReligionBoonModal } from '@/ui/religion-boon-modal';
import { renderSelectedUnitInfo } from '@/ui/selected-unit-info';
import { createContextMenu } from '@/ui/context-menu';
import { openEstablishRoutePanel } from '@/ui/establish-route-panel';
import { createHomelandPanel } from '@/ui/homeland-panel';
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

vi.mock('@/ui/pacing-debug-panel', () => ({ createPacingDebugPanel: vi.fn() }));
vi.mock('@/ui/bestiary-panel', () => ({ createBestiaryPanel: vi.fn() }));
vi.mock('@/ui/hall-of-fame-panel', () => ({ createHallOfFamePanel: vi.fn() }));
vi.mock('@/ui/wonder-atlas-panel', () => ({ createWonderAtlasPanel: vi.fn() }));
vi.mock('@/ui/notification-log-panel', () => ({ createNotificationLogPanel: vi.fn() }));
vi.mock('@/ui/council-panel', () => ({ createCouncilPanel: vi.fn() }));
vi.mock('@/ui/tech-panel', () => ({ createTechPanel: vi.fn() }));
vi.mock('@/ui/diplomacy-panel', () => ({ createDiplomacyPanel: vi.fn() }));
vi.mock('@/ui/marketplace-panel', () => ({ createMarketplacePanel: vi.fn() }));
vi.mock('@/ui/espionage-panel', () => ({ createEspionagePanel: vi.fn() }));
vi.mock('@/ui/espionage-target-picker', () => ({ createEspionageTargetPicker: vi.fn() }));
vi.mock('@/ui/pirate-waters-panel', () => ({ createPirateWatersPanel: vi.fn(), closePirateWatersPanels: vi.fn() }));
vi.mock('@/ui/pirate-headquarters-assault-panel', () => ({ createPirateHeadquartersAssaultPanel: vi.fn() }));
vi.mock('@/ui/network-panel', () => ({ createNetworkPanel: vi.fn() }));
vi.mock('@/ui/network-intent-panel', () => ({ createNetworkIntentPanel: vi.fn() }));
vi.mock('@/ui/grand-contest-panel', () => ({ createGrandContestPanel: vi.fn() }));
vi.mock('@/ui/city-overview-panel', () => ({ createCityOverviewPanel: vi.fn() }));
vi.mock('@/ui/city-panel', () => ({ createCityPanelView: vi.fn() }));
vi.mock('@/ui/governance-panel', () => ({ createGovernancePanel: vi.fn() }));
vi.mock('@/ui/strategic-arsenal-panel', () => ({ createStrategicArsenalPanel: vi.fn() }));
vi.mock('@/ui/strategic-launch-flow', () => ({ createStrategicLaunchFlow: vi.fn(), closeStrategicLaunchFlow: vi.fn() }));
vi.mock('@/ui/turn-handoff', () => ({ showTurnHandoff: vi.fn() }));
vi.mock('@/ui/required-choice-panel', () => ({ createRequiredChoicePanel: vi.fn(), closePlanningPanels: vi.fn() }));
vi.mock('@/ui/religion-boon-modal', () => ({ createReligionBoonModal: vi.fn() }));
vi.mock('@/ui/selected-unit-info', () => ({ renderSelectedUnitInfo: vi.fn() }));
vi.mock('@/ui/context-menu', () => ({ createContextMenu: vi.fn() }));
vi.mock('@/ui/establish-route-panel', () => ({ openEstablishRoutePanel: vi.fn() }));
vi.mock('@/ui/homeland-panel', () => ({ createHomelandPanel: vi.fn() }));
vi.mock('@/ui/save-panel', () => ({ createSavePanel: vi.fn() }));
vi.mock('@/ui/game-mode-select', () => ({ showGameModeSelect: vi.fn() }));
vi.mock('@/ui/campaign-setup', () => ({ showCampaignSetup: vi.fn() }));
vi.mock('@/ui/hotseat-setup', () => ({ showHotSeatSetup: vi.fn() }));
vi.mock('@/ui/legacy-opponent-challenge-prompt', () => ({ showLegacyOpponentChallengePrompt: vi.fn() }));
vi.mock('@/ui/campaign-entry-flow', () => ({ beginCampaignEntry: vi.fn() }));
vi.mock('@/ui/beast-hoard-panel', () => ({ createBeastHoardPanel: vi.fn() }));
vi.mock('@/ui/general-candidate-panel', () => ({ createGeneralCandidatePanel: vi.fn() }));
vi.mock('@/ui/hud-controls', () => ({ createAirDefenseControl: vi.fn(), createResearchButton: vi.fn() }));
vi.mock('@/ui/research-breakdown', () => ({ createResearchBreakdown: vi.fn() }));
vi.mock('@/ui/treasury-drawer', () => ({ createTreasuryDrawer: vi.fn() }));
vi.mock('@/ui/game-shell', () => ({ createGameShell: vi.fn() }));
vi.mock('@/ui/icon-legend', () => ({ createIconLegendOverlay: vi.fn() }));
vi.mock('@/ui/keyboard-cursor-status', () => ({ createKeyboardCursorStatus: vi.fn() }));
vi.mock('@/ui/notification-center', () => ({ createNotificationCenter: vi.fn() }));
vi.mock('@/ui/pause-menu-panel', () => ({ showPauseMenu: vi.fn() }));
vi.mock('@/ui/unit-stack-panel', () => ({ renderUnitStackPanel: vi.fn() }));
vi.mock('@/ui/victory-progress-panel', () => ({ createVictoryProgressPanel: vi.fn() }));
vi.mock('@/ui/wonder-panel', () => ({ createWonderPanel: vi.fn() }));
vi.mock('@/ui/end-turn-warning-panel', () => ({ createEndTurnWarningPanel: vi.fn() }));
vi.mock('@/ui/unit-delete-confirmation-panel', () => ({ createUnitDeleteConfirmationPanel: vi.fn() }));
vi.mock('@/ui/wonder-discovery-ceremony', () => ({ createWonderDiscoveryCeremony: vi.fn() }));
vi.mock('@/ui/legendary-wonder-completion-ceremony', () => ({ createLegendaryWonderCompletionCeremony: vi.fn() }));
vi.mock('@/ui/event-chain-conclusion-ceremony', () => ({ createEventChainConclusionCeremony: vi.fn() }));
vi.mock('@/ui/world-race-conclusion-ceremony', () => ({ createWorldRaceConclusionCeremony: vi.fn() }));
vi.mock('@/ui/general-retirement-ceremony', () => ({ showGeneralRetirementCeremony: vi.fn() }));
vi.mock('@/ui/grand-contest-medal-ceremony', () => ({ createGrandContestMedalCeremony: vi.fn() }));
vi.mock('@/ui/victory-panel', () => ({ showVictoryPanel: vi.fn() }));
vi.mock('@/ui/beast-sighting-banner', () => ({ showBeastSightingBanner: vi.fn() }));
vi.mock('@/ui/beast-slay-ceremony', () => ({ showBeastSlayCeremony: vi.fn() }));
vi.mock('@/ui/foreign-city-entry-panel', () => ({ createForeignCityEntryPanel: vi.fn() }));
vi.mock('@/ui/city-capture-panel', () => ({ createCityCapturePanel: vi.fn() }));
vi.mock('@/ui/worker-task-warning-panel', () => ({ createWorkerTaskWarningPanel: vi.fn(), createWorkerReplacementConfirmPanel: vi.fn() }));
vi.mock('@/ui/territory-inspection-panel', () => ({ createTerritoryInspectionPanel: vi.fn() }));
vi.mock('@/ui/battle-forecast-card', () => ({ renderBattleForecastCard: vi.fn() }));
vi.mock('@/ui/city-action-preview', () => ({ renderCityActionPreview: vi.fn() }));
vi.mock('@/ui/enemy-unit-info-panel', () => ({ renderEnemyUnitInfo: vi.fn() }));
vi.mock('@/ui/general-command-panel', () => ({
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

  it('campaignEntry.beginEntry supplies the legacy opponent-challenge prompt itself', async () => {
    vi.mocked(beginCampaignEntry).mockResolvedValueOnce('entered');
    const candidate = { kind: 'import', state } as const;
    const invoker = document.createElement('button');
    const handlers = { persistStoredChoice: vi.fn(), persistImport: vi.fn(), onReady: vi.fn() };
    await expect(panelViews.campaignEntry.beginEntry(candidate, invoker, handlers)).resolves.toBe('entered');
    expect(beginCampaignEntry).toHaveBeenCalledWith(candidate, invoker, { ...handlers, showChallengePrompt: showLegacyOpponentChallengePrompt });
  });

  it('covers every opener in every group', () => {
    const adapter = Object.entries(panelViews).flatMap(([group, views]) => Object.keys(views).map(method => `${group}.${method}`));
    expect(adapter.sort()).toEqual([...cases.map(([group, method]) => `${group}.${method}`), 'campaignEntry.beginEntry'].sort());
  });
});

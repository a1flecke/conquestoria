/**
 * The UI adapter for the {@link PanelViews} port (#2056 B4): maps each panel the application
 * opens to the DOM factory that renders it. `src/main.ts` hands this object in.
 *
 * An opener with optional parameters forwards `...args`, so the factory sees exactly the arguments
 * the controller passed (an omitted optional stays omitted, not an explicit `undefined`).
 */
import type { PanelViews } from '@/app/ports';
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
import { createPirateWatersPanel } from '@/ui/pirate-waters-panel';
import { createPirateHeadquartersAssaultPanel } from '@/ui/pirate-headquarters-assault-panel';
import { createNetworkPanel } from '@/ui/network-panel';
import { createNetworkIntentPanel } from '@/ui/network-intent-panel';
import { createGrandContestPanel } from '@/ui/grand-contest-panel';
import { createCityOverviewPanel } from '@/ui/city-overview-panel';
import { createCityPanelView } from '@/ui/city-panel';
import { createGovernancePanel } from '@/ui/governance-panel';
import { createStrategicArsenalPanel } from '@/ui/strategic-arsenal-panel';
import { createStrategicLaunchFlow } from '@/ui/strategic-launch-flow';
import { renderUnitStackPanel } from '@/ui/unit-stack-panel';
import { createVictoryProgressPanel } from '@/ui/victory-progress-panel';
import { createWonderPanel } from '@/ui/wonder-panel';
import { createEndTurnWarningPanel } from '@/ui/end-turn-warning-panel';
import { createUnitDeleteConfirmationPanel } from '@/ui/unit-delete-confirmation-panel';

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
  },
  city: {
    overview: (container, state, callbacks) => createCityOverviewPanel(container, state, callbacks),
    cityPanel: (...args) => createCityPanelView(...args),
    governance: (container, presentation, onTogglePolicy, onToggleGovernor, onMoveGovernor, onClose) =>
      createGovernancePanel(container, presentation, onTogglePolicy, onToggleGovernor, onMoveGovernor, onClose),
    strategicArsenal: (container, presentation, onClose) => createStrategicArsenalPanel(container, presentation, onClose),
    strategicLaunch: (container, state, actorCivId, callbacks) => createStrategicLaunchFlow(container, state, actorCivId, callbacks),
    unitStack: (...args) => renderUnitStackPanel(...args),
    victoryProgress: (...args) => createVictoryProgressPanel(...args),
    wonder: (container, state, cityId, callbacks) => createWonderPanel(container, state, cityId, callbacks),
  },
  unitTurn: {
    endTurnWarning: (container, config) => createEndTurnWarningPanel(container, config),
    unitDeleteConfirmation: (container, config) => createUnitDeleteConfirmationPanel(container, config),
  },
};

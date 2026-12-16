/**
 * The UI adapter for the {@link PanelViews} port (#2056 B4): maps each panel the application
 * opens to the DOM factory that renders it. `src/main.ts` hands this object in.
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

export const panelViews: PanelViews = {
  knowledge: {
    pacingDebug: (container, state) => createPacingDebugPanel(container, state),
    bestiary: (container, entries, callbacks) => createBestiaryPanel(container, entries, callbacks),
    hallOfFame: (container, entries, callbacks, medals) => createHallOfFamePanel(container, entries, callbacks, medals),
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
};

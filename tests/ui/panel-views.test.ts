// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { PanelViews } from '@/app/ports';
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
import { createPirateWatersPanel } from '@/ui/pirate-waters-panel';
import { createPirateHeadquartersAssaultPanel } from '@/ui/pirate-headquarters-assault-panel';
import { createNetworkPanel } from '@/ui/network-panel';
import { createNetworkIntentPanel } from '@/ui/network-intent-panel';
import { createGrandContestPanel } from '@/ui/grand-contest-panel';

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
vi.mock('@/ui/pirate-waters-panel', () => ({ createPirateWatersPanel: vi.fn() }));
vi.mock('@/ui/pirate-headquarters-assault-panel', () => ({ createPirateHeadquartersAssaultPanel: vi.fn() }));
vi.mock('@/ui/network-panel', () => ({ createNetworkPanel: vi.fn() }));
vi.mock('@/ui/network-intent-panel', () => ({ createNetworkIntentPanel: vi.fn() }));
vi.mock('@/ui/grand-contest-panel', () => ({ createGrandContestPanel: vi.fn() }));

// Each port opener must hand its arguments to the panel unchanged and return the panel it built.
describe('the UI adapter for the PanelViews port (#2056 B4)', () => {
  const container = document.createElement('div');
  const state = { turn: 7 } as unknown as GameState;
  const callbacks = { onClose: () => {} };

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
    ['espionage', 'panel', createEspionagePanel, [state, callbacks]],
    ['espionage', 'targetPicker', createEspionageTargetPicker, [container, picker]],
    ['worldThreat', 'pirateWaters', createPirateWatersPanel, [container, { factions: [] }, callbacks]],
    ['worldThreat', 'pirateHeadquartersAssault', createPirateHeadquartersAssaultPanel, [container, { factionId: 'p1' }, callbacks]],
    ['worldThreat', 'network', createNetworkPanel, [{ active: true }, callbacks]],
    ['worldThreat', 'networkIntent', createNetworkIntentPanel, [state, 'rome', 'unit-1', callbacks]],
    ['worldThreat', 'grandContest', createGrandContestPanel, [container, { contestName: 'Games' }, callbacks]],
  ];

  it.each(cases)('%s.%s forwards to its panel factory', (group, method, factory, args) => {
    const built = document.createElement('div');
    vi.mocked(factory).mockReturnValueOnce(built as never);
    const open = (panelViews[group] as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    expect(open?.(...args)).toBe(built);
    expect(factory).toHaveBeenCalledWith(...args);
  });

  it('covers every opener in every group', () => {
    const adapter = Object.entries(panelViews).flatMap(([group, views]) => Object.keys(views).map(method => `${group}.${method}`));
    expect(adapter.sort()).toEqual(cases.map(([group, method]) => `${group}.${method}`).sort());
  });
});

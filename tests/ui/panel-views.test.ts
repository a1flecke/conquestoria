// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { GameState } from '@/core/types';
import type { KnowledgePanelViews } from '@/app/ports';
import { panelViews } from '@/ui/panel-views';
import { createPacingDebugPanel } from '@/ui/pacing-debug-panel';
import { createBestiaryPanel } from '@/ui/bestiary-panel';
import { createHallOfFamePanel } from '@/ui/hall-of-fame-panel';
import { createWonderAtlasPanel } from '@/ui/wonder-atlas-panel';
import { createNotificationLogPanel } from '@/ui/notification-log-panel';
import { createCouncilPanel } from '@/ui/council-panel';
import { createTechPanel } from '@/ui/tech-panel';

vi.mock('@/ui/pacing-debug-panel', () => ({ createPacingDebugPanel: vi.fn() }));
vi.mock('@/ui/bestiary-panel', () => ({ createBestiaryPanel: vi.fn() }));
vi.mock('@/ui/hall-of-fame-panel', () => ({ createHallOfFamePanel: vi.fn() }));
vi.mock('@/ui/wonder-atlas-panel', () => ({ createWonderAtlasPanel: vi.fn() }));
vi.mock('@/ui/notification-log-panel', () => ({ createNotificationLogPanel: vi.fn() }));
vi.mock('@/ui/council-panel', () => ({ createCouncilPanel: vi.fn() }));
vi.mock('@/ui/tech-panel', () => ({ createTechPanel: vi.fn() }));

// Each port opener must hand its arguments to the panel unchanged and return the panel it built.
describe('the UI adapter for the PanelViews port (#2056 B4)', () => {
  const container = document.createElement('div');
  const state = { turn: 7 } as unknown as GameState;
  const callbacks = { onClose: () => {} };

  const cases: Array<[keyof KnowledgePanelViews, (...args: never[]) => unknown, unknown[]]> = [
    ['pacingDebug', createPacingDebugPanel, [container, state]],
    ['bestiary', createBestiaryPanel, [container, [], callbacks]],
    ['hallOfFame', createHallOfFamePanel, [container, [], callbacks, []]],
    ['wonderAtlas', createWonderAtlasPanel, [container, state, callbacks]],
    ['notificationLog', createNotificationLogPanel, [[], callbacks]],
    ['council', createCouncilPanel, [container, state, callbacks]],
    ['tech', createTechPanel, [container, state, callbacks]],
  ];

  it.each(cases)('knowledge.%s forwards to its panel factory', (method, factory, args) => {
    const built = document.createElement('div');
    vi.mocked(factory).mockReturnValueOnce(built as never);
    const open = panelViews.knowledge[method] as (...a: unknown[]) => unknown;
    expect(open(...args)).toBe(built);
    expect(factory).toHaveBeenCalledWith(...args);
  });

  it('covers every knowledge opener', () => {
    expect(Object.keys(panelViews.knowledge).sort()).toEqual(cases.map(([method]) => method).sort());
  });
});

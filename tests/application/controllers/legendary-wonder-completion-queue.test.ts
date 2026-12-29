// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { getWonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';
import type { LegendaryWonderCompletionCeremonyItem } from '@/application/view-models/wonders/legendary-wonder-completion-presentation';
import type { LegendaryWonderCompletionCeremonyAction } from '@/application/panel-views-port';
import { createLegendaryWonderCompletionQueue } from '@/application/controllers/legendary-wonder-completion-queue';
import { panelViews } from '@/adapters/ui/panel-views';

function item(overrides: Partial<LegendaryWonderCompletionCeremonyItem> = {}): LegendaryWonderCompletionCeremonyItem {
  return {
    title: 'Legendary Wonder Completed',
    civId: 'player',
    cityId: 'city-river',
    wonderId: 'oracle-of-delphi',
    turnCompleted: 42,
    name: 'Oracle of Delphi',
    cityName: 'city-river',
    achievementLine: 'city-river has completed a work that will shape its legacy.',
    rewardSummary: '+60 research immediately',
    rewardActiveLabel: 'Reward active',
    visual: getWonderVisualDefinition('oracle-of-delphi'),
    ...overrides,
  };
}

describe('legendary-wonder-completion-queue', () => {
  it('waits for action settlement and blocking UI before presenting', () => {
    let blocked = true;
    const present = vi.fn(() => Promise.resolve('continue' as const));
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => blocked,
      reducedMotion: () => false,
      openCity: vi.fn(),
      openJournal: vi.fn(),
      present,
    });

    queue.enqueue(item());
    queue.notifyActionSettled();
    expect(present).not.toHaveBeenCalled();

    blocked = false;
    queue.pump();
    expect(present).toHaveBeenCalledTimes(1);
  });

  it('opens city or journal after the ceremony resolves', async () => {
    const calls: string[] = [];
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity: cityId => calls.push(`city:${cityId}`),
      openJournal: (cityId, wonderId) => calls.push(`journal:${cityId}:${wonderId}`),
      present: () => Promise.resolve('open-journal'),
    });

    queue.enqueue(item());
    queue.notifyActionSettled();
    await Promise.resolve();

    expect(calls).toEqual(['journal:city-river:oracle-of-delphi']);

    const cityQueue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity: cityId => calls.push(`city:${cityId}`),
      openJournal: vi.fn(),
      present: () => Promise.resolve('open-city'),
    });
    cityQueue.enqueue(item({ turnCompleted: 43 }));
    cityQueue.notifyActionSettled();
    await Promise.resolve();

    expect(calls).toContain('city:city-river');
  });

  it('does not present wrong-viewer items represented by null presentation output', () => {
    const present = vi.fn(() => Promise.resolve('continue' as const));
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity: vi.fn(),
      openJournal: vi.fn(),
      present,
    });

    queue.enqueue(null);
    queue.notifyActionSettled();

    expect(present).not.toHaveBeenCalled();
  });

  it('deduplicates repeat enqueue for the same civ/wonder/turn', () => {
    const present = vi.fn(() => Promise.resolve('continue' as LegendaryWonderCompletionCeremonyAction));
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity: vi.fn(),
      openJournal: vi.fn(),
      present,
    });

    queue.enqueue(item());
    queue.enqueue(item());
    queue.notifyActionSettled();

    expect(queue.pendingCount()).toBe(0);
    expect(present).toHaveBeenCalledTimes(1);
  });

  it('clear() drops pending completions so they never surface after a later unblock', () => {
    const present = vi.fn(() => Promise.resolve('continue' as const));
    let blocked = true;
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => blocked,
      reducedMotion: () => false,
      openCity: vi.fn(),
      openJournal: vi.fn(),
      present,
    });

    queue.enqueue(item());
    queue.notifyActionSettled();
    expect(present).not.toHaveBeenCalled();

    queue.clear();
    blocked = false;
    queue.pump();

    expect(present).not.toHaveBeenCalled();
    expect(queue.pendingCount()).toBe(0);
  });

  it('clear() does not un-dedupe a completion that already finished playing before the clear', async () => {
    const present = vi.fn(() => Promise.resolve('continue' as const));
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity: vi.fn(),
      openJournal: vi.fn(),
      present,
    });

    queue.enqueue(item());
    queue.notifyActionSettled();
    await Promise.resolve();
    await Promise.resolve();
    expect(present).toHaveBeenCalledTimes(1);

    queue.clear();
    queue.enqueue(item());
    queue.notifyActionSettled();

    expect(present).toHaveBeenCalledTimes(1);
  });

  it('ignores stale ceremony completion callbacks after reset()', async () => {
    let resolveCeremony!: (action: LegendaryWonderCompletionCeremonyAction) => void;
    const openCity = vi.fn();
    const openJournal = vi.fn();
    const queue = createLegendaryWonderCompletionQueue({
      container: document.body,
      views: panelViews.ceremonies,
      isInteractionBlocked: () => false,
      reducedMotion: () => false,
      openCity,
      openJournal,
      present: () => new Promise(resolve => { resolveCeremony = resolve; }),
    });

    queue.enqueue(item());
    queue.notifyActionSettled();
    queue.reset();

    resolveCeremony('open-city');
    await Promise.resolve();
    await Promise.resolve();

    expect(openCity).not.toHaveBeenCalled();
    expect(openJournal).not.toHaveBeenCalled();
  });
});

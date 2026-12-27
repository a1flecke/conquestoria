import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createGameSession } from '@/application/game-session';
import type { GameSessionDevHarnessContext } from '@/application/controllers/game-session-controller';
import { createDevHarness } from '@/adapters/devtools/e2e-dev-harness';
import { devPanelKit } from '@/adapters/ui/dev-panel-kit';
import { createFakeSaveRepository } from '../../helpers/fake-save-repository';
import { simTimeout } from '../../helpers/sim-timeout';

// Entering a scenario builds a whole new game (and loads the scenario modules): 2.6 s solo at load ~15 (#608).
const SCENARIO_ENTRY_SOLO_MS = 2_700;

const devHarness = createDevHarness({ saves: createFakeSaveRepository(), kit: devPanelKit });

// Vitest runs with import.meta.env.DEV true and MODE 'test', so the scenario branch is live and the
// e2e autosave branch is not: the same split a plain `yarn dev` page has.
function context(): GameSessionDevHarnessContext {
  return {
    session: createGameSession(),
    bus: new EventBus(),
    uiLayer: {} as HTMLElement,
    getElementById: () => null,
    loadAutosave: vi.fn().mockResolvedValue(undefined),
    enterCampaign: vi.fn().mockResolvedValue(undefined),
    enterSoloCampaign: vi.fn().mockResolvedValue(undefined),
    centerOn: vi.fn(),
    selectUnit: vi.fn(),
    getVisibleHexCopies: () => [],
    getCityBadgeSlots: () => [],
  };
}

describe('devHarness.enterRequestedCampaign (#846, #2056 B4)', () => {
  it('enters nothing when the page asks for no scenario', async () => {
    const ctx = context();

    await expect(devHarness.enterRequestedCampaign(ctx, '')).resolves.toBeUndefined();
    expect(ctx.enterCampaign).not.toHaveBeenCalled();
    expect(ctx.enterSoloCampaign).not.toHaveBeenCalled();
  });

  it('enters a named scenario under its own title, with no extra victory section', async () => {
    const ctx = context();

    const entry = await devHarness.enterRequestedCampaign(ctx, '?scenario=undefended-enemy-city');

    expect(entry).toEqual({});
    expect(ctx.enterCampaign).toHaveBeenCalledTimes(1);
    expect(fixtureValue(vi.mocked(ctx.enterCampaign).mock.calls[0])[1]).toBe('Scenario: undefended-enemy-city');
  }, simTimeout(SCENARIO_ENTRY_SOLO_MS));

  it('refuses an unknown scenario, naming the known ones, and enters nothing', async () => {
    const ctx = context();

    await expect(devHarness.enterRequestedCampaign(ctx, '?scenario=not-a-real-scenario'))
      .rejects.toThrow(/Unknown scenario "not-a-real-scenario"\. Known scenarios: .*undefended-enemy-city/);
    expect(ctx.enterCampaign).not.toHaveBeenCalled();
  });

  it('does not treat an inherited property name as a scenario', async () => {
    const ctx = context();

    await expect(devHarness.enterRequestedCampaign(ctx, '?scenario=toString')).rejects.toThrow(/Unknown scenario "toString"/);
    expect(ctx.enterCampaign).not.toHaveBeenCalled();
  });

  it('leaves the e2e autosave entry to the e2e build', async () => {
    const ctx = context();

    await expect(devHarness.enterRequestedCampaign(ctx, '?e2e=autosave')).resolves.toBeUndefined();
    expect(ctx.loadAutosave).not.toHaveBeenCalled();
    expect(ctx.enterSoloCampaign).not.toHaveBeenCalled();
  });
});

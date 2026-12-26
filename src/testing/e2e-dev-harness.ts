import { requireIndex } from '@/systems/record-entry';
/**
 * The developer and browser-test campaign entries (#2056 B4): the `?scenario=` loader (#846) and the
 * exact-autosave e2e entry. `GameSessionController` asks this harness whether the page requested one of
 * them before it shows the start panel; it never imports this module. `main.ts` hands it over only in a
 * dev or e2e build, so production bundles none of it.
 *
 * Each branch keeps its own build-time gate and dynamic imports: the e2e build (`DEV` false) carries no
 * scenario code, and a plain `yarn dev` carries no e2e runtime until a test page asks for it.
 */
import type { GameSessionDevHarness, GameSessionDevHarnessContext, GameSessionDevEntry } from '@/app/controllers/game-session-controller';
import type { FreightReplayTools } from '@/testing/freight-replay-panel';
import { isGeographicMapScript, loadGeoMapData } from '@/systems/geo-map-data';

async function enterRequestedScenario(
  tools: FreightReplayTools, ctx: GameSessionDevHarnessContext, search: string,
): Promise<GameSessionDevEntry | undefined> {
  const scenarioName = new URLSearchParams(search).get('scenario');
  if (!scenarioName) return undefined;
  const { SCENARIOS } = await import('@/engine/setup/scenarios');
  if (!Object.hasOwn(SCENARIOS, scenarioName)) {
    throw new Error(`Unknown scenario "${scenarioName}". Known scenarios: ${Object.keys(SCENARIOS).join(', ')}`);
  }
  const definition = requireIndex(SCENARIOS, scenarioName);
  const { buildScenario } = await import('@/engine/setup/scenario-builder');
  // #1456: a scenario on a geographic map needs that map's data loaded before the sync builder runs.
  const scenarioScript = definition.base.config.mapScript;
  if (isGeographicMapScript(scenarioScript)) await loadGeoMapData(scenarioScript);
  const baseline = buildScenario(definition);
  const freightStep = definition.steps.find(step => step.kind === 'freight-replay' || step.kind === 'freight-coast');
  if (!freightStep) {
    await ctx.enterCampaign(baseline, `Scenario: ${definition.name}`);
    return {};
  }
  const { getCoastStudySite, getFreightVictoryProgress, mountFreightReplayPanel } = await import('@/testing/freight-replay-panel');
  const { resumeFreightReplay } = await import('@/app/freight-replay-actions');
  const site = freightStep.kind === 'freight-coast'
    ? getCoastStudySite(freightStep.coast)
    : undefined;
  const replay = await resumeFreightReplay(tools.saves, scenarioName, baseline);
  const playthroughId = replay.playthroughId;
  await ctx.enterCampaign(replay, baseline.gameTitle ?? definition.name);
  const toolbar = ctx.getElementById('utility-toolbar');
  if (toolbar) {
    mountFreightReplayPanel(tools, ctx.uiLayer, toolbar, ctx.session, ctx.bus, {
      center: coord => ctx.centerOn(coord),
      selectTrader: id => ctx.selectUnit(id),
    }, site);
  }
  return {
    victoryProgress: (state, viewerId) => playthroughId && state.playthroughId === playthroughId
      ? getFreightVictoryProgress(state, viewerId, site)
      : undefined,
  };
}

async function enterRequestedE2EAutosave(ctx: GameSessionDevHarnessContext, search: string): Promise<GameSessionDevEntry | undefined> {
  const { isExactAutosaveE2ERequest } = await import('@/testing/e2e-mode');
  if (!isExactAutosaveE2ERequest(import.meta.env.MODE, search)) return undefined;
  const { installE2ERuntime } = await import('@/testing/e2e-runtime');
  await installE2ERuntime({
    loadAutosave: ctx.loadAutosave,
    enterSoloCampaign: ctx.enterSoloCampaign,
    getVisibleHexCopies: ctx.getVisibleHexCopies,
    getCityBadgeSlots: ctx.getCityBadgeSlots,
  });
  return {};
}

/** `tools` are the adapters the freight replay draws and saves with, from `main.ts`. */
export const createDevHarness = (tools: FreightReplayTools): GameSessionDevHarness => ({
  async enterRequestedCampaign(ctx, search) {
    // import.meta.env.DEV is a Vite compile-time constant (true for `vite`/`vite dev`, false for
    // `vite build`), distinct from MODE === 'e2e' below: the scenario loader is reachable under plain
    // `yarn dev`, not only the Playwright test build.
    if (import.meta.env.DEV) {
      const scenario = await enterRequestedScenario(tools, ctx, search);
      if (scenario) return scenario;
    }
    if (import.meta.env.MODE === 'e2e') {
      const autosave = await enterRequestedE2EAutosave(ctx, search);
      if (autosave) return autosave;
    }
    return undefined;
  },
});

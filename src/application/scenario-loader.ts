/** The developer `?scenario=` entry (#846): builds the named scenario's starting campaign. Dev builds only. */
import { buildDevScenario } from '@/engine/setup/dev-scenario-builder';
import { SCENARIOS } from '@/engine/setup/scenarios';
import { isGeographicMapScript, loadGeoMapData } from '@/domain/world';
import { requireIndex } from '@/kernel/record-entry';

export async function loadScenario(scenarioName: string) {
  if (!Object.hasOwn(SCENARIOS, scenarioName)) {
    throw new Error(`Unknown scenario "${scenarioName}". Known scenarios: ${Object.keys(SCENARIOS).join(', ')}`);
  }
  const definition = requireIndex(SCENARIOS, scenarioName);
  // #1456: a scenario on a geographic map needs that map's data loaded before the sync builder runs.
  const scenarioScript = definition.base.config.mapScript;
  if (isGeographicMapScript(scenarioScript)) await loadGeoMapData(scenarioScript);
  return { definition, baseline: buildDevScenario(definition) };
}

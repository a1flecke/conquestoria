/**
 * #1069 — equivalence tests for `computeResearchScoringBaseline` /
 * `getMarginalCivResearchGain`'s baseline-accelerated fast path against the original,
 * always-correct full recompute (the same function called with no baseline). See
 * docs/superpowers/specs/2026-09-15-issue-1069-ai-round-perf-design.md §5b for the cache-validity
 * proof this pins.
 */
import { describe, expect, it, vi } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import * as resourceSystem from '@/domain/cities/city-yields.queries';
import { getNetworkCityYieldBonus } from '@/domain/networks/network-bonuses.queries';
import {
  computeResearchScoringBaseline,
  getMarginalCivResearchGain,
} from '@/domain/economy/research-output.queries';
import { owned, ownedAutonomy } from '../helpers/owned-state';

const CIV = 'player';
const ORDINARY_BUILDING = 'library'; // techRequired: 'writing', no nationalProject flag
const NATIONAL_PROJECT_BUILDING = 'tribal_muster_ground'; // techRequired: 'stone-weapons', uniquePerEmpire

function multiCityState() {
  const state = createNewGame(CIV, 'issue-1069-research-baseline', 'small');
  const civ = owned(state.civilizations, CIV);
  state.units = {};
  state.cities = {};
  civ.units = [];
  civ.cities = [];
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.owner = null;
  }
  owned(civ, 'techState').completed = ['writing', 'stone-weapons'];

  const cityIds: string[] = [];
  const positions = [{ q: 0, r: 0 }, { q: 4, r: 0 }, { q: 0, r: 4 }];
  for (const [index, position] of positions.entries()) {
    const city = foundCity(CIV, position, state.map, state.idCounters);
    city.id = `city-${index + 1}`;
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    cityIds.push(city.id);
  }
  return { state, civ, cityIds };
}

describe('#1069 -- research scoring baseline equivalence', () => {
  it('fast path (with baseline) matches the full recompute (without baseline) for every real building candidate', () => {
    const { state, civ } = multiCityState();
    const baseline = computeResearchScoringBaseline(state, CIV);
    expect(baseline.networkGovernanceBonusActive).toBe(false);

    for (const cityId of civ.cities) {
      for (const buildingId of Object.keys(BUILDINGS)) {
        const full = getMarginalCivResearchGain(state, CIV, cityId, buildingId);
        const fast = getMarginalCivResearchGain(state, CIV, cityId, buildingId, baseline);
        expect(fast, `city=${cityId} building=${buildingId}`).toBe(full);
      }
    }
  });

  it('falls back to a full per-city rescan (not the 1-city patch) for a unique national-project building candidate', () => {
    const { state, civ } = multiCityState();
    const cityId = civ.cities[0]!;

    // When no city converts idle production to science, a civ-wide production national project
    // cannot change any city's projected science — skip the O(cities) rescan cleanly.
    const noIdleBaseline = computeResearchScoringBaseline(state, CIV);
    const noIdleSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    const noIdleFast = getMarginalCivResearchGain(state, CIV, cityId, NATIONAL_PROJECT_BUILDING, noIdleBaseline);
    const noIdleCalls = noIdleSpy.mock.calls.length;
    noIdleSpy.mockRestore();
    expect(noIdleFast).toBe(getMarginalCivResearchGain(state, CIV, cityId, NATIONAL_PROJECT_BUILDING));
    expect(noIdleCalls).toBe(0);

    // When a city IS on idle-science conversion, a production-boosting unique national project
    // shifts that city's idleScienceBonus and must fall back to the full per-city rescan.
    owned(state.cities, civ.cities[1]!).idleProduction = 'science';
    const baseline = computeResearchScoringBaseline(state, CIV);

    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    const fast = getMarginalCivResearchGain(state, CIV, cityId, NATIONAL_PROJECT_BUILDING, baseline);
    const fastCalls = yieldSpy.mock.calls.length;
    yieldSpy.mockRestore();

    const full = getMarginalCivResearchGain(state, CIV, cityId, NATIONAL_PROJECT_BUILDING);
    expect(fast).toBe(full);
    expect(fastCalls).toBe(civ.cities.length);
  });

  it('the fast path skips the O(cities) rescan for an ordinary (non-national-project) building', () => {
    const { state, civ } = multiCityState();
    const baseline = computeResearchScoringBaseline(state, CIV);
    const cityId = civ.cities[0]!;

    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING, baseline);
    const fastCalls = yieldSpy.mock.calls.length;
    yieldSpy.mockRestore();

    // exactly one city projection (one `addCityStructureYields` call) -- the modified city's "after" projection. "before"
    // costs zero calls (served entirely by the cached baseline.cityScience).
    expect(fastCalls).toBe(1);
  });

  it('#2303 reuses the land yields of the baseline for a building that moves no worked tile', () => {
    const { state, civ } = multiCityState();
    const baseline = computeResearchScoringBaseline(state, CIV);
    const cityId = civ.cities[0]!;

    const landSpy = vi.spyOn(resourceSystem, 'calculateCityLandYields');
    const fast = getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING, baseline);
    const landCalls = landSpy.mock.calls.length;
    landSpy.mockRestore();

    expect(landCalls).toBe(0);
    expect(fast).toBe(getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING));
    expect(fast, 'fixture sanity: the building must change science').toBeGreaterThan(0);
  });

  it('the no-baseline call costs 2x the rescan (before AND after both full O(cities) scans)', () => {
    const { state, civ } = multiCityState();
    const cityId = civ.cities[0]!;

    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING);
    const calls = yieldSpy.mock.calls.length;
    yieldSpy.mockRestore();

    expect(calls).toBe(2 * civ.cities.length);
  });

  // The slowest rounds of the long campaigns were empires with both of these: every candidate rescanned them (#2310).
  it('matches the full recompute under network governance and running network plans, for a few cities per candidate', () => {
    const { state, civ, cityIds } = multiCityState();
    owned(civ, 'techState').completed.push('network-governance', 'classical-music-form', 'genomics');
    const [first, second, third] = cityIds;
    owned(state.cities, first!).buildings.push('data_center');
    owned(state.cities, second!).buildings.push('library');
    owned(state.cities, third!).idleProduction = 'science';
    for (const [index, [source, target]] of [[first, second], [second, third]].entries()) {
      ownedAutonomy(state, CIV).plans[`network-plan-${index}`] = {
        id: `network-plan-${index}`, ownerCivId: CIV, definitionId: 'research-mesh',
        source: { kind: 'city', cityId: source! }, target: { kind: 'city', cityId: target! },
        status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
      };
    }
    const baseline = computeResearchScoringBaseline(state, CIV);
    const lowest = new Set<string>();
    for (const cityId of cityIds) {
      for (const buildingId of Object.keys(BUILDINGS)) {
        const full = getMarginalCivResearchGain(state, CIV, cityId, buildingId);
        expect(getMarginalCivResearchGain(state, CIV, cityId, buildingId, baseline), `${cityId} ${buildingId}`).toBe(full);
        if (full > 0) lowest.add(cityId);
      }
    }
    expect(lowest.size, 'fixture sanity: a building helps in every city').toBe(3);

    // A bigger empire costs a candidate no more: its own city twice, and the two between which the bonus moves.
    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    getMarginalCivResearchGain(state, CIV, third!, ORDINARY_BUILDING, baseline);
    expect(yieldSpy.mock.calls.length).toBeLessThanOrEqual(4);
    yieldSpy.mockRestore();
  });

  it('matches the full recompute when the civ has an active network-governance bonus', () => {
    const { state, civ } = multiCityState();
    owned(civ, 'techState').completed.push('network-governance');
    const baseline = computeResearchScoringBaseline(state, CIV);
    expect(baseline.networkGovernanceBonusActive).toBe(true);
    const cityId = civ.cities[0]!;

    const fast = getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING, baseline);
    const full = getMarginalCivResearchGain(state, CIV, cityId, ORDINARY_BUILDING);
    expect(fast).toBe(full);
  });

  // Sol review finding: `getNetworkCityYieldBonus` (called per-city inside `projectOneCityScience`)
  // checks `hasLiveCitySource`, which reads a network-infrastructure plan's SOURCE city's
  // `.buildings` -- a DIFFERENT city than the one being scored when the plan is sourced from one
  // city and targets/links another. `research-mesh` is exactly this shape (sourced from a city
  // with `network_operations_center`/`data_center`, boosts a linked city's science 5-8%) and the
  // AI itself creates these plans (`ai-network-planning.ts`). Scoring the SOURCE building for the
  // source city must not silently miss the linked city's science change.
  it('positive control: an active city-sourced research-mesh plan genuinely changes a linked city\'s science once the source building exists', () => {
    // Isolated proof the underlying mechanism is real, not just theoretical -- same pattern as
    // the existing `getNetworkCityYieldBonus` coverage in network-bonuses.queries.test.ts,
    // with a large synthetic base so the 5%-of-base bonus is visible regardless of this fixture's
    // small real yields.
    const { state, civ } = multiCityState();
    const [sourceCityId, linkedCityId] = civ.cities;
    ownedAutonomy(state, CIV).plans['network-plan-1'] = {
      id: 'network-plan-1', ownerCivId: CIV, definitionId: 'research-mesh',
      source: { kind: 'city', cityId: sourceCityId! },
      target: { kind: 'city', cityId: linkedCityId! },
      status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };
    const bonusBeforeSourceBuilding = getNetworkCityYieldBonus(state, linkedCityId!, { production: 0, science: 100 });
    const withSourceBuilding: typeof state = {
      ...state,
      cities: { ...state.cities, [sourceCityId!]: { ...state.cities[sourceCityId!]!, buildings: ['network_operations_center'] } },
    };
    const bonusAfterSourceBuilding = getNetworkCityYieldBonus(withSourceBuilding, linkedCityId!, { production: 0, science: 100 });
    expect(bonusBeforeSourceBuilding.science).toBe(0);
    expect(bonusAfterSourceBuilding.science).toBeGreaterThan(0);
  });

  // Sol review finding: `getNetworkCityYieldBonus` (called per-city inside `projectOneCityScience`)
  // checks `hasLiveCitySource`, which reads a network-infrastructure plan's SOURCE city's
  // `.buildings` -- a DIFFERENT city than the one being scored when the plan is sourced from one
  // city and targets/links another (proven live above). The AI itself creates these plans
  // (`ai-network-planning.ts`). Scoring the SOURCE building for the source city must not silently
  // miss the linked city's science change by patching only the source city's cached entry.
  it('falls back to the full recompute for the building that starts a plan, which changes a linked city\'s science', () => {
    const { state, civ } = multiCityState();
    const [sourceCityId, linkedCityId] = civ.cities;
    ownedAutonomy(state, CIV).plans['network-plan-1'] = {
      id: 'network-plan-1', ownerCivId: CIV, definitionId: 'research-mesh',
      source: { kind: 'city', cityId: sourceCityId! },
      target: { kind: 'city', cityId: linkedCityId! },
      status: 'active', createdTurn: 1, nextResolutionTurn: 1, warnedTurn: null,
    };
    // research-mesh's bonus is 5% of the linked city's own RAW (pre-bonus) science, floored --
    // this minimal fixture's real science is too small for that to move by a whole point, which
    // would make the divergence this test guards against invisible regardless of whether the fix
    // is present. Force a large, uniform base science for every city (same value fed to both the
    // "before" full scan and the "after" 1-city patch) so a 5% swing is unmistakably >= 1.
    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields').mockReturnValue({
      food: 0, production: 0, gold: 0, science: 100,
    });
    const baseline = computeResearchScoringBaseline(state, CIV);

    const fast = getMarginalCivResearchGain(state, CIV, sourceCityId!, 'network_operations_center', baseline);
    const full = getMarginalCivResearchGain(state, CIV, sourceCityId!, 'network_operations_center');
    yieldSpy.mockRestore();
    expect(full, 'fixture sanity: the candidate building must actually move the linked city\'s science').toBeGreaterThan(0);
    expect(fast, 'fast path must match the full recompute, not silently miss the linked city').toBe(full);
  });

  it('short-circuits inert non-science buildings with no city projection while preserving tech-modified buildings', () => {
    const { state, civ } = multiCityState();
    owned(civ, 'techState').completed.push('classical-music-form');
    const baseline = computeResearchScoringBaseline(state, CIV);
    const cityId = civ.cities[0]!;

    const yieldSpy = vi.spyOn(resourceSystem, 'addCityStructureYields');
    const wallsFast = getMarginalCivResearchGain(state, CIV, cityId, 'walls', baseline);
    const wallsCalls = yieldSpy.mock.calls.length;
    yieldSpy.mockRestore();

    expect(wallsCalls).toBe(0);
    expect(wallsFast).toBe(getMarginalCivResearchGain(state, CIV, cityId, 'walls'));

    // Culture buildings gain +1 science via classical-music-form and must not be skipped.
    const monumentFast = getMarginalCivResearchGain(state, CIV, cityId, 'monument', baseline);
    const monumentFull = getMarginalCivResearchGain(state, CIV, cityId, 'monument');
    expect(monumentFast).toBe(monumentFull);
  });
});

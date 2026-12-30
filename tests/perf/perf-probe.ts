/**
 * #1007 — machine-independent work counters, ZERO production instrumentation.
 *
 * `withPerfProbe(fn)` installs `vi.spyOn` wrappers on a curated set of already-
 * exported functions / prototype methods, runs `fn`, restores every spy it made,
 * and returns integer counts. Each spy *calls through* to the real implementation
 * (`this` preserved), so it changes wall-clock only — never behaviour.
 *
 * These counts are the algorithmic-regression signal: same seed ⇒ same
 * operations ⇒ identical counts. A count that varies run-to-run is a
 * non-deterministic operation and is disqualified as a gate.
 *
 * NOT under `src/`. `tests/scripts/perf-isolation.test.ts` asserts production
 * code never imports vitest, uses `vi.*`, or references `tests/perf`.
 */
import { vi, type MockInstance } from 'vitest';
import { BinaryHeap } from '@/kernel/binary-heap';
import * as pathfinding from '@/domain/units/pathfinding.queries';
import * as battleForecast from '@/domain/combat/battle-forecast.queries';
import * as killChain from '@/engine/ai/ai-kill-chain';
import * as legality from '@/domain/units/movement-legality.queries';
import * as fogOfWar from '@/domain/visibility/sight.commands';
import * as resourceSystem from '@/domain/cities/city-yields.queries';
import * as economySystem from '@/domain/economy/economy.queries';
import * as roadNetwork from '@/domain/units/road-network.queries';

export interface PerfCounts {
  /** whole-`GameState` `structuredClone(...)` calls (arg has `.civilizations`, `.units`, `.map`) */
  structuredCloneWholeState: number;
  /** approximate serialized volume (`JSON.stringify(arg).length`) of those whole-state clones (#1235) */
  structuredCloneWholeStateBytes: number;
  /** those whole-state clones attributed to their first caller outside this probe (#1235, informational) */
  structuredCloneWholeStateBySite: Record<string, number>;
  /** approximate serialized volume of those clones attributed to each caller (#1330, informational) */
  structuredCloneWholeStateBytesBySite: Record<string, number>;
  /** `BinaryHeap.prototype.pop` calls — A* node examinations across every `findPath` */
  heapPops: number;
  /** `BinaryHeap.prototype.push` calls — A* node relaxations */
  heapPushes: number;
  /** `getBlockingMapEntityAt` calls — per-coordinate `Object.values(state.cities).find(...)` scans */
  blockingEntityAtCalls: number;
  /** `getBlockingMapEntitiesByHex` calls — canonical per-unit blocker-map builds */
  blockingMapEntityLookupBuilds: number;
  /** `findPath` calls (cross-module; internal `findPathToCity`→`findPath` is only in `heapPops`) */
  pathQueries: number;
  /**
   * #1837 — per-search cost, independent of how many or how long the searches are:
   * heap pops spent inside the `findPath` calls that returned a route, and those routes' total steps.
   */
  routedSearchPops: number;
  routedSearchSteps: number;
  /** heap pops spent inside the `findPath` calls that found no route, and how many there were */
  failedSearchPops: number;
  failedSearches: number;
  /** failed `findPath` heap pops and call counts attributed to their caller frame (#1956, informational) */
  failedSearchPopsBySite: Record<string, number>;
  failedSearchesBySite: Record<string, number>;
  /** `updateVisibility` calls — full fog recomputations */
  visibilityPasses: number;
  /** `calculateCityYields` calls — per-city economic recompute */
  cityYieldCalls: number;
  /** `calculateCityYields` calls attributed to their caller frame (#1956, informational) */
  cityYieldCallsBySite: Record<string, number>;
  /** `calculateCityLandYields` calls from outside `calculateCityYields` (#2303): the worked-tile loop on its own. */
  cityLandYieldCalls: number;
  /** `calculateCivEconomy` calls — whole-empire economy projection (#1235) */
  civEconomyCalls: number;
  /** those `calculateCivEconomy` calls attributed to their caller frame (#1320, informational) */
  civEconomyCallsBySite: Record<string, number>;
  /** `projectCivGrossGold` calls — whole-empire gross-gold projection (#1235) */
  projectedGrossGoldCalls: number;
  /** `getEconomyStatusForCiv` calls — whole-empire economy-status projection (#1235) */
  economyStatusCalls: number;
  /** `getCitiesConnectedToCapital` calls — capital connectivity BFS (#1235) */
  roadConnectivityCalls: number;
  /** `canConnectCityToCapitalByOwnedRoad` calls — owned-road connection BFS (#1235) */
  ownedRoadConnectivityCalls: number;
  /** `getOwnedRoadTileCount` calls — full-map owned-road tile scan (#1235) */
  ownedRoadTileScans: number;
  /** `forecastCombat` and `sampleCombat` calls — the fights an AI weighs before it gives an order (#2308) */
  combatForecasts: number;
  /** `bestChain` calls — targets searched for the best joint attack on them (#2308) */
  jointAttackSearches: number;
}

function emptyCounts(): PerfCounts {
  return {
    structuredCloneWholeState: 0,
    structuredCloneWholeStateBytes: 0,
    structuredCloneWholeStateBySite: {},
    structuredCloneWholeStateBytesBySite: {},
    heapPops: 0,
    heapPushes: 0,
    blockingEntityAtCalls: 0,
    blockingMapEntityLookupBuilds: 0,
    pathQueries: 0,
    routedSearchPops: 0,
    routedSearchSteps: 0,
    failedSearchPops: 0,
    failedSearches: 0,
    failedSearchPopsBySite: {},
    failedSearchesBySite: {},
    visibilityPasses: 0,
    cityYieldCalls: 0,
    cityYieldCallsBySite: {},
    cityLandYieldCalls: 0,
    civEconomyCalls: 0,
    civEconomyCallsBySite: {},
    projectedGrossGoldCalls: 0,
    economyStatusCalls: 0,
    roadConnectivityCalls: 0,
    ownedRoadConnectivityCalls: 0,
    ownedRoadTileScans: 0,
    combatForecasts: 0,
    jointAttackSearches: 0,
  };
}

function isWholeState(value: unknown): boolean {
  return (
    !!value
    && typeof value === 'object'
    && 'civilizations' in value
    && 'units' in value
    && 'map' in value
  );
}

/**
 * #1235 — deterministic approximate serialized volume of a whole-state clone.
 * `JSON.stringify(...).length` (the issue's suggested proxy), guarded so an
 * unserializable argument can never make the instrumentation change behaviour.
 */
function approximateStateBytes(value: unknown): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

/**
 * #1235/#1320 — the first caller frame outside this probe, normalized to a
 * repo-ish path, for the informational "where the work is" attribution. Used
 * for whole-state clones and `calculateCivEconomy` calls. Never part of a
 * budget; only labels the measured total.
 */
export function callSiteFromStack(stack = new Error().stack ?? ''): string {
  for (const line of stack.split('\n').slice(1)) {
    const match = line.match(/([^\s()]+\.(?:ts|tsx|js|mjs)):\d+:\d+/);
    if (!match) continue;
    const file = match[1]!;
    // Skip this probe module itself (but NOT `perf-probe.test.ts`), plus vitest's
    // own frames, so the first remaining frame is the real caller.
    if (/(?:^|\/)perf-probe\.(?:ts|tsx|js|mjs)$/.test(file)) continue;
    // A worktree name can contain "vitest". Only discard dependency paths
    // and Vitest virtual modules, never the caller's checkout directory.
    if (/(?:^|\/)node_modules\//.test(file) || file.startsWith('vitest:')) continue;
    const repoPath = file.match(/((?:src|tests|scripts)\/.*)$/);
    return repoPath ? repoPath[1]! : file;
  }
  return 'unknown';
}

let active = false;

export function withPerfProbe<T>(fn: () => T): { result: T; counts: PerfCounts } {
  if (active) {
    throw new Error('withPerfProbe does not support nesting — flatten the measured operation.');
  }
  active = true;

  const counts = emptyCounts();
  const spies: MockInstance[] = [];

  // --- prototype methods: preserve `this` ---
  const heapPopOrig = BinaryHeap.prototype.pop;
  spies.push(
    vi.spyOn(BinaryHeap.prototype, 'pop').mockImplementation(function (this: BinaryHeap<unknown>) {
      counts.heapPops += 1;
      return heapPopOrig.call(this);
    }),
  );
  const heapPushOrig = BinaryHeap.prototype.push;
  spies.push(
    vi.spyOn(BinaryHeap.prototype, 'push').mockImplementation(function (this: BinaryHeap<unknown>, value: unknown) {
      counts.heapPushes += 1;
      return heapPushOrig.call(this, value);
    }),
  );

  // --- global: bare `structuredClone(state)` in src ---
  const structuredCloneOrig = globalThis.structuredClone;
  spies.push(
    vi.spyOn(globalThis, 'structuredClone').mockImplementation((value: unknown, options?: unknown) => {
      if (isWholeState(value)) {
        const bytes = approximateStateBytes(value);
        counts.structuredCloneWholeState += 1;
        counts.structuredCloneWholeStateBytes += bytes;
        const site = callSiteFromStack();
        counts.structuredCloneWholeStateBySite[site] = (counts.structuredCloneWholeStateBySite[site] ?? 0) + 1;
        counts.structuredCloneWholeStateBytesBySite[site] = (counts.structuredCloneWholeStateBytesBySite[site] ?? 0) + bytes;
      }
      return (structuredCloneOrig as (v: unknown, o?: unknown) => unknown)(value, options);
    }),
  );

  // --- cross-module namespace spies: capture original before spying ---
  const blockingLookupOrig = legality.getBlockingMapEntitiesByHex;
  spies.push(
    vi.spyOn(legality, 'getBlockingMapEntitiesByHex').mockImplementation((...args: Parameters<typeof blockingLookupOrig>) => {
      counts.blockingMapEntityLookupBuilds += 1;
      return blockingLookupOrig(...args);
    }),
  );

  const blockingOrig = legality.getBlockingMapEntityAt;
  spies.push(
    vi.spyOn(legality, 'getBlockingMapEntityAt').mockImplementation((...args: Parameters<typeof blockingOrig>) => {
      counts.blockingEntityAtCalls += 1;
      return blockingOrig(...args);
    }),
  );

  const findPathOrig = pathfinding.findPath;
  spies.push(
    vi.spyOn(pathfinding, 'findPath').mockImplementation((...args: Parameters<typeof findPathOrig>) => {
      counts.pathQueries += 1;
      const popsBefore = counts.heapPops;
      const route = findPathOrig(...args);
      const pops = counts.heapPops - popsBefore;
      if (route) {
        counts.routedSearchPops += pops;
        counts.routedSearchSteps += route.length;
      } else {
        counts.failedSearchPops += pops;
        counts.failedSearches += 1;
        const site = callSiteFromStack();
        counts.failedSearchPopsBySite[site] = (counts.failedSearchPopsBySite[site] ?? 0) + pops;
        counts.failedSearchesBySite[site] = (counts.failedSearchesBySite[site] ?? 0) + 1;
      }
      return route;
    }),
  );

  const updateVisibilityOrig = fogOfWar.updateVisibility;
  spies.push(
    vi.spyOn(fogOfWar, 'updateVisibility').mockImplementation((...args: Parameters<typeof updateVisibilityOrig>) => {
      counts.visibilityPasses += 1;
      return updateVisibilityOrig(...args);
    }),
  );

  const cityYieldsOrig = resourceSystem.calculateCityYields;
  spies.push(
    vi.spyOn(resourceSystem, 'calculateCityYields').mockImplementation((...args: Parameters<typeof cityYieldsOrig>) => {
      counts.cityYieldCalls += 1;
      const site = callSiteFromStack();
      counts.cityYieldCallsBySite[site] = (counts.cityYieldCallsBySite[site] ?? 0) + 1;
      return cityYieldsOrig(...args);
    }),
  );

  const cityLandOrig = resourceSystem.calculateCityLandYields;
  spies.push(
    vi.spyOn(resourceSystem, 'calculateCityLandYields').mockImplementation((...args: Parameters<typeof cityLandOrig>) => {
      counts.cityLandYieldCalls += 1;
      return cityLandOrig(...args);
    }),
  );

  // #1235 — whole-empire economy projections.
  const civEconomyOrig = economySystem.calculateCivEconomy;
  spies.push(
    vi.spyOn(economySystem, 'calculateCivEconomy').mockImplementation((...args: Parameters<typeof civEconomyOrig>) => {
      counts.civEconomyCalls += 1;
      // #1320: attribute each call to its first caller frame outside this probe.
      const site = callSiteFromStack();
      counts.civEconomyCallsBySite[site] = (counts.civEconomyCallsBySite[site] ?? 0) + 1;
      return civEconomyOrig(...args);
    }),
  );

  const projectedGrossGoldOrig = economySystem.projectCivGrossGold;
  spies.push(
    vi.spyOn(economySystem, 'projectCivGrossGold').mockImplementation((...args: Parameters<typeof projectedGrossGoldOrig>) => {
      counts.projectedGrossGoldCalls += 1;
      return projectedGrossGoldOrig(...args);
    }),
  );

  const economyStatusOrig = economySystem.getEconomyStatusForCiv;
  spies.push(
    vi.spyOn(economySystem, 'getEconomyStatusForCiv').mockImplementation((...args: Parameters<typeof economyStatusOrig>) => {
      counts.economyStatusCalls += 1;
      return economyStatusOrig(...args);
    }),
  );

  // #1235 — road-network / BFS work.
  const roadConnectivityOrig = roadNetwork.getCitiesConnectedToCapital;
  spies.push(
    vi.spyOn(roadNetwork, 'getCitiesConnectedToCapital').mockImplementation((...args: Parameters<typeof roadConnectivityOrig>) => {
      counts.roadConnectivityCalls += 1;
      return roadConnectivityOrig(...args);
    }),
  );

  const ownedRoadConnectivityOrig = roadNetwork.canConnectCityToCapitalByOwnedRoad;
  spies.push(
    vi.spyOn(roadNetwork, 'canConnectCityToCapitalByOwnedRoad').mockImplementation((...args: Parameters<typeof ownedRoadConnectivityOrig>) => {
      counts.ownedRoadConnectivityCalls += 1;
      return ownedRoadConnectivityOrig(...args);
    }),
  );

  const ownedRoadTileCountOrig = roadNetwork.getOwnedRoadTileCount;
  spies.push(
    vi.spyOn(roadNetwork, 'getOwnedRoadTileCount').mockImplementation((...args: Parameters<typeof ownedRoadTileCountOrig>) => {
      counts.ownedRoadTileScans += 1;
      return ownedRoadTileCountOrig(...args);
    }),
  );

  // #2308 — fights weighed: what a unit risks on a tile, and what a blow does.
  const forecastOrig = battleForecast.forecastCombat;
  spies.push(
    vi.spyOn(battleForecast, 'forecastCombat').mockImplementation((...args: Parameters<typeof forecastOrig>) => {
      counts.combatForecasts += 1;
      return forecastOrig(...args);
    }),
  );
  const bestChainOrig = killChain.bestChain;
  spies.push(
    vi.spyOn(killChain, 'bestChain').mockImplementation((...args: Parameters<typeof bestChainOrig>) => {
      counts.jointAttackSearches += 1;
      return bestChainOrig(...args);
    }),
  );
  const sampleOrig = battleForecast.sampleCombat;
  spies.push(
    vi.spyOn(battleForecast, 'sampleCombat').mockImplementation((...args: Parameters<typeof sampleOrig>) => {
      counts.combatForecasts += 1;
      return sampleOrig(...args);
    }),
  );

  try {
    const result = fn();
    if (result instanceof Promise) {
      throw new Error(
        'withPerfProbe only measures SYNCHRONOUS operations — the spies restore before an '
        + 'async op resolves, so its counts would be garbage. Await the op outside the probe '
        + 'and measure a sync slice, or add async support here deliberately.',
      );
    }
    return { result, counts };
  } finally {
    for (const spy of spies) spy.mockRestore();
    active = false;
  }
}

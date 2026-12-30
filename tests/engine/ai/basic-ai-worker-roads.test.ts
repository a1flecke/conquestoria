import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { simTimeout } from '../../helpers/sim-timeout';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { City, GameState, HexCoord, HexTile } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { EventBus, published } from '@/kernel/event-bus';
import { processTurn } from '@/engine/turn/turn-manager';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { RESOURCE_DEFINITIONS } from '@/domain/resources/resource-definitions.catalog';
import { getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { applyWorkerAction } from '@/domain/units/worker-actions.commands';
import { getAvailableWorkerActions } from '@/domain/resources/worker-actions.queries';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { assignWorkerDevelopmentJobs, collectWorkerDevelopmentJobs, processWorkerDevelopment, WORKER_PATH_TRIALS } from '@/engine/ai/ai-worker-development';
import { calculateProjectedCityYields } from '@/domain/cities/city-output.queries';
import { removeUnits } from '@/domain/units/unit-removal.commands';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import * as pathfinding from '@/domain/units/pathfinding.queries';
import { foundCityInState } from '@/systems/city-founding-system';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy-war.commands';
import { chooseRoadBuilderUnit, getRoadBuildTarget } from '@/domain/units/road-network.queries';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { getAIStrategicRoles } from '@/domain/units/strategic-roles.queries';
import { owned } from '../../helpers/owned-state';

// Regression for a pre-existing bug found while implementing world-pressure MR4 (#530):
// no AIStrategicPlan ever declares a 'worker' required role (only
// frontline/ranged/capture/resource-expedition/naval-combat do, per every
// requiredRoles literal in ai-plan-portfolio.ts/ai-prepared-turn.ts), and 'worker' has
// no COMPATIBLE_ROLES fallback in ai-unit-assignment.ts either -- so workers never enter
// assignedUnitIds and never reach processMajorCivStrategicTurn's tactical dispatch. The
// road-building decision logic already written in ai-tactics.ts's
// rankCivilianAndTransportActions (chooseRoadBuilderUnit + the getAvailableWorkerActions
// fallback) was therefore dead code -- ai-tactics.test.ts's existing unit tests call
// rankUnitTacticalActions directly, which bypasses the plan-assignment gap entirely and
// never caught this. basic-ai.ts's processAITurnInternal now applies the same decision
// logic administratively (mirroring the MR4 catastrophe-restoration loop). This test
// exercises a real AI round end to end -- not a direct rankUnitTacticalActions call --
// to prove a worker actually walks to the target and builds the road.
function makeCity(id: string, owner: string, position: HexCoord): Draft<City> {
  return {
    id, name: id, owner, position, population: 5, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [position], workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
  };
}

// Capital (q=3) and outpost (q=7) sit on a flat, unclaimed (owner: null) grassland
// corridor -- ownerless tiles never trip canBuildRoad's "outside-territory" check, so
// unlike the MR4 fixture this scenario doesn't need to dodge recalculateTerritory().
// getRoadBuildTarget walks the path outward from the capital and picks the first
// non-city, buildable tile -- (q=4, r=0) here, matching the identical two-city-gap
// case already proven in tests/domain/units/road-network.queries.test.ts.
//
// #1874: the corridor used to run from q=-3, which is not a tile of this map (its
// coordinates start at 0). The worker stood where the AI could never see, so it never took
// a job, and the road was built only because the capital happened to train a second worker
// first. With the home guard reaching the scheduler, the defenceless capital trains a
// defender first, which exposed it.
function buildRoadBuilderScenario(): { state: GameState; civId: string; targetKey: string } {
  const civId = 'ai-1';
  const base = createNewGame(undefined, 'ai-worker-road-e2e', 'small');

  const capitalPos: HexCoord = { q: 3, r: 0 };
  const outpostPos: HexCoord = { q: 7, r: 0 };
  const workerPos: HexCoord = { q: 0, r: 0 };
  const targetPos: HexCoord = { q: 4, r: 0 };

  const capital = makeCity('ai-capital', civId, capitalPos);
  const outpost = makeCity('ai-outpost', civId, outpostPos);

  const tiles: Draft<Record<string, HexTile>> = { ...draftOf(base.map.tiles) };
  for (let q = 0; q <= 7; q++) {
    const coord: HexCoord = { q, r: 0 };
    tiles[hexKey(coord)] = {
      coord, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
  }

  const rivalTile = Object.values(base.map.tiles).find(tile => tile.coord.r >= 6) ?? fixtureValue(Object.values(base.map.tiles)[0]);
  const rivalPos: HexCoord = { ...rivalTile.coord };
  tiles[hexKey(rivalPos)] = {
    coord: rivalPos, terrain: 'grassland', elevation: 'lowland', resource: null,
    improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
  const rivalCity = makeCity('player-capital', 'player', rivalPos);

  const worker = createUnit('worker', civId, workerPos, base.idCounters);

  const state: GameState = {
    ...base,
    // Keep a distant living human capital so Domination does not set gameOver on round 1 (#2461).
    cities: { [capital.id]: capital, [outpost.id]: outpost, [rivalCity.id]: rivalCity },
    // The fixture replaces every city, so the generated city-states (whose records name a city) go too (#1995).
    minorCivs: {},
    units: { [worker.id]: worker },
    map: { ...base.map, tiles },
    civilizations: {
      ...base.civilizations,
      player: { ...fixtureValue(base.civilizations.player), cities: [rivalCity.id], units: [] },
      [civId]: {
        ...fixtureValue(base.civilizations[civId]),
        cities: [capital.id, outpost.id],
        units: [worker.id],
        techState: { ...fixtureValue(base.civilizations[civId]).techState, completed: ['road-building'] },
      },
    },
  };
  return { state, civId, targetKey: hexKey(targetPos) };
}

function runRounds(state: GameState, rounds: number): GameState {
  const bus = new EventBus();
  let current = state;
  for (let round = 0; round < rounds; round++) {
    const completed = runCompletedRound(current, bus, {
      improvements: (s, eb) => published(eb, processImprovementTurns(s)),
      majors: (s, eb) => processNonHumanMajorRound(s, eb).state,
      world: (s, eb) => processTurn(s, eb),
    });
    if (!completed.ok) throw new Error(`round ${round + 1} failed`, { cause: completed.error });
    current = completed.state;
    completed.events.commitTo(bus);
  }
  return current;
}

describe('AI worker road-building — end to end (dead-code fix found during #526 MR4/MR5)', () => {
  it('an idle AI worker walks to the road target and builds the road over several real AI turns', () => {
    const { state, civId, targetKey } = buildRoadBuilderScenario();
    expect(state.map.tiles[targetKey]?.hasRoad).toBeFalsy();

    // The worker first farms the tile it stands on (its best job), then walks the 4 tiles
    // from q=0 to the target at q=4, then builds (ROAD_BUILD_TURNS): about 13 rounds.
    const afterFewRounds = runRounds(state, 4);
    expect(afterFewRounds.map.tiles[targetKey]?.hasRoad).toBeFalsy();
    // #1874: a guard need and a worker need are both present. This peaceful empire has no
    // defender at all, so its home guard reaches the live scheduler and a defender is
    // fielded first; the road still progresses at the worker's own pace.
    const defenders = (current: GameState) => Object.values(current.units)
      .filter(unit => unit.owner === civId && getAIStrategicRoles(unit.type).includes('frontline'));
    expect(defenders(afterFewRounds)).toHaveLength(1);

    const final = runRounds(afterFewRounds, 12);
    expect(final.map.tiles[targetKey]?.hasRoad).toBe(true);
  }, simTimeout(3_700));

  // 2.0 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('does nothing without road-building tech (negative)', () => {
    const { state, civId, targetKey } = buildRoadBuilderScenario();
    owned(owned(state.civilizations, civId), 'techState').completed = [];

    const final = runRounds(state, 12);

    expect(final.map.tiles[targetKey]?.hasRoad).toBeFalsy();
  }, simTimeout(996));
});

// Small deterministic administrative campaign: real AI turns, canonical construction
// ticks, and turn-start movement resets; no unrelated world growth or combat draws.
function developmentScenario(workerPositions: number[] = [0]): WorkingState {
  const base = createNewGame(undefined, 'worker-development-1427', 'small');
  const tiles: Draft<Record<string, HexTile>> = {};
  for (let q = 0; q <= 6; q++) {
    const coord = { q, r: 0 };
    tiles[hexKey(coord)] = {
      coord, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: q === 0 ? 'none' : 'farm', improvementTurnsLeft: 0,
      owner: 'ai-1', hasRiver: false, wonder: null,
    };
  }
  const city = makeCity('development-capital', 'ai-1', { q: 0, r: 0 });
  city.population = 2;
  city.focus = 'custom';
  city.ownedTiles = Object.values(tiles).map(tile => tile.coord);
  city.workedTiles = [{ q: 2, r: 0 }, { q: 4, r: 0 }];
  const workers = workerPositions.map(q => createUnit('worker', 'ai-1', { q, r: 0 }, base.idCounters));
  return {
    ...base, turn: 20, cities: { [city.id]: city },
    units: Object.fromEntries(workers.map(unit => [unit.id, unit])),
    map: { ...base.map, width: 7, height: 1, wrapsHorizontally: false, tiles, rivers: [] },
    barbarianCamps: {}, minorCivs: {}, tribalVillages: {},
    civilizations: Object.fromEntries(Object.entries(base.civilizations).map(([id, civ]) => [id, {
      ...civ, cities: id === 'ai-1' ? [city.id] : [],
      units: id === 'ai-1' ? workers.map(worker => worker.id) : [],
      visibility: { tiles: Object.fromEntries(Object.keys(tiles).map(key => [key, 'visible'])) },
    }])),
  };
}

function developmentRound(state: GameState, bus = new EventBus()): GameState {
  const reset: GameState = {
    ...state, turn: state.turn + 1,
    units: Object.fromEntries(Object.entries(state.units).map(([id, unit]) => [id, {
      ...unit, movementPointsLeft: 2, hasActed: false, hasMoved: false,
    }])),
  };
  const improved = published(bus, processImprovementTurns(reset));
  const working = structuredClone(improved);
  const prepared = prepareMajorCivStrategicPlan(structuredClone(working), 'ai-1');
  return processPreparedAITurn(working, prepared, bus).state;
}

function reportDevelopmentMeasurement(name: string, measurement: object): void {
  if (process.env.WORKER_DEVELOPMENT_REPORT !== '1') return;
  mkdirSync('.verification/worker-development', { recursive: true });
  writeFileSync(`.verification/worker-development/${name}.json`, `${JSON.stringify(measurement, null, 2)}\n`);
}

describe('AI land development through actual AI turns (#1427)', () => {
  it.each(['cattle', 'horses', 'oil', 'wine'] as const)('activates known %s with the correct completed improvement', resource => {
    const state = developmentScenario([2]);
    const definition = RESOURCE_DEFINITIONS.find(entry => entry.id === resource)!;
    const tile = owned(state, 'map').tiles['2,0']!;
    tile.terrain = 'plains';
    tile.resource = resource;
    tile.improvement = 'none';
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [definition.tech];
    const actions = getAvailableWorkerActions(tile, [definition.tech], 'ai-1');
    expect(actions).toContain('farm');
    expect(actions).toContain(definition.requiredImprovement);
    let current = processNonHumanMajorRound(state, new EventBus()).state;
    expect(current.map.tiles['2,0']!.improvement).toBe(definition.requiredImprovement);
    expect(getCivAvailableResources(current, 'ai-1').has(resource)).toBe(false);
    for (let round = 0; round < 6; round++) current = developmentRound(current);
    expect(getCivAvailableResources(current, 'ai-1').has(resource)).toBe(true);
    reportDevelopmentMeasurement(resource, { resource, improvement: current.map.tiles['2,0']!.improvement,
      resourceAvailable: getCivAvailableResources(current, 'ai-1').has(resource), chargesUsed: 1 });
  });

  it('leaves an unsuitable city-center start and completes useful work nearby', () => {
    const state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    let current = state;
    for (let round = 0; round < 8; round++) current = workingStateOf(developmentRound(current));
    expect(current.map.tiles['2,0']!.improvement).not.toBe('none');
    expect(current.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
  });

  it('keeps a busy road worker committed until construction completes', () => {
    const state = developmentScenario([1]);
    const outpost = makeCity('development-outpost', 'ai-1', { q: 6, r: 0 });
    state.cities[outpost.id] = outpost;
    owned(state.civilizations, 'ai-1').cities.push(outpost.id);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['road-building'];
    const workerId = state.civilizations['ai-1']!.units[0]!;
    const started = applyWorkerAction(state, workerId, 'build_road');
    expect(started.ok).toBe(true);
    const current = developmentRound(started.state);
    expect(current.units[workerId]).toBeDefined();
    expect(current.units[workerId]!.position).toEqual({ q: 1, r: 0 });
    expect(current.units[workerId]!.workerTask?.action).toBe('build_road');
    expect(current.map.tiles['1,0']!.roadTurnsLeft).toBe(1);
    const completed = developmentRound(current);
    expect(completed.map.tiles['1,0']!.hasRoad).toBe(true);
  });

  it('finishes a city connection across remembered roads instead of targeting an already built fogged link', () => {
    let state = developmentScenario([6]);
    const civ = owned(state.civilizations, 'ai-1');
    const outpost = makeCity('road-memory-outpost', 'ai-1', { q: 6, r: 0 });
    state.cities[outpost.id] = outpost;
    civ.cities.push(outpost.id);
    owned(civ, 'techState').completed = ['road-building'];
    for (let q = 1; q <= 4; q++) owned(state, 'map').tiles[`${q},0`]!.hasRoad = true;
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, 'ai-1'));
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['3,0'] = 'fog';
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')[0]?.job.coord).toEqual({ q: 5, r: 0 });
    for (let round = 0; round < 5; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['5,0']!.hasRoad).toBe(true);
    expect(state.units[civ.units[0]!]!.chargesRemaining).toBe(1);
  });

  it('does not select a road target already under construction or route a builder through foreign occupants', () => {
    const state = developmentScenario([0]);
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').completed = ['road-building'];
    const outpost = makeCity('road-outpost', 'ai-1', { q: 6, r: 0 });
    state.cities[outpost.id] = outpost;
    civ.cities.push(outpost.id);
    owned(state, 'map').tiles['1,0']!.roadTurnsLeft = 1;
    expect(getRoadBuildTarget(state, 'ai-1')).toEqual({ q: 2, r: 0 });
    const blocker = createUnit('worker', 'player', { q: 1, r: 0 }, state.idCounters);
    state.units[blocker.id] = blocker;
    owned(state.civilizations, 'player').units.push(blocker.id);
    expect(chooseRoadBuilderUnit(state, 'ai-1')).toBeNull();
  });

  it('assigns two workers to separate worthwhile sites', () => {
    const state = developmentScenario([0, 6]);
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    owned(state, 'map').tiles['4,0']!.improvement = 'none';
    let current = state;
    for (let round = 0; round < 9; round++) current = workingStateOf(developmentRound(current));
    expect(current.map.tiles['2,0']!.improvement).not.toBe('none');
    expect(current.map.tiles['4,0']!.improvement).not.toBe('none');
    expect(current.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
    expect(current.map.tiles['4,0']!.improvementTurnsLeft).toBe(0);
  });

  it('reserves a single resource for one worker and announces construction exactly once', () => {
    const state = developmentScenario([0, 6]);
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    owned(state, 'map').tiles['2,0']!.resource = 'cattle';
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['domestication'];
    const assignments = assignWorkerDevelopmentJobs(state, 'ai-1');
    expect(assignments).toHaveLength(1);
    const bus = new EventBus();
    const started = vi.fn();
    const completed = vi.fn();
    bus.on('improvement:started', started);
    bus.on('improvement:completed', completed);
    let current = state;
    for (let round = 0; round < 9; round++) current = workingStateOf(developmentRound(current, bus));
    expect(started).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(getCivAvailableResources(current, 'ai-1').has('cattle')).toBe(true);
    expect(Object.values(current.units).reduce((sum, unit) => sum + (unit.chargesRemaining ?? 2), 0)).toBe(3);
  });

  it.each([0, 2])('does not repeat acquisition-only work when a first resource source is completed or underway (%s turns left)', turnsLeft => {
    const state = developmentScenario([0, 6]);
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').completed = ['animal-husbandry'];
    for (const key of ['2,0', '4,0']) Object.assign(state.map.tiles[key]!, {
      terrain: 'plains', resource: 'horses', improvement: 'none',
    });
    owned(state.cities, 'development-capital').workedTiles = [{ q: 1, r: 0 }, { q: 3, r: 0 }];
    Object.assign(state.map.tiles['2,0']!, { improvement: 'pasture', improvementTurnsLeft: turnsLeft });
    expect(collectWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    expect(developmentRound(state).units[civ.units[1]!]!.chargesRemaining).toBe(2);
  });

  it('prefers nearby urgent food work over a distant first strategic resource', () => {
    const state = developmentScenario([1]);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['animal-husbandry'];
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    Object.assign(state.map.tiles['6,0']!, { terrain: 'plains', resource: 'horses', improvement: 'none' });
    owned(state.cities, 'development-capital').workedTiles = [{ q: 2, r: 0 }, { q: 6, r: 0 }];
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')[0]!.job.coord).toEqual({ q: 2, r: 0 });
    const after = developmentRound(state);
    expect(after.units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 2, r: 0 });
  });

  it.each([0, 1])('finishes useful mining despite one-gold treasury fluctuations (starting gold: %s)', startingGold => {
    let state = developmentScenario([3]);
    const civ = owned(state.civilizations, 'ai-1');
    const city = owned(state.cities, 'development-capital');
    for (let q = -3; q <= 12; q++) {
      const coord = { q, r: 0 };
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['1,0']!), coord };
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    owned(state, 'map').width = 16;
    city.position = { q: -2, r: 0 };
    city.population = 1;
    city.ownedTiles = [{ q: -3, r: 0 }];
    city.workedTiles = [...city.ownedTiles];
    Object.assign(state.map.tiles['-3,0']!, { improvement: 'none', hasRiver: true });
    const outpost = makeCity('mining-outpost', 'ai-1', { q: 10, r: 0 });
    outpost.population = 1;
    outpost.focus = 'custom';
    outpost.ownedTiles = [{ q: 9, r: 0 }];
    outpost.workedTiles = [...outpost.ownedTiles];
    state.cities[outpost.id] = outpost;
    civ.cities.push(outpost.id);
    Object.assign(state.map.tiles['9,0']!, { terrain: 'hills', improvement: 'none' });
    // Visible fixture terrain must have canonical observations before movement
    // turns the corridor into fog; visibility flags alone are not route memory.
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, 'ai-1'));
    const before = calculateProjectedCityYields(state, outpost.id);
    const id = civ.units[0]!;
    const positions: number[] = [];
    const bus = new EventBus();
    const completed = vi.fn();
    bus.on('improvement:completed', completed);
    for (let round = 0; round < 12; round++) {
      owned(state.civilizations, 'ai-1').gold = (round + startingGold) % 2;
      state = workingStateOf(developmentRound(state, bus));
      positions.push(state.units[id]!.position.q);
    }
    expect(positions.slice(0, 6)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(state.map.tiles['9,0']!.improvement).toBe('mine');
    expect(state.map.tiles['9,0']!.improvementTurnsLeft).toBe(0);
    const after = calculateProjectedCityYields(state, outpost.id);
    expect(after.production - before.production).toBe(2);
    expect(after.gold - before.gold).toBe(1);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(state.units[id]!.chargesRemaining).toBe(1);
    reportDevelopmentMeasurement('treasury-fluctuation', { positions, before, after,
      completed: completed.mock.calls.length, chargesUsed: 1 });
  });

  it('validates real finalist travel cost so an apparent shortcut does not cause a target switch', () => {
    const state = developmentScenario();
    const city = owned(state.cities, 'development-capital');
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    owned(state, 'map').tiles['1,0']!.terrain = 'ocean';
    for (const coord of [{ q: 0, r: 1 }, { q: 0, r: 2 }, { q: 0, r: 3 }, { q: 1, r: 1 }, { q: 2, r: 1 }]) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['3,0']!), coord,
        improvement: coord.r === 3 ? 'none' : 'farm' };
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
      city.ownedTiles.push(coord);
    }
    city.workedTiles = [{ q: 2, r: 0 }, { q: 0, r: 3 }];
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')[0]!.job.coord).toEqual({ q: 0, r: 3 });
    let current = state;
    const targets: string[] = [];
    for (let round = 0; round < 3; round++) {
      targets.push(hexKey(assignWorkerDevelopmentJobs(current, 'ai-1')[0]!.job.coord));
      current = workingStateOf(developmentRound(current));
    }
    expect(targets).toEqual(['0,3', '0,3', '0,3']);
  });

  it('does not improve an unknown resource differently from an otherwise identical tile', () => {
    const hidden = developmentScenario();
    owned(hidden, 'map').tiles['2,0']!.improvement = 'none';
    owned(hidden, 'map').tiles['2,0']!.resource = 'oil';
    const control = structuredClone(hidden);
    owned(control, 'map').tiles['2,0']!.resource = null;
    expect(assignWorkerDevelopmentJobs(hidden, 'ai-1')).toEqual(assignWorkerDevelopmentJobs(control, 'ai-1'));
    const result = developmentRound(hidden);
    expect(result.units[hidden.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 1, r: 0 });
    expect(result.map.tiles['2,0']!.improvement).toBe('none');
  });

  it('does not read an unrevealed owned site even after its resource tech is researched', () => {
    const state = developmentScenario();
    owned(state, 'map').tiles['4,0']!.improvement = 'none';
    owned(state, 'map').tiles['4,0']!.resource = 'oil';
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['petroleum-industry'];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['4,0'] = 'unexplored';
    expect(collectWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    expect(developmentRound(state).units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 0, r: 0 });
  });

  it('replans after research reveals a resource, including repairing an old incorrect farm', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.terrain = 'plains';
    owned(state, 'map').tiles['2,0']!.resource = 'horses';
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    state = workingStateOf(developmentRound(state));
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed.push('animal-husbandry');
    for (let round = 0; round < 8; round++) state = workingStateOf(developmentRound(state));
    expect(getCivAvailableResources(state, 'ai-1').has('horses')).toBe(true);
  });

  it('discovers new owned work after expansion and abandons it after ownership loss', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    owned(state, 'map').tiles['2,0']!.owner = 'player';
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    state = workingStateOf(developmentRound(state));
    owned(state, 'map').tiles['2,0']!.owner = 'ai-1';
    state = workingStateOf(developmentRound(state));
    const id = state.civilizations['ai-1']!.units[0]!;
    expect(state.units[id]!.position).toEqual({ q: 1, r: 0 });
    owned(state, 'map').tiles['2,0']!.owner = 'player';
    const afterLoss = developmentRound(state);
    expect(afterLoss.units[id]!.position).toEqual({ q: 1, r: 0 });
    expect(afterLoss.map.tiles['2,0']!.improvement).toBe('none');
  });

  it('has no stale reservation after the assigned worker dies', () => {
    let state = developmentScenario([0, 6]);
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const chosen = assignWorkerDevelopmentJobs(state, 'ai-1')[0]!;
    state = workingStateOf(developmentRound(state));
    state = workingStateOf(removeUnits(state, [chosen.workerId], { reason: 'destroyed' }).state);
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')[0]!.workerId).not.toBe(chosen.workerId);
    for (let round = 0; round < 10; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
    expect(state.map.tiles['2,0']!.improvement).toBe('farm');
  });

  it('stops traveling when another worker completes the site', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    state = workingStateOf(developmentRound(state));
    owned(state, 'map').tiles['2,0']!.improvement = 'farm';
    const id = state.civilizations['ai-1']!.units[0]!;
    const current = developmentRound(state);
    expect(current.units[id]!.position).toEqual(state.units[id]!.position);
    expect(current.units[id]!.chargesRemaining).toBe(2);
  });

  it('does not plan ordinary improvements while cityless, and resumes after resettlement', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const cities = structuredClone(state.cities);
    state.cities = {};
    owned(state.civilizations, 'ai-1').cities = [];
    state = workingStateOf(developmentRound(state));
    expect(state.units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 0, r: 0 });
    state.cities = cities;
    owned(state.civilizations, 'ai-1').cities = Object.keys(cities);
    for (let round = 0; round < 8; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['2,0']!.improvement).toBe('farm');
  });

  it('avoids a blocked route and resumes when the blocking foreign unit leaves', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const foreign = createUnit('worker', 'player', { q: 1, r: 0 }, state.idCounters);
    state.units[foreign.id] = foreign;
    owned(state.civilizations, 'player').units.push(foreign.id);
    const id = state.civilizations['ai-1']!.units[0]!;
    state = workingStateOf(developmentRound(state));
    expect(state.units[id]!.position).toEqual({ q: 0, r: 0 });
    state = workingStateOf(removeUnits(state, [foreign.id], { reason: 'destroyed' }).state);
    for (let round = 0; round < 8; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['2,0']!.improvement).toBe('farm');
  });

  it('does not travel through a known hostile approach to reach otherwise safe work', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['6,0']!.improvement = 'none';
    owned(state.cities, 'development-capital').workedTiles = [{ q: 2, r: 0 }, { q: 6, r: 0 }];
    const coord = { q: 3, r: 1 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['3,0']!), coord, owner: 'player' };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
    const enemy = createUnit('warrior', 'player', coord, state.idCounters);
    state.units[enemy.id] = enemy;
    owned(state.civilizations, 'player').units.push(enemy.id);
    const enemyCity = makeCity('enemy-seat', 'player', coord);
    state.cities[enemyCity.id] = enemyCity;
    owned(state.civilizations, 'player').cities.push(enemyCity.id);
    state = workingStateOf(declareMajorWar(state, 'ai-1', 'player').state);
    expect(state.civilizations['ai-1']!.diplomacy.atWarWith).toContain('player');
    expect(collectWorkerDevelopmentJobs(state, 'ai-1').some(job => hexKey(job.coord) === '6,0')).toBe(true);
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    expect(developmentRound(state).units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 0, r: 0 });
  });

  it('honors canonical civilian border exemption without entering a foreign city', () => {
    const state = developmentScenario();
    owned(state, 'map').tiles['1,0']!.owner = 'player';
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const after = developmentRound(state);
    expect(after.units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 1, r: 0 });
    const foreignCity = makeCity('foreign-blocker', 'player', { q: 1, r: 0 });
    state.cities[foreignCity.id] = foreignCity;
    owned(state.civilizations, 'player').cities.push(foreignCity.id);
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    expect(developmentRound(state).units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 0, r: 0 });
  });

  it('does not infer a threat from a concealed unit on a visible tile', () => {
    let state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const coord = { q: 3, r: 1 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['3,0']!), coord, owner: 'player', terrain: 'forest' };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
    owned(state.civilizations, 'player').civType = 'lothlorien';
    const enemyCity = makeCity('concealed-seat', 'player', coord);
    state.cities[enemyCity.id] = enemyCity;
    owned(state.civilizations, 'player').cities.push(enemyCity.id);
    state = workingStateOf(declareMajorWar(state, 'ai-1', 'player').state);
    const enemy = createUnit('warrior', 'player', coord, state.idCounters);
    state.units[enemy.id] = enemy;
    owned(state.civilizations, 'player').units.push(enemy.id);
    expect(isUnitConcealedFrom(state, enemy, 'ai-1')).toBe(true);
    const control = removeUnits(state, [enemy.id], { reason: 'destroyed' }).state;
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual(assignWorkerDevelopmentJobs(control, 'ai-1'));
    const id = state.civilizations['ai-1']!.units[0]!;
    expect(developmentRound(state).units[id]!.position).toEqual(developmentRound(control).units[id]!.position);
  });

  it('prioritizes urgent catastrophe recovery over roads and resource development', () => {
    let state = developmentScenario([1]);
    state.opponentChallenge = 'veteran';
    const tile = owned(state, 'map').tiles['2,0']!;
    tile.devastatedUntilTurn = 100;
    tile.resource = 'cattle';
    tile.improvement = 'none';
    const outpost = makeCity('outpost', 'ai-1', { q: 6, r: 0 });
    state.cities[outpost.id] = outpost;
    owned(state.civilizations, 'ai-1').cities.push(outpost.id);
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['road-building', 'domestication'];
    state.activeCrises = { catastrophe: {
      id: 'catastrophe', flavorId: 'earthquake', archetype: 'catastrophe', targetCivId: 'ai-1',
      cityIds: ['development-capital'], tileKeys: ['2,0'], startedTurn: 0, stage: 'recovery', turnsInStage: 1,
    } };
    state = workingStateOf(developmentRound(state));
    const id = state.civilizations['ai-1']!.units[0]!;
    expect(state.units[id]!.position).toEqual({ q: 2, r: 0 });
    expect(state.units[id]!.chargesRemaining).toBe(2);
    state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['2,0']!.devastatedUntilTurn).toBeUndefined();
    expect(state.units[id]!.chargesRemaining).toBe(1);
    expect(state.map.tiles['2,0']!.improvement).toBe('none');
  });

  it('assigns restoration to a free worker rather than reserving it for loaded cargo', () => {
    const state = developmentScenario([1, 0]);
    state.opponentChallenge = 'veteran';
    const civ = state.civilizations['ai-1']!;
    owned(state.units, civ.units[0]!).transportId = 'hull';
    owned(state, 'map').tiles['2,0']!.devastatedUntilTurn = 100;
    state.activeCrises = { catastrophe: {
      id: 'catastrophe', flavorId: 'earthquake', archetype: 'catastrophe', targetCivId: 'ai-1',
      cityIds: ['development-capital'], tileKeys: ['2,0'], startedTurn: 0, stage: 'recovery', turnsInStage: 1,
    } };
    const after = developmentRound(state);
    expect(after.units[civ.units[1]!]!.position).toEqual({ q: 1, r: 0 });
    expect(after.units[civ.units[0]!]!.chargesRemaining).toBe(2);
  });

  it('releases a blocked restoration reservation so the worker can develop reachable land', () => {
    let state = developmentScenario();
    state.opponentChallenge = 'veteran';
    owned(state, 'map').tiles['2,0']!.devastatedUntilTurn = 100;
    const coord = { q: 0, r: 1 };
    owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['1,0']!), coord, improvement: 'none' };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
    owned(state.cities, 'development-capital').ownedTiles.push(coord);
    owned(state.cities, 'development-capital').workedTiles = [coord, { q: 4, r: 0 }];
    const blocker = createUnit('worker', 'player', { q: 1, r: 0 }, state.idCounters);
    state.units[blocker.id] = blocker;
    owned(state.civilizations, 'player').units.push(blocker.id);
    state.activeCrises = { catastrophe: {
      id: 'catastrophe', flavorId: 'earthquake', archetype: 'catastrophe', targetCivId: 'ai-1',
      cityIds: ['development-capital'], tileKeys: ['2,0'], startedTurn: 0, stage: 'recovery', turnsInStage: 1,
    } };
    const id = state.civilizations['ai-1']!.units[0]!;
    state = workingStateOf(developmentRound(state));
    expect(state.units[id]!.position).toEqual(coord);
    for (let round = 0; round < 5; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles[hexKey(coord)]!.improvement).toBe('farm');
    expect(state.map.tiles[hexKey(coord)]!.improvementTurnsLeft).toBe(0);
    expect(state.map.tiles['2,0']!.devastatedUntilTurn).toBe(100);
    expect(state.units[id]!.chargesRemaining).toBe(1);
    state = workingStateOf(removeUnits(state, [blocker.id], { reason: 'destroyed' }).state);
    for (let round = 0; round < 4; round++) state = workingStateOf(developmentRound(state));
    expect(state.map.tiles['2,0']!.devastatedUntilTurn).toBeUndefined();
    expect(state.units[id]).toBeUndefined();
  });

  it('leaves workers idle when all legal jobs have zero marginal value', () => {
    const state = developmentScenario([5]);
    owned(state, 'map').tiles['5,0']!.improvement = 'none';
    owned(state, 'map').tiles['5,0']!.terrain = 'desert';
    expect(collectWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    const current = developmentRound(state);
    const id = state.civilizations['ai-1']!.units[0]!;
    expect(current.units[id]!.position).toEqual({ q: 5, r: 0 });
    expect(current.units[id]!.chargesRemaining).toBe(2);
  });

  it('does not divert human workers or mutate input during planning and movement', () => {
    const state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const before = structuredClone(state);
    processWorkerDevelopment(state, 'ai-1', new EventBus());
    expect(state).toEqual(before);
    owned(state.civilizations, 'ai-1').isHuman = true;
    expect(processWorkerDevelopment(state, 'ai-1', new EventBus())).toBe(state);
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
  });

  it('excludes exhausted and loaded workers, and completes a last-charge construction once', () => {
    const state = developmentScenario([2]);
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const id = state.civilizations['ai-1']!.units[0]!;
    owned(state.units, id).chargesRemaining = 0;
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    owned(state.units, id).chargesRemaining = 1;
    owned(state.units, id).transportId = 'hull';
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')).toEqual([]);
    owned(state.units, id).transportId = undefined;
    let current = processNonHumanMajorRound(state, new EventBus()).state;
    expect(current.units[id]).toBeUndefined();
    for (let round = 0; round < 5; round++) current = developmentRound(current);
    expect(current.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
    expect(current.map.tiles['2,0']!.improvement).toBe('farm');
  });

  it('does not abandon active improvement construction for a road objective', () => {
    const state = developmentScenario([2]);
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['road-building'];
    const outpost = makeCity('outpost', 'ai-1', { q: 6, r: 0 });
    state.cities[outpost.id] = outpost;
    owned(state.civilizations, 'ai-1').cities.push(outpost.id);
    const id = state.civilizations['ai-1']!.units[0]!;
    const started = applyWorkerAction(state, id, 'farm');
    let current = started.state;
    for (let round = 0; round < 3; round++) {
      current = developmentRound(current);
      expect(current.units[id]!.position).toEqual({ q: 2, r: 0 });
      expect(current.units[id]!.chargesRemaining).toBe(1);
      expect(current.units[id]!.workerTask?.action).toBe('farm');
    }
    current = developmentRound(current);
    expect(current.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
  });

  it('produces identical development after a real save/load normalization during travel and construction', () => {
    const initial = developmentScenario();
    owned(initial, 'map').tiles['2,0']!.improvement = 'none';
    let continuous: GameState = refreshLastSeenPresentationsForCiv(normalizeLoadedState(initial), 'ai-1');
    continuous = developmentRound(continuous);
    let reloaded: GameState = normalizeLoadedState(JSON.parse(JSON.stringify(continuous)) as GameState);
    for (let round = 0; round < 8; round++) {
      continuous = developmentRound(continuous);
      reloaded = developmentRound(reloaded);
      if (round === 2) reloaded = normalizeLoadedState(JSON.parse(JSON.stringify(reloaded)) as GameState);
    }
    assertSimulationEquivalent(continuous, reloaded);
    expect(continuous.map.tiles['2,0']!.improvementTurnsLeft).toBe(0);
    expect(continuous.map.tiles['2,0']!.improvement).toBe('farm');
  });

  it('measures useful economic improvement, productive travel and finite charges over eight AI turns', () => {
    const state = developmentScenario();
    owned(state, 'map').tiles['2,0']!.improvement = 'none';
    const cityId = 'development-capital';
    const before = calculateProjectedCityYields(state, cityId);
    const bus = new EventBus();
    const moved = vi.fn();
    const completed = vi.fn();
    bus.on('unit:move', moved);
    bus.on('improvement:completed', completed);
    let current = state;
    for (let round = 0; round < 8; round++) current = workingStateOf(developmentRound(current, bus));
    const after = calculateProjectedCityYields(current, cityId);
    expect(after.food - before.food).toBe(2);
    expect(after.production - before.production).toBe(0);
    expect(after.gold - before.gold).toBe(0);
    expect(after.science - before.science).toBe(0);
    expect(moved).toHaveBeenCalledTimes(2);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(current.units[state.civilizations['ai-1']!.units[0]!]!.chargesRemaining).toBe(1);
    reportDevelopmentMeasurement('productivity', { before, after, travelTurns: moved.mock.calls.length,
      completed: completed.mock.calls.length, chargesUsed: 1 });
  });

  it.each(['medium', 'large'] as const)('bounds routing work with six workers on a representative %s map', size => {
    let state = createNewGame(undefined, `worker-perf-${size}`, size);
    const settlerId = state.civilizations['ai-1']!.units.find(id => state.units[id]?.type === 'settler')!;
    state = workingStateOf(foundCityInState(state, settlerId, new EventBus()).state);
    const city = state.cities[state.civilizations['ai-1']!.cities[0]!]!;
    const workers = Array.from({ length: 6 }, () => createUnit('worker', 'ai-1', city.position, state.idCounters));
    for (const worker of workers) state.units[worker.id] = worker;
    owned(state.civilizations, 'ai-1').units.push(...workers.map(worker => worker.id));
    const jobs = collectWorkerDevelopmentJobs(state, 'ai-1');
    const spy = vi.spyOn(pathfinding, 'findPath');
    const start = performance.now();
    const assignments = assignWorkerDevelopmentJobs(state, 'ai-1');
    const calls = spy.mock.calls.length;
    spy.mockRestore();
    expect(calls).toBeLessThanOrEqual(workers.length * WORKER_PATH_TRIALS * 2);
    expect(new Set(assignments.map(entry => hexKey(entry.job.coord))).size).toBe(assignments.length);
    expect(assignments).toHaveLength(workers.length);
    reportDevelopmentMeasurement(size, { size, tiles: Object.keys(state.map.tiles).length,
      workers: workers.length, candidates: jobs.length, pathfindingCalls: calls,
      assignments: assignments.length, elapsedMs: performance.now() - start });
  });

  it('prunes disconnected resources before bounded routing so reachable home work is not starved', () => {
    const state = developmentScenario();
    const city = owned(state.cities, 'development-capital');
    owned(state, 'map').tiles['1,0']!.terrain = 'ocean';
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['animal-husbandry'];
    for (const key of ['2,0', '3,0', '4,0', '5,0']) Object.assign(state.map.tiles[key]!, {
      terrain: 'plains', resource: 'horses', improvement: 'none',
    });
    for (let r = 1; r <= 3; r++) {
      const coord = { q: 0, r };
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles['6,0']!), coord, improvement: r === 3 ? 'none' : 'farm' };
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
      city.ownedTiles.push(coord);
    }
    city.workedTiles = [{ q: 0, r: 3 }, { q: 6, r: 0 }];
    expect(assignWorkerDevelopmentJobs(state, 'ai-1')[0]?.job.coord).toEqual({ q: 0, r: 3 });
    expect(developmentRound(state).units[state.civilizations['ai-1']!.units[0]!]!.position).toEqual({ q: 0, r: 1 });
  });
});

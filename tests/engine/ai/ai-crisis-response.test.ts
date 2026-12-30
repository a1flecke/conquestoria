import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { ActiveCrisis, City, GameState, HexCoord, HexTile, Unit } from '@/core/types';
import { getAiCrisisRemedyReserve, getCrisisDispatchCandidates, getCrisisResponseActions, applyCrisisResponses } from '@/engine/ai/ai-crisis-response';
import { EventBus, published } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import { processTurn } from '@/engine/turn/turn-manager';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { simTimeout } from '../../helpers/sim-timeout';
import { completeCivs } from '../../helpers/complete-civs';

function faction(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
    maritimeStage: 3, notoriety: 5, shipIds: ['ship-1'],
    headquarters: { kind: 'coastal-enclave', position: { q: 1, r: 1 }, integrity: 100, maxIntegrity: 100 },
    tributeByCiv: {}, demandByCiv: {}, contract: null,
    intent: { kind: 'blockade', targetCivId: 'ai-1', targetCityId: 'ai-city', plannedRound: 1 },
    transitionGuards: { emittedEventKeys: [] },
    ...overrides,
  };
}

function baseState(challenge: string): WorkingState {
  return completeCivs({
    opponentChallenge: challenge,
    civilizations: {
      'ai-1': {
        id: 'ai-1', isHuman: false, isEliminated: false,
        visibility: { tiles: { '2,1': 'visible' } },
      },
    },
    map: { tiles: {} },
    units: { 'ship-1': { id: 'ship-1', type: 'pirate_frigate', owner: 'pirate-1', position: { q: 2, r: 1 } } },
    pirates: { factions: { 'pirate-1': faction() } },
  } as unknown as WorkingState);
}

describe('getCrisisDispatchCandidates', () => {
  it('produces one pirate-fleet candidate targeting the fleet leader unit', () => {
    const candidates = getCrisisDispatchCandidates(baseState('standard'), 'ai-1');
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      kind: 'pirate-fleet',
      sourceId: 'pirate-1',
      targetUnitId: 'ship-1',
    });
  });

  it('scales score by crisisDispatchWeight (veteran > explorer for the same state)', () => {
    const veteranScore = getCrisisDispatchCandidates(baseState('veteran'), 'ai-1')[0]!.score;
    const explorerScore = getCrisisDispatchCandidates(baseState('explorer'), 'ai-1')[0]!.score;
    expect(veteranScore).toBeGreaterThan(explorerScore);
  });

  it('produces zero candidates when the fleet leader unit is dead', () => {
    const state = baseState('standard');
    delete (state.units as Record<string, unknown>)['ship-1'];
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });

  it('produces zero candidates when the fleet has no live faction', () => {
    const state = baseState('standard');
    state.pirates = { factions: {} } as GameState['pirates'];
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });

  it('produces zero candidates when the fleet targets a different civ', () => {
    const state = baseState('standard');
    (state.pirates!.factions['pirate-1'] as { intent: { targetCivId: string } }).intent.targetCivId = 'ai-2';
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });

  it('produces zero candidates when the civ cannot currently see the fleet leader (no unearned exact targets)', () => {
    const state = baseState('standard');
    (state.civilizations['ai-1'] as { visibility: { tiles: Record<string, string> } })
      .visibility.tiles = {};
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });

  it('dispatches only against a visible herd threatening the AI civilization', () => {
    const state = baseState('standard');
    state.pirates = { factions: {} } as GameState['pirates'];
    state.units = {
      herd: {
        id: 'herd', type: 'beast_stampede_herd', owner: 'crisis-force', position: { q: 2, r: 1 },
        movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      },
      'herd-screened': {
        id: 'herd-screened', type: 'beast_stampede_herd', owner: 'crisis-force', position: { q: 2, r: 2 },
        movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      },
    };
    state.cities = { 'ai-city': { id: 'ai-city', owner: 'ai-1', position: { q: 4, r: 1 } } } as unknown as GameState['cities'];
    owned(state, 'map').tiles = draftOf({
      '3,1': { coord: { q: 3, r: 1 }, improvement: 'none', improvementTurnsLeft: 0 },
      '3,2': { coord: { q: 3, r: 2 }, improvement: 'fort', improvementTurnsLeft: 0 },
    } as unknown as GameState['map']['tiles']);
    state.stampedes = {
      'ai-1': {
        targetCivId: 'ai-1', forceId: 'stampede-ai-1-4', phase: 'active', eligibleTurns: 0,
        activeTurns: 1, cityDamage: 0, civilianDeaths: 0, pillagedTileKeys: [],
      },
    };
    state.crisisForces = {
      'stampede-ai-1-4': {
        id: 'stampede-ai-1-4', targetCivId: 'ai-1', severity: 'standard', createdTurn: 4, unitIds: ['herd', 'herd-screened'],
        herdRoutes: {
          herd: { unitId: 'herd', committedTurn: 4, steps: [{ q: 3, r: 1 }] },
          'herd-screened': { unitId: 'herd-screened', committedTurn: 4, steps: [{ q: 3, r: 2 }] },
        },
      },
    };

    // A visible herd alone is insufficient for the AI to infer its next move:
    // the committed route must also be earned-visible to the targeted civ.
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['3,1'] = 'visible';
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['2,2'] = 'visible';
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['3,2'] = 'visible';
    const visibleCandidates = getCrisisDispatchCandidates(state, 'ai-1');
    expect(visibleCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'stampede', sourceId: 'stampede-ai-1-4', targetUnitId: 'herd' }),
      expect.objectContaining({ kind: 'stampede', sourceId: 'stampede-ai-1-4', targetUnitId: 'herd-screened' }),
    ]));
    expect(visibleCandidates.find(candidate => 'targetUnitId' in candidate && candidate.targetUnitId === 'herd')!.score)
      .toBeGreaterThan(visibleCandidates.find(candidate => 'targetUnitId' in candidate && candidate.targetUnitId === 'herd-screened')!.score);

    const scoreBeforeHiddenUnit = visibleCandidates.find(candidate => 'targetUnitId' in candidate && candidate.targetUnitId === 'herd')!.score;
    state.units['hidden-rival'] = {
      id: 'hidden-rival', type: 'warrior', owner: 'rival', position: { q: 3, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: true, hasActed: true,
      isResting: false, isFortified: true,
    };
    expect(getCrisisDispatchCandidates(state, 'ai-1').find(candidate => 'targetUnitId' in candidate && candidate.targetUnitId === 'herd')!.score)
      .toBe(scoreBeforeHiddenUnit);

    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = {};
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });

  it('dispatches only against visible active Rogue Host actors', () => {
    const state = baseState('veteran');
    state.pirates = { factions: {} } as GameState['pirates'];
    state.units = {
      elephant: {
        id: 'elephant', type: 'rogue_elephant', owner: 'crisis-force', position: { q: 2, r: 1 },
        movementPointsLeft: 2, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      },
    };
    state.crisisForces = {
      host: { id: 'host', targetCivId: 'ai-1', severity: 'standard', createdTurn: 4, unitIds: ['elephant'] },
    };
    state.rogueElephantHosts = {
      'ai-1': { targetCivId: 'ai-1', forceId: 'host', phase: 'active', createdTurn: 4 },
    };

    expect(getCrisisDispatchCandidates(state, 'ai-1')).toContainEqual(
      expect.objectContaining({ kind: 'rogue-elephant-host', sourceId: 'host', targetUnitId: 'elephant' }),
    );
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = {};
    expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
  });
});

// #529 MR3 Task 3.2 — quarantine + fund-remedy response policy.
function outbreakCrisis(overrides: Partial<ActiveCrisis> = {}): ActiveCrisis {
  return {
    id: 'crisis-1', flavorId: 'plague', archetype: 'outbreak', targetCivId: 'ai-1',
    cityIds: ['c1'], tileKeys: [], startedTurn: 0, stage: 'active', turnsInStage: 1,
    ...overrides,
  };
}

function responseState(overrides: Record<string, unknown> = {}): GameState {
  return completeCivs({
    turn: 4,
    opponentChallenge: 'standard',
    civilizations: {
      'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 1000 },
    },
    cities: {
      c1: { id: 'c1', population: 5, owner: 'ai-1' },
    },
    activeCrises: { 'crisis-1': outbreakCrisis() },
    ...overrides,
  } as unknown as GameState);
}

describe('getCrisisResponseActions', () => {
  it('quarantines only once crisis age reaches crisisResponseDelayTurns (explorer: age 4)', () => {
    const notYet = getCrisisResponseActions(responseState({ turn: 3, opponentChallenge: 'explorer' }), 'ai-1');
    expect(notYet.some(a => a.kind === 'quarantine')).toBe(false);
    const now = getCrisisResponseActions(responseState({ turn: 4, opponentChallenge: 'explorer' }), 'ai-1');
    expect(now).toContainEqual({ kind: 'quarantine', crisisId: 'crisis-1', cityId: 'c1' });
  });

  it('quarantines immediately at crisis age 0 for veteran challenge', () => {
    const actions = getCrisisResponseActions(responseState({ turn: 0, opponentChallenge: 'veteran' }), 'ai-1');
    expect(actions).toContainEqual({ kind: 'quarantine', crisisId: 'crisis-1', cityId: 'c1' });
  });

  it('quarantines the lowest-population unquarantined infected city first', () => {
    const state = responseState({
      turn: 0, opponentChallenge: 'veteran',
      cities: {
        c1: { id: 'c1', population: 5, owner: 'ai-1' },
        c2: { id: 'c2', population: 2, owner: 'ai-1' },
      },
      activeCrises: { 'crisis-1': outbreakCrisis({ cityIds: ['c1', 'c2'] }) },
    });
    const actions = getCrisisResponseActions(state, 'ai-1');
    expect(actions.filter(a => a.kind === 'quarantine')).toEqual([
      { kind: 'quarantine', crisisId: 'crisis-1', cityId: 'c2' },
    ]);
  });

  it('funds a remedy only when treasury meets the challenge multiplier (standard: cost x2.0)', () => {
    // c1 population 5 -> appease cost 75; standard multiplier 2.0 -> need >= 150.
    const short = getCrisisResponseActions(
      responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: 149 } } }), 'ai-1',
    );
    expect(short.some(a => a.kind === 'fund-remedy')).toBe(false);
    const enough = getCrisisResponseActions(
      responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: 150 } } }), 'ai-1',
    );
    expect(enough).toContainEqual({ kind: 'fund-remedy', crisisId: 'crisis-1', cityId: 'c1' });
  });

  it('never generates actions for a human civ', () => {
    const state = responseState({
      civilizations: { p1: { id: 'p1', isHuman: true, isEliminated: false, gold: 1000 } },
      activeCrises: { 'crisis-1': outbreakCrisis({ targetCivId: 'p1' }) },
    });
    expect(getCrisisResponseActions(state, 'p1')).toEqual([]);
  });

  it('is deterministic: identical actions on cloned state', () => {
    const state = responseState();
    const a = getCrisisResponseActions(structuredClone(state), 'ai-1');
    const b = getCrisisResponseActions(structuredClone(state), 'ai-1');
    expect(a).toEqual(b);
  });

  it('#590 MR3: quarantines and funds remedy for an AI civ\'s own famine crisis, same as outbreak', () => {
    const state = responseState({
      turn: 0, opponentChallenge: 'veteran',
      civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 1000 } },
      activeCrises: { 'crisis-1': outbreakCrisis({ archetype: 'famine', flavorId: 'crop-blight' }) },
    });
    const actions = getCrisisResponseActions(state, 'ai-1');
    expect(actions).toContainEqual({ kind: 'quarantine', crisisId: 'crisis-1', cityId: 'c1' });
    expect(actions).toContainEqual({ kind: 'fund-remedy', crisisId: 'crisis-1', cityId: 'c1' });
  });

  // #919 MR1: prefer a single nationwide remedy for a wide outbreak once Medicine is in.
  it('funds a nationwide remedy for a wide outbreak when the civ has Medicine and the gold', () => {
    const state = responseState({
      civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 100_000, techState: { completed: ['medicine'] } } },
      cities: {
        c1: { id: 'c1', population: 5, owner: 'ai-1' },
        c2: { id: 'c2', population: 4, owner: 'ai-1' },
        c3: { id: 'c3', population: 3, owner: 'ai-1' },
      },
      activeCrises: { 'crisis-1': outbreakCrisis({ cityIds: ['c1', 'c2', 'c3'] }) },
    });
    const actions = getCrisisResponseActions(state, 'ai-1');
    expect(actions.some(a => a.kind === 'empire-contain')).toBe(true);
    expect(actions.filter(a => a.kind === 'fund-remedy').length).toBe(0); // not also a single-city remedy
  });

  it('does NOT fund a nationwide remedy without the Medicine tech', () => {
    const state = responseState({
      civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 100_000, techState: { completed: [] } } },
      cities: {
        c1: { id: 'c1', population: 5, owner: 'ai-1' },
        c2: { id: 'c2', population: 4, owner: 'ai-1' },
        c3: { id: 'c3', population: 3, owner: 'ai-1' },
      },
      activeCrises: { 'crisis-1': outbreakCrisis({ cityIds: ['c1', 'c2', 'c3'] }) },
    });
    const actions = getCrisisResponseActions(state, 'ai-1');
    expect(actions.some(a => a.kind === 'empire-contain')).toBe(false);
  });
});

// #526 MR4 — AI catastrophe restoration: pair idle workers with the nearest
// canRestoreLand-eligible tile in a catastrophe crisis's tileKeys, gated by
// crisisResponseDelayTurns like the other response actions.
function plainTile(coord: HexCoord, owner: string | null): Draft<HexTile> {
  return {
    coord, terrain: 'grassland', elevation: 'lowland', resource: null,
    improvement: 'none', owner, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
}

function devastatedTile(coord: HexCoord, owner: string, devastatedUntilTurn = 100): Draft<HexTile> {
  return { ...plainTile(coord, owner), devastatedUntilTurn };
}

function workerUnit(id: string, owner: string, position: HexCoord, overrides: Partial<Unit> = {}): Unit {
  return {
    id, type: 'worker', owner, position, movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, chargesRemaining: 2, isResting: false,
    ...overrides,
  } as Unit;
}

function catastropheCrisis(overrides: Partial<ActiveCrisis> = {}): ActiveCrisis {
  return {
    id: 'crisis-2', flavorId: 'earthquake', archetype: 'catastrophe', targetCivId: 'ai-1',
    cityIds: ['c1'], tileKeys: ['2,0'], startedTurn: 0, stage: 'recovery', turnsInStage: 1,
    ...overrides,
  };
}

const CITY_POS: HexCoord = { q: 0, r: 0 };
const WORKER_POS: HexCoord = { q: 1, r: 0 };
const DEVASTATED_POS: HexCoord = { q: 2, r: 0 };

function restoreState(overrides: Record<string, unknown> = {}): GameState {
  return completeCivs({
    turn: 0,
    opponentChallenge: 'veteran',
    civilizations: {
      'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 1000, techState: { completed: [] } },
    },
    cities: { c1: { id: 'c1', population: 5, owner: 'ai-1', position: CITY_POS } },
    map: {
      width: 10, height: 10, wrapsHorizontally: false, rivers: [],
      tiles: {
        '0,0': plainTile(CITY_POS, 'ai-1'),
        '1,0': plainTile(WORKER_POS, 'ai-1'),
        '2,0': devastatedTile(DEVASTATED_POS, 'ai-1'),
      },
    },
    units: { 'worker-1': workerUnit('worker-1', 'ai-1', WORKER_POS) },
    activeCrises: { 'crisis-2': catastropheCrisis() },
    ...overrides,
  } as unknown as GameState);
}

describe('getCrisisResponseActions — restore (catastrophe)', () => {
  it('assigns an idle worker to the nearest devastated tile immediately for veteran (age 0)', () => {
    const actions = getCrisisResponseActions(restoreState({ turn: 0, opponentChallenge: 'veteran' }), 'ai-1');
    expect(actions).toContainEqual({ kind: 'restore', crisisId: 'crisis-2', tileKey: '2,0', workerUnitId: 'worker-1', nextStep: DEVASTATED_POS });
  });

  it('withholds restore tasking until crisis age reaches crisisResponseDelayTurns (explorer: age 4)', () => {
    const notYet = getCrisisResponseActions(restoreState({ turn: 3, opponentChallenge: 'explorer' }), 'ai-1');
    expect(notYet.some(a => a.kind === 'restore')).toBe(false);
    const now = getCrisisResponseActions(restoreState({ turn: 4, opponentChallenge: 'explorer' }), 'ai-1');
    expect(now).toContainEqual({ kind: 'restore', crisisId: 'crisis-2', tileKey: '2,0', workerUnitId: 'worker-1', nextStep: DEVASTATED_POS });
  });

  it('never re-tasks a worker already committed to a workerTask', () => {
    const state = restoreState({
      units: {
        'worker-1': workerUnit('worker-1', 'ai-1', WORKER_POS, {
          workerTask: { action: 'farm', coord: WORKER_POS },
        }),
      },
    });
    expect(getCrisisResponseActions(state, 'ai-1').some(a => a.kind === 'restore')).toBe(false);
  });

  it('never re-tasks a worker already committed to a trade route', () => {
    const state = restoreState({
      units: { 'worker-1': workerUnit('worker-1', 'ai-1', WORKER_POS, { committedToRouteId: 'route-1' }) },
    });
    expect(getCrisisResponseActions(state, 'ai-1').some(a => a.kind === 'restore')).toBe(false);
  });

  it('does not assign a tile that is not actually devastated', () => {
    const state = restoreState({
      map: {
        width: 10, height: 10, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': plainTile(CITY_POS, 'ai-1'),
          '1,0': plainTile(WORKER_POS, 'ai-1'),
          '2,0': plainTile(DEVASTATED_POS, 'ai-1'),
        },
      },
    });
    expect(getCrisisResponseActions(state, 'ai-1').some(a => a.kind === 'restore')).toBe(false);
  });

  it('never generates a restore action for a human civ', () => {
    const state = restoreState({
      civilizations: { p1: { id: 'p1', isHuman: true, isEliminated: false, gold: 1000, techState: { completed: [] } } },
      cities: { c1: { id: 'c1', population: 5, owner: 'p1', position: CITY_POS } },
      map: {
        width: 10, height: 10, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': plainTile(CITY_POS, 'p1'),
          '1,0': plainTile(WORKER_POS, 'p1'),
          '2,0': devastatedTile(DEVASTATED_POS, 'p1'),
        },
      },
      units: { 'worker-1': workerUnit('worker-1', 'p1', WORKER_POS) },
      activeCrises: { 'crisis-2': catastropheCrisis({ targetCivId: 'p1' }) },
    });
    expect(getCrisisResponseActions(state, 'p1')).toEqual([]);
  });
});

// #526 MR4 — end-to-end payoff: run real turns (crisis tick + full AI tactical
// round) and confirm the delay knob actually decides the resilience-bonus
// outcome, not just that a 'restore' action gets proposed in isolation.
function makeE2ECity(id: string, owner: string, position: HexCoord): City {
  return {
    id, name: id, owner, position, population: 5, food: 0, foodNeeded: 20,
    buildings: [], productionQueue: [], productionProgress: 0,
    ownedTiles: [position], workedTiles: [], focus: 'balanced', maturity: 'outpost',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
  };
}

// A straight 4-tile line from the worker's start to the devastated tile. This
// distance (rather than the isolated tests' "adjacent") is deliberately wide:
// it keeps veteran (delay 0) finishing well inside the fixed 5-turn recovery
// window and explorer (delay 4) finishing well outside it regardless of the
// exact per-round movement rate the tactical layer happens to grant, so the
// assertion isn't a coin-flip on an off-by-one in round accounting.
//
// The devastated tile sits at distance 3 from the city (not further) because
// territory.commands.ts's per-turn recalculateTerritory() re-derives tile
// ownership from each city's claim radius every round (getBaseTerritoryRadius
// -> 3 for population >= 4) — a manually-forced `owner` on a tile outside
// that radius gets silently reset to null on the very first round, which
// fails canRestoreLand's ownership check. The worker itself doesn't need to
// stand on owned land, so it starts outside the radius to keep the distance.
function buildRestorationScenario(challenge: 'veteran' | 'explorer'): { state: GameState; cityId: string; civId: string } {
  const civId = 'ai-1';
  const base = createNewGame(undefined, `restore-e2e-${challenge}`, 'small');

  const cityPos: HexCoord = { q: 0, r: 0 };
  const workerPos: HexCoord = { q: -1, r: 0 };
  const devastatedPos: HexCoord = { q: 3, r: 0 };
  const city = makeE2ECity('ai-capital', civId, cityPos);

  const tiles: Draft<Record<string, HexTile>> = { ...draftOf(base.map.tiles) };
  for (let q = -1; q <= 3; q++) {
    const coord: HexCoord = { q, r: 0 };
    tiles[hexKey(coord)] = {
      coord, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      ...(q === 3 ? { devastatedUntilTurn: base.turn + 8 } : {}),
    };
  }

  const rivalTile = Object.values(base.map.tiles).find(tile => tile.coord.r >= 6) ?? fixtureValue(Object.values(base.map.tiles)[0]);
  const rivalPos: HexCoord = { ...rivalTile.coord };
  tiles[hexKey(rivalPos)] = {
    coord: rivalPos, terrain: 'grassland', elevation: 'lowland', resource: null,
    improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
  };
  const rivalCity = makeE2ECity('player-capital', 'player', rivalPos);

  const worker = createUnit('worker', civId, workerPos, base.idCounters);

  const crisis: ActiveCrisis = {
    id: 'crisis-e2e', flavorId: 'earthquake', archetype: 'catastrophe', targetCivId: civId,
    cityIds: [city.id], tileKeys: [hexKey(devastatedPos)], startedTurn: base.turn, stage: 'recovery', turnsInStage: 1,
  };

  const state: GameState = {
    ...base,
    opponentChallenge: challenge,
    // Keep a distant living human capital so Domination does not set gameOver on round 1 (#2461).
    cities: { [city.id]: city, [rivalCity.id]: rivalCity },
    units: { [worker.id]: worker },
    // The fixture replaces every city, so the generated city-states (whose records name a city) go too (#1995).
    minorCivs: {},
    map: { ...base.map, tiles },
    civilizations: {
      ...base.civilizations,
      player: { ...fixtureValue(base.civilizations.player), cities: [rivalCity.id], units: [] },
      [civId]: { ...fixtureValue(base.civilizations[civId]), cities: [city.id], units: [worker.id] },
    },
    activeCrises: { [crisis.id]: crisis },
  };
  return { state, cityId: city.id, civId };
}

function runRestorationRounds(state: GameState, rounds: number): GameState {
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

describe('AI catastrophe restoration — end to end (#526 MR4)', () => {
  // 2.4 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('veteran (delay 0) restores the tile in time and earns the resilience bonus', () => {
    const { state, cityId } = buildRestorationScenario('veteran');
    const final = runRestorationRounds(state, 12);
    expect(final.cities[cityId]?.resilienceBonusUntilTurn).toBeDefined();
  }, simTimeout(1_197));

  // 2.7 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('explorer (delay 4) misses the recovery window and never earns the bonus', () => {
    const { state, cityId } = buildRestorationScenario('explorer');
    const final = runRestorationRounds(state, 20);
    expect(final.cities[cityId]?.resilienceBonusUntilTurn).toBeUndefined();
  }, simTimeout(1_352));
});

describe('applyCrisisResponses', () => {
  it('applies a funded remedy via applyRemedy, deducting real gold', () => {
    const state = responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: 200 } } });
    const next = applyCrisisResponses(state, new EventBus());
    expect((next.civilizations['ai-1'] as { gold: number }).gold).toBe(200 - 75);
    expect(fixtureValue(next.activeCrises!['crisis-1']).remedyCompletionByCity).toHaveProperty('c1');
  });

  it('does not deduct gold or start a remedy when treasury is short', () => {
    const state = responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: 100 } } });
    const next = applyCrisisResponses(state, new EventBus());
    expect((next.civilizations['ai-1'] as { gold: number }).gold).toBe(100);
    expect(fixtureValue(next.activeCrises!['crisis-1']).remedyCompletionByCity ?? {}).not.toHaveProperty('c1');
  });

  it('applies a quarantine via applyQuarantine, marking the city quarantined', () => {
    const state = responseState({ turn: 0, opponentChallenge: 'veteran' });
    const next = applyCrisisResponses(state, new EventBus());
    expect(fixtureValue(next.activeCrises!['crisis-1']).quarantinedCityIds).toContain('c1');
  });

  it('never touches a human civ crisis', () => {
    const state = responseState({
      civilizations: { p1: { id: 'p1', isHuman: true, isEliminated: false, gold: 1000 } },
      activeCrises: { 'crisis-1': outbreakCrisis({ targetCivId: 'p1' }) },
    });
    const next = applyCrisisResponses(state, new EventBus());
    expect(next.activeCrises!['crisis-1']).toEqual(state.activeCrises!['crisis-1']);
    expect((next.civilizations.p1 as { gold: number }).gold).toBe(1000);
  });

  // #919 MR1: the empire-contain action is dispatched end-to-end, deducting gold,
  // scheduling remedies in every un-treated city, and emitting crisis:contained once.
  it('applies an empire-contain action: gold spent, remedies scheduled, event emitted', () => {
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:contained', e => events.push(e));
    const state = responseState({
      civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, isEliminated: false, gold: 100_000, techState: { completed: ['medicine'] } } },
      cities: {
        c1: { id: 'c1', population: 5, owner: 'ai-1' },
        c2: { id: 'c2', population: 4, owner: 'ai-1' },
        c3: { id: 'c3', population: 3, owner: 'ai-1' },
      },
      activeCrises: { 'crisis-1': outbreakCrisis({ cityIds: ['c1', 'c2', 'c3'] }) },
    });
    const next = applyCrisisResponses(state, bus);
    const crisis = next.activeCrises!['crisis-1'];
    expect(Object.keys(fixtureValue(crisis).remedyCompletionByCity ?? {}).sort()).toEqual(['c1', 'c2', 'c3']);
    expect((next.civilizations['ai-1'] as { gold: number }).gold).toBe(100_000 - (5 + 4 + 3) * 15);
    expect(events).toHaveLength(1);
  });
});

// The cure the AI is saving for: what `getCrisisResponseActions` needs in the treasury before it
// funds its next single-city remedy. The treasury holds this back from rush-buys, so an AI with a
// lingering outbreak saves up for the cure instead of spending down to its upkeep reserve forever.
describe('getAiCrisisRemedyReserve', () => {
  it('is the gold the remedy rule waits for (standard: appease cost 75 x 2.0)', () => {
    const state = responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: 0 } } });
    expect(getAiCrisisRemedyReserve(state, 'ai-1')).toBe(150);
  });

  it('matches the threshold at which the response actually funds the remedy', () => {
    const reserve = getAiCrisisRemedyReserve(responseState(), 'ai-1');
    const at = getCrisisResponseActions(
      responseState({ civilizations: { 'ai-1': { id: 'ai-1', isHuman: false, gold: reserve } } }), 'ai-1',
    );
    expect(at).toContainEqual({ kind: 'fund-remedy', crisisId: 'crisis-1', cityId: 'c1' });
  });

  it('is zero once every infected city already has a remedy underway', () => {
    const state = responseState({ activeCrises: { 'crisis-1': outbreakCrisis({ remedyCompletionByCity: { c1: 6 } }) } });
    expect(getAiCrisisRemedyReserve(state, 'ai-1')).toBe(0);
  });

  it('is zero with no outbreak or famine of its own', () => {
    expect(getAiCrisisRemedyReserve(responseState({ activeCrises: {} }), 'ai-1')).toBe(0);
    const someoneElses = responseState({ activeCrises: { 'crisis-1': outbreakCrisis({ targetCivId: 'ai-2' }) } });
    expect(getAiCrisisRemedyReserve(someoneElses, 'ai-1')).toBe(0);
  });

  it('is zero for a human civ, whose crisis choices stay theirs', () => {
    const state = responseState({
      civilizations: { p1: { id: 'p1', isHuman: true, isEliminated: false, gold: 0 } },
      activeCrises: { 'crisis-1': outbreakCrisis({ targetCivId: 'p1' }) },
    });
    expect(getAiCrisisRemedyReserve(state, 'p1')).toBe(0);
  });
});

// #hunt: a hunt crisis ends only when its foe dies, and the AI never went after one.
describe('getCrisisDispatchCandidates for hunt crises', () => {
  function huntState(flavorId: string, huntEntityId: string): WorkingState {
    const state = baseState('standard');
    state.pirates = { factions: {} } as GameState['pirates'];
    state.units = {
      beast: { id: 'beast', type: 'beast_wolf', owner: 'beasts', position: { q: 2, r: 1 } },
      ship: { id: 'ship', type: 'pirate_frigate', owner: 'pirate-1', position: { q: 2, r: 1 } },
    } as unknown as GameState['units'];
    state.barbarianCamps = { camp: { id: 'camp', position: { q: 2, r: 1 } } } as unknown as GameState['barbarianCamps'];
    state.pirateFleets = { fleet: { unitId: 'ship' } } as unknown as GameState['pirateFleets'];
    state.activeCrises = {
      hunt: {
        id: 'hunt', flavorId, archetype: 'hunt', targetCivId: 'ai-1', cityIds: [], tileKeys: [],
        startedTurn: 1, stage: 'menacing', turnsInStage: 1, huntEntityId,
      },
    };
    return state;
  }

  it('targets the beast of a beast hunt aimed at the civ', () => {
    expect(getCrisisDispatchCandidates(huntState('beast-awakening', 'beast'), 'ai-1')).toEqual([
      expect.objectContaining({ kind: 'hunt-foe', sourceId: 'hunt', targetUnitId: 'beast' }),
    ]);
  });

  it('targets the ship of a pirate hunt', () => {
    expect(getCrisisDispatchCandidates(huntState('corsair-armada', 'fleet'), 'ai-1')).toEqual([
      expect.objectContaining({ kind: 'hunt-foe', sourceId: 'hunt', targetUnitId: 'ship' }),
    ]);
  });

  it('targets the camp of a bandit hunt', () => {
    expect(getCrisisDispatchCandidates(huntState('bandit-uprising', 'camp'), 'ai-1')).toEqual([
      expect.objectContaining({ kind: 'hunt-camp', sourceId: 'hunt', targetCampId: 'camp' }),
    ]);
  });

  it('needs the foe to be visible now (no unearned exact targets)', () => {
    for (const [flavor, entity] of [['beast-awakening', 'beast'], ['corsair-armada', 'fleet'], ['bandit-uprising', 'camp']]) {
      const state = huntState(fixtureValue(flavor), fixtureValue(entity));
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles = {};
      expect(getCrisisDispatchCandidates(state, 'ai-1')).toEqual([]);
    }
  });

  it('ignores a hunt aimed at another civ, and one with no foe yet', () => {
    const other = huntState('beast-awakening', 'beast');
    owned(other.activeCrises, 'hunt').targetCivId = 'ai-2';
    expect(getCrisisDispatchCandidates(other, 'ai-1')).toEqual([]);
    const unspawned = huntState('beast-awakening', 'beast');
    unspawned.activeCrises!.hunt = { ...fixtureValue(unspawned.activeCrises!.hunt), stage: 'active', huntEntityId: undefined };
    expect(getCrisisDispatchCandidates(unspawned, 'ai-1')).toEqual([]);
  });
});

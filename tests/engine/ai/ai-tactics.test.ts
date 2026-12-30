import { rankAirSupport } from '@/engine/ai/ai-tactics-air';
import { calculateCityAssaultStrengths, getCityOwnerBonus } from '@/domain/combat/city-siege.queries';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { perturbHiddenStateForViewer } from '../../helpers/hidden-state';
import {
  applyPredictedAction,
  chooseAttackActionForUnit,
  chooseIdleDepletedShipReturn,
  chooseTacticalSequence,
  chooseUnitTacticalAction,
  rankUnitTacticalActions,
  reconcilePlannedAction,
  unitNeedsShipping,
  type AITacticalContext,
} from '@/engine/ai/ai-tactics';
import { exposureAt } from '@/engine/ai/ai-tactics-ranking';
import { createThreatMap } from '@/engine/ai/ai-threat-map';
import { cityWorth, exchangeValue, exposureCost, PTE, VALUE_MODULATION } from '@/engine/ai/ai-value-model';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { applyPirateAiResponse } from '@/engine/ai/ai-pirate-response';
import { createEmptyPirateState } from '@/core/pirate-state';
import type {
  AIStrategicPlan,
  GameState,
  HexCoord,
  OpponentChallenge,
  Unit,
  UnitType,
} from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { canFoundCityAt } from '@/domain/cities/founding-site.queries';
import { cityDistance } from '@/domain/cities/city-coords.queries';
import { isCityCenterTerrain, MIN_CITY_CENTER_DISTANCE } from '@/domain/world/city-sites.queries';
import { hexKey } from '@/kernel/hex-utils';
import { getMajorCivBlockadeCityIds } from '@/domain/economy/blockade.queries';
import { canUnloadUnitFromTransport } from '@/domain/units/transport.queries';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { findPath } from '@/domain/units/pathfinding.queries';
import * as combatSystem from '@/domain/combat/combat.queries';
import { forecastCombat } from '@/domain/combat/battle-forecast.queries';
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { canParadrop, getAirAssaultTargets } from '@/systems/airborne-system';
import { getLegalAirMissionTargets } from '@/systems/air-operations-system';
import { resolveUnitCityBombardment } from '@/domain/combat/city-bombardment.commands';
import { createOperationalRouting, getOperationalRoute, MAX_OPERATIONAL_ROUTE_QUERIES } from '@/engine/ai/ai-operational-routing';
import * as pathfinding from '@/domain/units/pathfinding.queries';
import * as movementLegality from '@/domain/units/movement-legality.queries';
import { createMicroBoard } from '../../helpers/micro-board';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { owned, ownedAll, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';
import type { AITarget } from '@/core/types/ai';
import { aimAt, type PlanOverrides } from '../../helpers/ai-plan-fixture';

const AI = 'ai-1';
const HUMAN = 'player';

describe('known operational routes', () => {
  it.each(['medium', 'large'] as const)('bounds operational searches on a %s map', mapSize => {
    const state = createNewGame({ civType: 'egypt', mapSize, opponentCount: 1, gameTitle: 'Operational budget', seed: `operational-budget-${mapSize}`, opponentChallenge: 'veteran' });
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'grassland';
    owned(state, 'map').rivers = [];
    const tiles = Object.values(state.map.tiles);
    const unit = addUnit(state, 'scale-router', 'warrior', AI, tiles[0]!.coord);
    owned(owned(state.civilizations, AI), 'visibility').tiles = Object.fromEntries(tiles.map(tile => [hexKey(tile.coord), 'visible']));
    const routing = createOperationalRouting();
    const spy = vi.spyOn(pathfinding, 'findPath');
    try {
      for (const tile of tiles.slice(1, 49)) getOperationalRoute(state, unit, tile.coord, routing);
      expect(spy).toHaveBeenCalledTimes(MAX_OPERATIONAL_ROUTE_QUERIES);
      expect(routing.remainingQueries).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('caches equal known snapshots and caps added searches across targets', () => {
    const state = makeState('veteran');
    const unit = addUnit(state, 'router', 'warrior', AI, { q: 0, r: 0 });
    const routing = createOperationalRouting();
    const spy = vi.spyOn(pathfinding, 'findPath');
    try {
      const target = { q: 4, r: 0 };
      const route = getOperationalRoute(state, unit, target, routing);
      expect(route).not.toBeNull();
      expect(getOperationalRoute(structuredClone(state), unit, target, routing)).toEqual(route);
      expect(spy).toHaveBeenCalledTimes(1);
      for (let q = 1; q < MAX_OPERATIONAL_ROUTE_QUERIES + 10; q += 1) {
        getOperationalRoute(state, unit, { q, r: 1 }, routing);
      }
      expect(spy).toHaveBeenCalledTimes(MAX_OPERATIONAL_ROUTE_QUERIES);
      expect(routing.remainingQueries).toBe(0);
      expect(getOperationalRoute(state, unit, target, routing)).toEqual(route);
    } finally {
      spy.mockRestore();
    }
  });

  it('ignores hidden troops and hidden changes to observed terrain, roads and ownership', () => {
    let state = makeState('veteran');
    const unit = addUnit(state, 'router', 'warrior', AI, { q: 0, r: 0 });
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
    for (const key of Object.keys(state.map.tiles)) owned(owned(state.civilizations, AI), 'visibility').tiles[key] = 'fog';
    owned(owned(state.civilizations, AI), 'visibility').tiles['0,0'] = 'visible';
    const hidden = structuredClone(state);
    addUnit(hidden, 'hidden-tank', 'tank', HUMAN, { q: 3, r: 0 });
    owned(hidden, 'map').tiles['3,0']!.terrain = 'ocean';
    owned(hidden, 'map').tiles['3,0']!.owner = HUMAN;
    owned(hidden, 'map').tiles['3,0']!.hasRoad = true;
    const target = { q: 5, r: 0 };
    expect(getOperationalRoute(hidden, unit, target, createOperationalRouting()))
      .toEqual(getOperationalRoute(state, unit, target, createOperationalRouting()));
    expect(getOperationalRoute(state, unit, target, createOperationalRouting())).not.toBeNull();
  });

  it('never searches unexplored terrain or routes through a known closed border', () => {
    const state = makeState('veteran');
    const unit = addUnit(state, 'router', 'warrior', AI, { q: 0, r: 0 });
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,0'] = 'unexplored';
    expect(getOperationalRoute(state, unit, { q: 4, r: 0 }, createOperationalRouting())).toBeNull();
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,0'] = 'visible';
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [];
    owned(state, 'map').tiles['4,0']!.owner = HUMAN;
    expect(getOperationalRoute(state, unit, { q: 4, r: 0 }, createOperationalRouting())).toBeNull();
  });
});

function makeState(challenge: OpponentChallenge = 'standard'): WorkingState {
  const state = createNewGame({
    civType: 'egypt',
    mapSize: 'small',
    opponentCount: 1,
    gameTitle: 'AI tactics',
    seed: 'ai-tactics',
    opponentChallenge: challenge,
  });
  state.gameId = 'ai-tactics-game';
  state.turn = 12;
  state.units = {};
  state.cities = {};
  owned(state, 'map').wrapsHorizontally = false;
  owned(state, 'map').rivers = [];
  for (const tile of Object.values(owned(state, 'map').tiles)) {
    tile.terrain = 'grassland';
    tile.elevation = 'lowland';
    tile.owner = null;
    tile.improvement = 'none';
    tile.improvementTurnsLeft = 0;
    tile.resource = null;
    tile.hasRiver = false;
  }
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
  }
  ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
  ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
  owned(owned(state.civilizations, AI), 'visibility').tiles = Object.fromEntries(
    Object.keys(state.map.tiles).map(key => [key, 'visible' as const]),
  );
  return state;
}

function addUnit(
  state: WorkingState,
  id: string,
  type: UnitType,
  owner: string,
  position: HexCoord,
  overrides: Partial<Draft<Unit>> = {},
): Draft<Unit> {
  const unit = {
    ...createUnit(type, owner, position, state.idCounters),
    id,
    ...overrides,
  };
  state.units[id] = unit;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
  return unit;
}

function addCity(state: WorkingState, id: string, owner: string, position: HexCoord) {
  const city = foundCity(owner, position, state.map, state.idCounters);
  city.id = id;
  state.cities[id] = city;
  owned(state.civilizations, owner).cities.push(id);
  return city;
}

/** A real land tile at least `minDistance` from every city in the fixture. */
function distantLandTile(state: GameState, minDistance: number): HexCoord {
  const cities = Object.values(state.cities).map(city => city.position);
  const tile = Object.values(state.map.tiles).find(candidate =>
    isCityCenterTerrain(candidate.terrain)
    && cities.every(position =>
      cityDistance(candidate.coord, position, state.map) >= minDistance));
  if (!tile) throw new Error('fixture has no distant land tile');
  return tile.coord;
}

function makePlan(
  defaultTarget: AITarget,
  assignedUnitIds: string[],
  overrides: PlanOverrides = {},
): AIStrategicPlan {
  const { objective, target = defaultTarget, ...details } = overrides;
  return {
    id: 'tactical-plan',
    actorId: AI,
    ...aimAt(target, objective),
    theaterId: 'test-theater',
    phase: 'attacking',
    reasonCodes: ['continue-active-war'],
    commitment: 0.7,
    createdTurn: 10,
    reconsiderAfterTurn: 15,
    expiresAfterTurn: 25,
    lastProgressTurn: 11,
    requiredRoles: { frontline: 1, capture: 1 },
    assignedUnitIds,
    ...details,
  };
}

describe('naval city bombardment', () => {
  it('offers a visible hostile city to an eligible warship without treating it as a capture', () => {
    const state = makeState();
    const ship = addUnit(state, 'ship', 'frigate', AI, { q: 2, r: 2 }, { movementPointsLeft: 3 });
    const city = addCity(state, 'target-city', HUMAN, { q: 3, r: 2 });
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, [ship.id]);

    expect(rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: [ship.id] }, ship.id)
      .some(candidate => candidate.action.kind === 'bombard-city'
        && candidate.action.unitId === ship.id
        && candidate.action.cityId === city.id)).toBe(true);
  });
});

describe('#2339 siege role in AI bombardment scoring', () => {
  // Every range-1 unit beside a city ranks capture instead of shelling it, so a range-2 line unit
  // stands in for the Tank here.
  it('values an Artillery shot at a fortified city above a line unit shot', () => {
    const score = (type: 'artillery' | 'crossbowman') => {
      const state = makeState();
      const city = addCity(state, 'target-city', HUMAN, { q: 4, r: 2 });
      city.buildings = ['walls', 'star_fort'];
      const unit = addUnit(state, 'gun', type, AI, { q: 2, r: 2 }, { movementPointsLeft: 3 });
      const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, [unit.id]);
      return rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: [unit.id] }, unit.id)
        .find(candidate => candidate.action.kind === 'bombard-city')?.score ?? 0;
    };

    expect(score('crossbowman')).toBeGreaterThan(0);
    expect(score('artillery')).toBeGreaterThan(score('crossbowman'));
  });
});

describe('naval blockade tactical hooks (#1333)', () => {
  function setOcean(state: GameState, ...coords: HexCoord[]): void {
    for (const coord of coords) {
      const tile = owned(state, 'map').tiles[hexKey(coord)];
      if (tile) tile.terrain = 'ocean';
    }
  }

  it('a warship scores holding station in a visible hostile coastal city’s blockade ring', () => {
    const state = makeState();
    const city = addCity(state, 'target-city', HUMAN, { q: 4, r: 2 });
    setOcean(state, { q: 2, r: 2 }, { q: 3, r: 2 }, { q: 4, r: 3 });
    const ship = addUnit(state, 'ship', 'frigate', AI, { q: 2, r: 2 }, { movementPointsLeft: 3 });
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, [ship.id]);

    const moves = rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: [ship.id] }, ship.id)
      .filter(candidate => candidate.action.kind === 'move');
    expect(moves.some(candidate => candidate.action.kind === 'move'
      && hexDistance(candidate.action.destination, city.position) <= 2)).toBe(true);
  });

  it('a warship moves to contest a hostile blockade of its own city even when the plan points elsewhere', () => {
    const state = makeState();
    const ownCity = addCity(state, 'own-port', AI, { q: 6, r: 2 });
    setOcean(state, { q: 5, r: 2 }, { q: 6, r: 3 }, { q: 7, r: 2 }, { q: 8, r: 2 }, { q: 9, r: 2 }, { q: 10, r: 2 });
    addUnit(state, 'enemy-1', 'frigate', HUMAN, { q: 5, r: 2 }, { movementPointsLeft: 0 });
    addUnit(state, 'enemy-2', 'frigate', HUMAN, { q: 7, r: 2 }, { movementPointsLeft: 0 });
    const relief = addUnit(state, 'relief', 'frigate', AI, { q: 10, r: 2 }, { movementPointsLeft: 4 });
    const plan = makePlan({ kind: 'unit', id: 'enemy-1', lastKnownPosition: { q: 0, r: 0 } }, [relief.id]);

    const moves = rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: [relief.id] }, relief.id)
      .filter(candidate => candidate.action.kind === 'move');
    expect(moves.some(candidate => candidate.action.kind === 'move'
      && hexDistance(candidate.action.destination, ownCity.position) <= 2)).toBe(true);
  });

  it('a warship relieves the blockaded city it can sail to when a nearer one is on another sea (#1934)', () => {
    const state = makeState();
    // Land everywhere except two seas: the ship's along r === 0, and another along r === 5.
    for (let q = 0; q <= 14; q += 1) setOcean(state, { q, r: 0 }, { q, r: 5 });
    addCity(state, 'other-sea-port', AI, { q: 4, r: 4 });
    const reachable = addCity(state, 'same-sea-port', AI, { q: 13, r: 1 });
    for (const [id, position] of Object.entries({
      'enemy-1': { q: 3, r: 5 }, 'enemy-2': { q: 4, r: 5 }, 'enemy-3': { q: 13, r: 0 }, 'enemy-4': { q: 14, r: 0 },
    })) addUnit(state, id, 'galley', HUMAN, position, { movementPointsLeft: 0 }); // a fight one frigate can take on
    const relief = addUnit(state, 'relief', 'frigate', AI, { q: 6, r: 0 }, { movementPointsLeft: 4 });
    const plan = makePlan({ kind: 'unit', id: 'enemy-1', lastKnownPosition: { q: 0, r: 0 } }, [relief.id]);
    expect([...getMajorCivBlockadeCityIds(state)].sort()).toEqual(['other-sea-port', 'same-sea-port']);

    // The plan pulls the other way (q === 0), so a move that scores this high toward the far port is relief.
    const best = rankUnitTacticalActions({ state, actorId: AI, plan, assignedUnitIds: [relief.id] }, relief.id)
      .find(candidate => candidate.action.kind === 'move');
    expect(best?.action.kind === 'move'
      && hexDistance(best.action.destination, reachable.position) < hexDistance(relief.position, reachable.position)).toBe(true);
  });
});

function context(
  state: GameState,
  plan: AIStrategicPlan,
): AITacticalContext {
  return {
    state,
    actorId: AI,
    plan,
    assignedUnitIds: plan.assignedUnitIds,
  };
}

// #1087 tactical-parity invariant: fixed battlefield + fixed plan + fixed challenge must
// produce identical tactical output regardless of personality. `AITacticalContext` (above)
// structurally carries no personality field -- confirmed by grep across ai-tactics.ts and
// strategic-roles.queries.ts (zero `personality`/`PersonalityTraits`/`getPersonality` references) --
// so this test proves the invariant end-to-end through the real GameState pathway rather
// than only by that structural absence.
describe('#1087 tactical parity — personality must not affect tactical execution', () => {
  it('two civilizations with very different personalities (rome: aggressive/high warLikelihood vs egypt: diplomatic/low warLikelihood) produce byte-identical tactical sequences for the same battlefield, plan, and challenge', () => {
    const buildScenario = (civType: 'rome' | 'egypt') => {
      const state = makeState('veteran');
      owned(state.civilizations, AI).civType = civType;
      const attacker = addUnit(state, 'attacker', 'archer', AI, { q: 0, r: 0 });
      const swordsman = addUnit(state, 'swordsman', 'swordsman', AI, { q: 1, r: 0 });
      const defender = addUnit(state, 'defender', 'warrior', HUMAN, { q: 2, r: 0 });
      const plan = makePlan(
        { kind: 'unit', id: defender.id, lastKnownPosition: defender.position },
        [attacker.id, swordsman.id],
      );
      return chooseTacticalSequence(context(state, plan));
    };

    const romeActions = buildScenario('rome');
    const egyptActions = buildScenario('egypt');
    expect(romeActions).toEqual(egyptActions);
    expect(romeActions.length).toBeGreaterThan(0);
  });
});

describe('AI tactical action ranking', () => {
  it('scores an undetected agent as the archer the actor sees', () => {
    const state = makeState();
    const attacker = addUnit(state, 'attacker', 'warrior', AI, { q: 4, r: 4 });
    const defender = addUnit(state, 'defender', 'archer', HUMAN, { q: 5, r: 4 });
    const plan = makePlan({ kind: 'unit', id: defender.id, lastKnownPosition: defender.position }, [attacker.id]);
    const score = () => rankUnitTacticalActions(context(state, plan), attacker.id)
      .find(action => action.action.kind === 'attack')?.score;
    const archer = score();
    expect(archer).toBeTypeOf('number');
    defender.type = 'spy_scout';
    const spy = createSpyFromUnit({ ...createEspionageCivState(), maxSpies: 1 }, defender.id, HUMAN, 'spy_scout', 'tactics');
    state.espionage = { ...state.espionage, [HUMAN]: setDisguise(spy.state, defender.id, 'archer') };
    expect(score()).toBe(archer);
    addUnit(state, 'detector', 'spy_scout', AI, { q: 5, r: 3 });
    expect(score()).not.toBe(archer);
  });

  it('bases attack scoring and the predicted exchange on the information available to the actor', () => {
    const state = makeState();
    const eraTwo = getEraAdvancementTechs(2).map(tech => tech.id);
    owned(owned(state.civilizations, AI), 'techState').completed = eraTwo;
    const attacker = addUnit(state, 'attacker', 'warrior', AI, { q: 4, r: 4 });
    const defender = addUnit(state, 'defender', 'warrior', HUMAN, { q: 5, r: 4 });
    const plan = makePlan({ kind: 'unit', id: defender.id, lastKnownPosition: defender.position }, [attacker.id]);
    const project = () => {
      const tactical = context(state, plan);
      const attack = rankUnitTacticalActions(tactical, attacker.id).find(candidate => candidate.action.kind === 'attack');
      expect(attack).toBeDefined();
      return { score: attack!.score, hp: applyPredictedAction(state, tactical, attack!.action).units[defender.id]?.health };
    };
    const first = project();
    owned(owned(state.civilizations, HUMAN), 'techState').completed = eraTwo;
    expect(project()).toEqual(first);
  });
  it('evaluates attacks from expected-value forecasts without peeking at deterministicCombatSeed (#1956)', () => {
    const stateA = makeState('veteran');
    stateA.gameId = 'ev-seed-alpha';
    const attackerA = addUnit(stateA, 'attacker', 'warrior', AI, { q: 0, r: 0 });
    const defenderA = addUnit(stateA, 'defender', 'warrior', HUMAN, { q: 1, r: 0 });
    const planA = makePlan(
      { kind: 'unit', id: defenderA.id, lastKnownPosition: defenderA.position },
      [attackerA.id],
      { objective: 'repel' },
    );

    const stateB = workingStateOf(stateA);
    stateB.gameId = 'ev-seed-omega';
    expect(combatSystem.deterministicCombatSeed(stateA.gameId, stateA.turn, attackerA.id, defenderA.id))
      .not.toBe(combatSystem.deterministicCombatSeed(stateB.gameId, stateB.turn, attackerA.id, defenderA.id));

    const seedSpy = vi.spyOn(combatSystem, 'deterministicCombatSeed');
    const resolveCombatSpy = vi.spyOn(combatSystem, 'resolveCombat');
    try {
      const rankedA = rankUnitTacticalActions(context(stateA, planA), attackerA.id);
      const rankedB = rankUnitTacticalActions(context(stateB, planA), attackerA.id);
      const actionsA = chooseTacticalSequence(context(stateA, planA));
      const actionsB = chooseTacticalSequence(context(stateB, planA));
      const attackAction = { kind: 'attack' as const, unitId: attackerA.id, targetUnitId: defenderA.id };
      const predictedA = applyPredictedAction(stateA, context(stateA, planA), attackAction);
      const predictedB = applyPredictedAction(stateB, context(stateB, planA), attackAction);

      expect(seedSpy).not.toHaveBeenCalled();
      expect(resolveCombatSpy).not.toHaveBeenCalled();
      expect(actionsA).toContainEqual(attackAction);
      expect(actionsA).toEqual(actionsB);
      expect(rankedA).toEqual(rankedB);
      expect(predictedA.units[defenderA.id]?.health).toBe(predictedB.units[defenderA.id]?.health);
      expect(predictedA.units[attackerA.id]?.health).toBe(predictedB.units[attackerA.id]?.health);
    } finally {
      seedSpy.mockRestore();
      resolveCombatSpy.mockRestore();
    }
  });

  it('uses safe ranged fire before committing a capture unit', () => {
    const state = makeState('veteran');
    addUnit(state, 'archer', 'archer', AI, { q: 0, r: 0 });
    addUnit(state, 'swordsman', 'swordsman', AI, { q: 1, r: 0 });
    addUnit(state, 'defender', 'warrior', HUMAN, { q: 2, r: 0 });
    const city = addCity(state, 'target-city', HUMAN, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['archer', 'swordsman'],
    );

    const actions = chooseTacticalSequence(context(state, plan));

    expect(actions[0]).toMatchObject({ kind: 'attack', unitId: 'archer' });
    expect(actions.findIndex(action => action.unitId === 'swordsman'))
      .toBeGreaterThan(actions.findIndex(action => action.unitId === 'archer'));
  });

  it.each(['autonomous_frigate', 'exosuit_infantry'] satisfies UnitType[])('selects %s for a legal tactical attack', type => {
    const state = makeState('standard');
    const attacker = addUnit(state, 'attacker', type, AI, { q: 0, r: 0 });
    const defender = addUnit(state, 'defender', 'warrior', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: defender.id, lastKnownPosition: defender.position },
      [attacker.id],
      { objective: 'repel' },
    );

    expect(chooseUnitTacticalAction(context(state, plan), attacker.id))
      .toMatchObject({ kind: 'attack', unitId: attacker.id, targetUnitId: defender.id });
  });

  // #1503 MR06: major-civ AI targeting must not need a trade-unit whitelist either — the generic
  // "hostile unit" target list has to cover every trade tier, exactly like the barbarian and pirate
  // systems now derive their rosters from the shared trade-role query.
  it.each(['caravan', 'merchant_wagon', 'freight_convoy'] satisfies UnitType[])(
    'treats a hostile %s as a legal attack target (#1503)',
    type => {
      const state = makeState('standard');
      const attacker = addUnit(state, 'attacker', 'warrior', AI, { q: 0, r: 0 });
      const trader = addUnit(state, 'trader', type, HUMAN, { q: 1, r: 0 });
      const plan = makePlan(
        { kind: 'unit', id: trader.id, lastKnownPosition: trader.position },
        [attacker.id],
        { objective: 'repel' },
      );

      expect(chooseUnitTacticalAction(context(state, plan), attacker.id))
        .toMatchObject({ kind: 'attack', unitId: 'attacker', targetUnitId: 'trader' });
    },
  );

  it('treats a hostile merchant hull as a legal attack target for a warship (#1503)', () => {
    const state = makeState('standard');
    owned(state, 'map').tiles['0,0'] = { ...state.map.tiles['0,0'], terrain: 'ocean' } as never;
    owned(state, 'map').tiles['1,0'] = { ...state.map.tiles['1,0'], terrain: 'ocean' } as never;
    const attacker = addUnit(state, 'attacker', 'galley', AI, { q: 0, r: 0 });
    const trader = addUnit(state, 'trader', 'naval_trader', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: trader.id, lastKnownPosition: trader.position },
      [attacker.id],
      { objective: 'repel' },
    );

    expect(chooseUnitTacticalAction(context(state, plan), attacker.id))
      .toMatchObject({ kind: 'attack', unitId: 'attacker', targetUnitId: 'trader' });
  });

  it('selects Combat Drone for a legal air strike from its air base', () => {
    const state = makeState('standard');
    const base = addCity(state, 'drone-base', AI, { q: 0, r: 0 });
    const drone = addUnit(state, 'drone', 'combat_drone', AI, { q: 0, r: 0 }, {
      airBase: { kind: 'city', cityId: base.id },
    });
    const defender = addUnit(state, 'defender', 'warrior', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: defender.id, lastKnownPosition: defender.position },
      [drone.id],
      { objective: 'repel' },
    );

    expect(chooseUnitTacticalAction(context(state, plan), drone.id))
      .toMatchObject({ kind: 'air-strike', unitId: drone.id, target: defender.position });
  });

  it('only ranks an air strike on a submarine once the actor can detect it', () => {
    const state = makeState();
    const base = addCity(state, 'base', AI, { q: 0, r: 0 });
    const drone = addUnit(state, 'drone', 'combat_drone', AI, base.position,
      { airBase: { kind: 'city', cityId: base.id } });
    const target = addUnit(state, 'target', 'submarine', HUMAN, { q: 2, r: 0 });
    owned(state, 'map').tiles[hexKey(target.position)]!.terrain = 'ocean';
    const plan = makePlan({ kind: 'unit', id: target.id, lastKnownPosition: target.position }, [drone.id]);
    const strikes = () => rankUnitTacticalActions(context(state, plan), drone.id).filter(a => a.action.kind === 'air-strike');
    expect(getLegalAirMissionTargets(state, drone.id, 'strike')).toEqual([]);
    expect(strikes()).toEqual([]);
    addUnit(state, 'escort', 'destroyer', AI, { q: 1, r: 0 });
    expect(strikes()).toMatchObject([{ action: { target: target.position } }]);
  });

  it('cannot predict a secret intercept order during air-strike lookahead', () => {
    const state = makeState();
    const base = addCity(state, 'base', AI, { q: 0, r: 0 });
    const enemyBase = addCity(state, 'enemy-base', HUMAN, { q: 4, r: 0 });
    const drone = addUnit(state, 'drone', 'combat_drone', AI, base.position,
      { airBase: { kind: 'city', cityId: base.id } });
    const fighter = addUnit(state, 'fighter', 'jet_fighter', HUMAN, enemyBase.position,
      { airBase: { kind: 'city', cityId: enemyBase.id } });
    const target = addUnit(state, 'target', 'warrior', HUMAN, { q: 2, r: 0 });
    const plan = makePlan({ kind: 'unit', id: target.id, lastKnownPosition: target.position }, [drone.id]);
    const predict = () => {
      const next = applyPredictedAction(state, context(state, plan), { kind: 'air-strike', unitId: drone.id, target: target.position });
      expect(next.units[drone.id]?.hasActed ?? true).toBe(true);
      return [next.units[drone.id]?.health, next.units[target.id]?.health];
    };
    const baseline = predict();
    expect(baseline[1] ?? 0).toBeLessThan(target.health);
    fighter.airMission = 'intercept';
    expect(predict()).toEqual(baseline);
  });

  it('scores a revealed stealth bomber from its resolved evasion exchange, not raw counter-strength', () => {
    const state = makeState('veteran');
    const fighter = addUnit(state, 'fighter', 'jet_fighter', AI, { q: 0, r: 0 });
    const bomber = addUnit(state, 'bomber', 'stealth_bomber', HUMAN, { q: 1, r: 0 });
    const signalsHub = addCity(state, 'signals-hub', AI, { q: 0, r: 1 });
    signalsHub.buildings = ['signals_hub'];
    const plan = makePlan(
      { kind: 'unit', id: bomber.id, lastKnownPosition: bomber.position },
      [fighter.id],
      { objective: 'repel' },
    );

    const candidate = rankUnitTacticalActions(context(state, plan), fighter.id)
      .find(entry => entry.action.kind === 'attack' && entry.action.targetUnitId === bomber.id);
    const forecast = forecastCombat(
      fighter,
      bomber,
      state.map,
      undefined,
      state.era,
      state,
    );
    const exchange = exchangeValue(fighter, bomber, forecast, 1, VALUE_MODULATION.veteran);
    const survivor = { ...fighter, health: Math.max(1, fighter.health - forecast.attackerDamage.expected) };
    const threats = createThreatMap(state, AI, createOperationalRouting()).at(state);
    const exposure = exposureCost(survivor, { ...threats.danger(fighter.position, survivor), supporters: 0 }, 1, VALUE_MODULATION.veteran);

    expect(forecast.strengths.exchange.kind).toBe('evasion');
    expect(candidate?.score).toBeCloseTo(exchange + PTE.planTarget - exposure * (1 - forecast.defenderKillChance), 5);
  });

  it('does not opportunistically attack beasts when beast contests are disabled', () => {
    const state = makeState('veteran');
    addUnit(state, 'captor', 'swordsman', AI, { q: 0, r: 0 });
    addUnit(state, 'beast', 'beast_boar', 'beasts', { q: 1, r: 0 });
    const city = addCity(state, 'target-city', HUMAN, { q: 4, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['captor'],
    );

    const actions = rankUnitTacticalActions(
      context(state, plan),
      'captor',
    );

    expect(actions).not.toContainEqual(expect.objectContaining({
      action: {
        kind: 'attack',
        unitId: 'captor',
        targetUnitId: 'beast',
      },
    }));
  });

  // #845 regression: before the DEFAULT_ATTACK_PROFILE fix, this exact scenario silently
  // produced zero attack candidates for the Galley -- not because of tribute protection or any
  // other AI-specific gate, but because canAttackUnitDomain rejected ANY naval-vs-naval attack
  // for a unit lacking its own attackProfile. This is civ-vs-civ (not pirate-hunting, which
  // routes through a separate bespoke path and never hit the bug), so it proves the fix applies
  // to ordinary AI-vs-player and AI-vs-AI naval combat, not just the pirate special case.
  it('offers a Galley an attack against an adjacent hostile naval unit (civ-vs-civ, not pirates)', () => {
    const state = makeState('veteran');
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'ocean';
    fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'ocean';
    const warship = addUnit(state, 'warship', 'galley', AI, { q: 0, r: 0 });
    const enemyShip = addUnit(state, 'enemy-ship', 'trireme', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: enemyShip.id, lastKnownPosition: enemyShip.position },
      [warship.id],
      { objective: 'repel' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), warship.id);

    expect(actions).toContainEqual(expect.objectContaining({
      action: { kind: 'attack', unitId: 'warship', targetUnitId: 'enemy-ship' },
    }));
  });

  it('offers the same attack at a lower opponent-challenge (difficulty) setting too', () => {
    const state = makeState('standard');
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'ocean';
    fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'ocean';
    const warship = addUnit(state, 'warship', 'trireme', AI, { q: 0, r: 0 });
    const enemyShip = addUnit(state, 'enemy-ship', 'galley', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: enemyShip.id, lastKnownPosition: enemyShip.position },
      [warship.id],
      { objective: 'repel' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), warship.id);

    expect(actions).toContainEqual(expect.objectContaining({
      action: { kind: 'attack', unitId: 'warship', targetUnitId: 'enemy-ship' },
    }));
  });

  it('does not attack a pirate faction while tribute protection is active', () => {
    const state = makeState('veteran');
    fixtureValue(owned(state, 'map').tiles['0,0']).terrain = 'ocean';
    fixtureValue(owned(state, 'map').tiles['1,0']).terrain = 'ocean';
    fixtureValue(owned(state, 'map').tiles['3,0']).terrain = 'ocean';
    addUnit(state, 'warship', 'galley', AI, { q: 0, r: 0 });
    addUnit(
      state,
      'protected-pirate',
      'pirate_galley',
      'pirate-1',
      { q: 1, r: 0 },
    );
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1',
      name: 'The Red Wake',
      spawnedRound: 2,
      behavior: 'blockading',
      maritimeStage: 1,
      notoriety: 1,
      shipIds: ['protected-pirate'],
      headquarters: {
        kind: 'coastal-enclave',
        position: { q: 3, r: 0 },
        integrity: 100,
        maxIntegrity: 100,
      },
      tributeByCiv: {
        [AI]: {
          paidRound: state.turn,
          protectedUntilRound: state.turn + 3,
        },
      },
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
    };
    const plan = makePlan(
      { kind: 'unit', id: 'lane-raider', lastKnownPosition: { q: 3, r: 0 } },
      ['warship'],
      { objective: 'blockade' },
    );

    const actions = rankUnitTacticalActions(
      context(state, plan),
      'warship',
    );

    expect(actions).not.toContainEqual(expect.objectContaining({
      action: {
        kind: 'attack',
        unitId: 'warship',
        targetUnitId: 'protected-pirate',
      },
    }));
  });

  it('does not send a fast unit beyond support cohesion', () => {
    const state = makeState('veteran');
    addUnit(state, 'horseman', 'horseman', AI, { q: 1, r: 0 });
    const support = addUnit(state, 'support', 'warrior', AI, { q: 0, r: 2 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['horseman', 'support'],
      { objective: 'expand' },
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'horseman');

    expect(action.kind).toBe('move');
    const supportTurns = Math.ceil(
      hexDistance(
        support.position,
        action.kind === 'move' ? action.destination : support.position,
      )
      / UNIT_DEFINITIONS[support.type].movementPoints,
    );
    expect(supportTurns).toBeLessThanOrEqual(1);
  });

  it('withdraws a damaged unit toward reachable healing', () => {
    const state = makeState('standard');
    const city = addCity(state, 'home', AI, { q: 0, r: 0 });
    addUnit(state, 'damaged', 'warrior', AI, { q: 2, r: 0 }, {
      health: 35,
      movementPointsLeft: 1,
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['damaged'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'damaged');

    expect(action).toMatchObject({ kind: 'withdraw', unitId: 'damaged' });
    expect(hexDistance(action.kind === 'withdraw' ? action.destination : { q: 9, r: 9 }, city.position))
      .toBeLessThan(hexDistance({ q: 2, r: 0 }, city.position));
  });

  it('#544 MR5: withdraws a full-health unit with severe landSupply (not just low-health units)', () => {
    const state = makeState('standard');
    const city = addCity(state, 'home', AI, { q: 0, r: 0 });
    addUnit(state, 'overextended', 'warrior', AI, { q: 2, r: 0 }, {
      health: 100,
      movementPointsLeft: 1,
      landSupply: { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 },
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['overextended'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'overextended');

    expect(action).toMatchObject({ kind: 'withdraw', unitId: 'overextended' });
    expect(hexDistance(action.kind === 'withdraw' ? action.destination : { q: 9, r: 9 }, city.position))
      .toBeLessThan(hexDistance({ q: 2, r: 0 }, city.position));
  });

  it('#544 MR5: does not withdraw a full-health unit with full landSupply', () => {
    const state = makeState('standard');
    addCity(state, 'home', AI, { q: 0, r: 0 });
    addUnit(state, 'supplied', 'warrior', AI, { q: 2, r: 0 }, {
      health: 100,
      movementPointsLeft: 1,
      landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['supplied'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'supplied');

    expect(action.kind).not.toBe('withdraw');
  });

  it('#544 Rest UX: a wounded unsupported unit holds instead of resting when no healing position exists', () => {
    const state = makeState('standard');
    addUnit(state, 'stranded', 'warrior', AI, { q: 2, r: 0 }, {
      health: 35,
      movementPointsLeft: 1,
      landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['stranded'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'stranded');

    expect(action).toMatchObject({ kind: 'hold', unitId: 'stranded' });
  });

  it('rechecks nearby tactical ranks when the first of two wounded units rests', () => {
    const state = makeState('standard');
    const ids = ['rest-a', 'rest-b'];
    ids.forEach((id, i) => addUnit(state, id, 'warrior', AI, { q: 2 + i, r: 0 }, {
      health: 35,
      movementPointsLeft: 1,
      landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
    }));
    const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } }, ids);
    for (const id of ids) expect(chooseUnitTacticalAction(context(state, plan), id).kind).toBe('rest');
    expect(chooseTacticalSequence(context(state, plan))).toMatchObject(
      ids.map(unitId => ({ kind: 'rest', unitId })),
    );
  });

  it('#544 Rest UX: a wounded unit with no healing position still rests while its supply is full', () => {
    const state = makeState('standard');
    addUnit(state, 'resting', 'warrior', AI, { q: 2, r: 0 }, {
      health: 35,
      movementPointsLeft: 1,
      landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['resting'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'resting');

    expect(action).toMatchObject({ kind: 'rest', unitId: 'resting' });
  });

  it('#544 Rest UX: never proposes rest for a wounded unsupported unit with no better candidate', () => {
    const state = makeState('standard');
    addUnit(state, 'battered', 'warrior', AI, { q: 2, r: 0 }, {
      health: 90,
      movementPointsLeft: 0,
      landSupply: { state: 'degraded', hostileUnsupportedTurns: 3, suppliedTurnsSinceRecovery: 0 },
    });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['battered'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'battered');

    expect(action).not.toMatchObject({ kind: 'rest' });
  });

  it('does not withdraw into a peaceful foreign city', () => {
    const state = makeState('standard');
    addCity(state, 'home', AI, { q: 0, r: 0 });
    const foreign = addCity(state, 'foreign', HUMAN, { q: 1, r: 0 });
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [];
    addUnit(state, 'damaged', 'warrior', AI, { q: 2, r: 0 }, {
      health: 35,
      movementPointsLeft: 1,
    });
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (
        hexDistance(tile.coord, { q: 2, r: 0 }) === 1
        && hexKey(tile.coord) !== hexKey(foreign.position)
      ) {
        tile.terrain = 'mountain';
      }
    }
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['damaged'],
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'damaged');

    expect(
      action.kind === 'withdraw'
        && hexKey(action.destination) === hexKey(foreign.position),
    ).toBe(false);
  });

  it('never attacks during peace or attacks an unseen target', () => {
    const peaceful = makeState('veteran');
    ownedDiplomacy(owned(peaceful.civilizations, AI)).atWarWith = [];
    ownedDiplomacy(owned(peaceful.civilizations, HUMAN)).atWarWith = [];
    addUnit(peaceful, 'attacker', 'warrior', AI, { q: 0, r: 0 });
    addUnit(peaceful, 'target', 'warrior', HUMAN, { q: 1, r: 0 });
    const peacefulPlan = makePlan(
      { kind: 'unit', id: 'target', lastKnownPosition: { q: 1, r: 0 } },
      ['attacker'],
      { objective: 'repel' },
    );

    expect(rankUnitTacticalActions(context(peaceful, peacefulPlan), 'attacker')
      .some(candidate => candidate.action.kind === 'attack')).toBe(false);

    const hidden = makeState('veteran');
    addUnit(hidden, 'attacker', 'warrior', AI, { q: 0, r: 0 });
    addUnit(hidden, 'target', 'warrior', HUMAN, { q: 1, r: 0 });
    owned(owned(hidden.civilizations, AI), 'visibility').tiles[hexKey({ q: 1, r: 0 })] = 'fog';
    const hiddenPlan = makePlan(
      { kind: 'unit', id: 'target', lastKnownPosition: { q: 1, r: 0 } },
      ['attacker'],
      { objective: 'repel' },
    );

    expect(rankUnitTacticalActions(context(hidden, hiddenPlan), 'attacker')
      .some(candidate => candidate.action.kind === 'attack')).toBe(false);
  });

  it('does not generate attacks outside canonical range', () => {
    const state = makeState('veteran');
    addUnit(state, 'attacker', 'warrior', AI, { q: 0, r: 0 });
    addUnit(state, 'target', 'warrior', HUMAN, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'unit', id: 'target', lastKnownPosition: { q: 3, r: 0 } },
      ['attacker'],
      { objective: 'repel' },
    );

    expect(rankUnitTacticalActions(context(state, plan), 'attacker')
      .some(candidate => candidate.action.kind === 'attack')).toBe(false);
  });

  it('does not choose an occupied movement destination', () => {
    const state = makeState('veteran');
    addUnit(state, 'mover', 'horseman', AI, { q: 0, r: 0 });
    addUnit(state, 'blocker', 'warrior', AI, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 7, r: 0 } },
      ['mover'],
      { objective: 'expand' },
    );

    const action = chooseUnitTacticalAction(context(state, plan), 'mover');

    expect(action.kind).toBe('move');
    expect(action.kind === 'move' ? action.destination : null)
      .not.toEqual({ q: 3, r: 0 });
  });

  it('accounts for river attack penalties when otherwise equal targets exist', () => {
    const state = makeState('veteran');
    addUnit(state, 'attacker', 'swordsman', AI, { q: 1, r: 1 });
    addUnit(state, 'across-river', 'warrior', HUMAN, { q: 2, r: 1 });
    addUnit(state, 'clear-target', 'warrior', HUMAN, { q: 1, r: 2 });
    owned(state, 'map').rivers = [{ from: { q: 1, r: 1 }, to: { q: 2, r: 1 } }];
    const plan = makePlan(
      { kind: 'region', id: 'battlefield', anchor: { q: 4, r: 4 } },
      ['attacker'],
      { objective: 'defend' },
    );

    expect(chooseUnitTacticalAction(context(state, plan), 'attacker'))
      .toMatchObject({ kind: 'attack', targetUnitId: 'clear-target' });
  });

  it('keeps transported cargo from attacking or moving independently', () => {
    const state = makeState('veteran');
    const transport = addUnit(state, 'transport', 'transport', AI, { q: 1, r: 1 }, {
      cargoUnitIds: ['cargo'],
    });
    addUnit(state, 'cargo', 'warrior', AI, transport.position, {
      transportId: transport.id,
    });
    addUnit(state, 'target', 'warrior', HUMAN, { q: 2, r: 1 });
    const plan = makePlan(
      { kind: 'unit', id: 'target', lastKnownPosition: { q: 2, r: 1 } },
      ['cargo'],
      { objective: 'repel' },
    );

    const tactical = context(state, plan);
    const action = chooseUnitTacticalAction(tactical, 'cargo');

    expect(['unload', 'hold']).toContain(action.kind);
    expect(rankUnitTacticalActions(tactical, 'cargo')
      .some(candidate =>
        candidate.action.kind === 'attack'
        || candidate.action.kind === 'move'
        || candidate.action.kind === 'withdraw')).toBe(false);
  });

  it('lets cargo choose a legal amphibious attack instead of unloading first', () => {
    const state = makeState('veteran');
    fixtureValue(owned(state, 'map').tiles['1,1']).terrain = 'coast';
    fixtureValue(owned(state, 'map').tiles['2,1']).terrain = 'plains';
    const transport = addUnit(state, 'transport', 'troop_transport', AI, { q: 1, r: 1 }, {
      cargoUnitIds: ['cargo'],
    });
    addUnit(state, 'cargo', 'marine', AI, transport.position, {
      transportId: transport.id,
      movementPointsLeft: 2,
      hasActed: false,
    });
    addUnit(state, 'target', 'warrior', HUMAN, { q: 2, r: 1 });
    const plan = makePlan(
      { kind: 'unit', id: 'target', lastKnownPosition: { q: 2, r: 1 } },
      ['cargo'],
      { objective: 'repel' },
    );

    expect(rankUnitTacticalActions(context(state, plan), 'cargo').some(candidate =>
      candidate.action.kind === 'embarked-attack'
      && candidate.action.targetUnitId === 'target')).toBe(true);
  });

  it('does not move into a peaceful foreign city outside capture legality', () => {
    const state = makeState('veteran');
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [];
    addUnit(state, 'mover', 'horseman', AI, { q: 0, r: 0 });
    const city = addCity(state, 'peaceful-city', HUMAN, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['mover'],
    );

    expect(rankUnitTacticalActions(context(state, plan), 'mover')
      .some(candidate =>
        candidate.action.kind === 'move'
        && hexKey(candidate.action.destination) === hexKey(city.position))).toBe(false);
  });

  // #843: getMovementRangeDetails no longer treats an undefended enemy city as a
  // walk-through tile -- this proves the AI's own move candidates never include a
  // destination on the far side of one, matching the fix in pathfinding.queries.ts. Before the
  // fix, an undefended city radiated no Zone of Control (unlike a hostile unit), so the
  // BFS walked straight through it; isForeignCityDestination only ever filtered the
  // city's own coordinate, never tiles beyond it, so this scenario was unprotected.
  it('does not path an AI unit through an undefended enemy city toward a target beyond it (#843)', () => {
    const state = makeState('veteran');
    // 3 movement points is exactly the cost of the straight line (0,0)->(1,0)->(2,0)->(3,0)
    // on uniform-cost grassland -- the ONLY length-3 path between those two hexes given this
    // codebase's 6 hex directions (any detour costs 4+), so this isolates "walked through the
    // city" from "took a legal detour around it" (the latter is fine and not what's under test).
    const mover = addUnit(state, 'mover', 'warrior', AI, { q: 0, r: 0 }, { movementPointsLeft: 3 });
    const city = addCity(state, 'undefended-city', HUMAN, { q: 2, r: 0 });
    const beyondCity = { q: 3, r: 0 };
    const plan = makePlan(
      { kind: 'region', id: 'far-front', anchor: beyondCity },
      [mover.id],
    );

    const moveDestinations = rankUnitTacticalActions(context(state, plan), mover.id)
      .filter(candidate => candidate.action.kind === 'move')
      .map(candidate => (candidate.action as { destination: HexCoord }).destination);

    expect(moveDestinations.some(destination => hexKey(destination) === hexKey(city.position))).toBe(false);
    expect(moveDestinations.some(destination => hexKey(destination) === hexKey(beyondCity))).toBe(false);
    // Sanity check the fixture is actually exercising movement at all.
    expect(moveDestinations.length).toBeGreaterThan(0);
  });

  // #845: before rankCampAssault existed, an AI unit adjacent to an undefended camp with a
  // camp-targeting plan had no action for it at all -- movementRange() (post-#843) correctly
  // stopped offering the camp's own tile as an ordinary move destination, but nothing offered
  // the dedicated assault instead, so the plan stalled indefinitely with the unit sitting idle
  // next to a camp it could never destroy without accidental combat against a garrison.
  it('offers an AI unit an assault-camp action against an adjacent undefended camp', () => {
    const state = makeState('veteran');
    const mover = addUnit(state, 'mover', 'warrior', AI, { q: 0, r: 0 }, { movementPointsLeft: 2 });
    state.barbarianCamps.camp = { id: 'camp', position: { q: 1, r: 0 }, strength: 4, spawnCooldown: 3 };
    const plan = makePlan(
      { kind: 'camp', id: 'camp', lastKnownPosition: { q: 1, r: 0 } },
      [mover.id],
      { objective: 'repel' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), mover.id);

    expect(actions).toContainEqual(expect.objectContaining({
      action: { kind: 'assault-camp', unitId: 'mover', campId: 'camp' },
    }));
  });

  it('pursues a visible ranged attacker before advancing toward an unrelated strategic target', () => {
    const state = makeState('standard');
    const melee = addUnit(state, 'melee', 'swordsman', AI, { q: 0, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'ranged-threat', 'archer', HUMAN, { q: 2, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'distant-front', anchor: { q: 0, r: 10 } },
      [melee.id],
      { objective: 'defend' },
    );

    expect(chooseUnitTacticalAction(context(state, plan), melee.id)).toEqual({
      kind: 'move', unitId: melee.id, destination: { q: 1, r: 0 },
    });
  });

  it('does not force the sole last-city defender to retreat', () => {
    const state = makeState('standard');
    const city = addCity(state, 'last-city', AI, { q: 0, r: 0 });
    addUnit(state, 'defender', 'warrior', AI, city.position, { health: 35 });
    addUnit(state, 'attacker', 'warrior', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['defender'],
      { objective: 'defend', requiredRoles: { frontline: 1 } },
    );

    expect(chooseUnitTacticalAction(context(state, plan), 'defender'))
      .toMatchObject({ kind: 'attack', targetUnitId: 'attacker' });
  });

  it('never degrades an available lethal city defense through seeded mistakes', () => {
    const state = makeState('explorer');
    const city = addCity(state, 'last-city', AI, { q: 0, r: 0 });
    addUnit(state, 'defender', 'swordsman', AI, city.position);
    addUnit(state, 'fragile', 'warrior', HUMAN, { q: 1, r: 0 }, { health: 1 });
    addUnit(state, 'healthy', 'warrior', HUMAN, { q: 0, r: 1 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['defender'],
      { objective: 'defend', requiredRoles: { frontline: 1 } },
    );

    const lethal = rankUnitTacticalActions(context(state, plan), 'defender')
      .find(candidate =>
        candidate.action.kind === 'attack'
        && candidate.action.targetUnitId === 'fragile');

    expect(lethal?.mandatory).toBe(true);
    expect(chooseUnitTacticalAction(context(state, plan), 'defender'))
      .toMatchObject({ kind: 'attack', targetUnitId: 'fragile' });
  });

  it('does not attack a target already predicted dead earlier in the sequence', () => {
    const state = makeState('veteran');
    addUnit(state, 'archer-a', 'archer', AI, { q: 0, r: 0 });
    addUnit(state, 'archer-b', 'archer', AI, { q: 0, r: 1 });
    addUnit(state, 'fragile', 'warrior', HUMAN, { q: 2, r: 0 }, { health: 1 });
    const plan = makePlan(
      { kind: 'unit', id: 'fragile', lastKnownPosition: { q: 2, r: 0 } },
      ['archer-a', 'archer-b'],
      { objective: 'repel' },
    );

    const attacks = chooseTacticalSequence(context(state, plan))
      .filter(action => action.kind === 'attack' && action.targetUnitId === 'fragile');

    expect(attacks).toHaveLength(1);
  });

  it('does not capture a city without a capture-capable unit', () => {
    const state = makeState('veteran');
    addUnit(state, 'catapult', 'catapult', AI, { q: 0, r: 0 });
    const city = addCity(state, 'target-city', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['catapult'],
    );

    expect(rankUnitTacticalActions(context(state, plan), 'catapult')
      .some(candidate => candidate.action.kind === 'capture-city')).toBe(false);
  });

  it('captures an adjacent exposed enemy city with a capture-capable unit', () => {
    const state = makeState('veteran');
    addUnit(state, 'captor', 'swordsman', AI, { q: 0, r: 0 });
    const city = addCity(state, 'target-city', HUMAN, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['captor'],
    );

    expect(chooseUnitTacticalAction(context(state, plan), 'captor'))
      .toEqual({ kind: 'capture-city', unitId: 'captor', cityId: city.id });
  });

  it('scores a low-odds capture lower than a high-odds one for the same unit (#522)', () => {
    const weakState = makeState('veteran');
    addUnit(weakState, 'captor', 'warrior', AI, { q: 0, r: 0 });
    const weakCity = addCity(weakState, 'weak-target', HUMAN, { q: 1, r: 0 });
    weakCity.population = 1;
    weakCity.buildings = [];
    const weakPlan = makePlan({ kind: 'city', id: weakCity.id, lastKnownPosition: weakCity.position }, ['captor']);
    const weakScore = rankUnitTacticalActions(context(weakState, weakPlan), 'captor')
      .find(candidate => candidate.action.kind === 'capture-city')?.score;

    const strongState = makeState('veteran');
    addUnit(strongState, 'captor', 'warrior', AI, { q: 0, r: 0 });
    const strongCity = addCity(strongState, 'strong-target', HUMAN, { q: 1, r: 0 });
    strongCity.population = 40;
    strongCity.buildings = ['walls', 'star_fort'];
    const strongPlan = makePlan({ kind: 'city', id: strongCity.id, lastKnownPosition: strongCity.position }, ['captor']);
    const strongScore = rankUnitTacticalActions(context(strongState, strongPlan), 'captor')
      .find(candidate => candidate.action.kind === 'capture-city')?.score;

    expect(weakScore).toBeDefined();
    expect(strongScore).toBeDefined();
    expect(strongScore!).toBeLessThan(weakScore!);
  });

  it('counts the cost of a failed assault on an unwalled city when ranking a capture (#2341)', () => {
    const state = makeState('veteran');
    const captor = addUnit(state, 'captor', 'warrior', AI, { q: 0, r: 0 });
    const city = addCity(state, 'target', HUMAN, { q: 1, r: 0 });
    city.population = 4;
    city.buildings = [];
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, ['captor']);
    const { winProbability } = calculateCityAssaultStrengths(captor, city, [], state.map, { defenderBonus: getCityOwnerBonus(state, city) });

    const score = rankUnitTacticalActions(context(state, plan), 'captor')
      .find(candidate => candidate.action.kind === 'capture-city')?.score;

    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThan(winProbability * cityWorth(city));
  });

  it('still offers a low-odds capture as a candidate, never refuses outright (#522)', () => {
    const state = makeState('veteran');
    addUnit(state, 'captor', 'warrior', AI, { q: 0, r: 0 });
    const city = addCity(state, 'strong-target', HUMAN, { q: 1, r: 0 });
    city.population = 50;
    city.buildings = ['walls', 'star_fort'];
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, ['captor']);

    const candidates = rankUnitTacticalActions(context(state, plan), 'captor');

    expect(candidates.some(candidate => candidate.action.kind === 'capture-city')).toBe(true);
  });

  it('does not capture a city remotely with a ranged unit', () => {
    const state = makeState('veteran');
    addUnit(state, 'archer', 'archer', AI, { q: 0, r: 0 }, {
      movementPointsLeft: 2,
    });
    const city = addCity(state, 'target-city', HUMAN, { q: 2, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['archer'],
    );

    expect(rankUnitTacticalActions(context(state, plan), 'archer')
      .some(candidate => candidate.action.kind === 'capture-city')).toBe(false);
  });

  it('makes unloading endangered cargo mandatory when a safe tile exists', () => {
    const state = makeState('explorer');
    const transport = addUnit(state, 'transport', 'transport', AI, { q: 1, r: 1 }, {
      cargoUnitIds: ['cargo'],
      health: 20,
    });
    addUnit(state, 'cargo', 'warrior', AI, transport.position, {
      transportId: transport.id,
    });
    const plan = makePlan(
      { kind: 'region', id: 'landing', anchor: { q: 3, r: 1 } },
      ['cargo'],
      { objective: 'expand', requiredRoles: { frontline: 1 } },
    );

    const ranked = rankUnitTacticalActions(context(state, plan), 'cargo');

    expect(ranked[0]?.action.kind).toBe('unload');
    expect(ranked[0]?.mandatory).toBe(true);
    expect(chooseUnitTacticalAction(context(state, plan), 'cargo'))
      .toEqual(ranked[0]?.action);
  });

  it('keeps Explorer seeded mistakes deterministic and within legal near-best actions', () => {
    const state = makeState('explorer');
    addUnit(state, 'attacker', 'swordsman', AI, { q: 1, r: 1 });
    addUnit(state, 'target-a', 'warrior', HUMAN, { q: 2, r: 1 }, { health: 90 });
    addUnit(state, 'target-b', 'warrior', HUMAN, { q: 1, r: 2 }, { health: 100 });
    const plan = makePlan(
      { kind: 'unit', id: 'target-a', lastKnownPosition: { q: 2, r: 1 } },
      ['attacker'],
      { objective: 'repel' },
    );
    const tactical = context(state, plan);
    const legalNearBest = rankUnitTacticalActions(tactical, 'attacker')
      .filter(candidate => candidate.action.kind === 'attack')
      .slice(0, 3)
      .map(candidate => candidate.id);

    const first = chooseUnitTacticalAction(tactical, 'attacker');
    const second = chooseUnitTacticalAction(tactical, 'attacker');
    const selected = rankUnitTacticalActions(tactical, 'attacker')
      .find(candidate => JSON.stringify(candidate.action) === JSON.stringify(first));

    expect(first).toEqual(second);
    expect(selected).toBeDefined();
    expect(legalNearBest).toContain(selected!.id);
  });

  it.each(['explorer', 'standard', 'veteran'] satisfies OpponentChallenge[])('escorts a threatened high-value formation with Mobile AA on %s', challenge => {
    const state = makeState(challenge);
    const mobileAa = addUnit(state, 'mobile-aa', 'mobile_aa', AI, { q: 0, r: 0 });
    const protectedUnit = addUnit(state, 'protected-tank', 'tank', AI, { q: 2, r: 0 });
    addUnit(state, 'visible-striker', 'biplane', HUMAN, { q: 4, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: protectedUnit.position },
      [mobileAa.id, protectedUnit.id],
      { objective: 'defend' },
    );

    const action = chooseUnitTacticalAction(context(state, plan), mobileAa.id);

    expect(action).toMatchObject({ kind: 'move', unitId: mobileAa.id });
    expect(action.kind === 'move' ? hexDistance(action.destination, protectedUnit.position) : Infinity)
      .toBeLessThanOrEqual(UNIT_DEFINITIONS.mobile_aa.airDefenseProvider!.radius);
  });

  it('ranks a move toward an unescorted transport near a remembered submarine sighting (#542)', () => {
    const state = makeState('veteran');
    for (let q = 0; q <= 4; q++) {
      const tile = owned(state, 'map').tiles[hexKey({ q, r: 0 })];
      if (tile) tile.terrain = 'ocean';
    }
    const destroyer = addUnit(state, 'destroyer-1', 'destroyer', AI, { q: 0, r: 0 });
    const transport = addUnit(state, 'transport-1', 'transport', AI, { q: 3, r: 0 });
    const observed = { q: 4, r: 0 };
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(observed)] = 'fog';
    const tile = state.map.tiles[hexKey(observed)];
    owned(owned(state.civilizations, AI), 'visibility').lastSeen = {
      [hexKey(observed)]: {
        coord: { ...observed },
        terrain: fixtureValue(tile).terrain,
        elevation: fixtureValue(tile).elevation,
        resource: fixtureValue(tile).resource,
        improvement: fixtureValue(tile).improvement,
        improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
        owner: fixtureValue(tile).owner,
        hasRiver: fixtureValue(tile).hasRiver,
        wonder: fixtureValue(tile).wonder,
        observedTurn: state.turn,
        source: 'observed',
        units: [{ id: 'rival-sub', type: 'submarine', owner: HUMAN, healthBand: 'healthy' }],
      },
    };
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: destroyer.position },
      [destroyer.id],
      { objective: 'defend' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), destroyer.id);

    const moveTowardTransport = actions.find(candidate =>
      candidate.action.kind === 'move'
      && hexDistance(candidate.action.destination, transport.position)
        < hexDistance(destroyer.position, transport.position));
    expect(moveTowardTransport).toBeDefined();
  });

  it('does not rank an escort move when there is no remembered submarine sighting (#542)', () => {
    const state = makeState('veteran');
    for (let q = 0; q <= 4; q++) {
      const tile = owned(state, 'map').tiles[hexKey({ q, r: 0 })];
      if (tile) tile.terrain = 'ocean';
    }
    const destroyer = addUnit(state, 'destroyer-1', 'destroyer', AI, { q: 0, r: 0 });
    addUnit(state, 'transport-1', 'transport', AI, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: destroyer.position },
      [destroyer.id],
      { objective: 'defend' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), destroyer.id);

    // Every move action present should be ordinary positioning, not an escort move
    // specifically scored above the baseline the plan's own rankMoves would produce.
    expect(actions.filter(candidate => candidate.action.kind === 'move' && candidate.score >= PTE.submarineEscort * 0.3))
      .toEqual([]);
  });

  it('submarine positioning bonus rewards a destination outside every hostile detector range (#542)', () => {
    const state = makeState('standard');
    for (let q = 0; q <= 10; q++) {
      const tile = owned(state, 'map').tiles[hexKey({ q, r: 0 })];
      if (tile) tile.terrain = 'ocean';
    }
    const sub = addUnit(state, 'sub-1', 'submarine', AI, { q: 0, r: 0 });
    // autonomous_frigate detection range 3, positioned so q=4 (distance 3) is revealed
    // and q=1 (distance 6) stays concealed -- both are outside the submarine's own
    // attack range (2) from the frigate, so scorePostMovePositioning contributes 0 to
    // both, isolating the stealth bonus as the only differentiator.
    addUnit(state, 'frigate-1', 'autonomous_frigate', HUMAN, { q: 7, r: 0 });
    const target = { q: 15, r: 0 };
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: target },
      [sub.id],
      { objective: 'expand' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), sub.id);
    const currentTargetDistance = hexDistance(sub.position, target);

    const q1 = actions.find(a => a.action.kind === 'move' && a.action.destination.q === 1 && a.action.destination.r === 0);
    expect(q1).toBeDefined();
    // What the march is worth once the danger of the tile is taken out.
    const march = (score: number, at: HexCoord) =>
      score + exposureAt(context(state, plan), sub, at) - PTE.advance - (currentTargetDistance - hexDistance(at, target)) * PTE.tile;
    expect(march(q1!.score, { q: 1, r: 0 })).toBeCloseTo(PTE.concealed, 6);

    const q4 = actions.find(a => a.action.kind === 'move' && a.action.destination.q === 4 && a.action.destination.r === 0);
    expect(q4).toBeDefined();
    expect(march(q4!.score, { q: 4, r: 0 })).toBeCloseTo(0, 6); // revealed by the frigate: no stealth bonus
  });

  it('does not apply the stealth positioning bonus to non-submarine units', () => {
    const state = makeState('standard');
    for (let q = 0; q <= 10; q++) {
      const tile = owned(state, 'map').tiles[hexKey({ q, r: 0 })];
      if (tile) tile.terrain = 'coast'; // galley cannot enter open ocean
    }
    const ship = addUnit(state, 'galley-1', 'galley', AI, { q: 0, r: 0 });
    const target = { q: 15, r: 0 };
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: target },
      [ship.id],
      { objective: 'expand' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), ship.id);
    const currentTargetDistance = hexDistance(ship.position, target);
    const q1 = actions.find(a => a.action.kind === 'move' && a.action.destination.q === 1 && a.action.destination.r === 0);
    expect(q1).toBeDefined();
    const q1Progress = currentTargetDistance - hexDistance({ q: 1, r: 0 }, target);
    expect(q1!.score).toBe(PTE.advance + q1Progress * PTE.tile); // no stealth bonus for a non-submarine
  });

  it('does not escort against a strike aircraft hidden by fog', () => {
    const state = makeState('standard');
    const mobileAa = addUnit(state, 'mobile-aa', 'mobile_aa', AI, { q: 0, r: 0 });
    const protectedUnit = addUnit(state, 'protected-tank', 'tank', AI, { q: 2, r: 0 });
    const hiddenAircraft = addUnit(state, 'hidden-striker', 'biplane', HUMAN, { q: 4, r: 0 });
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(hiddenAircraft.position)] = 'fog';
    const plan = makePlan(
      { kind: 'region', id: 'front', anchor: protectedUnit.position },
      [mobileAa.id, protectedUnit.id],
      { objective: 'defend' },
    );

    const actions = rankUnitTacticalActions(context(state, plan), mobileAa.id);

    expect(actions.some(candidate => candidate.action.kind === 'move'
      && candidate.score >= PTE.airDefenceEscort)).toBe(false);
  });

  it('moves as far as legal movement permits instead of advancing one hex', () => {
    const state = makeState('veteran');
    const mover = addUnit(state, 'mover', 'horseman', AI, { q: 0, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 6, r: 0 } },
      ['mover'],
      { objective: 'expand' },
    );

    const action = chooseUnitTacticalAction(context(state, plan), mover.id);

    expect(action).toMatchObject({ kind: 'move' });
    expect(action.kind === 'move' ? hexDistance(mover.position, action.destination) : 0)
      .toBe(UNIT_DEFINITIONS.horseman.movementPoints);
  });

  it('regenerates against predicted occupancy so two units do not claim one tile', () => {
    const state = makeState('veteran');
    addUnit(state, 'unit-a', 'warrior', AI, { q: 0, r: 0 });
    addUnit(state, 'unit-b', 'warrior', AI, { q: 0, r: 1 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 4, r: 0 } },
      ['unit-a', 'unit-b'],
      { objective: 'expand' },
    );

    const moves = chooseTacticalSequence(context(state, plan))
      .filter(action => action.kind === 'move');

    expect(new Set(moves.map(action => hexKey(action.destination))).size).toBe(moves.length);
  });

  it('predicts city founding so nearby settlers do not found illegal duplicate cities', () => {
    const state = makeState('veteran');
    addUnit(state, 'settler-a', 'settler', AI, { q: 0, r: 0 });
    addUnit(state, 'settler-b', 'settler', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: { q: 4, r: 0 } },
      ['settler-a', 'settler-b'],
      { objective: 'expand', requiredRoles: { settlement: 2 } },
    );

    const foundings = chooseTacticalSequence(context(state, plan))
      .filter(action => action.kind === 'found-city');

    expect(foundings).toHaveLength(1);
  });
});

describe('AI road-building', () => {
  it('offers the same legal Fort action to an AI worker through the canonical action list', () => {
    const state = makeState('veteran');
    owned(owned(state.civilizations, AI), 'techState').completed = ['fortresses'];
    addCity(state, 'capital', AI, { q: 0, r: 0 });
    owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]!.owner = AI;
    const worker = addUnit(state, 'fort-worker', 'worker', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'frontier', anchor: worker.position },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    expect(rankUnitTacticalActions(context(state, plan), worker.id))
      .toContainEqual(expect.objectContaining({ action: { kind: 'worker-action', unitId: worker.id, action: 'fort' } }));
  });

  it.each(['explorer', 'standard', 'veteran'] as const)('moves an AI worker to the same visible threatened Fort frontier on %s', difficulty => {
    const state = makeState(difficulty);
    owned(owned(state.civilizations, AI), 'techState').completed = ['fortresses'];
    addCity(state, 'capital', AI, { q: 0, r: 0 });
    owned(state, 'map').tiles[hexKey({ q: 2, r: 0 })]!.owner = AI;
    const worker = addUnit(state, 'fort-worker', 'worker', AI, { q: 1, r: 0 });
    addUnit(state, 'threat', 'warrior', HUMAN, { q: 3, r: 0 });
    const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 2, r: 0 } }, [worker.id], { objective: 'expand', requiredRoles: {} });

    expect(chooseUnitTacticalAction(context(state, plan), worker.id))
      .toMatchObject({ kind: 'move', unitId: worker.id, destination: { q: 2, r: 0 } });
  });

  it('queues build_road for an idle worker standing on the road-building target tile', () => {
    const state = makeState('veteran');
    owned(owned(state.civilizations, AI), 'techState').completed = ['road-building'];
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    const outpost = addCity(state, 'outpost', AI, { q: 2, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      fixtureValue(owned(state, 'map').tiles[key]).owner = AI;
    }
    const worker = addUnit(state, 'road-worker', 'worker', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: capital.position },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    const action = chooseUnitTacticalAction(context(state, plan), worker.id);
    expect(action).toEqual({ kind: 'worker-action', unitId: worker.id, action: 'build_road' });
    expect(outpost.id).toBe('outpost'); // sanity: second city exists and is the disconnection target
  });

  it('does not queue a worker action after the worker has spent all movement', () => {
    const state = makeState('veteran');
    owned(owned(state.civilizations, AI), 'techState').completed = ['road-building'];
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    addCity(state, 'outpost', AI, { q: 2, r: 0 });
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.owner = AI;
    const worker = addUnit(state, 'road-worker', 'worker', AI, { q: 1, r: 0 }, {
      movementPointsLeft: 0,
      hasMoved: true,
      hasActed: false,
    });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: capital.position },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    expect(chooseUnitTacticalAction(context(state, plan), worker.id)).toEqual({ kind: 'hold', unitId: worker.id });
  });

  it('moves the worker toward the road target when not yet standing on it', () => {
    const state = makeState('veteran');
    owned(owned(state.civilizations, AI), 'techState').completed = ['road-building'];
    addCity(state, 'capital', AI, { q: 0, r: 0 });
    addCity(state, 'outpost', AI, { q: 2, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      fixtureValue(owned(state, 'map').tiles[key]).owner = AI;
    }
    const worker = addUnit(state, 'road-worker', 'worker', AI, { q: 0, r: 1 });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: { q: 0, r: 0 } },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    const action = chooseUnitTacticalAction(context(state, plan), worker.id);
    expect(action.kind).toBe('move');
  });

  it('does not queue road-building without the tech (negative)', () => {
    const state = makeState('veteran');
    addCity(state, 'capital', AI, { q: 0, r: 0 });
    addCity(state, 'outpost', AI, { q: 2, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      fixtureValue(owned(state, 'map').tiles[key]).owner = AI;
    }
    const worker = addUnit(state, 'road-worker', 'worker', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: { q: 0, r: 0 } },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    const action = chooseUnitTacticalAction(context(state, plan), worker.id);
    expect(action.kind === 'worker-action' ? action.action : null).not.toBe('build_road');
  });
});

describe('AI worker restore_land (MR2 catastrophe)', () => {
  it('does not propose restore_land once devastation has naturally expired (stale field must be turn-gated)', () => {
    const state = makeState('veteran');
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      fixtureValue(owned(state, 'map').tiles[key]).owner = AI;
      fixtureValue(owned(state, 'map').tiles[key]).terrain = 'snow'; // no valid improvement on snow (see other tests)
    }
    state.turn = 45;
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).devastatedUntilTurn = 45; // expired at the current turn
    const worker = addUnit(state, 'restore-worker', 'worker', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: capital.position },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    const actions = rankUnitTacticalActions(context(state, plan), worker.id);
    expect(actions.some(a => a.action.kind === 'worker-action' && a.action.action === 'restore_land')).toBe(false);
  });

  it('does propose restore_land while a tile is still actively devastated', () => {
    const state = makeState('veteran');
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    for (const key of Object.keys(state.map.tiles)) {
      fixtureValue(owned(state, 'map').tiles[key]).owner = AI;
      fixtureValue(owned(state, 'map').tiles[key]).terrain = 'snow';
    }
    state.turn = 40;
    fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).devastatedUntilTurn = 45; // still active at turn 40
    const worker = addUnit(state, 'restore-worker', 'worker', AI, { q: 1, r: 0 });
    const plan = makePlan(
      { kind: 'region', id: 'infra', anchor: capital.position },
      [worker.id],
      { objective: 'expand', requiredRoles: {} },
    );

    const actions = rankUnitTacticalActions(context(state, plan), worker.id);
    expect(actions.some(a => a.action.kind === 'worker-action' && a.action.action === 'restore_land')).toBe(true);
  });
});

describe('rankUnitTacticalActions — paradrop (#543)', () => {
  function makeParatrooperFixture() {
    const state = makeState('veteran');
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    capital.buildings = [...capital.buildings, 'airfield'];
    const paratrooper = addUnit(state, 'para-1', 'paratrooper', AI, { q: 0, r: 0 });
    return { state, capital, paratrooper };
  }

  it('produces no paradrop candidates for a unit with no paradrop capability', () => {
    const { state, capital } = makeParatrooperFixture();
    const infantry = addUnit(state, 'infantry-1', 'infantry', AI, capital.position);
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [infantry.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), infantry.id);
    expect(actions.some(a => a.action.kind === 'paradrop')).toBe(false);
  });

  it('produces paradrop candidates only for tiles the AI civ can actually see', () => {
    const { state, paratrooper } = makeParatrooperFixture();
    // makeState() marks every tile visible for the AI by default -- hide one in-range tile explicitly.
    const hiddenKey = hexKey({ q: 2, r: 0 });
    owned(owned(state.civilizations, AI), 'visibility').tiles[hiddenKey] = 'unexplored';
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [paratrooper.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), paratrooper.id)
      .filter(a => a.action.kind === 'paradrop');
    expect(actions.some(a => a.action.kind === 'paradrop' && hexKey(a.action.destination) === hiddenKey)).toBe(false);
    expect(actions.length).toBeGreaterThan(0); // still has legal candidates elsewhere in range
  });

  it('never scores a paradrop target the same civ could not legally drop onto (parity with canParadrop)', () => {
    const { state, paratrooper } = makeParatrooperFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [paratrooper.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), paratrooper.id)
      .filter(a => a.action.kind === 'paradrop');
    expect(actions.length).toBeGreaterThan(0);
    for (const candidate of actions) {
      if (candidate.action.kind !== 'paradrop') continue;
      expect(canParadrop(state, candidate.action.unitId, candidate.action.destination).ok).toBe(true);
    }
  });

  // #970: the AI reaches airborne legality through the same getParadropTargets
  // the UI highlights from, so a hostile map structure the player cannot drop
  // onto must be equally unavailable to the AI -- no AI-only shortcut.
  it('never scores a paradrop onto a barbarian camp the human player could not drop onto either', () => {
    const { state, paratrooper } = makeParatrooperFixture();
    const campCoord = { q: 2, r: 0 };
    state.barbarianCamps.camp = { id: 'camp', position: campCoord, strength: 4, spawnCooldown: 3 };
    const plan = makePlan({ kind: 'region', id: 'front', anchor: campCoord }, [paratrooper.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), paratrooper.id)
      .filter(a => a.action.kind === 'paradrop');

    // The camp sits on the plan anchor, so it would otherwise be the AI's
    // top-scoring drop -- proving the exclusion is the legality gate, not luck.
    expect(actions.some(a => a.action.kind === 'paradrop' && hexKey(a.action.destination) === hexKey(campCoord))).toBe(false);
    expect(canParadrop(state, paratrooper.id, campCoord)).toEqual({ ok: false, reason: 'barbarian-camp' });
    expect(actions.length).toBeGreaterThan(0); // still has legal drops elsewhere
  });

  it('scores a drop closer to the strategic objective above a drop farther from it', () => {
    const { state, paratrooper } = makeParatrooperFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 4, r: 0 } }, [paratrooper.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), paratrooper.id)
      .filter((a): a is typeof a & { action: { kind: 'paradrop'; unitId: string; destination: HexCoord } } => a.action.kind === 'paradrop');
    const near = actions.find(a => hexDistance(a.action.destination, { q: 4, r: 0 }) === 0 || hexDistance(a.action.destination, { q: 4, r: 0 }) === 1);
    const far = actions.find(a => hexDistance(a.action.destination, { q: 4, r: 0 }) >= 3);
    expect(near).toBeDefined();
    expect(far).toBeDefined();
    expect(near!.score).toBeGreaterThan(far!.score);
  });

  it('produces the identical legal paradrop target set across difficulty tiers under identical fog (no information leak by difficulty)', () => {
    const veteran = makeState('veteran');
    const explorer = makeState('explorer');
    for (const state of [veteran, explorer]) {
      const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
      capital.buildings = [...capital.buildings, 'airfield'];
      addUnit(state, 'para-1', 'paratrooper', AI, { q: 0, r: 0 });
    }
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, ['para-1'], { objective: 'expand', requiredRoles: {} });

    const veteranTargets = rankUnitTacticalActions(context(veteran, plan), 'para-1')
      .filter(a => a.action.kind === 'paradrop').map(a => a.action.kind === 'paradrop' ? hexKey(a.action.destination) : '');
    const explorerTargets = rankUnitTacticalActions(context(explorer, plan), 'para-1')
      .filter(a => a.action.kind === 'paradrop').map(a => a.action.kind === 'paradrop' ? hexKey(a.action.destination) : '');

    expect(new Set(veteranTargets)).toEqual(new Set(explorerTargets));
  });
});

describe('rankUnitTacticalActions — air assault (#543 Phase 2)', () => {
  function makeAirAssaultAIFixture() {
    const state = makeState('veteran');
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    capital.buildings = [...capital.buildings, 'helicopter_base'];
    const helicopter = addUnit(state, 'heli-1', 'attack_helicopter', AI, { q: 0, r: 0 }, { airBase: { kind: 'city', cityId: capital.id } });
    const infantry = addUnit(state, 'infantry-1', 'infantry', AI, { q: 0, r: 0 });
    return { state, capital, helicopter, infantry };
  }

  it('produces no air-assault candidates for a unit with no airAssaultPassengerEligible flag', () => {
    const { state, capital } = makeAirAssaultAIFixture();
    const tank = addUnit(state, 'tank-1', 'tank', AI, capital.position);
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [tank.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), tank.id);
    expect(actions.some(a => a.action.kind === 'air-assault')).toBe(false);
  });

  it('produces air-assault candidates only for tiles the AI civ can actually see', () => {
    const { state, infantry } = makeAirAssaultAIFixture();
    const hiddenKey = hexKey({ q: 2, r: 0 });
    owned(owned(state.civilizations, AI), 'visibility').tiles[hiddenKey] = 'unexplored';
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [infantry.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), infantry.id)
      .filter(a => a.action.kind === 'air-assault');
    expect(actions.some(a => a.action.kind === 'air-assault' && hexKey(a.action.destination) === hiddenKey)).toBe(false);
    expect(actions.length).toBeGreaterThan(0);
  });

  it('never scores an air-assault target the same civ could not legally reach (parity with getAirAssaultTargets)', () => {
    const { state, infantry } = makeAirAssaultAIFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [infantry.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), infantry.id)
      .filter(a => a.action.kind === 'air-assault');
    expect(actions.length).toBeGreaterThan(0);
    const legalTargets = new Set(getAirAssaultTargets(state, infantry.id).map(hexKey));
    for (const candidate of actions) {
      if (candidate.action.kind !== 'air-assault') continue;
      expect(legalTargets.has(hexKey(candidate.action.destination))).toBe(true);
    }
  });

  it('scores a reinforcement closer to the strategic objective above one farther from it', () => {
    const { state, infantry } = makeAirAssaultAIFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 4, r: 0 } }, [infantry.id], { objective: 'expand', requiredRoles: {} });

    const actions = rankUnitTacticalActions(context(state, plan), infantry.id)
      .filter((a): a is typeof a & { action: { kind: 'air-assault'; unitId: string; destination: HexCoord } } => a.action.kind === 'air-assault');
    const near = actions.find(a => hexDistance(a.action.destination, { q: 4, r: 0 }) === 0 || hexDistance(a.action.destination, { q: 4, r: 0 }) === 1);
    const far = actions.find(a => hexDistance(a.action.destination, { q: 4, r: 0 }) >= 3);
    expect(near).toBeDefined();
    expect(far).toBeDefined();
    expect(near!.score).toBeGreaterThan(far!.score);
  });

  it('produces the identical legal air-assault target set across difficulty tiers under identical fog (no information leak by difficulty)', () => {
    const veteran = makeState('veteran');
    const explorer = makeState('explorer');
    for (const state of [veteran, explorer]) {
      const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
      capital.buildings = [...capital.buildings, 'helicopter_base'];
      addUnit(state, 'heli-1', 'attack_helicopter', AI, { q: 0, r: 0 }, { airBase: { kind: 'city', cityId: capital.id } });
      addUnit(state, 'infantry-1', 'infantry', AI, { q: 0, r: 0 });
    }
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, ['infantry-1'], { objective: 'expand', requiredRoles: {} });

    const veteranTargets = rankUnitTacticalActions(context(veteran, plan), 'infantry-1')
      .filter(a => a.action.kind === 'air-assault').map(a => a.action.kind === 'air-assault' ? hexKey(a.action.destination) : '');
    const explorerTargets = rankUnitTacticalActions(context(explorer, plan), 'infantry-1')
      .filter(a => a.action.kind === 'air-assault').map(a => a.action.kind === 'air-assault' ? hexKey(a.action.destination) : '');

    expect(new Set(veteranTargets)).toEqual(new Set(explorerTargets));
  });

  it('discounts score when the only roster helicopter would otherwise defend against a known nearby enemy armor unit', () => {
    const withoutThreat = makeAirAssaultAIFixture();
    const withThreat = makeAirAssaultAIFixture();
    addUnit(withThreat.state, 'tank-hostile-1', 'tank', HUMAN, { q: 1, r: 0 });

    const planWithout = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [withoutThreat.infantry.id], { objective: 'expand', requiredRoles: {} });
    const planWith = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [withThreat.infantry.id], { objective: 'expand', requiredRoles: {} });

    const withoutThreatScore = Math.max(0, ...rankUnitTacticalActions(context(withoutThreat.state, planWithout), withoutThreat.infantry.id).filter(a => a.action.kind === 'air-assault').map(a => a.score));
    const withThreatScore = Math.max(0, ...rankUnitTacticalActions(context(withThreat.state, planWith), withThreat.infantry.id).filter(a => a.action.kind === 'air-assault').map(a => a.score));

    expect(withThreatScore).toBeLessThan(withoutThreatScore);
  });

  it('does NOT discount score for a hostile armor unit the acting civ cannot see (no hidden-information leak)', () => {
    const withVisibleThreat = makeAirAssaultAIFixture();
    addUnit(withVisibleThreat.state, 'tank-hostile-1', 'tank', HUMAN, { q: 1, r: 0 });

    const withHiddenThreat = makeAirAssaultAIFixture();
    addUnit(withHiddenThreat.state, 'tank-hostile-1', 'tank', HUMAN, { q: 1, r: 0 });
    // makeState() marks every tile visible by default -- explicitly hide
    // the tank's tile from the AI civ to prove the discount doesn't fire
    // on information the civ doesn't actually have.
    owned(owned(withHiddenThreat.state.civilizations, AI), 'visibility').tiles[hexKey({ q: 1, r: 0 })] = 'unexplored';

    const planVisible = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [withVisibleThreat.infantry.id], { objective: 'expand', requiredRoles: {} });
    const planHidden = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [withHiddenThreat.infantry.id], { objective: 'expand', requiredRoles: {} });

    const visibleThreatScore = Math.max(0, ...rankUnitTacticalActions(context(withVisibleThreat.state, planVisible), withVisibleThreat.infantry.id).filter(a => a.action.kind === 'air-assault').map(a => a.score));
    const hiddenThreatScore = Math.max(0, ...rankUnitTacticalActions(context(withHiddenThreat.state, planHidden), withHiddenThreat.infantry.id).filter(a => a.action.kind === 'air-assault').map(a => a.score));

    const { perturbed } = perturbHiddenStateForViewer(withHiddenThreat.state, AI, { varyHiddenArmor: true });
    expect(fixtureValue(perturbed.units['tank-hostile-1']).type).toBe('infantry');
    const scores = (state: GameState) => rankUnitTacticalActions(context(state, planHidden), withHiddenThreat.infantry.id)
      .filter(action => action.action.kind === 'air-assault').map(action => action.score);
    expect(scores(withHiddenThreat.state).length).toBeGreaterThan(0);
    expect(scores(perturbed)).toEqual(scores(withHiddenThreat.state));
    expect(hiddenThreatScore).toBeGreaterThan(visibleThreatScore);
  });
});

describe('rankUnitTacticalActions — patrol (#582)', () => {
  function makePatrolAIFixture() {
    const state = makeState('veteran');
    const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
    capital.buildings = [...capital.buildings, 'airfield'];
    const patrol = addUnit(state, 'patrol-1', 'maritime_patrol_aircraft', AI, { q: 0, r: 0 }, { airBase: { kind: 'city', cityId: capital.id } });
    return { state, capital, patrol };
  }

  it('produces no patrol candidates for a unit with no patrol capability', () => {
    const { state, capital } = makePatrolAIFixture();
    const jet = addUnit(state, 'jet-1', 'jet_fighter', AI, capital.position, { airBase: { kind: 'city', cityId: capital.id } });
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [jet.id], { objective: 'expand', requiredRoles: {} });
    const actions = rankUnitTacticalActions(context(state, plan), jet.id);
    expect(actions.some(a => a.action.kind === 'patrol')).toBe(false);
  });

  it('produces at least one legal patrol candidate for an eligible, based, un-acted patrol aircraft', () => {
    const { state, patrol } = makePatrolAIFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [patrol.id], { objective: 'expand', requiredRoles: {} });
    const actions = rankUnitTacticalActions(context(state, plan), patrol.id).filter(a => a.action.kind === 'patrol');
    expect(actions.length).toBeGreaterThan(0);
  });

  it('never proposes a patrol center outside getLegalAirMissionTargets (fog-safe by construction)', () => {
    const { state, patrol } = makePatrolAIFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [patrol.id], { objective: 'expand', requiredRoles: {} });
    const legal = new Set(getLegalAirMissionTargets(state, patrol.id, 'patrol').map(hexKey));
    const actions = rankUnitTacticalActions(context(state, plan), patrol.id).filter((a): a is typeof a & { action: { kind: 'patrol'; unitId: string; center: HexCoord } } => a.action.kind === 'patrol');
    for (const action of actions) expect(legal.has(hexKey(action.action.center))).toBe(true);
  });

  it('produces a bounded candidate set, not one per legal tile (performance guard, #543-style)', () => {
    const { state, patrol } = makePatrolAIFixture();
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [patrol.id], { objective: 'expand', requiredRoles: {} });
    const legalCount = getLegalAirMissionTargets(state, patrol.id, 'patrol').length;
    const actions = rankUnitTacticalActions(context(state, plan), patrol.id).filter(a => a.action.kind === 'patrol');
    expect(legalCount).toBeGreaterThan(5); // sanity: operationalRange 5 covers well more than 5 tiles
    expect(actions.length).toBeLessThanOrEqual(2); // own position, plus at most one remembered-submarine center
  });

  it('produces the identical legal candidate set across difficulty tiers under identical fog', () => {
    const veteran = makeState('veteran');
    const explorer = makeState('explorer');
    for (const state of [veteran, explorer]) {
      const capital = addCity(state, 'capital', AI, { q: 0, r: 0 });
      capital.buildings = [...capital.buildings, 'airfield'];
      addUnit(state, 'patrol-1', 'maritime_patrol_aircraft', AI, { q: 0, r: 0 }, { airBase: { kind: 'city', cityId: capital.id } });
    }
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, ['patrol-1'], { objective: 'expand', requiredRoles: {} });
    const veteranCenters = rankUnitTacticalActions(context(veteran, plan), 'patrol-1').filter(a => a.action.kind === 'patrol').map(a => a.action.kind === 'patrol' ? hexKey(a.action.center) : '');
    const explorerCenters = rankUnitTacticalActions(context(explorer, plan), 'patrol-1').filter(a => a.action.kind === 'patrol').map(a => a.action.kind === 'patrol' ? hexKey(a.action.center) : '');
    expect(new Set(veteranCenters)).toEqual(new Set(explorerCenters));
  });

  it('never targets a hidden remembered-submarine position the civ has not actually perceived (no hidden information)', () => {
    const { state, patrol } = makePatrolAIFixture();
    const hiddenPosition = { q: 3, r: 0 };
    addUnit(state, 'sub-hostile-1', 'submarine', HUMAN, hiddenPosition);
    // makeState() marks every tile visible by default -- explicitly hide the
    // submarine's tile from the AI civ so buildMajorCivPerception genuinely
    // has no entry for it (same "no hidden information" pattern as the
    // air-assault armor-threat tests above).
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(hiddenPosition)] = 'unexplored';

    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 3, r: 0 } }, [patrol.id], { objective: 'expand', requiredRoles: {} });
    const actions = rankUnitTacticalActions(context(state, plan), patrol.id).filter((a): a is typeof a & { action: { kind: 'patrol'; unitId: string; center: HexCoord } } => a.action.kind === 'patrol');
    expect(actions.some(a => hexKey(a.action.center) === hexKey(hiddenPosition))).toBe(false);
  });
});

describe('#1064 settler movement', () => {
  it('moves toward the region anchor when it cannot found where it stands', () => {
    const state = makeState();
    addCity(state, 'home', AI, { q: 0, r: 0 });            // founding here is now illegal
    const settler = addUnit(state, 'settler-1', 'settler', AI, { q: 0, r: 0 });
    const anchor = distantLandTile(state, MIN_CITY_CENTER_DISTANCE);
    const plan = makePlan(
      { kind: 'region', id: `settle:${hexKey(anchor)}`, anchor },
      [settler.id],
      { objective: 'expand', requiredRoles: { settlement: 1 } },
    );

    const actions = rankUnitTacticalActions(context(state, plan), settler.id);
    const move = actions.find(entry => entry.action.kind === 'move');
    const path = findPath(settler.position, anchor, state.map, 'land', {
      unit: settler,
      completedTechs: fixtureValue(state.civilizations[AI]).techState.completed,
    });

    expect(path).not.toBeNull();
    expect(move).toBeDefined();
    expect(move!.action).toMatchObject({ kind: 'move', destination: path![1] });
    const position = path![1]!;
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(position)] = 'visible';
    state.barbarianCamps.camp = { id: 'camp', position, strength: 4, spawnCooldown: 3 };
    const blocked = rankUnitTacticalActions(context(state, plan), settler.id);
    expect(blocked.map(entry => entry.action)).not.toContainEqual(
      expect.objectContaining({ kind: 'move', destination: position }),
    );
  });

  // #2298: the minimal shape of the settlers that stood still for 10+ rounds in the long campaigns
  // (lh-standard-small ai-2, rounds 44-56). The route is planned through the civ's own units, and its own idle soldiers
  // stand on every route tile the settler can reach this turn. The settler branch looks at the route's first tile only
  // and `rankMoves` accepts only tiles on the route, so the settler holds beside a free way round.
  function settlerBehindOwnSoldiers(soldiers: number) {
    const state = makeState();
    addCity(state, 'home', AI, { q: 0, r: 0 });
    const settler = addUnit(state, 'settler-1', 'settler', AI, { q: 0, r: 0 });
    const anchor = { q: 6, r: 0 };
    const taken = [{ q: 1, r: 0 }, { q: 2, r: 0 }].slice(0, soldiers);
    taken.forEach((position, index) => addUnit(state, `guard-${index}`, 'warrior', AI, position));
    const plan = makePlan(
      { kind: 'region', id: `settle:${hexKey(anchor)}`, anchor },
      [settler.id],
      { objective: 'expand', requiredRoles: { settlement: 1 } },
    );
    const wayRound = findPath(settler.position, anchor, state.map, 'land', {
      unit: settler,
      completedTechs: fixtureValue(state.civilizations[AI]).techState.completed,
      blockedHexKeys: new Set(taken.map(hexKey)),
    });
    return { wayRound, chosen: chooseUnitTacticalAction(context(state, plan), settler.id) };
  }

  it('walks past one of its own soldiers', () => {
    expect(settlerBehindOwnSoldiers(1).chosen).toMatchObject({ kind: 'move', unitId: 'settler-1' });
  });

  it('has a free way round two of them', () => {
    expect(settlerBehindOwnSoldiers(2).wayRound).not.toBeNull();
  });

  it('takes the way round instead of waiting behind them', () => {
    expect(settlerBehindOwnSoldiers(2).chosen).toMatchObject({ kind: 'move', unitId: 'settler-1' });
  });

  it('prefers founding over moving when the tile is legal', () => {
    const state = makeState();
    addCity(state, 'home', AI, { q: 0, r: 0 });
    // Stand the settler ON a legal site rather than assuming the origin is one.
    const site = distantLandTile(state, MIN_CITY_CENTER_DISTANCE);
    const settler = addUnit(state, 'settler-1', 'settler', AI, site);
    const plan = makePlan(
      { kind: 'region', id: `settle:${hexKey(site)}`, anchor: site },
      [settler.id],
      { objective: 'expand', requiredRoles: { settlement: 1 } },
    );

    expect(canFoundCityAt(state, site)).toBe(true);   // guards the premise

    const actions = rankUnitTacticalActions(context(state, plan), settler.id);

    expect(actions[0]?.action.kind).toBe('found-city');
    expect(actions.some(entry => entry.action.kind === 'move')).toBe(false);
  });

  it('does not offer found-city when it cannot found where it stands and cannot reach the anchor', () => {
    const state = makeState();
    addCity(state, 'home', AI, { q: 0, r: 0 });    // founding at the settler's own tile is illegal
    const settler = addUnit(state, 'settler-1', 'settler', AI, { q: 0, r: 0 });
    const plan = makePlan(
      // Deliberately off-map: findPath returns null, so the settler branch itself
      // proposes no move toward it.
      { kind: 'region', id: 'settle:999,999', anchor: { q: 999, r: 999 } },
      [settler.id],
      { objective: 'expand', requiredRoles: { settlement: 1 } },
    );

    // rankUnitTacticalActions always appends at least a `hold` fallback, and other
    // rankers (e.g. a generic idle-unit mover) may independently propose an unrelated
    // move -- that is pre-existing behaviour, not something #1064 touches, so this
    // does not assert "no move at all". The precise claim: `found-city` never appears,
    // since the settler cannot found on its own (occupied) tile.
    const actions = rankUnitTacticalActions(context(state, plan), settler.id);
    expect(actions.some(entry => entry.action.kind === 'found-city')).toBe(false);
  });
});

describe('#1123 engagement order: capture vs self-bombardment', () => {
  // A pop-20, no-building, ungarrisoned city gives a lone melee unit moderate
  // (well under 70%) capture odds -- the #1122 "contested" shape -- without needing a
  // defending unit at all. Reused across this whole block for a stable fixture.
  function contestedCity(state: WorkingState) {
    const city = addCity(state, 'target-city', HUMAN, { q: 4, r: 0 });
    state.cities['target-city'] = { ...city, population: 20, buildings: [], hp: 100 };
    owned(state.civilizations, HUMAN).units = [];
    return state.cities['target-city']!;
  }

  it('does not offer bombardment to a melee unit with a fresh Seize grant', () => {
    const state = makeState('veteran');
    const unit = addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, {
      movementPointsLeft: 1, hasActed: true, seizeGrantedBy: { turn: state.turn, generalDefinitionId: 'gen_hannibal' },
    });
    const city = contestedCity(state);
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, [unit.id]);
    const result = resolveUnitCityBombardment(state, { attackerUnitId: unit.id, cityId: city.id, source: 'ai' });
    expect(result).toMatchObject({ ok: false, reason: 'not-bombard-capable' });
    expect(chooseAttackActionForUnit(context(state, plan), unit.id)).toBeNull();
  });

  it('a lone capture-capable unit at moderate odds captures rather than self-bombarding', () => {
    // RED before the fix: rankBombardment's no-follow-up baseline (~380 + 2*hpLoss,
    // here 416) outscored this unit's own capture-city score (224, ~37% odds) even
    // though nothing else exists to benefit from the chip damage -- the unit would
    // "attack" the city forever instead of ever attempting the legal capture.
    const state = makeState('veteran');
    addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['captor'],
    );

    const candidates = rankUnitTacticalActions(context(state, plan), 'captor');
    expect(candidates.some(entry => entry.action.kind === 'bombard-city')).toBe(false);
    expect(chooseUnitTacticalAction(context(state, plan), 'captor'))
      .toEqual({ kind: 'capture-city', unitId: 'captor', cityId: city.id });
  });

  it('does not delay an already-favorable capture even with support nearby (healthy opportunistic capture)', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const city = addCity(state, 'target-city', HUMAN, { q: 4, r: 0 });
    state.cities['target-city'] = { ...city, population: 1, buildings: [], hp: 100 };
    owned(state.civilizations, HUMAN).units = [];
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege', 'captor'],
    );

    const actions = chooseTacticalSequence(context(state, plan));
    expect(actions[0]).toEqual({ kind: 'capture-city', unitId: 'captor', cityId: city.id });
  });

  it('a genuine support unit bombards first, then the capture unit captures the same turn with improved odds', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege', 'captor'],
    );

    const preOddsScore = rankUnitTacticalActions(context(state, plan), 'captor')
      .find(entry => entry.action.kind === 'capture-city')!.score;

    const actions = chooseTacticalSequence(context(state, plan));

    expect(actions).toEqual([
      { kind: 'bombard-city', unitId: 'siege', cityId: city.id },
      { kind: 'capture-city', unitId: 'captor', cityId: city.id },
    ]);

    // The capture that actually lands reflects the freshly-bombarded city, not the
    // pre-bombardment odds -- proving chooseTacticalSequence's scratch state really
    // feeds forward between iterations rather than ranking every unit against the
    // turn's starting snapshot. Compute the REAL post-bombardment city via the same
    // resolver the sequence itself uses, rather than approximating the HP loss.
    const bombardResult = resolveUnitCityBombardment(state, {
      attackerUnitId: 'siege',
      cityId: city.id,
      source: 'ai',
    });
    expect(bombardResult.ok).toBe(true);
    const postBombardState = bombardResult.ok ? bombardResult.state : state;
    const postOddsScore = rankUnitTacticalActions(context(postBombardState, plan), 'captor')
      .find(entry => entry.action.kind === 'capture-city')!.score;
    expect(postOddsScore).toBeGreaterThan(preOddsScore);
  });

  it('a unit that cannot itself capture (pure siege) still bombards normally with no capture-capable teammate assigned', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege'],
    );

    const candidates = rankUnitTacticalActions(context(state, plan), 'siege');
    expect(candidates.some(entry => entry.action.kind === 'bombard-city'
      && entry.action.cityId === city.id)).toBe(true);
  });

  it('#2366: offers bombard-city alongside attack when a siege or ranged unit is in range of a garrisoned hostile city', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'ranged', 'archer', AI, { q: 2, r: 1 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    addUnit(state, 'garrison', 'warrior', HUMAN, city.position, { health: 100 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege', 'ranged'],
    );

    for (const unitId of ['siege', 'ranged']) {
      const candidates = rankUnitTacticalActions(context(state, plan), unitId);
      expect(candidates.some(entry => entry.action.kind === 'bombard-city' && entry.action.cityId === city.id)).toBe(true);
      expect(candidates.some(entry => entry.action.kind === 'attack' && entry.action.targetUnitId === 'garrison')).toBe(true);
    }
  });

  it('#2366: attacking a nearly-dead garrison still outranks bombarding the city', () => {
    const state = makeState('veteran');
    addUnit(state, 'ranged', 'archer', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    addUnit(state, 'garrison', 'warrior', HUMAN, city.position, { health: 5 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['ranged'],
    );

    const candidates = rankUnitTacticalActions(context(state, plan), 'ranged');
    const attackScore = candidates.find(entry => entry.action.kind === 'attack' && entry.action.targetUnitId === 'garrison')?.score;
    const bombardScore = candidates.find(entry => entry.action.kind === 'bombard-city' && entry.action.cityId === city.id)?.score;
    expect(attackScore).toBeDefined();
    expect(bombardScore).toBeDefined();
    expect(attackScore!).toBeGreaterThan(bombardScore!);
  });

  it('#2366: does not offer bombard-city on a garrisoned city hidden in fog', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    addUnit(state, 'garrison', 'warrior', HUMAN, city.position, { health: 100 });
    owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(city.position)] = 'fog';
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege'],
    );

    const candidates = rankUnitTacticalActions(context(state, plan), 'siege');
    expect(candidates.some(entry => entry.action.kind === 'bombard-city')).toBe(false);
  });

  it('does not suppress bombardment of a different hostile city the unit cannot yet capture', () => {
    const state = makeState('veteran');
    // captor is adjacent to (and can capture) the PLAN's target, but also has a
    // second, unrelated hostile city within its attack range that it is NOT adjacent
    // to (so it cannot capture that one) -- bombardment of the unrelated city must
    // stay available.
    addUnit(state, 'captor', 'catapult', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const planTarget = addCity(state, 'target-city', HUMAN, { q: 4, r: 0 });
    const otherCity = addCity(state, 'other-city', HUMAN, { q: 1, r: 0 });
    state.cities[otherCity.id] = { ...otherCity, population: 20, buildings: [] };
    owned(state.civilizations, HUMAN).units = [];
    const plan = makePlan(
      { kind: 'city', id: planTarget.id, lastKnownPosition: planTarget.position },
      ['captor'],
    );

    const candidates = rankUnitTacticalActions(context(state, plan), 'captor');
    expect(candidates.some(entry => entry.action.kind === 'bombard-city'
      && entry.action.cityId === otherCity.id)).toBe(true);
  });

  it('is difficulty-invariant: the same suppression applies at every challenge tier', () => {
    for (const challenge of ['explorer', 'standard', 'veteran'] as const) {
      const state = makeState(challenge);
      addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
      const city = contestedCity(state);
      const plan = makePlan(
        { kind: 'city', id: city.id, lastKnownPosition: city.position },
        ['captor'],
      );

      const candidates = rankUnitTacticalActions(context(state, plan), 'captor');
      expect(candidates.some(entry => entry.action.kind === 'bombard-city')).toBe(false);
    }
  });

  it('produces the identical mixed-force sequence across repeated calls (determinism)', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege', 'captor'],
    );

    const first = chooseTacticalSequence(context(state, plan));
    const second = chooseTacticalSequence(context(state, plan));
    expect(second).toEqual(first);
  });

  it('produces the identical result across a save/reload round trip of state and plan', () => {
    const state = makeState('veteran');
    addUnit(state, 'siege', 'catapult', AI, { q: 2, r: 0 }, { movementPointsLeft: 2 });
    addUnit(state, 'captor', 'swordsman', AI, { q: 3, r: 0 }, { movementPointsLeft: 2 });
    const city = contestedCity(state);
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['siege', 'captor'],
    );

    const before = chooseTacticalSequence(context(state, plan));
    const reloadedState: GameState = JSON.parse(JSON.stringify(state));
    const reloadedPlan: AIStrategicPlan = JSON.parse(JSON.stringify(plan));
    const after = chooseTacticalSequence(context(reloadedState, reloadedPlan));
    expect(after).toEqual(before);
  });
});

describe('#883 naval endurance: AI fleets recover instead of sailing to exhaustion', () => {
  function navalState() {
    const state = makeState('standard');
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q >= 2) tile.terrain = 'ocean';
    }
    const city = addCity(state, 'home', AI, { q: 1, r: 0 });
    return { state, city };
  }

  it('withdraws a depleted fleet toward its own port', () => {
    const { state, city } = navalState();
    addUnit(state, 'fleet', 'frigate', AI, { q: 12, r: 0 }, { movementPointsLeft: 3, navalOps: { awayTurns: 12 } });
    const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 20, r: 0 } }, ['fleet']);
    const action = chooseUnitTacticalAction(context(state, plan), 'fleet');
    expect(action).toMatchObject({ kind: 'withdraw', unitId: 'fleet' });
    expect(hexDistance(action.kind === 'withdraw' ? action.destination : { q: 99, r: 0 }, city.position))
      .toBeLessThan(hexDistance({ q: 12, r: 0 }, city.position));
  });

  it('keeps operating while ready or extended, and resumes after recovery', () => {
    for (const navalOps of [undefined, { awayTurns: 6 }, { awayTurns: 11 }]) {
      const { state } = navalState();
      addUnit(state, 'fleet', 'frigate', AI, { q: 12, r: 0 }, { movementPointsLeft: 3, ...(navalOps ? { navalOps } : {}) });
      const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 20, r: 0 } }, ['fleet']);
      expect(chooseUnitTacticalAction(context(state, plan), 'fleet').kind).not.toBe('withdraw');
    }
  });

  // #1866: a ship heads home along the water, not in a straight line. With land between a depleted ship and its port,
  // every tile it could reach was no nearer the port as the crow flies, so it rested at sea, where nothing recovers,
  // for the rest of the campaign (a late-era submarine sat 6 hexes from its only port for 130 rounds).
  it('sails a depleted fleet around land to reach its port', () => {
    const { state, city } = navalState();
    const rows = Object.values(state.map.tiles).filter(tile => tile.coord.q === 4).map(tile => tile.coord.r);
    const gapRow = Math.max(...rows);
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q === 4 && tile.coord.r < gapRow - 1) tile.terrain = 'hills';
    }
    const start = { q: 5, r: 0 };
    addUnit(state, 'fleet', 'frigate', AI, start, { movementPointsLeft: 3, navalOps: { awayTurns: 16 } });
    const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 20, r: 0 } }, ['fleet']);
    const routeLength = (from: HexCoord) => pathfinding.findPathToCity(from, city.position, state.map, 'naval', {
      unit: state.units.fleet!,
    })!.length;

    const action = chooseUnitTacticalAction(context(state, plan), 'fleet');

    expect(action).toMatchObject({ kind: 'withdraw', unitId: 'fleet' });
    const destination = action.kind === 'withdraw' ? action.destination : start;
    expect(routeLength(destination)).toBeLessThan(routeLength(start));
  });

  it('sends a depleted ship no plan owns home around land, and leaves a ready one alone', () => {
    const { state, city } = navalState();
    const rows = Object.values(state.map.tiles).filter(tile => tile.coord.q === 4).map(tile => tile.coord.r);
    const gapRow = Math.max(...rows);
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q === 4 && tile.coord.r < gapRow - 1) tile.terrain = 'hills';
    }
    const start = { q: 5, r: 0 };
    addUnit(state, 'fleet', 'frigate', AI, start, { movementPointsLeft: 3, navalOps: { awayTurns: 16 } });
    const routeLength = (from: HexCoord) => pathfinding.findPathToCity(from, city.position, state.map, 'naval', {
      unit: state.units.fleet!,
    })!.length;

    const homeward = chooseIdleDepletedShipReturn(state, 'fleet');
    expect(homeward).toMatchObject({ kind: 'withdraw', unitId: 'fleet' });
    expect(routeLength(homeward?.kind === 'withdraw' ? homeward.destination : start)).toBeLessThan(routeLength(start));

    owned(state.units, 'fleet').navalOps = { awayTurns: 11 };
    expect(chooseIdleDepletedShipReturn(state, 'fleet')).toBeNull();
  });

  // #1922: the three nearest ports were taken by straight-line distance before any route was searched, so three ports on
  // another sea filled the list and a ship with a reachable port stayed depleted at sea.
  it('heads for a port on its own sea past nearer ports on another sea', () => {
    const { state } = navalState();
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q < 2) tile.terrain = 'grassland';
      if (tile.coord.q === 6) tile.terrain = 'hills';
    }
    addCity(state, 'west-2', AI, { q: 1, r: 2 });
    addCity(state, 'west-4', AI, { q: 1, r: 4 });
    owned(state, 'map').tiles[hexKey({ q: 20, r: 0 })]!.terrain = 'grassland';
    const island = addCity(state, 'island', AI, { q: 20, r: 0 });
    const start = { q: 10, r: 0 };
    addUnit(state, 'fleet', 'frigate', AI, start, { movementPointsLeft: 3, navalOps: { awayTurns: 16 } });
    expect(Object.values(state.cities).filter(city => city.id !== island.id)
      .every(city => hexDistance(start, city.position) < hexDistance(start, island.position))).toBe(true);

    const homeward = chooseIdleDepletedShipReturn(state, 'fleet');

    expect(homeward).toMatchObject({ kind: 'withdraw', unitId: 'fleet' });
    const destination = homeward?.kind === 'withdraw' ? homeward.destination : start;
    expect(hexDistance(destination, island.position)).toBeLessThan(hexDistance(start, island.position));
  });

  it('does not turn a depleted fleet with no port into a land-bound retreat', () => {
    const state = makeState('standard');
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.terrain = 'ocean';
    addUnit(state, 'fleet', 'frigate', AI, { q: 12, r: 0 }, { movementPointsLeft: 3, navalOps: { awayTurns: 12 } });
    const plan = makePlan({ kind: 'region', id: 'frontier', anchor: { q: 20, r: 0 } }, ['fleet']);
    expect(chooseUnitTacticalAction(context(state, plan), 'fleet').kind).not.toBe('withdraw');
  });
});

describe('#884 air readiness: AI wings rest and rebase instead of burning out', () => {
  function airState(strain?: number, baseHp?: number) {
    const state = makeState('standard');
    const base = addCity(state, 'drone-base', AI, { q: 0, r: 0 });
    base.buildings = [...base.buildings, 'airfield'];
    if (baseHp !== undefined) base.hp = baseHp;
    const drone = addUnit(state, 'drone', 'combat_drone', AI, { q: 0, r: 0 }, {
      airBase: { kind: 'city', cityId: base.id },
      ...(strain ? { airStrain: strain } : {}),
    });
    const defender = addUnit(state, 'defender', 'warrior', HUMAN, { q: 1, r: 0 });
    const plan = makePlan({ kind: 'unit', id: defender.id, lastKnownPosition: defender.position }, [drone.id], { objective: 'repel' });
    return { state, plan, drone };
  }

  it('strikes while ready or worn, but keeps a spent aircraft on the ground to recover', () => {
    for (const strain of [undefined, 3]) {
      const { state, plan, drone } = airState(strain);
      expect(chooseUnitTacticalAction(context(state, plan), drone.id)).toMatchObject({ kind: 'air-strike' });
    }
    const spent = airState(6);
    const action = chooseUnitTacticalAction(context(spent.state, spent.plan), spent.drone.id);
    expect(['air-strike', 'air-recon', 'air-intercept', 'patrol', 'air-rebase']).not.toContain(action.kind);
  });

  it('resumes striking once recovered', () => {
    const spent = airState(6);
    const recovered = { ...spent.state, units: { ...spent.state.units, drone: { ...spent.state.units.drone!, airStrain: undefined } } } as GameState;
    expect(chooseUnitTacticalAction(context(recovered, spent.plan), 'drone')).toMatchObject({ kind: 'air-strike' });
  });

  it('a worn wing on a damaged airfield rebases to a healthy base', () => {
    const { state, plan, drone } = airState(4, 20);
    const second = addCity(state, 'second-base', AI, { q: 0, r: 3 });
    second.buildings = [...second.buildings, 'airfield'];
    // no hostile target in range so rebasing is the sensible use of the turn
    delete state.units.defender;
    const action = chooseUnitTacticalAction(context(state, plan), drone.id);
    expect(action).toMatchObject({ kind: 'air-rebase', unitId: drone.id });
  });
});

describe('#1219 lookahead prediction runs the same attack legality as the real executor', () => {
  const context = (state: GameState) => ({ actorId: AI, state }) as AITacticalContext;

  it('predicts the exchange when the attack is legal', () => {
    const state = makeState();
    addUnit(state, 'att', 'warrior', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 4, r: 3 });
    const next = applyPredictedAction(state, context(state), { kind: 'attack', unitId: 'att', targetUnitId: 'def' });
    expect(next.units.def?.health ?? 0).toBeLessThan(100);
  });

  it('leaves the scratch state unchanged for a stale attack: attacker already acted', () => {
    const state = makeState();
    const att = addUnit(state, 'att', 'warrior', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 4, r: 3 });
    att.hasActed = true;
    const next = applyPredictedAction(state, context(state), { kind: 'attack', unitId: 'att', targetUnitId: 'def' });
    expect(next.units).toEqual(state.units);
  });

  it('leaves the scratch state unchanged for a stale attack: target moved out of range', () => {
    const state = makeState();
    addUnit(state, 'att', 'warrior', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 7, r: 3 });
    const next = applyPredictedAction(state, context(state), { kind: 'attack', unitId: 'att', targetUnitId: 'def' });
    expect(next.units).toEqual(state.units);
  });

  it('leaves the scratch state unchanged when the target is not at war with the actor', () => {
    const state = makeState();
    addUnit(state, 'att', 'warrior', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 4, r: 3 });
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [];
    const next = applyPredictedAction(state, context(state), { kind: 'attack', unitId: 'att', targetUnitId: 'def' });
    expect(next.units).toEqual(state.units);
  });
});

// A hunt crisis ends only when its foe dies. With beast contests off the AI skipped every beast as a target,
// so the beast of a hunt aimed at the AI could never be killed and the crisis never ended.
describe('the foe of the civ\'s own hunt', () => {
  function huntBattlefield(huntTargetsAi: boolean) {
    const state = makeState();
    state.settings = { ...state.settings, aiContestsBeasts: false };
    const attacker = addUnit(state, 'attacker', 'swordsman', AI, { q: 0, r: 0 });
    const beast = addUnit(state, 'hunt-beast', 'beast_wolf', 'beasts', { q: 1, r: 0 });
    state.activeCrises = {
      hunt: {
        id: 'hunt', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: huntTargetsAi ? AI : HUMAN,
        cityIds: [], tileKeys: [], startedTurn: 10, stage: 'menacing', turnsInStage: 2, huntEntityId: beast.id,
      },
    };
    const plan = makePlan({ kind: 'unit', id: beast.id, lastKnownPosition: beast.position }, [attacker.id],
      { objective: 'repel', requiredRoles: { frontline: 1 } });
    return { state, attacker, beast, plan };
  }

  it('is attacked when the hunt is aimed at this civ', () => {
    const { state, attacker, beast, plan } = huntBattlefield(true);
    const attacks = rankUnitTacticalActions(context(state, plan), attacker.id)
      .filter(candidate => candidate.action.kind === 'attack');
    expect(attacks.some(candidate => candidate.action.kind === 'attack' && candidate.action.targetUnitId === beast.id)).toBe(true);
  });

  it('is left alone when the hunt is aimed at someone else', () => {
    const { state, attacker, plan } = huntBattlefield(false);
    const attacks = rankUnitTacticalActions(context(state, plan), attacker.id)
      .filter(candidate => candidate.action.kind === 'attack');
    expect(attacks).toEqual([]);
  });
});

describe('#1830 — AI air tactics respect fog of war on intercept and target visible hostile cities', () => {
  it('ranks the same whether or not a hostile unit hides in fog, and watches the sky for one it sees', () => {
    const state = makeState();
    const base = addCity(state, 'ai-base', AI, { q: 1, r: 1 });
    base.buildings = ['airfield'];
    const fighter = addUnit(state, 'ai-fighter', 'jet_fighter', AI, base.position);
    fighter.airBase = { kind: 'city', cityId: base.id };
    const enemy = addUnit(state, 'hidden-enemy', 'tank', HUMAN, { q: 4, r: 1 });
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
    // Explicitly hide enemy tile in fog.
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,1'] = 'fog';

    const plan = makePlan({ kind: 'city', id: base.id, lastKnownPosition: base.position }, [fighter.id], { objective: 'defend' });
    const hiddenActions = rankUnitTacticalActions(context(state, plan), fighter.id);
    const { [enemy.id]: _enemy, ...others } = state.units;
    expect(hiddenActions).toEqual(rankUnitTacticalActions(context({ ...state, units: others }, plan), fighter.id));
    const watch = (actions: typeof hiddenActions) => actions.find(a => a.action.kind === 'air-intercept')?.score ?? 0;

    // Reveal the hostile unit's tile -> intercept now ranks.
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,1'] = 'visible';
    const visibleActions = rankUnitTacticalActions(context(state, plan), fighter.id);
    expect(watch(visibleActions)).toBeGreaterThan(watch(hiddenActions));
    expect(enemy.owner).toBe(HUMAN);
  });

  // lh-late-era-medium: enemy bombers struck a hundred times while the fighters they flew past did nothing (#2310).
  it('stands a rested fighter with nothing better to do on guard in a war, and at no other time', () => {
    const choice = (more: { airStrain?: number }, atWar: string[]) => {
      const state = makeState();
      const base = addCity(state, 'ai-base', AI, { q: 1, r: 1 });
      base.buildings = ['airfield'];
      const fighter = addUnit(state, 'ai-fighter', 'jet_fighter', AI, base.position, more);
      fighter.airBase = { kind: 'city', cityId: base.id };
      ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = atWar;
      const plan = makePlan({ kind: 'city', id: base.id, lastKnownPosition: base.position }, [fighter.id], { objective: 'defend' });
      return chooseUnitTacticalAction(context(state, plan), fighter.id).kind;
    };
    expect(choice({}, [HUMAN])).toBe('air-intercept');
    expect(choice({}, [])).toBe('hold');
    // No bombers come from a city-state.
    expect(choice({}, ['mc-sparta'])).toBe('hold');
    // The stance pauses recovery, so a strained wing rests first.
    expect(choice({ airStrain: 1 }, [HUMAN])).toBe('hold');
  });

  it('withholds intercept stance after the fighter loses its airfield', () => {
    const state = makeState();
    const base = addCity(state, 'lost-airfield', AI, { q: 1, r: 1 });
    base.buildings = ['airfield'];
    const fighter = addUnit(state, 'ai-fighter', 'jet_fighter', AI, base.position);
    fighter.airBase = { kind: 'city', cityId: base.id };
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    const plan = makePlan({ kind: 'city', id: base.id, lastKnownPosition: base.position }, [fighter.id], { objective: 'defend' });
    const ranked = () => rankAirSupport(context(state, plan), fighter);
    expect(ranked().some(entry => entry.action.kind === 'air-intercept')).toBe(true);

    base.owner = HUMAN;
    expect(ranked().some(entry => entry.action.kind === 'air-intercept')).toBe(false);
  });

  it('stands a fighter on intercept, before striking, when a visible enemy bomber can reach what it covers (#1934)', () => {
    // The long matrix's only AI intercepts came from a fighter that had nothing to strike: a visible tank in range always
    // outranked the intercept stance, so a fighter never covered its city against bombers it could see.
    const state = makeState();
    const base = addCity(state, 'ai-base', AI, { q: 1, r: 1 });
    base.buildings = ['airfield'];
    const fighter = addUnit(state, 'ai-fighter', 'jet_fighter', AI, base.position);
    fighter.airBase = { kind: 'city', cityId: base.id };
    const enemyBase = addCity(state, 'enemy-base', HUMAN, { q: 9, r: 1 });
    enemyBase.buildings = ['airfield'];
    const bomber = addUnit(state, 'enemy-bomber', 'bomber', HUMAN, enemyBase.position);
    bomber.airBase = { kind: 'city', cityId: enemyBase.id };
    addUnit(state, 'enemy-tank', 'tank', HUMAN, { q: 4, r: 1 });
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
    for (const key of ['4,1', '9,1']) owned(owned(state.civilizations, AI), 'visibility').tiles[key] = 'visible';

    const plan = makePlan({ kind: 'city', id: base.id, lastKnownPosition: base.position }, [fighter.id], { objective: 'defend' });
    const ranked = rankUnitTacticalActions(context(state, plan), fighter.id);
    expect(ranked.some(a => a.action.kind === 'air-strike')).toBe(true);
    expect(ranked[0]!.action.kind).toBe('air-intercept');

    // A bomber out of its own reach of the fighter's cover leaves the fighter free to strike.
    bomber.position = { q: 20, r: 1 };
    enemyBase.position = { q: 20, r: 1 };
    owned(owned(state.civilizations, AI), 'visibility').tiles['20,1'] = 'visible';
    expect(rankUnitTacticalActions(context(state, plan), fighter.id)[0]!.action.kind).toBe('air-strike');
  });

  it('moves a fighter to a base it can cover from, when a visible enemy bomber can reach that city and not its own (#1934)', () => {
    // Fighters stayed at their home airfields for whole campaigns while enemy bombers worked out of reach of every one,
    // so the long matrix never saw an intercept: a fighter guarded only where it happened to be based.
    const state = makeState();
    const home = addCity(state, 'ai-home', AI, { q: 1, r: 1 });
    home.buildings = ['airfield'];
    const forward = addCity(state, 'ai-forward', AI, { q: 9, r: 1 });
    forward.buildings = ['airfield'];
    const fighter = addUnit(state, 'ai-fighter', 'jet_fighter', AI, home.position);
    fighter.airBase = { kind: 'city', cityId: home.id };
    const enemyBase = addCity(state, 'enemy-base', HUMAN, { q: 17, r: 1 });
    enemyBase.buildings = ['airfield'];
    const bomber = addUnit(state, 'enemy-bomber', 'bomber', HUMAN, enemyBase.position);
    bomber.airBase = { kind: 'city', cityId: enemyBase.id };
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];
    owned(owned(state.civilizations, AI), 'visibility').tiles['17,1'] = 'visible';
    const plan = makePlan({ kind: 'city', id: enemyBase.id, lastKnownPosition: enemyBase.position }, [fighter.id]);

    const ranked = rankUnitTacticalActions(context(state, plan), fighter.id);
    expect(ranked[0]!.action).toEqual({ kind: 'air-rebase', unitId: fighter.id, base: { kind: 'city', cityId: forward.id } });

    // A bomber the civ cannot see, or one it is not at war with, gives the fighter nothing to cover.
    owned(owned(state.civilizations, AI), 'visibility').tiles['17,1'] = 'fog';
    expect(rankUnitTacticalActions(context(state, plan), fighter.id).some(a => a.action.kind === 'air-rebase')).toBe(false);
    owned(owned(state.civilizations, AI), 'visibility').tiles['17,1'] = 'visible';
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [];
    expect(rankUnitTacticalActions(context(state, plan), fighter.id).some(a => a.action.kind === 'air-rebase')).toBe(false);
  });

  it('rebases a defending fighter toward the city it defends, never away and back (#1934)', () => {
    // A ready fighter in a defend plan rebased to the first other legal airfield every round, so with two airfields it
    // flew back and forth and never stood on intercept (lh-late-era-medium: 349 rebases once fighters recovered).
    const state = makeState();
    const home = addCity(state, 'ai-home', AI, { q: 1, r: 1 });
    home.buildings = ['airfield'];
    const other = addCity(state, 'ai-other', AI, { q: 6, r: 1 });
    other.buildings = ['airfield'];
    const fighter = addUnit(state, 'ai-fighter', 'wwii_fighter', AI, home.position);
    fighter.airBase = { kind: 'city', cityId: home.id };
    const plan = makePlan({ kind: 'city', id: home.id, lastKnownPosition: home.position }, [fighter.id], { objective: 'defend' });

    expect(rankUnitTacticalActions(context(state, plan), fighter.id).some(a => a.action.kind === 'air-rebase')).toBe(false);

    fighter.position = { ...other.position };
    fighter.airBase = { kind: 'city', cityId: other.id };
    expect(rankUnitTacticalActions(context(state, plan), fighter.id).find(a => a.action.kind === 'air-rebase')?.action)
      .toEqual({ kind: 'air-rebase', unitId: fighter.id, base: { kind: 'city', cityId: home.id } });
  });

  it('ranks air-strike against a visible ungarrisoned hostile city, but skips fogged or garrisoned cities', () => {
    const state = makeState();
    const base = addCity(state, 'ai-base', AI, { q: 1, r: 1 });
    base.buildings = ['airfield'];
    const bomber = addUnit(state, 'ai-bomber', 'bomber', AI, base.position);
    bomber.airBase = { kind: 'city', cityId: base.id };
    const enemyCity = addCity(state, 'enemy-city', HUMAN, { q: 4, r: 1 });
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];

    const plan = makePlan({ kind: 'city', id: enemyCity.id, lastKnownPosition: enemyCity.position }, [bomber.id]);

    // Fogged city -> no air strike.
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,1'] = 'fog';
    const fogged = rankUnitTacticalActions(context(state, plan), bomber.id);
    expect(fogged.some(a => a.action.kind === 'air-strike')).toBe(false);

    // Visible ungarrisoned city -> ranks air strike on city coord.
    owned(owned(state.civilizations, AI), 'visibility').tiles['4,1'] = 'visible';
    const visible = rankUnitTacticalActions(context(state, plan), bomber.id);
    expect(visible.some(a => a.action.kind === 'air-strike' && a.action.target.q === 4 && a.action.target.r === 1)).toBe(true);
  });
});

describe('rankWithdrawals — linear candidate selection without comparator re-scans (#1830)', () => {
  it('picks the closest friendly healing tile with deterministic max-stride and lex tie-breaking', () => {
    const state = makeState('standard');
    // Capital at (0,0) with owned tiles around it; wounded fast unit at (5,0) with 2 MP.
    addCity(state, 'ai-cap', AI, { q: 0, r: 0 });
    for (let q = 0; q <= 2; q++) {
      const key = hexKey({ q, r: 0 });
      if (state.map.tiles[key]) owned(state, 'map').tiles[key]!.owner = AI;
    }
    const wounded = addUnit(state, 'wounded-cav', 'horseman', AI, { q: 5, r: 0 }, { health: 20 });
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 6, r: 0 } }, [wounded.id]);

    const actions = rankUnitTacticalActions(context(state, plan), wounded.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.mandatory).toBe(true);
    expect(actions[0]!.action).toEqual({
      kind: 'withdraw',
      unitId: wounded.id,
      // Horseman (3 MP) can reach (2,0) directly, which is distance 0 to owned tile (2,0).
      destination: { q: 2, r: 0 },
    });
  });

  it('handles large friendly territory counts without stack overflow or quadratic sort scans', () => {
    const state = makeState('standard');
    addCity(state, 'ai-cap', AI, { q: 0, r: 0 });
    // Mark many owned tiles on the map to exercise healingDistance over a large territory.
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q <= 2) tile.owner = AI;
    }
    const wounded = addUnit(state, 'wounded-1', 'warrior', AI, { q: 5, r: 0 }, { health: 15 });
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 6, r: 0 } }, [wounded.id]);

    const actions = rankUnitTacticalActions(context(state, plan), wounded.id);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.action.kind).toBe('withdraw');
    if (actions[0]!.action.kind === 'withdraw') {
      // Must step strictly closer toward q <= 2.
      expect(actions[0]!.action.destination.q).toBeLessThan(5);
    }
  });
});

describe('tactical move rankers preserve distance priority over alphabetical tie-breaks (#1902)', () => {
  it('rankReactivePursuitMoves prefers a full 2-step closing move over a 1-step move', () => {
    const state = makeState('standard');
    const pursuer = addUnit(state, 'pursuer-cav', 'horseman', AI, { q: 2, r: 0 });
    addUnit(state, 'enemy-archer', 'archer', HUMAN, { q: 4, r: 0 });
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 4, r: 0 } }, [pursuer.id]);

    const actions = rankUnitTacticalActions(context(state, plan), pursuer.id);
    expect(actions[0]!.action).toEqual({
      kind: 'move',
      unitId: pursuer.id,
      destination: { q: 3, r: 0 },
    });
  });

  it('rankBlockadeReliefMoves prefers moving deeper toward a blockaded city over a 1-step move', () => {
    const state = makeState('standard');
    for (let q = 0; q <= 8; q++) {
      for (let r = 0; r <= 4; r++) {
        const key = hexKey({ q, r });
        if (state.map.tiles[key]) owned(state, 'map').tiles[key]!.terrain = 'coast';
      }
    }
    owned(state, 'map').tiles['0,0']!.terrain = 'grassland';
    addCity(state, 'ai-port', AI, { q: 0, r: 0 });
    // Two hostile warships blockading ai-port at (1,0) and (2,0) — fogged so relief move is chosen over attack.
    addUnit(state, 'enemy-blockader-1', 'frigate', HUMAN, { q: 1, r: 0 });
    addUnit(state, 'enemy-blockader-2', 'frigate', HUMAN, { q: 2, r: 0 });
    owned(owned(state.civilizations, AI), 'visibility').tiles['1,0'] = 'fog';
    owned(owned(state.civilizations, AI), 'visibility').tiles['2,0'] = 'fog';
    const reliefShip = addUnit(state, 'relief-ship', 'frigate', AI, { q: 6, r: 0 });
    const plan = makePlan({ kind: 'region', id: 'sea-patrol', anchor: { q: 7, r: 0 } }, [reliefShip.id]);

    const actions = rankUnitTacticalActions(context(state, plan), reliefShip.id);
    const best = actions[0]!.action;
    expect(best.kind).toBe('move');
    if (best.kind === 'move') {
      // Frigate has 4+ MP and should close multiple hexes toward (0,0), not just step 1 hex to (5,0).
      expect(best.destination.q).toBeLessThan(5);
    }
  });

  it('a destroyer screens the ship on its own sea, not a nearer one across land (#1934)', () => {
    let state = makeState('veteran');
    for (const tile of Object.values(owned(state, 'map').tiles)) if ([0, 5].includes(tile.coord.r)) tile.terrain = 'coast';
    const destroyer = addUnit(state, 'ai-destroyer', 'destroyer', AI, { q: 7, r: 0 });
    addUnit(state, 'other-sea-transport', 'transport', AI, { q: 3, r: 5 });
    const sameSea = addUnit(state, 'same-sea-transport', 'transport', AI, { q: 17, r: 0 });
    for (const [id, position] of Object.entries({ 'sub-1': { q: 5, r: 5 }, 'sub-2': { q: 19, r: 0 } })) {
      const sub = addUnit(state, id, 'submarine', HUMAN, position);
      state = workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
      const key = hexKey(sub.position);
      const seen = fixtureValue(state.civilizations[AI]!.visibility.lastSeen)[key]!;
      owned(state.civilizations[AI], 'visibility').tiles[key] = 'fog';
      owned(state.civilizations[AI], 'visibility').lastSeen![key] = {
        ...seen, observedTurn: state.turn, source: 'observed',
        units: [{ id, type: 'submarine', owner: HUMAN, healthBand: 'healthy' }],
      };
    }
    // The plan pulls the other way, so only the escort duty points east.
    const plan = makePlan({ kind: 'region', id: 'escort', anchor: { q: 0, r: 0 } }, [destroyer.id]);

    const best = rankUnitTacticalActions(context(state, plan), destroyer.id)[0]!.action;

    expect(best.kind).toBe('move');
    expect(best.kind === 'move' && hexDistance(best.destination, sameSea.position)).toBeLessThan(10);
  });

  it('rankDestroyerEscortMoves prefers closing onto a submarine-threatened civilian ship over a 1-step move', () => {
    const state = makeState('veteran');
    for (let q = 0; q <= 8; q++) {
      for (let r = 0; r <= 4; r++) {
        const key = hexKey({ q, r });
        if (state.map.tiles[key]) owned(state, 'map').tiles[key]!.terrain = 'coast';
      }
    }
    const cargoShip = addUnit(state, 'ai-transport', 'transport', AI, { q: 0, r: 0 });
    const observed = { q: 2, r: 1 };
    const observedKey = hexKey(observed);
    owned(owned(state.civilizations, AI), 'visibility').tiles[observedKey] = 'fog';
    const tile = state.map.tiles[observedKey]!;
    owned(owned(state.civilizations, AI), 'visibility').lastSeen = {
      [observedKey]: {
        coord: { ...observed },
        terrain: tile.terrain,
        elevation: tile.elevation,
        resource: tile.resource,
        improvement: tile.improvement,
        improvementTurnsLeft: tile.improvementTurnsLeft,
        owner: tile.owner,
        hasRiver: tile.hasRiver,
        wonder: tile.wonder,
        observedTurn: state.turn,
        source: 'observed',
        units: [{ id: 'rival-sub', type: 'submarine', owner: HUMAN, healthBand: 'healthy' }],
      },
    };
    const destroyer = addUnit(state, 'ai-destroyer', 'destroyer', AI, { q: 6, r: 0 });
    const plan = makePlan({ kind: 'region', id: 'escort', anchor: { q: 7, r: 0 } }, [destroyer.id, cargoShip.id]);

    const actions = rankUnitTacticalActions(context(state, plan), destroyer.id);
    const best = actions[0]!.action;
    expect(best.kind).toBe('move');
    if (best.kind === 'move') {
      // Destroyer has 5 MP and should close into screening range around (0,0), not stop 1 hex away at (5,0).
      expect(best.destination.q).toBeLessThan(4);
    }
  });
});

describe('fog-of-war and territorial access for land routing and civilian pathing (#1903)', () => {
  it('unitNeedsShipping does not rely on an unexplored land bridge', () => {
    const state = makeState('standard');
    // Only (0,0)-(1,0) and (4,0) are explored; middle bridge (2,0)-(3,0) is unexplored fog.
    for (const tile of Object.values(state.map.tiles)) {
      if (tile.coord.q === 2 || tile.coord.q === 3) {
        owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(tile.coord)] = 'unexplored';
      }
    }
    const unit = addUnit(state, 'raider-1', 'warrior', AI, { q: 0, r: 0 });
    const plan = makePlan({ kind: 'region', id: 'far', anchor: { q: 4, r: 0 } }, [unit.id]);

    expect(unitNeedsShipping(state, AI, plan, unit)).toBe(true);

    owned(owned(state.civilizations, AI), 'visibility').tiles['2,0'] = 'visible';
    owned(owned(state.civilizations, AI), 'visibility').tiles['3,0'] = 'visible';
    expect(unitNeedsShipping(state, AI, plan, unit)).toBe(false);
  });

  it('settler pathing uses knownMap and does not route through an unexplored land bridge', () => {
    const state = makeState('standard');
    addCity(state, 'ai-cap', AI, { q: 0, r: 0 });
    // Hide the middle land bridge (q=2, q=3) in unexplored fog so the settler has no known path to (5,0).
    for (const tile of Object.values(state.map.tiles)) {
      if (tile.coord.q === 2 || tile.coord.q === 3) {
        owned(owned(state.civilizations, AI), 'visibility').tiles[hexKey(tile.coord)] = 'unexplored';
      }
    }
    const settler = addUnit(state, 'ai-settler', 'settler', AI, { q: 1, r: 0 });
    // Target is at (5,0) with requiredRoles.transport = 0 so rankCivilianAndTransportActions tests known land pathing.
    const plan = makePlan({ kind: 'region', id: 'settle', anchor: { q: 5, r: 0 } }, [settler.id], { objective: 'expand' });

    const hiddenActions = rankUnitTacticalActions(context(state, plan), settler.id);
    // Without a known land path, rankCivilianAndTransportActions does not emit the settler path-step move.
    expect(hiddenActions.some(entry => entry.score === PTE.settlerStep)).toBe(false);

    // Once the bridge is explored, the settler emits the path-step move toward (5,0).
    owned(owned(state.civilizations, AI), 'visibility').tiles['2,0'] = 'visible';
    owned(owned(state.civilizations, AI), 'visibility').tiles['3,0'] = 'visible';
    const visibleActions = rankUnitTacticalActions(context(state, plan), settler.id);
    expect(visibleActions[0]!.score).toBe(PTE.settlerStep);
    expect(visibleActions[0]!.action).toEqual({
      kind: 'move',
      unitId: settler.id,
      destination: { q: 2, r: 0 },
    });
  });
});

// #1934: the lookahead plans on a shallow copy of the live state, and a prediction that only replaces unit records
// copies only the unit table. Both rest on nothing writing into a state it was given.
describe('lookahead state sharing (#1934)', () => {
  function deepFreeze<T>(value: T): T {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value as object)) deepFreeze(child);
    }
    return value;
  }

  function siegeState(): { state: GameState; plan: AIStrategicPlan } {
    const state = makeState('veteran');
    addUnit(state, 'archer', 'archer', AI, { q: 0, r: 0 });
    addUnit(state, 'swordsman', 'swordsman', AI, { q: 1, r: 0 });
    addUnit(state, 'scout', 'warrior', AI, { q: 0, r: 1 });
    addUnit(state, 'defender', 'warrior', HUMAN, { q: 2, r: 0 });
    const city = addCity(state, 'target-city', HUMAN, { q: 3, r: 0 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      ['archer', 'swordsman', 'scout'],
    );
    return { state, plan };
  }

  it('plans a whole sequence without writing into the state it was given', () => {
    const { state, plan } = siegeState();
    const expected = chooseTacticalSequence(context(structuredClone(state), plan));

    // A write anywhere in the frozen state throws in a module (strict mode).
    const actions = chooseTacticalSequence(context(deepFreeze(state), plan));

    expect(actions).toEqual(expected);
    expect(actions.length).toBeGreaterThan(1);
  });

  it('copies only the unit table for a move, leaving the input as it was', () => {
    const { state, plan } = siegeState();
    const before = structuredClone(state);
    const destination = { q: 0, r: 2 };

    const next = applyPredictedAction(deepFreeze(state), context(state, plan), { kind: 'move', unitId: 'scout', destination });

    expect(state).toEqual(before);
    expect(next.units).not.toBe(state.units);
    expect(next.map).toBe(state.map);
    expect(next.civilizations).toBe(state.civilizations);
    expect(next.units.archer).toBe(state.units.archer);
    expect(next.units.scout).toEqual({
      ...before.units.scout, position: destination, hasMoved: true, movementPointsLeft: 0,
    });
  });

  it.each(['rest', 'hold'] as const)('copies only the unit table for %s', kind => {
    const { state, plan } = siegeState();
    const before = structuredClone(state);

    const next = applyPredictedAction(deepFreeze(state), context(state, plan), { kind, unitId: 'scout' });

    expect(state).toEqual(before);
    expect(next.map).toBe(state.map);
    expect(next.units.scout).toMatchObject({ hasActed: true });
  });
});

// #1934: a predicted attack runs on the state it is given, without a whole-state copy: the attack legality, the
// roll and `applyCombatOutcomeToState` all leave their input as it was.
describe('a predicted attack does not copy the whole state (#1934)', () => {
  function deepFreeze<T>(value: T): T {
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value as object)) deepFreeze(child);
    }
    return value;
  }
  const context = (state: GameState) => ({ actorId: AI, state }) as AITacticalContext;
  const attack = { kind: 'attack', unitId: 'att', targetUnitId: 'def' } as const;

  it.each([['wounds', 100], ['kills', 5]] as const)('an attack that %s the defender equals the copied prediction', (_outcome, health) => {
    const state = makeState();
    addUnit(state, 'att', 'warrior', AI, { q: 3, r: 3 });
    addUnit(state, 'def', 'warrior', HUMAN, { q: 4, r: 3 }, { health });
    const copied = structuredClone(state);
    const expected = applyPredictedAction(copied, context(copied), attack);
    const before = structuredClone(state);

    const clone = vi.spyOn(globalThis, 'structuredClone');

    // A write anywhere in the frozen state throws in a module (strict mode).
    const next = applyPredictedAction(deepFreeze(state), context(state), attack);

    const copiedInput = clone.mock.calls.some(([value]) => value === state);
    clone.mockRestore();
    expect(copiedInput).toBe(false);
    expect(state).toEqual(before);
    expect(next).toEqual(expected);
    if (health === 5) expect(next.units.def).toBeUndefined();
  });
});

describe('a planned action meets the live state (#1934)', () => {
  // A tactical sequence is chosen on predicted states. When one prediction misses (an attack leaves its target alive, a
  // move is refused), later actions were executed against a state they were not chosen for and refused: 2 unloads onto
  // occupied tiles in lh-standard-medium, and a ship moved onto a pirate's tile.
  function cargoOnCoast() {
    const state = makeState('veteran');
    owned(state, 'map').tiles['1,1']!.terrain = 'coast';
    const transport = addUnit(state, 'transport', 'transport', AI, { q: 1, r: 1 }, { cargoUnitIds: ['cargo'] });
    addUnit(state, 'cargo', 'warrior', AI, transport.position, { transportId: transport.id });
    addUnit(state, 'target', 'warrior', HUMAN, { q: 6, r: 1 });
    const plan = makePlan({ kind: 'unit', id: 'target', lastKnownPosition: { q: 6, r: 1 } }, ['cargo'], { objective: 'repel' });
    return { state, plan };
  }

  it('keeps a planned action the live state still offers', () => {
    const { state, plan } = cargoOnCoast();
    const planned = chooseUnitTacticalAction(context(state, plan), 'cargo');
    expect(planned.kind).toBe('unload');
    expect(reconcilePlannedAction(context(state, plan), planned)).toBe(planned);
  });

  it('re-decides a planned unload whose tile another unit now holds, and the new choice is legal', () => {
    const { state, plan } = cargoOnCoast();
    const planned = chooseUnitTacticalAction(context(state, plan), 'cargo');
    if (planned.kind !== 'unload') throw new Error('fixture: expected an unload');
    addUnit(state, 'arrived', 'warrior', AI, planned.destination);
    const live = reconcilePlannedAction(context(state, plan), planned);
    expect(live).not.toEqual(planned);
    if (live.kind === 'unload') {
      expect(canUnloadUnitFromTransport(state, 'transport', 'cargo', live.destination)).toEqual({ ok: true });
    }
  });

  it('re-decides a planned attack whose target is gone', () => {
    const state = makeState('veteran');
    addUnit(state, 'attacker', 'swordsman', AI, { q: 1, r: 1 });
    addUnit(state, 'victim', 'warrior', HUMAN, { q: 2, r: 1 });
    const plan = makePlan({ kind: 'region', id: 'battlefield', anchor: { q: 4, r: 4 } }, ['attacker'], { objective: 'defend' });
    const planned = chooseUnitTacticalAction(context(state, plan), 'attacker');
    expect(planned).toMatchObject({ kind: 'attack', targetUnitId: 'victim' });
    delete state.units.victim;
    owned(state.civilizations, HUMAN).units = [];
    const live = reconcilePlannedAction(context(state, plan), planned);
    expect(live.kind).not.toBe('attack');
    expect(live.unitId).toBe('attacker');
  });
});

describe('a city lost and out of sight (#2310)', () => {
  // lh-veteran-small, round 208: an expedition walked home to a city that had fallen the round before.
  it('is not a place to walk into, though the last look at it showed our own', () => {
    let state = makeState();
    const lost = addCity(state, 'lost-city', AI, { q: 3, r: 0 });
    const walker = addUnit(state, 'walker', 'expedition', AI, { q: 0, r: 0 });
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
    const plan = makePlan({ kind: 'region', id: 'home', anchor: lost.position }, [walker.id], { objective: 'defend' });
    const walksIn = () => rankUnitTacticalActions(context(state, plan), walker.id)
      .some(({ action }) => action.kind === 'move' && hexKey(action.destination) === hexKey(lost.position));
    expect(walksIn()).toBe(true);

    owned(state.civilizations[AI], 'visibility').tiles[hexKey(lost.position)] = 'fog';
    owned(state.cities, lost.id).owner = HUMAN;
    owned(state.civilizations, AI).cities = [];
    owned(state.civilizations, HUMAN).cities = [lost.id];
    ownedDiplomacy(owned(state.civilizations, AI)).atWarWith = [HUMAN];
    ownedDiplomacy(owned(state.civilizations, HUMAN)).atWarWith = [AI];

    expect(walksIn()).toBe(false);
  });
});

describe('tactical obstacle routing around peninsulas and water inlets (#2251)', () => {
  it('routes a reactive melee pursuer around an impassable water inlet instead of stalling in a greedy mapDistance local minimum', () => {
    const state = makeState('veteran');
    // U-shaped water inlet blocking every strictly closer neighbor from (2,2) toward target at (4,2):
    // Neighbors of (2,2) are (3,2), (3,1), (2,1), (1,2), (1,3), (2,3).
    // Block (3,2), (3,1), (2,3), (3,3) with ocean so the only open land route exits via (2,1) -> (3,0) -> (4,1) -> (4,2)!
    for (const blockedKey of ['3,2', '3,1', '2,3', '3,3']) {
      fixtureValue(owned(state, 'map').tiles[blockedKey]).terrain = 'ocean';
    }
    addUnit(state, 'pursuer', 'swordsman', AI, { q: 2, r: 2 }, { movementPointsLeft: 1 });
    addUnit(state, 'prey', 'archer', HUMAN, { q: 4, r: 2 });
    const plan = makePlan({ kind: 'region', id: 'front', anchor: { q: 2, r: 2 } }, ['pursuer'], {
      objective: 'defend',
    });

    const chosen = chooseUnitTacticalAction(context(state, plan), 'pursuer');

    expect(chosen.kind).toBe('move');
    if (chosen.kind === 'move') {
      // Must route out of the pocket via (2,1) even though mapDistance((2,1), (4,2)) >= mapDistance((2,2), (4,2))
      expect(chosen.destination).toEqual({ q: 2, r: 1 });
    }
  });

  it('routes a counter-pirate warship around a land peninsula toward a blockading pirate fleet instead of stalling', () => {
    const state = makeState('veteran');
    owned(state.civilizations, AI).gold = 0;
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'ocean';
    }
    // Land peninsula blocking every strictly closer neighbor from warship at (2,2) toward pirate at (5,2)
    for (const landKey of ['3,2', '3,1', '2,3', '3,3']) {
      fixtureValue(owned(state, 'map').tiles[landKey]).terrain = 'grassland';
    }
    const warship = addUnit(state, 'hunter', 'frigate', AI, { q: 2, r: 2 }, { movementPointsLeft: 2 });
    const pirate = addUnit(state, 'corsair-1', 'pirate_galley', 'pirate-1', { q: 5, r: 2 });
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1',
      name: 'Black Sails',
      spawnedRound: 1,
      behavior: 'blockading',
      maritimeStage: 2,
      notoriety: 10,
      shipIds: [pirate.id],
      headquarters: {
        kind: 'deep-sea-flotilla',
        flagshipUnitId: pirate.id,
        relocation: { planned: null, lastRelocatedRound: null },
      },
      tributeByCiv: {},
      demandByCiv: {},
      contract: null,
      intent: null,
      transitionGuards: { emittedEventKeys: [] },
      blockadeStreakByCity: {},
    };
    ownedPirates(state).intelByCiv[AI] = {
      'pirate-1': {
        factionId: 'pirate-1',
        level: 'tracked',
        discoveredRound: 1,
        lastUpdatedRound: state.turn,
        knownBehavior: 'blockading',
        knownMaritimeStage: 2,
        observedUnitIds: [pirate.id],
      },
    };

    const after = applyPirateAiResponse(state, AI, new EventBus());

    expect(fixtureValue(after.units[warship.id]).position).not.toEqual({ q: 2, r: 2 });
  });
});

describe('#2253 decoupled Major AI situation puzzles', () => {
  it('puzzle 1 (encirclement vs single-file queue): assigns distinct assault ring tiles around a besieged city instead of stacking collisions', () => {
    const state = makeState('veteran');
    const city = addCity(state, 'besieged', HUMAN, { q: 5, r: 5 });
    addUnit(state, 'garrison', 'warrior', HUMAN, city.position);
    const a1 = addUnit(state, 'assault-1', 'swordsman', AI, { q: 3, r: 5 });
    const a2 = addUnit(state, 'assault-2', 'swordsman', AI, { q: 3, r: 6 });
    const a3 = addUnit(state, 'assault-3', 'swordsman', AI, { q: 4, r: 7 });
    const plan = makePlan(
      { kind: 'city', id: city.id, lastKnownPosition: city.position },
      [a1.id, a2.id, a3.id],
    );

    const sequence = chooseTacticalSequence(context(state, plan));
    const moveDests = sequence
      .filter((act): act is Extract<typeof act, { kind: 'move' }> => act.kind === 'move')
      .map(act => hexKey(act.destination));

    expect(moveDests.length).toBeGreaterThanOrEqual(2);
    expect(new Set(moveDests).size).toBe(moveDests.length);
    for (const act of sequence) {
      if (act.kind === 'move') {
        expect(hexDistance(act.destination, city.position)).toBeLessThan(
          hexDistance(state.units[act.unitId]!.position, city.position),
        );
      }
    }
  });

  it('puzzle 2 (peninsula settler detour): routes a settler around an impassable mountain choke to a valid founding site', () => {
    const state = makeState('standard');
    addCity(state, 'capital', AI, { q: 1, r: 5 });
    // Choke wall blocking direct q=2..4, r=5 path; pass opens via r=3..4 northern corridor.
    for (const blocked of [{ q: 3, r: 5 }, { q: 3, r: 6 }, { q: 3, r: 7 }]) {
      owned(state, 'map').tiles[hexKey(blocked)]!.terrain = 'mountain';
    }
    const site = { q: 6, r: 5 };
    expect(canFoundCityAt(state, site)).toBe(true);
    const settler = addUnit(state, 'settler', 'settler', AI, { q: 2, r: 5 });
    const route = getOperationalRoute(state, settler, site, createOperationalRouting());

    expect(route).not.toBeNull();
    expect(route!.some(coord => coord.r < 5)).toBe(true);
    const plan = makePlan({ kind: 'region', id: 'settle-site', anchor: site }, [settler.id], { objective: 'expand' });
    const action = chooseUnitTacticalAction(context(state, plan), settler.id);
    expect(action.kind).toBe('move');
    if (action.kind === 'move') {
      expect(state.map.tiles[hexKey(action.destination)]?.terrain).not.toBe('mountain');
    }
  });

  it('puzzle 3 (overseas embarkation): flags an island-bound army for naval transport and embarks onto an adjacent transport', () => {
    const state = makeState('veteran');
    // Separate home island (q<=2) from target island (q>=5) with ocean strait (q=3..4).
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q === 3 || tile.coord.q === 4) {
        tile.terrain = tile.coord.q === 3 ? 'coast' : 'ocean';
      }
    }
    const targetCity = addCity(state, 'overseas-target', HUMAN, { q: 6, r: 4 });
    const striker = addUnit(state, 'striker', 'swordsman', AI, { q: 2, r: 4 });
    const transport = addUnit(state, 'fleet-transport', 'transport', AI, { q: 3, r: 4 }, { cargoUnitIds: [] });
    const plan = makePlan(
      { kind: 'city', id: targetCity.id, lastKnownPosition: targetCity.position },
      [striker.id, transport.id],
    );

    expect(unitNeedsShipping(state, AI, plan, striker)).toBe(true);
    const action = chooseUnitTacticalAction(context(state, plan), striker.id);
    expect(action).toMatchObject({ kind: 'load', unitId: striker.id, transportId: transport.id });
  });

  it('puzzle 4 (headland blockade relief): routes a relief frigate around a coastal headland to contest a port blockade', () => {
    const state = makeState('veteran');
    const ownPort = addCity(state, 'own-port', AI, { q: 4, r: 4 });
    // Sea lane wraps around a land headland at (6,3) and (6,4) via row r=2.
    for (const sea of [
      { q: 3, r: 4 }, { q: 4, r: 3 }, { q: 5, r: 3 }, { q: 5, r: 2 },
      { q: 6, r: 2 }, { q: 7, r: 2 }, { q: 7, r: 3 }, { q: 8, r: 3 },
    ]) {
      owned(state, 'map').tiles[hexKey(sea)]!.terrain = 'ocean';
    }
    addUnit(state, 'blockader-1', 'frigate', HUMAN, { q: 3, r: 4 }, { movementPointsLeft: 0 });
    addUnit(state, 'blockader-2', 'frigate', HUMAN, { q: 4, r: 3 }, { movementPointsLeft: 0 });
    const relief = addUnit(state, 'relief-frigate', 'frigate', AI, { q: 8, r: 3 }, { movementPointsLeft: 4 });
    const route = getOperationalRoute(state, relief, { q: 4, r: 3 }, createOperationalRouting());

    expect(route).not.toBeNull();
    expect(route!.some(step => step.r === 2)).toBe(true);
    const plan = makePlan({ kind: 'city', id: ownPort.id, lastKnownPosition: ownPort.position }, [relief.id], { objective: 'defend' });
    const action = chooseUnitTacticalAction(context(state, plan), relief.id);
    expect(action.kind).toBe('move');
    if (action.kind === 'move') {
      expect(['ocean', 'coast']).toContain(state.map.tiles[hexKey(action.destination)]?.terrain);
    }
  });
});

describe('#2303 — a fogged ranking reads the known blockers once per state', () => {
  it('does not rebuild the blocked-tile set for each candidate tile', () => {
    const state = createMicroBoard({
      civs: {
        [HUMAN]: { units: [['warrior', { q: 9, r: 5 }]], cities: [{ q: 11, r: 5 }], atWarWith: [AI] },
        [AI]: { units: [['warrior', { q: 4, r: 5 }]], cities: [{ q: 1, r: 5 }], atWarWith: [HUMAN] },
      },
      width: 14,
      height: 10,
    });
    const unit = Object.values(state.units).find(candidate => candidate.owner === AI)!;
    const city = Object.values(state.cities).find(candidate => candidate.owner === HUMAN)!;
    const plan = makePlan({ kind: 'city', id: city.id, lastKnownPosition: city.position }, [unit.id]);
    const builds = vi.spyOn(movementLegality, 'getBlockingMapEntitiesByHex');
    try {
      const ranked = rankUnitTacticalActions(
        { ...context(state, plan), routing: createOperationalRouting() }, unit.id,
      );
      expect(ranked.length).toBeGreaterThan(0);
      // Read before the query below, which builds its own set.
      const built = builds.mock.calls.length;
      // Several tiles are in reach. A set for the blockers and one for the route search, never one per tile.
      expect(getMovementRangeDetails(state, unit.id).reachable.length).toBeGreaterThan(3);
      expect(built).toBeLessThanOrEqual(2);
    } finally {
      builds.mockRestore();
    }
  });
});

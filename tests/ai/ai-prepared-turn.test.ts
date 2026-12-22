import { fixtureValue } from '../helpers/fixture-value';
import { draftOf } from '@/core/types/immutability';
import { describe, expect, it } from 'vitest';
import {
  getPreparedAssignmentProfile,
  incrementalDemandSeed,
  mergePreparedForceDemands,
  defenseOverflowDemandSeeds,
  prepareMajorCivStrategicPlan,
  dominationCounterplayDemandSeeds,
  countHomeGuardUnits,
  HOME_GUARD_PRIORITY,
  HOME_GUARD_SOFT_CAP,
  HOME_GUARD_SOURCE_ID,
  WORKER_SOFT_CAP,
  TRADE_ROUTES_PER_CITIES,
  buildKnownPathMap,
  sideSettlementSite,
  availableRoleCounts,
} from '@/ai/ai-prepared-turn';
import {
  CONCURRENT_EXPANSION_MAX_TRAVEL_TURNS,
  CONCURRENT_EXPANSION_SOURCE_ID,
  PLAN_AGNOSTIC_DEMAND_SOURCE_IDS,
  concurrentExpansionDemandSeeds,
  homeGuardDemandSeeds,
} from '@/ai/ai-demand-seeds';
import type { MajorCivPerception } from '@/ai/ai-perception';
import { EXPANSION_SEARCH_RADIUS } from '@/ai/ai-expansion-sites';
import { PERSONALITY_WAR_MAX_TRAVEL_TURNS } from '@/ai/ai-amphibious-routing';
import { acceptTributeDemand, demandTribute, getTributeDemandEligibility, refuseTributeDemand } from '@/systems/diplomacy-tribute';
import { createEmptyMajorCivPortfolio } from '@/ai/ai-plan-portfolio';
import { buildMajorCivPerception, refreshMajorCivIntel } from '@/ai/ai-perception';
import { processAITurn } from '@/ai/basic-ai';
import { chooseWarScoutTarget } from '@/ai/ai-tribute';
import { isOvermatchedWar, rememberOvermatchedWar } from '@/ai/ai-overmatched-war';
import { NATIONAL_INTENT_POSTURE } from '@/ai/ai-national-intent-posture';
import { getPersonalityWarTargets } from '@/ai/ai-diplomacy';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { getAvailableActions } from '@/systems/diplomacy-actions';
import { declareMajorWar, makeMajorPeace, recordMilitaryAttack } from '@/systems/diplomacy-war';
import { TECH_TREE, resolveCivilizationEra } from '@/systems/tech-definitions';
import { applyAIProduction, generateAIProductionCandidates } from '@/ai/ai-production';
import { processNonHumanMajorRound } from '@/ai/ai-round-scheduler';
import { processPreparedAITurn } from '@/ai/basic-ai';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';
import { hexKey, mapDistance, mapHexesInRange } from '@/systems/hex-utils';
import { getWrappedHexNeighbors, hexDistance } from '@/systems/deterministic-hex-plane';
import { foundCity } from '@/systems/city-system';
import { getTrainableUnitsForCity } from '@/systems/city-availability';
import {
  cityDistance,
  isCityCenterTerrain,
  MIN_CITY_CENTER_DISTANCE,
} from '@/systems/city-territory-system';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import { createUnit } from '@/systems/unit-lifecycle';
import { findPath } from '@/systems/unit-pathfinding';
import { getBlockingMapEntityKeys } from '@/systems/unit-movement-legality';
import { createLastSeenTilePresentation } from '@/systems/last-seen-presentation';
import type { GameState, HexCoord, TerrainType, UnitType } from '@/core/types';
import { refreshLastSeenPresentationsForCiv } from '@/systems/last-seen-presentation';
import { createEspionageCivState, createSpyFromUnit, isSpyUnitType } from '@/systems/espionage-system';
import { simTimeout } from '../helpers/sim-timeout';
import { enqueueCityProduction } from '@/systems/planning-system';
import { owned, ownedAll, ownedDiplomacy, ownedOpponentAI } from '../helpers/owned-state';

/** #1704 (B7): a civ answers a pirate fleet only when it owns a warship to send. */
function giveWarship(state: GameState, civId: string, position: HexCoord): string {
  const type = (Object.keys(UNIT_DEFINITIONS) as UnitType[])
    .filter(candidate => !candidate.startsWith('pirate') && getAIStrategicRoles(candidate).includes('naval-combat'))
    .sort()[0]!;
  const ship = createUnit(type, civId, position, state.idCounters);
  state.units[ship.id] = ship;
  owned(state.civilizations, civId).units.push(ship.id);
  return ship.id;
}

describe('remembered infrastructure in the AI path map', () => {
  it.each(['missing', 'legacy', 'unexplored'] as const)('does not route through %s observations', kind => {
    let state = createNewGame(undefined, 'untrusted-road-path-map', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const key = hexKey(state.units[civ.units[0]!]!.position);
    owned(state, 'map').tiles[key]!.hasRoad = true;
    state = refreshLastSeenPresentationsForCiv(state, civ.id);
    const visibility = owned(owned(state.civilizations, civ.id), 'visibility');
    visibility.tiles[key] = kind === 'unexplored' ? 'unexplored' : 'fog';
    if (kind === 'missing') delete visibility.lastSeen![key];
    if (kind === 'legacy') visibility.lastSeen![key] = { ...visibility.lastSeen![key]!, source: 'legacy-reconstructed' };
    expect(buildKnownPathMap(state, civ.id).tiles[key]).toBeUndefined();
  });

  it.each([true, false])('uses observed roads, not unseen live changes (observed road: %s)', observedRoad => {
    let state = createNewGame(undefined, 'remembered-road-path-map', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const tile = owned(state, 'map').tiles[hexKey(state.units[civ.units[0]!]!.position)]!;
    tile.hasRoad = observedRoad;
    tile.owner = civ.id;
    owned(civ, 'techState').completed = ['railway-expansion'];
    state = refreshLastSeenPresentationsForCiv(state, civ.id);
    owned(owned(state.civilizations, civ.id), 'visibility').tiles[hexKey(tile.coord)] = 'fog';
    owned(state, 'map').tiles[hexKey(tile.coord)]!.hasRoad = !observedRoad;
    const remembered = buildKnownPathMap(state, civ.id).tiles[hexKey(tile.coord)]!;
    expect(remembered.hasRoad).toBe(observedRoad);
    expect(state.civilizations[civ.id]!.visibility.lastSeen![hexKey(tile.coord)]!.hasRail).toBe(observedRoad);
    owned(owned(state.civilizations, civ.id), 'visibility').tiles[hexKey(tile.coord)] = 'visible';
    expect(buildKnownPathMap(state, civ.id).tiles[hexKey(tile.coord)]!.hasRoad).toBe(!observedRoad);
  });
});

/** Found `count` extra cities for `civId` on real, legally spaced land tiles. */
function addSpacedCities(state: GameState, civId: string, count: number): void {
  const civ = owned(state.civilizations, civId);
  const taken = Object.values(state.cities).map(city => city.position);
  for (const tile of Object.values(state.map.tiles)) {
    if (civ.cities.length >= count + 1) break;
    if (!isCityCenterTerrain(tile.terrain)) continue;
    if (taken.some(position => cityDistance(tile.coord, position, state.map) < MIN_CITY_CENTER_DISTANCE)) continue;
    const city = foundCity(civId, tile.coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    taken.push(tile.coord);
    // The real game founds cities through foundCityInState, which updates visibility
    // around the new city. This raw `foundCity` helper does not -- without revealing a
    // radius here, `buildKnownPathMap`'s fog-bounded map would have no known tiles
    // anywhere near a city founded far from the civ's original starting position, and
    // any expand-candidate site search anchored on it would legitimately find nothing.
    for (const coord of mapHexesInRange(state.map, city.position, EXPANSION_SEARCH_RADIUS)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
  }
}

function setupVisibleDefendedCapture(
  seed: string,
  options: { archery?: boolean; garrison?: boolean } = {},
) {
  const state = createNewGame(undefined, seed, 'small');
  const civ = owned(state.civilizations, 'ai-1');
  const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
  const targetTile = Object.values(state.map.tiles)
    .filter(tile =>
      hexDistance(anchor, tile.coord) === 1
      && findPath(anchor, tile.coord, state.map, 'land') !== null)
    .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
  const ownCity = foundCity(civ.id, anchor, state.map, state.idCounters);
  const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
  targetCity.buildings.push('walls');
  state.cities[ownCity.id] = ownCity;
  state.cities[targetCity.id] = targetCity;
  civ.cities = [ownCity.id];
  owned(state.civilizations, 'player').cities = [targetCity.id];
  for (const unitId of [...civ.units]) {
    if (UNIT_DEFINITIONS[state.units[unitId]!.type].strength > 0) {
      delete state.units[unitId];
      civ.units = civ.units.filter(id => id !== unitId);
    }
  }
  const attacker = createUnit('warrior', civ.id, anchor, state.idCounters);
  state.units[attacker.id] = attacker;
  civ.units.push(attacker.id);
  if (options.garrison !== false) {
    const garrison = createUnit('warrior', 'player', targetCity.position, state.idCounters);
    state.units[garrison.id] = garrison;
    owned(state.civilizations, 'player').units.push(garrison.id);
  }
  civ.knownCivilizations = ['player'];
  ownedDiplomacy(civ).atWarWith = ['player'];
  if (options.archery) owned(civ, 'techState').completed = ['archery'];
  owned(civ, 'visibility').tiles = {
    [hexKey(anchor)]: 'visible',
    [hexKey(targetCity.position)]: 'visible',
  };
  return { state, civ, ownCity, targetCity };
}

describe('prepared major-civilization planning', () => {
  describe('spy procurement', () => {
    function spyProcurementGame() {
      const state = createNewGame({
        civType: 'rome', mapSize: 'small', opponentCount: 1,
        gameTitle: 'Spy procurement', seed: 'prepared-spy-procurement',
      });
      const civ = owned(state.civilizations, 'ai-1');
      civ.civType = 'egypt';
      owned(civ, 'techState').completed = ['espionage-scouting', 'espionage-informants'];
      civ.gold = 0;
      addSpacedCities(state, civ.id, 2);
      // #1874: the home guard now reaches the scheduler. A garrison in every city (plus the starting
      // warrior roaming) meets it, so the cities stay free and the test is about spy farming alone.
      for (const cityId of civ.cities) {
        const guard = createUnit('warrior', civ.id, state.cities[cityId]!.position, state.idCounters);
        state.units[guard.id] = guard;
        civ.units.push(guard.id);
      }
      // #1866: a civ with unexplored land asks for a scout, which outranks a first spy; owning one keeps that out.
      const scout = createUnit('scout', civ.id, state.cities[civ.cities[0]!]!.position, state.idCounters);
      state.units[scout.id] = scout;
      civ.units.push(scout.id);
      state.espionage = { ...state.espionage, [civ.id]: { ...createEspionageCivState(), maxSpies: 2 } };
      return { state, civ };
    }

    it('queues one spy through the round scheduler even with several free cities', () => {
      const { state, civ } = spyProcurementGame();

      const result = processNonHumanMajorRound(state, new EventBus());

      expect(result.planningErrors).toEqual([]);
      expect(fixtureValue(civ).cities.flatMap(id => fixtureValue(result.state.cities[id]).productionQueue)
        .filter(itemId => isSpyUnitType(itemId as UnitType))).toEqual(['spy_informant']);
    });

    it('asks for a second operative so one can defend and one can operate (#1722)', () => {
      const { state, civ } = spyProcurementGame();
      const created = createSpyFromUnit(
        fixtureValue(state.espionage![fixtureValue(civ).id]), 'fielded-spy', fixtureValue(civ).id, 'spy_informant', 'fielded',
      );
      created.spy.status = 'stationed';
      state.espionage![fixtureValue(civ).id] = created.state;

      const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
        .find(entry => entry.role === 'espionage');

      expect(demand?.missing).toBe(1);
    });

    it('stops asking once the two-operative roster is full (#1722)', () => {
      const { state, civ } = spyProcurementGame();
      let aiEsp = state.espionage![fixtureValue(civ).id];
      ({ state: aiEsp } = createSpyFromUnit(fixtureValue(aiEsp), 'fielded-spy-1', fixtureValue(civ).id, 'spy_informant', 'one'));
      ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'fielded-spy-2', fixtureValue(civ).id, 'spy_informant', 'two'));
      state.espionage![fixtureValue(civ).id] = {
        ...aiEsp,
        spies: {
          ...aiEsp.spies,
          'fielded-spy-1': { ...fixtureValue(aiEsp.spies['fielded-spy-1']), status: 'stationed' },
          'fielded-spy-2': { ...fixtureValue(aiEsp.spies['fielded-spy-2']), status: 'stationed' },
        },
      };

      const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
        .find(entry => entry.role === 'espionage');

      expect(demand?.missing ?? 0).toBe(0);
    });

    it('never exceeds the tech-gated spy slot count', () => {
      const { state, civ } = spyProcurementGame();
      owned(state.espionage, fixtureValue(civ).id).maxSpies = 1;
      const created = createSpyFromUnit(
        fixtureValue(state.espionage![fixtureValue(civ).id]), 'only-slot-spy', fixtureValue(civ).id, 'spy_informant', 'only-slot',
      );
      created.spy.status = 'stationed';
      state.espionage![fixtureValue(civ).id] = created.state;

      const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
        .find(entry => entry.role === 'espionage');

      expect(demand?.missing ?? 0).toBe(0);
    });

    it('defers spy procurement during domination even before a capture plan exists', () => {
      const { state, civ } = spyProcurementGame();
      fixtureValue(civ).civType = 'rome';
      addSpacedCities(state, fixtureValue(civ).id, 5);

      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

      expect(fixtureValue(civ).diplomacy.atWarWith).toEqual([]);
      expect(prepared.nationalIntent.current).toBe('dominate');
      expect(prepared.portfolio.primaryPlan?.objective).not.toBe('capture');
      expect(prepared.forceDemands.some(demand => demand.role === 'espionage')).toBe(false);
    });

    it('releases a spy queue when war starts after peacetime planning', () => {
      const { state, civ } = spyProcurementGame();
      const cityId = fixtureValue(civ).cities[0];
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      expect(prepared.forceDemands.some(demand => demand.role === 'espionage' && demand.missing === 1)).toBe(true);
      const queued = enqueueCityProduction(state, fixtureValue(cityId), 'spy_informant');
      expect(queued.ok).toBe(true);
      ownedDiplomacy(owned(queued.state.civilizations, fixtureValue(civ).id)).atWarWith = ['player'];
      ownedDiplomacy(owned(queued.state.civilizations, 'player')).atWarWith = [fixtureValue(civ).id];

      const result = processPreparedAITurn(queued.state, prepared, new EventBus());

      expect(fixtureValue(result.state.cities[fixtureValue(cityId)]).productionQueue[0]).toBeDefined();
      expect(fixtureValue(civ).cities.flatMap(id => fixtureValue(result.state.cities[id]).productionQueue)
        .some(itemId => isSpyUnitType(itemId as UnitType))).toBe(false);
    });
  });

  it.each([
    ['explorer', 4],
    ['standard', 6],
    ['veteran', 8],
  ] as const)('uses the %s challenge profile force cap', (challenge, expectedCap) => {
    const state = createNewGame(undefined, `prepared-${challenge}-cap`, 'small');
    state.opponentChallenge = challenge;
    expect(getPreparedAssignmentProfile(state).maxPrimaryForce).toBe(expectedCap);
  });


  it.each([
    ['explorer', 1],
    ['standard', 2],
    ['veteran', 2],
  ] as const)('caps visible armor response at %s profile capacity', (challenge, expected) => {
    const state = createNewGame(undefined, `prepared-anti-armor-${challenge}`, 'small');
    const civ = owned(state.civilizations, 'ai-1');
    state.opponentChallenge = challenge;
    fixtureValue(civ).knownCivilizations = ['player'];
    ownedDiplomacy(fixtureValue(civ)).atWarWith = ['player'];
    const tiles = Object.values(state.map.tiles)
      .filter(tile => tile.terrain !== 'mountain')
      .slice(0, 3);
    for (const [index, tile] of tiles.entries()) {
      const tank = createUnit('tank', 'player', tile.coord, state.idCounters);
      tank.id = `observed-tank-${index}`;
      state.units[tank.id] = tank;
      owned(state.civilizations, 'player').units.push(tank.id);
      owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';
    }

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'anti-armor');

    expect(demand).toMatchObject({
      desired: expected,
      assigned: 0,
      missing: expected,
      priority: 180,
      sourcePlanIds: ['observed-armor'],
    });
  });

  it('asks for a home guard at peace, one unit at a time, up to one per city plus a roamer (#1704)', () => {
    const state = createNewGame(undefined, 'prepared-home-guard', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    // No soldier at all: the civ still asks for its first, with nothing hostile in sight.
    for (const unitId of [...civ.units]) {
      if ((UNIT_DEFINITIONS[state.units[unitId]!.type].strength ?? 0) > 0) {
        delete state.units[unitId];
        civ.units = civ.units.filter(id => id !== unitId);
      }
    }
    const guard = () => prepareMajorCivStrategicPlan(state, civ.id).forceDemands
      .find(entry => entry.sourcePlanIds.includes(HOME_GUARD_SOURCE_ID));
    expect(guard()).toMatchObject({ role: 'frontline', missing: 1, priority: HOME_GUARD_PRIORITY });

    // One guard for the city plus one roamer that keeps exploring, then it stops asking.
    for (const id of ['guard-a', 'guard-b']) {
      expect(guard()?.missing).toBe(1);
      const warrior = createUnit('warrior', civ.id, city.position, state.idCounters);
      warrior.id = id;
      state.units[id] = warrior;
      civ.units.push(id);
    }
    expect(guard()?.missing ?? 0).toBe(0);
  });

  it('counts only land units that can hold ground toward the home guard (#1704)', () => {
    expect(countHomeGuardUnits([{ type: 'warrior' }, { type: 'worker' }, { type: 'settler' }, { type: 'galley' }])).toBe(1);
    expect(HOME_GUARD_SOFT_CAP).toBeGreaterThan(0);
  });

  it('does not create anti-armor demand from a peaceful civilization\'s visible Tank', () => {
    const state = createNewGame(undefined, 'prepared-peaceful-armor', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const tile = Object.values(state.map.tiles).find(tile => tile.terrain !== 'mountain')!;
    const tank = createUnit('tank', 'player', tile.coord, state.idCounters);
    tank.id = 'peaceful-observed-tank';
    state.units[tank.id] = tank;
    owned(state.civilizations, 'player').units.push(tank.id);
    fixtureValue(civ).knownCivilizations = ['player'];
    ownedDiplomacy(fixtureValue(civ)).atWarWith = [];
    owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'anti-armor');

    expect(demand).toBeUndefined();
  });

  it('creates Mobile AA demand only for observed hostile strike aircraft, not reconnaissance', () => {
    const state = createNewGame(undefined, 'prepared-air-defense', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    civ.knownCivilizations = ['player'];
    ownedDiplomacy(civ).atWarWith = ['player'];
    const [strikeTile, reconTile] = Object.values(state.map.tiles).filter(tile => tile.terrain !== 'mountain').slice(0, 2);
    const fighter = createUnit('biplane', 'player', strikeTile!.coord, state.idCounters);
    const balloon = createUnit('observation_balloon', 'player', reconTile!.coord, state.idCounters);
    state.units[fighter.id] = fighter; state.units[balloon.id] = balloon;
    owned(state.civilizations, 'player').units.push(fighter.id, balloon.id);
    owned(civ, 'visibility').tiles[hexKey(strikeTile!.coord)] = 'visible';
    owned(civ, 'visibility').tiles[hexKey(reconTile!.coord)] = 'visible';

    expect(prepareMajorCivStrategicPlan(state, civ.id).forceDemands).toContainEqual(expect.objectContaining({
      role: 'air-defense', desired: 1, missing: 1, sourcePlanIds: ['observed-air'],
    }));

    delete state.units[fighter.id];
    owned(state.civilizations, 'player').units = fixtureValue(state.civilizations.player).units.filter(id => id !== fighter.id);
    expect(prepareMajorCivStrategicPlan(state, civ.id).forceDemands.some(entry => entry.role === 'air-defense')).toBe(false);
  });

  // #1866: an expedition stood on unresearched Battery Minerals for 60+ rounds of a late-era campaign, holding the
  // primary plan, because the AI chose the resource without the outpost rule's tech check.
  it('pursues a resource only once it could claim it', () => {
    const state = createNewGame(undefined, 'prepared-outpost-tech', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const resourceTile = Object.values(owned(state, 'map').tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 1)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    resourceTile.resource = 'iron';
    resourceTile.owner = null;
    resourceTile.improvement = 'none';
    owned(civ, 'visibility').tiles[hexKey(resourceTile.coord)] = 'visible';
    const wantsExpedition = () => prepareMajorCivStrategicPlan(state, 'ai-1').forceDemands
      .some(demand => demand.role === 'resource-expedition' && demand.missing > 0);

    owned(civ, 'techState').completed = civ.techState.completed.filter(tech => tech !== 'bronze-working');
    expect(wantsExpedition()).toBe(false);

    owned(civ, 'techState').completed.push('bronze-working');
    expect(wantsExpedition()).toBe(true);
  });

  it('preserves objective-readiness demand when no current unit can fill the role', () => {
    const state = createNewGame(undefined, 'prepared-objective-demand', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const resourceTile = fixtureValue(Object.values(owned(state, 'map').tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 1)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]);
    resourceTile.resource = 'iron';
    resourceTile.owner = null;
    owned(civ, 'visibility').tiles[hexKey(resourceTile.coord)] = 'visible';
    // #1866: an expedition is sent only to a resource it could claim, which takes the resource's tech.
    owned(civ, 'techState').completed.push('bronze-working');

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    // #1064: primaryPlan is no longer guaranteed null here -- an eligible `expand`
    // candidate can now legitimately win by default when nothing else competes (that
    // IS the fix). The actual claim this test makes is narrower: no resource-expedition
    // (secure-resource) plan was drafted, while the readiness demand is still preserved.
    expect(prepared.portfolio.primaryPlan?.objective).not.toBe('secure-resource');
    expect(prepared.forceDemands).toContainEqual(expect.objectContaining({
      role: 'resource-expedition',
      desired: 1,
      assigned: 0,
      missing: 1,
      sourcePlanIds: ['objective-readiness'],
    }));
  });

  it('does not draft conquest against a peaceful neighbor', () => {
    const state = createNewGame(undefined, 'prepared-peaceful-neighbor', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const cityTile = Object.values(state.map.tiles)
      .filter(tile =>
        hexDistance(anchor, tile.coord) === 1
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
    const city = foundCity('player', fixtureValue(cityTile).coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    civ.knownCivilizations = ['player'];
    owned(civ, 'visibility').tiles[hexKey(city.position)] = 'visible';

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).not.toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: city.id },
    });
  });

  describe('personality war intent drafts a capture plan (#1693)', () => {
    // Before #1693 the planner admitted a peaceful major only through the Domination doctrine's freshly-observed
    // report, and diplomacy discarded `shouldDeclareWar`'s verdict for want of a plan, so no AI ever went to war.
    function warIntentState(seed: string, options: {
      civType: string; relationship: number; minDistance?: number; nearest?: boolean;
      mapSize?: 'small' | 'large'; minPathSteps?: number; opponentCount?: number; maxTechEra?: number;
    }) {
      const state = options.opponentCount
        ? createNewGame({
          civType: 'egypt', seed, mapSize: options.mapSize ?? 'small', opponentCount: options.opponentCount, gameTitle: seed,
        })
        : createNewGame(undefined, seed, options.mapSize ?? 'small');
      state.turn = 20;
      const civ = owned(state.civilizations, 'ai-1');
      civ.civType = options.civType;
      const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
      const targetTile = Object.values(state.map.tiles)
        .filter(tile =>
          options.minDistance ? hexDistance(anchor, tile.coord) >= options.minDistance : hexDistance(anchor, tile.coord) === 1)
        .sort((left, right) => (options.nearest ? hexDistance(anchor, left.coord) - hexDistance(anchor, right.coord) : 0)
          || hexKey(left.coord).localeCompare(hexKey(right.coord)))
        .find(tile => {
          const path = findPath(anchor, tile.coord, state.map, 'land');
          return path !== null && path.length - 1 >= (options.minPathSteps ?? 0);
        })!;
      const ownCity = foundCity(civ.id, anchor, state.map, state.idCounters);
      const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
      state.cities[ownCity.id] = ownCity;
      state.cities[targetCity.id] = targetCity;
      civ.cities = [ownCity.id];
      owned(state.civilizations, 'player').cities = [targetCity.id];
      for (const index of [0, 1]) {
        const tank = createUnit('tank', civ.id, anchor, state.idCounters);
        tank.id = `war-intent-tank-${index}`;
        state.units[tank.id] = tank;
        civ.units.push(tank.id);
      }
      owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= (options.maxTechEra ?? 7)).map(tech => tech.id);
      civ.knownCivilizations = ['player'];
      ownedDiplomacy(civ).relationships.player = options.relationship;
      owned(civ, 'visibility').tiles = options.minDistance
        ? Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]))
        : { [hexKey(anchor)]: 'visible', [hexKey(targetCity.position)]: 'visible' };
      return { state, civ, targetCity };
    }

    it('a warlike civilization that dislikes a weak known neighbour plans to capture its city', () => {
      const { state, civ, targetCity } = warIntentState('war-intent-aggressive', { civType: 'mongolia', relationship: -50 });
      expect(getPersonalityWarTargets(state, fixtureValue(civ).id, buildMajorCivPerception(state, fixtureValue(civ).id),
        resolveCivDefinition(state, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop).has('player')).toBe(true);

      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

      expect(prepared.portfolio.primaryPlan).toMatchObject({
        objective: 'capture',
        target: { kind: 'city', id: targetCity.id },
      });
      expect(prepared.portfolio.primaryPlan?.reasonCodes ?? []).not.toContain('domination-pursuit');
    });

    it('does not start a war over a city beyond the personality-war reach', () => {
      // #1866 lets a personality war travel up to PERSONALITY_WAR_MAX_TRAVEL_TURNS (24); a land target more than
      // 25 turns away (50+ path steps at the planner's 2 movement) is still not worth starting a war over.
      const { state, civ, targetCity } = warIntentState('war-intent-distant', {
        civType: 'mongolia', relationship: -50, mapSize: 'large',
        minDistance: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1), minPathSteps: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1),
      });
      expect(getPersonalityWarTargets(state, fixtureValue(civ).id, buildMajorCivPerception(state, fixtureValue(civ).id),
        resolveCivDefinition(state, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop).has('player')).toBe(true);
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      expect(prepared.portfolio.primaryPlan).not.toMatchObject({ objective: 'capture', target: { id: targetCity.id } });
      expect(prepared.traces[0]!.candidates.some(candidate => candidate.id === `capture:city:${targetCity.id}`)).toBe(false);
    });

    function demandOfPlayer(state: GameState, civId: string) {
      const demand = demandTribute(state, civId, 'player');
      if (!demand.ok) throw new Error(`demand denied: ${demand.reason}`);
      return demand;
    }
    function spurned(state: GameState, civId: string): GameState {
      const demand = demandOfPlayer(state, civId);
      const refused = refuseTributeDemand(demand.state, 'player', demand.request.id);
      if (!refused.ok) throw new Error(`refusal failed: ${refused.reason}`);
      return refused.state;
    }

    it('starts a war beyond the ordinary reach only once the rival spurned a tribute demand (#1934)', () => {
      // The ladder: a distant rival is asked for tribute first. Refusing or ignoring it is the warning; until then a
      // city more than PERSONALITY_WAR_MAX_TRAVEL_TURNS away is not worth starting a war over.
      const { state, civ, targetCity } = warIntentState('war-intent-distant', {
        civType: 'mongolia', relationship: -50, mapSize: 'large', nearest: true,
        minDistance: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1), minPathSteps: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1),
      });
      const captureId = `capture:city:${targetCity.id}`;
      const unwarned = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      expect(unwarned.traces[0]!.candidates.some(candidate => candidate.id === captureId)).toBe(false);

      const warned = spurned(state, fixtureValue(civ).id);
      const prepared = prepareMajorCivStrategicPlan(warned, fixtureValue(civ).id);
      const candidate = prepared.traces[0]!.candidates.find(entry => entry.id === captureId);
      expect(candidate).toMatchObject({ eligible: true, reasonCodes: ['refused-tribute'] });
      expect(candidate!.score).toBeGreaterThan(0);
    });

    it('keeps the long reach in the war a spurned demand led to (#1934)', () => {
      // lh-standard-large: ai-4 demanded, was ignored and declared war, and then scored the 26-turn capture as an
      // ordinary active war (-552), so the war it had declared was never fought.
      const { state, civ, targetCity } = warIntentState('war-intent-distant', {
        civType: 'mongolia', relationship: -50, mapSize: 'large', nearest: true,
        minDistance: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1), minPathSteps: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1),
      });
      const atWar = declareMajorWar(spurned(state, fixtureValue(civ).id), fixtureValue(civ).id, 'player');
      const prepared = prepareMajorCivStrategicPlan(atWar, fixtureValue(civ).id);
      const candidate = prepared.traces[0]!.candidates.find(entry => entry.id === `capture:city:${targetCity.id}`);
      expect(candidate).toMatchObject({ eligible: true, reasonCodes: ['refused-tribute'] });
      expect(candidate!.score).toBeGreaterThan(0);
    });

    // #1934: before the Iron Age no tribute demand is legal, so there is no warning to give. lh-standard-large's idle
    // one-city human sat 23-26 turns from the AIs that wanted war on it and went unpressed for 170 rounds, until they
    // reached the era a demand needs. A rival overmatched by the margin a demand would need gets the warned reach.
    function distantEarlyRival(seed: string) {
      const fixture = warIntentState(seed, {
        civType: 'mongolia', relationship: -50, mapSize: 'large', nearest: true, maxTechEra: 2,
        minDistance: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1), minPathSteps: 2 * (PERSONALITY_WAR_MAX_TRAVEL_TURNS + 1),
      });
      expect(getTributeDemandEligibility(fixture.state, fixture.civ.id, 'player')).toMatchObject({ ok: false, reason: 'too-early' });
      return fixture;
    }

    it('reaches a distant rival it overmatches before a tribute demand could warn it (#1934)', () => {
      const { state, civ, targetCity } = distantEarlyRival('war-intent-early-overmatch');
      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      const candidate = prepared.traces[0]?.candidates.find(entry => entry.id === `capture:city:${targetCity.id}`);
      expect(candidate).toMatchObject({ eligible: true, reasonCodes: ['overmatched-rival'] });
      expect(candidate?.score ?? 0).toBeGreaterThan(0);
    });

    it('keeps the ordinary reach against an early rival it does not overmatch (#1934)', () => {
      const { state, civ, targetCity } = distantEarlyRival('war-intent-early-even');
      const player = owned(state.civilizations, 'player');
      for (let index = 0; index < 6; index += 1) {
        const tank = createUnit('tank', 'player', targetCity.position, state.idCounters);
        tank.id = `war-intent-player-tank-${index}`;
        state.units[tank.id] = tank;
        player.units.push(tank.id);
      }
      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      expect(prepared.traces[0]?.candidates.some(entry => entry.id === `capture:city:${targetCity.id}`)).toBe(false);
    });

    describe('a war begun on an overmatched rival keeps its reach until peace (#2210)', () => {
      // lh-standard-large: ai-2 went to war on the idle human, then a nearer war took its plan over. Its attack on the
      // human fell from 52 to -501 and was never chosen again: a war declared and not fought.
      function begunWar() {
        const { state, civ, targetCity } = distantEarlyRival('war-intent-early-overmatch');
        const plan = prepareMajorCivStrategicPlan(state, civ.id).portfolio.primaryPlan;
        expect(plan?.reasonCodes).toContain('overmatched-rival');
        const atWar = declareMajorWar(state, civ.id, 'player');
        const captureOf = (from: GameState) => prepareMajorCivStrategicPlan(from, civ.id).traces[0]?.candidates
          .find(entry => entry.id === `capture:city:${targetCity.id}`);
        return { atWar, war: rememberOvermatchedWar(atWar, civ.id, 'player', plan), civ, targetCity, captureOf };
      }
      const outOfSight = (state: GameState): GameState => ({
        ...state,
        units: Object.fromEntries(Object.entries(state.units).filter(([, unit]) => unit.owner !== 'player')),
        civilizations: { ...state.civilizations, player: { ...fixtureValue(state.civilizations.player), units: [] } },
      });

      it('with no plan left behind it and the rival\'s army out of sight', () => {
        const { atWar, war, captureOf } = begunWar();
        expect(captureOf(outOfSight(war))).toMatchObject({ eligible: true, reasonCodes: ['overmatched-rival'] });
        expect(captureOf(outOfSight(war))?.score ?? 0).toBeGreaterThan(0);
        // The same war, begun for some other reason, is too far to be worth the march.
        expect(captureOf(outOfSight(atWar))?.reasonCodes ?? []).not.toContain('overmatched-rival');
        expect(captureOf(outOfSight(atWar))?.score ?? -1).toBeLessThan(0);
      });

      it('after the civ reaches the era a tribute demand needs', () => {
        const { war, civ, captureOf } = begunWar();
        const grown = fixtureValue(war.civilizations[civ.id]);
        const later: GameState = { ...war, civilizations: { ...war.civilizations, [civ.id]: { ...grown,
          techState: { ...grown.techState, completed: TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id) } } } };
        expect(captureOf(later)).toMatchObject({ eligible: true, reasonCodes: ['overmatched-rival'] });
      });

      it('but not once it sees that the rival is no longer weak', () => {
        const { war, targetCity, captureOf } = begunWar();
        const armed = structuredClone(war);
        for (let index = 0; index < 6; index += 1) {
          const tank = { ...createUnit('tank', 'player', targetCity.position, armed.idCounters), id: `war-intent-player-tank-${index}` };
          armed.units[tank.id] = tank;
          owned(armed.civilizations, 'player').units.push(tank.id);
        }
        expect(captureOf(armed)?.reasonCodes ?? []).not.toContain('overmatched-rival');
      });

      it('is remembered by the turn that declares it', () => {
        const { state, civ } = distantEarlyRival('war-intent-early-overmatch');
        const portfolio = prepareMajorCivStrategicPlan(state, civ.id).portfolio;
        const ready: GameState = { ...state, opponentAI: { ...fixtureValue(state.opponentAI), majorCivs: {
          ...fixtureValue(state.opponentAI).majorCivs, [civ.id]: { ...portfolio, primaryPlan: { ...portfolio.primaryPlan!, phase: 'advancing' } } } } };
        const after = processAITurn(ready, civ.id, new EventBus());
        expect(fixtureValue(after.civilizations[civ.id]).diplomacy.atWarWith).toContain('player');
        expect(isOvermatchedWar(after, civ.id, 'player')).toBe(true);
      });
    });

    it('does not plan war on a rival that pays its tribute, or is still deciding whether to (#1934)', () => {
      const { state, civ } = warIntentState('war-intent-tribute', { civType: 'mongolia', relationship: -50, minDistance: 4, nearest: true });
      const targets = (next: GameState) => getPersonalityWarTargets(next, fixtureValue(civ).id, buildMajorCivPerception(next, fixtureValue(civ).id),
        resolveCivDefinition(next, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop);
      expect(targets(state).has('player')).toBe(true);
      const demand = demandOfPlayer(state, fixtureValue(civ).id);
      expect(targets(demand.state).has('player')).toBe(false);
      const accepted = acceptTributeDemand(demand.state, 'player', demand.request.id);
      if (!accepted.ok) throw new Error(`accept failed: ${accepted.reason}`);
      expect(targets(accepted.state).has('player')).toBe(false);
      expect(targets(spurned(state, fixtureValue(civ).id)).has('player')).toBe(true);
    });

    describe('scouting a war target whose army it has never seen (#1934)', () => {
      // The ladder's first rung is a tribute demand, and a demand needs an observed army: in lh-standard-large the
      // AIs that wanted war on the player had seen its city but never a unit of it, so they could never ask.
      function unseenArmyState(seed: string, relationship = -50, civType = 'mongolia', maxTechEra?: number) {
        const setup = warIntentState(seed, { civType, relationship, minDistance: 10, nearest: true, ...(maxTechEra ? { maxTechEra } : {}) });
        const { state, civ } = setup;
        for (const unitId of fixtureValue(state.civilizations.player).units) delete state.units[unitId];
        owned(state.civilizations, 'player').units = [];
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        const scout = { ...createUnit('scout', fixtureValue(civ).id, anchor, state.idCounters), id: 'war-scout' };
        state.units[scout.id] = scout;
        fixtureValue(civ).units.push(scout.id);
        return { ...setup, scout };
      }
      const journeyTo = (prepared: ReturnType<typeof prepareMajorCivStrategicPlan>, unitId: string) =>
        prepared.pathfinderJourneys?.find(journey => journey.unitId === unitId)?.destination;

      it('sends its scout to look at the city of a rival it wants to fight', () => {
        const { state, civ, targetCity } = unseenArmyState('war-scout-sent');
        expect(getTributeDemandEligibility(state, fixtureValue(civ).id, 'player')).toMatchObject({ ok: false, reason: 'unknown-military' });
        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');
        expect(destination).toBeDefined();
        expect(hexDistance(destination!, targetCity.position)).toBeLessThanOrEqual(2);
        expect(hexKey(destination!)).not.toBe(hexKey(targetCity.position));
      });

      it('sends it before the era a demand needs, when an early war hangs on seeing that army (#2210)', () => {
        // lh-standard-large: `too-early` hid that the army was unknown, so no scout went for 170 rounds, and the early
        // war on an overmatched rival needs that army seen as much as a demand does.
        const { state, civ, targetCity } = unseenArmyState('war-scout-sent', -50, 'mongolia', 2);
        expect(getTributeDemandEligibility(state, fixtureValue(civ).id, 'player')).toMatchObject({ ok: false, reason: 'too-early' });
        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');
        expect(destination).toBeDefined();
        expect(hexDistance(destination!, targetCity.position)).toBeLessThanOrEqual(2);

        const guard = { ...createUnit('warrior', 'player', targetCity.position, state.idCounters), id: 'seen-guard' };
        state.units[guard.id] = guard;
        owned(state.civilizations, 'player').units.push(guard.id);
        expect(journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout')).toBeUndefined();
      });

      it('sends the scout with the shorter walk, not the one that stands nearer across water (#2210)', () => {
        // lh-hotseat-medium: ai-2's three scouts traded the errand for 60 rounds. Each step along the way round took the
        // walker further off as the crow flies, so another was "nearest", and the walker turned back.
        const { state, civ, targetCity, scout } = unseenArmyState('war-scout-sent');
        const cityKey = hexKey(targetCity.position);
        const at = (distance: number) => Object.values(state.map.tiles).map(tile => tile.coord)
          .filter(coord => mapDistance(state.map, coord, targetCity.position) === distance)
          .sort((left, right) => mapDistance(state.map, left, scout.position) - mapDistance(state.map, right, scout.position)
            || hexKey(left).localeCompare(hexKey(right)));
        // An islet of three tiles near the city, cut off by sea, holds the nearer scout.
        const islet = at(4).at(-1)!;
        for (const coord of mapHexesInRange(state.map, islet, 1)) {
          if (hexKey(coord) !== cityKey) owned(state, 'map').tiles[hexKey(coord)]!.terrain = hexKey(coord) === hexKey(islet) ? 'grassland' : 'ocean';
        }
        const near = { ...createUnit('scout', fixtureValue(civ).id, islet, state.idCounters), id: 'a-near-scout' };
        state.units[near.id] = near;
        fixtureValue(civ).units.push(near.id);
        expect(mapDistance(state.map, near.position, targetCity.position)).toBeLessThan(mapDistance(state.map, scout.position, targetCity.position));

        const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
        expect(journeyTo(prepared, 'a-near-scout')).toBeUndefined();
        expect(hexDistance(journeyTo(prepared, 'war-scout')!, targetCity.position)).toBeLessThanOrEqual(2);
      });

      it('heads for the nearest land it knows when it knows none beside the city', () => {
        // lh-standard-large ai-2 had located the player's city without ever exploring the land around it.
        const { state, civ, targetCity } = unseenArmyState('war-scout-unexplored');
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        owned(civ, 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles)
          .filter(key => {
            const [q, r] = key.split(',').map(Number);
            return hexDistance(anchor, { q: q!, r: r! }) <= 3;
          })
          .map(key => [key, 'visible' as const]));
        owned(civ, 'visibility').tiles[hexKey(targetCity.position)] = 'visible';
        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');
        expect(destination).toBeDefined();
        expect(hexDistance(destination!, anchor)).toBeLessThanOrEqual(3);
        expect(hexDistance(destination!, targetCity.position)).toBeLessThan(hexDistance(anchor, targetCity.position));
      });

      it('picks a spot its scout can walk to, not one reached only through the city', () => {
        // lh-standard-large: the spot chosen beside the player's city lay on its far side, reachable only through the
        // city a scout may not enter, so the scout stood next to it for 100 rounds.
        const { state, civ, targetCity } = unseenArmyState('war-scout-cut-off');
        const behind = Object.values(state.map.tiles)
          .filter(tile => mapDistance(state.map, tile.coord, targetCity.position) === 1)
          .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!.coord;
        for (const tile of Object.values(owned(state, 'map').tiles)) {
          const distance = mapDistance(state.map, tile.coord, targetCity.position);
          if (distance >= 1 && distance <= 2 && hexKey(tile.coord) !== hexKey(behind)) tile.terrain = 'ocean';
        }
        owned(state, 'map').tiles[hexKey(behind)]!.terrain = 'grassland';
        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');
        expect(destination).toBeDefined();
        expect(hexKey(destination!)).not.toBe(hexKey(behind));
        expect(findPath(state.units['war-scout']!.position, destination!, state.map, 'land',
          { blockedHexKeys: new Set([hexKey(targetCity.position)]) })).not.toBeNull();
      });

      it('walks only the part of the way to the city its civ can see (#1934)', () => {
        // lh-standard-small: ai-1's hound was sent across remembered land to ai-2's far city. The way had closed since
        // ai-1 last looked, so the journey was refused before the hound moved, it never saw why, and it was sent again
        // every round.
        const { state, civ, targetCity } = unseenArmyState('war-scout-in-sight');
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        owned(civ, 'visibility').lastSeen = {};
        for (const tile of Object.values(state.map.tiles)) {
          const key = hexKey(tile.coord);
          if (mapDistance(state.map, tile.coord, anchor) <= 3) {
            owned(civ, 'visibility').tiles[key] = 'visible';
          } else {
            owned(civ, 'visibility').tiles[key] = 'fog';
            fixtureValue(owned(civ, 'visibility').lastSeen)[key] = draftOf(createLastSeenTilePresentation(state, fixtureValue(civ).id, tile));
          }
        }
        owned(civ, 'visibility').tiles[hexKey(targetCity.position)] = 'visible';

        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');

        expect(destination).toBeDefined();
        expect(fixtureValue(civ).visibility.tiles[hexKey(destination!)]).toBe('visible');
        expect(hexKey(destination!)).not.toBe(hexKey(targetCity.position));
        expect(mapDistance(state.map, destination!, targetCity.position))
          .toBeLessThan(mapDistance(state.map, anchor, targetCity.position));
      });

      // #1922: the six known tiles nearest the city were tested for a route only after the cut, so a patch of land the
      // civ had glimpsed near the city, cut off from its own by fog, filled the cut and hid the land it could walk to.
      it('heads for land it can walk to when the land it knows nearer the city is cut off by fog', () => {
        const { state, civ, targetCity } = unseenArmyState('war-scout-patch');
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        const landmass = state.map.tiles[hexKey(targetCity.position)]!.regionKey;
        expect(state.map.tiles[hexKey(anchor)]!.regionKey).toBe(landmass);
        owned(civ, 'visibility').tiles = Object.fromEntries(Object.values(state.map.tiles)
          .filter(tile => mapDistance(state.map, tile.coord, anchor) <= 3
            || (tile.regionKey === landmass && [3, 4].includes(mapDistance(state.map, tile.coord, targetCity.position))))
          .map(tile => [hexKey(tile.coord), 'visible' as const]));
        owned(civ, 'visibility').tiles[hexKey(targetCity.position)] = 'visible';
        owned(civ, 'visibility').lastSeen = {};

        const destination = journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout');

        expect(destination).toBeDefined();
        expect(mapDistance(state.map, destination!, anchor)).toBeLessThanOrEqual(3);
      });

      // #1922: only the nearest known city of the rival was tried; when the civ knew no land a scout could reach near
      // it, the rival was passed over though another of its cities stood on land the scout could walk to.
      it('looks at the rival\'s next city when it knows no reachable land near the nearest', () => {
        const { state, civ, targetCity } = unseenArmyState('war-scout-next-city');
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        const phantom = Object.values(state.map.tiles).map(tile => tile.coord)
          .filter(coord => mapDistance(state.map, coord, anchor) === 6
            && mapDistance(state.map, coord, targetCity.position) > 6)
          .sort((left, right) => hexKey(left).localeCompare(hexKey(right)))[0]!;
        for (const coord of mapHexesInRange(state.map, phantom, 3)) {
          delete owned(civ, 'visibility').tiles[hexKey(coord)];
          delete owned(civ, 'visibility').lastSeen?.[hexKey(coord)];
        }
        const perception = buildMajorCivPerception(state, fixtureValue(civ).id);
        const known = perception.knownCities.find(city => city.id === targetCity.id)!;
        const withNearerCity = { ...perception, knownCities: [...perception.knownCities, { ...known, id: 'nearer', position: phantom }] };

        expect(chooseWarScoutTarget(state, fixtureValue(civ).id, withNearerCity, buildKnownPathMap(state, fixtureValue(civ).id), new Set(['player']),
          [state.units['war-scout']!.position])).toMatchObject({ targetCivId: 'player', cityPosition: targetCity.position });
      });

      it('passes over a rival it knows only by rumour, with no city it can place', () => {
        // lh-veteran-medium round 232: a war target whose only known city was its rumoured seat (no position) crashed
        // the planner.
        const { state, civ } = unseenArmyState('war-scout-rumour');
        const perception = buildMajorCivPerception(state, fixtureValue(civ).id);
        const rumoured = {
          ...perception,
          knownCities: [
            ...perception.knownCities.filter(city => city.owner !== 'player'),
            { id: 'rumor:player:seat', owner: 'player', position: null, confidence: 'rumored' as const, observedTurn: null },
          ],
        };
        expect(chooseWarScoutTarget(state, fixtureValue(civ).id, rumoured, buildKnownPathMap(state, fixtureValue(civ).id), new Set(['player']),
          [state.units['war-scout']!.position])).toBeNull();
      });

      it('does not once it has seen the rival\'s army', () => {
        const { state, civ, targetCity } = unseenArmyState('war-scout-seen');
        const guard = { ...createUnit('warrior', 'player', targetCity.position, state.idCounters), id: 'seen-guard' };
        state.units[guard.id] = guard;
        owned(state.civilizations, 'player').units.push(guard.id);
        expect(getTributeDemandEligibility(state, fixtureValue(civ).id, 'player').ok).toBe(true);
        expect(journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout')).toBeUndefined();
      });

      it('does not scout a rival it has no wish to fight', () => {
        const { state, civ } = unseenArmyState('war-scout-friend', 60);
        expect(getPersonalityWarTargets(state, fixtureValue(civ).id, buildMajorCivPerception(state, fixtureValue(civ).id),
          resolveCivDefinition(state, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop).has('player')).toBe(false);
        expect(journeyTo(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id), 'war-scout')).toBeUndefined();
      });

      it('asks for a scout when it has none, though no unexplored land is left', () => {
        const { state, civ } = unseenArmyState('war-scout-wanted');
        delete state.units['war-scout'];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== 'war-scout');
        const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
        expect(prepared.forceDemands.some(demand => demand.role === 'recon' && demand.missing > 0)).toBe(true);
      });
    });

    it('a warlike civilization offers a war over a city a real trip away (#1866)', () => {
      // 10 hexes is ~5 travel turns: its distance penalty alone (4t + 0.75t^2 + supply 2t) outweighs the capture's
      // value, so before #1866 `startsWar` dropped it and a civ that wanted war and had located its rival planned
      // none. The personality-war reason lifts it exactly like a retaliation or an active war.
      const { state, civ, targetCity } = warIntentState('war-intent-trip', { civType: 'mongolia', relationship: -50, minDistance: 10, nearest: true });
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      const candidate = prepared.traces[0]!.candidates.find(entry => entry.id === `capture:city:${targetCity.id}`);
      expect(candidate).toMatchObject({ eligible: true, reasonCodes: ['personality-war'] });
      expect(candidate!.score).toBeGreaterThan(0);
    });

    it('does not count a soldier away on an attack as a home guard while at war (#1934)', () => {
      // lh-veteran-small: 12 soldiers at 5 cities, five of them out on a capture, and cities stood empty with no guard
      // asked for: the count held every soldier the civ owned.
      const { state, civ: found } = warIntentState('war-intent-aggressive', { civType: 'mongolia', relationship: -50 });
      const civ = fixtureValue(found);
      const atWar = draftOf(declareMajorWar(state, civ.id, 'player'));
      const warCiv = fixtureValue(atWar.civilizations[civ.id]);
      const home = fixtureValue(atWar.cities[fixtureValue(warCiv.cities[0])]).position;
      const read = () => {
        const prepared = prepareMajorCivStrategicPlan(atWar, civ.id);
        const plan = prepared.portfolio.primaryPlan;
        const away = new Set(plan ? prepared.assignments.assignmentsByPlanId[plan.id] ?? [] : []);
        const guards = prepared.perception.ownUnits.filter(unit => countHomeGuardUnits([unit]) > 0);
        return {
          objective: plan?.objective,
          planShort: prepared.forceDemands.some(demand => demand.role === 'frontline' && demand.missing > 0
            && !demand.sourcePlanIds.includes(HOME_GUARD_SOURCE_ID)),
          away: guards.filter(unit => away.has(unit.id)).length,
          atHome: guards.filter(unit => !away.has(unit.id)).length,
          asks: prepared.forceDemands.some(demand => demand.sourcePlanIds.includes(HOME_GUARD_SOURCE_ID) && demand.missing > 0),
        };
      };
      const wanted = warCiv.cities.length + 1;
      let sawAsk = false;
      for (let i = 0; i < 12; i++) {
        const now = read();
        expect(now.objective).toBe('capture');
        if (!now.planShort && now.away > 0 && now.away + now.atHome >= wanted) {
          expect(now.asks).toBe(now.atHome < wanted);
          sawAsk ||= now.asks;
        }
        const warrior = createUnit('warrior', civ.id, home, atWar.idCounters);
        warrior.id = `war-guard-${i}`;
        atWar.units[warrior.id] = warrior;
        warCiv.units.push(warrior.id);
      }
      expect(sawAsk).toBe(true);
      expect(read()).toMatchObject({ asks: false });
    });

    it('staffs the capture through the target\'s closed border it is about to open (#1693)', () => {
      // At peace the rival's territory is closed to armed units, so costing the units through it made every route
      // infinite: nothing was assigned, the plan never advanced to declare the war, and its demand trained soldiers
      // without end (111 units at 4 cities in lh-veteran-small).
      const { state, civ, targetCity } = warIntentState('war-intent-closed-border', { civType: 'mongolia', relationship: -50 });
      for (const coord of mapHexesInRange(state.map, targetCity.position, 1)) {
        const tile = owned(state, 'map').tiles[hexKey(coord)];
        if (tile && hexKey(coord) !== hexKey(fixtureValue(civ).cities.map(id => state.cities[id]!.position)[0]!)) tile.owner = 'player';
      }
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      const plan = prepared.portfolio.primaryPlan;
      expect(plan).toMatchObject({ objective: 'capture', target: { id: targetCity.id } });
      expect(prepared.assignments.assignmentsByPlanId[plan!.id]!.length).toBeGreaterThan(0);
    });

    describe('a capture walled off by a third civilization\'s closed border', () => {
      // lh-veteran-large ai-5 (128 units at 4 cities): the capture target lay beyond a neighbour the civ had just
      // made peace with. The objective was costed with every border open, so it was chosen; staffing opens only the
      // target's own border, so no unit could be assigned, and the unfilled demand trained four units a round.
      function walledState(seed: string) {
        const setup = warIntentState(seed, {
          civType: 'mongolia', relationship: -50, minDistance: 10, nearest: true, opponentCount: 2,
        });
        const { state, civ } = setup;
        const anchor = state.cities[fixtureValue(civ).cities[0]!]!.position;
        const wallOwner = Object.keys(state.civilizations).find(id => id !== fixtureValue(civ).id && id !== 'player')!;
        for (const tile of Object.values(owned(state, 'map').tiles)) {
          const distance = hexDistance(anchor, tile.coord);
          if (distance >= 2 && distance <= 3) tile.owner = wallOwner;
        }
        fixtureValue(civ).knownCivilizations = ['player', wallOwner];
        ownedDiplomacy(fixtureValue(civ)).relationships[wallOwner] = 0;
        return { ...setup, wallOwner };
      }

      it('is not planned, and orders no units, while the wall is closed', () => {
        const { state, civ, targetCity } = walledState('war-intent-walled');
        const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
        const candidate = prepared.traces[0]!.candidates.find(entry => entry.id === `capture:city:${targetCity.id}`);
        expect(candidate?.eligible ?? false).toBe(false);
        expect(prepared.portfolio.primaryPlan).not.toMatchObject({ objective: 'capture', target: { id: targetCity.id } });
        expect(prepared.forceDemands.filter(demand => demand.missing > 0
          && demand.sourcePlanIds.some(id => id.includes(`capture:city:${targetCity.id}`)))).toEqual([]);
      });

      it('is an eligible objective once the wall grants passage', () => {
        // Same world, with Open Borders through the wall: only the closed border made the capture ineligible.
        const { state, civ, targetCity, wallOwner } = walledState('war-intent-walled');
        ownedDiplomacy(fixtureValue(civ)).treaties.push({ type: 'open_borders', civA: fixtureValue(civ).id, civB: wallOwner, turnsRemaining: 20 });
        ownedDiplomacy(owned(state.civilizations, wallOwner)).treaties.push({ type: 'open_borders', civA: wallOwner, civB: fixtureValue(civ).id, turnsRemaining: 20 });
        const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
        const candidate = prepared.traces[0]!.candidates.find(entry => entry.id === `capture:city:${targetCity.id}`);
        expect(candidate).toMatchObject({ eligible: true });
      });
    });

    it('a peaceful civilization facing a neighbour of equal strength does not', () => {
      const { state, civ, targetCity } = warIntentState('war-intent-peaceful', { civType: 'india', relationship: -50 });
      for (const index of [0, 1]) {
        const tank = createUnit('tank', 'player', targetCity.position, state.idCounters);
        tank.id = `war-intent-defender-${index}`;
        state.units[tank.id] = tank;
        owned(state.civilizations, 'player').units.push(tank.id);
      }
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      expect(prepared.portfolio.primaryPlan).not.toMatchObject({ objective: 'capture', target: { id: targetCity.id } });
    });

    it('a warlike civilization on good terms (relationship above 30) does not', () => {
      const { state, civ, targetCity } = warIntentState('war-intent-friendly', { civType: 'mongolia', relationship: 40 });
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      expect(prepared.portfolio.primaryPlan).not.toMatchObject({ objective: 'capture', target: { id: targetCity.id } });
    });

    it('does not reopen a war it made peace in within the stalemate window (#1693)', () => {
      const { state, civ } = warIntentState('war-intent-after-peace', { civType: 'mongolia', relationship: -50 });
      const targets = () => getPersonalityWarTargets(state, fixtureValue(civ).id, buildMajorCivPerception(state, fixtureValue(civ).id),
        resolveCivDefinition(state, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop);
      ownedDiplomacy(fixtureValue(civ)).events.push({ type: 'peace_made', turn: state.turn - 5, otherCiv: 'player', weight: 1 } as never);
      expect(targets().has('player')).toBe(false);
      state.turn += 40;
      expect(targets().has('player')).toBe(true);
    });

    it('only plans retaliation for attacks newer than the last settlement with that rival', () => {
      const { state, civ, targetCity } = warIntentState('war-intent-aggressive', { civType: 'mongolia', relationship: -50 });
      const initialWar = declareMajorWar(state, fixtureValue(civ).id, 'player');
      const attacked = owned(initialWar.civilizations, fixtureValue(civ).id);
      attacked.diplomacy = draftOf(recordMilitaryAttack(attacked.diplomacy, 'player', initialWar.turn));
      const settled = makeMajorPeace({ ...initialWar, turn: initialWar.turn + 1 }, fixtureValue(civ).id, 'player');
      settled.turn += 1;
      expect(settled.civilizations[fixtureValue(civ).id]!.diplomacy.atWarWith).not.toContain('player');
      expect(settled.civilizations[fixtureValue(civ).id]!.diplomacy.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'military_attacked', otherCiv: 'player', turn: initialWar.turn }),
        expect.objectContaining({ type: 'peace_made', otherCiv: 'player', turn: initialWar.turn + 1 }),
      ]));

      const afterPeace = prepareMajorCivStrategicPlan(settled, fixtureValue(civ).id);
      expect(afterPeace.traces[0]!.candidates.map(candidate => candidate.id)).not.toContain(`capture:city:${targetCity.id}`);

      const renewedWar = declareMajorWar(settled, 'player', fixtureValue(civ).id);
      const defender = owned(renewedWar.civilizations, fixtureValue(civ).id);
      defender.diplomacy = draftOf(recordMilitaryAttack(defender.diplomacy, 'player', renewedWar.turn));
      expect(defender.diplomacy.atWarWith).toContain('player');
      expect(prepareMajorCivStrategicPlan(renewedWar, fixtureValue(civ).id).portfolio.primaryPlan).toMatchObject({
        objective: 'capture',
        target: { id: targetCity.id },
        reasonCodes: ['retaliate-recent-attack'],
      });
    });

    it('a vassal, whose overlord decides its wars, has no war target', () => {
      const { state, civ } = warIntentState('war-intent-vassal', { civType: 'mongolia', relationship: -50 });
      ownedDiplomacy(civ).vassalage.overlord = 'ai-2';
      expect(getAvailableActions(fixtureValue(civ).diplomacy, 'player', {
        completedTechs: fixtureValue(civ).techState.completed,
        civilizationEra: resolveCivilizationEra(fixtureValue(civ).techState.completed),
        hasArmsControlTreaty: false,
      })).not.toContain('declare_war');
      expect(getPersonalityWarTargets(state, fixtureValue(civ).id, buildMajorCivPerception(state, fixtureValue(civ).id),
        resolveCivDefinition(state, fixtureValue(civ).civType)!.personality, NATIONAL_INTENT_POSTURE.develop).has('player')).toBe(false);
    });
  });

  it('does not target a peacefully owned resource for acquisition', () => {
    const state = createNewGame(undefined, 'prepared-owned-resource', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const resourceTile = fixtureValue(Object.values(owned(state, 'map').tiles)
      .filter(tile =>
        hexDistance(anchor, tile.coord) === 1
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]);
    resourceTile.resource = 'iron';
    resourceTile.owner = 'player';
    civ.knownCivilizations = ['player'];
    owned(civ, 'visibility').tiles = {
      [hexKey(anchor)]: 'visible',
      [hexKey(resourceTile.coord)]: 'visible',
    };

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).not.toMatchObject({
      objective: 'secure-resource',
      target: { kind: 'resource', position: resourceTile.coord },
    });
    expect(prepared.forceDemands.find(demand => demand.role === 'resource-expedition'))
      .toBeUndefined();
  });

  it('creates city defense against a visible always-hostile raider', () => {
    const state = createNewGame(undefined, 'prepared-world-threat', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    const threatTile = Object.values(state.map.tiles)
      .filter(tile => hexDistance(city.position, tile.coord) === 1)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
    const raider = createUnit('warrior', 'barbarian', fixtureValue(threatTile).coord, state.idCounters);
    raider.id = 'visible-raider';
    state.units[raider.id] = raider;
    owned(civ, 'visibility').tiles[hexKey(city.position)] = 'visible';
    owned(civ, 'visibility').tiles[hexKey(raider.position)] = 'visible';

    const prepared = prepareMajorCivStrategicPlan(state, civ.id);

    expect(prepared.portfolio.defensePlansByCityId[city.id]).toMatchObject({
      objective: 'defend',
      target: { kind: 'city', id: city.id },
    });
  });

  it('does not defend against a camp guard on its camp, or a ship that cannot reach the city (#1693)', () => {
    const setup = () => {
      const state = createNewGame(undefined, 'prepared-world-threat', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
      const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
      state.cities[city.id] = city;
      civ.cities.push(city.id);
      const threatTile = Object.values(state.map.tiles)
        .filter(tile => hexDistance(city.position, tile.coord) === 2)
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
      owned(civ, 'visibility').tiles[hexKey(city.position)] = 'visible';
      owned(civ, 'visibility').tiles[hexKey(fixtureValue(threatTile).coord)] = 'visible';
      return { state, civ, city, threatTile };
    };

    const guarded = setup();
    const guard = createUnit('warrior', 'barbarian', fixtureValue(guarded.threatTile).coord, guarded.state.idCounters);
    guarded.state.units[guard.id] = guard;
    guarded.state.barbarianCamps['guarded-camp'] = {
      id: 'guarded-camp', position: fixtureValue(guarded.threatTile).coord, strength: 3, spawnCooldown: 5,
    };
    expect(prepareMajorCivStrategicPlan(guarded.state, fixtureValue(guarded.civ).id).portfolio.defensePlansByCityId[guarded.city.id])
      .toBeUndefined();
    // The same unit off its camp is a raider again.
    delete guarded.state.barbarianCamps['guarded-camp'];
    expect(prepareMajorCivStrategicPlan(guarded.state, fixtureValue(guarded.civ).id).portfolio.defensePlansByCityId[guarded.city.id])
      .toBeDefined();

    const inland = setup();
    for (const tile of Object.values(owned(inland.state, 'map').tiles)) {
      if (hexDistance(inland.city.position, tile.coord) <= 1) tile.terrain = 'grassland';
    }
    owned(inland.state, 'map').tiles[hexKey(fixtureValue(inland.threatTile).coord)]!.terrain = 'coast';
    const ship = createUnit('destroyer', 'barbarian', fixtureValue(inland.threatTile).coord, inland.state.idCounters);
    inland.state.units[ship.id] = ship;
    expect(prepareMajorCivStrategicPlan(inland.state, fixtureValue(inland.civ).id).portfolio.defensePlansByCityId[inland.city.id])
      .toBeUndefined();
  });

  it('merges overflow defense and objective readiness into actionable demand', () => {
    const demands = mergePreparedForceDemands([], [
      { role: 'resource-expedition', sourceId: 'objective-readiness', priority: 90 },
      { role: 'frontline', sourceId: 'defense-overflow:city-4', priority: 600 },
      { role: 'frontline', sourceId: 'defense-overflow:city-5', priority: 600 },
    ]);

    expect(demands).toContainEqual(expect.objectContaining({
      role: 'resource-expedition',
      desired: 1,
      missing: 1,
      sourcePlanIds: ['objective-readiness'],
    }));
    expect(demands).toContainEqual(expect.objectContaining({
      role: 'frontline',
      desired: 2,
      missing: 2,
      priority: 600,
      sourcePlanIds: ['defense-overflow:city-4', 'defense-overflow:city-5'],
    }));
  });

  it('lifts a plan demand’s city restriction once a seed adds to it: any city may serve the seed (#1934)', () => {
    const [frontline] = mergePreparedForceDemands([{
      role: 'frontline', desired: 1, assigned: 0, missing: 1, priority: 560,
      sourcePlanIds: ['defend-island'], missingByPlanId: { 'defend-island': 1 }, landUnitExcludedCityIds: ['mainland'],
    }], [{ role: 'frontline', sourceId: 'defense-overflow:city-4', priority: 600 }]);

    expect(frontline).toMatchObject({ missing: 2 });
    expect(fixtureValue(frontline).landUnitExcludedCityIds).toBeUndefined();
  });

  it('counts a free combat unit against an overflow defense city (#1693)', () => {
    expect(defenseOverflowDemandSeeds(['city-4', 'city-5'], 1)).toEqual([
      { role: 'frontline', sourceId: 'defense-overflow:city-4', priority: 600, desired: 1, assigned: 1 },
      { role: 'frontline', sourceId: 'defense-overflow:city-5', priority: 600, desired: 1, assigned: 0 },
    ]);
    expect(mergePreparedForceDemands([], defenseOverflowDemandSeeds(['city-4', 'city-5'], 5)))
      .toContainEqual(expect.objectContaining({ role: 'frontline', desired: 2, missing: 0 }));
  });

  it('stops asking for overflow defenders once it holds free ones (#1693)', () => {
    const build = (spareWarriors: number) => {
      const state = createNewGame(undefined, 'prepared-overflow-reserve', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
      const land = Object.values(state.map.tiles)
        .filter(tile => ['grassland', 'plains'].includes(tile.terrain))
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)));
      const sites = [settler.position];
      for (const tile of land) {
        if (sites.length >= 5) break;
        if (sites.every(site => hexDistance(site, tile.coord) >= 6)) sites.push(tile.coord);
      }
      expect(sites).toHaveLength(5);
      sites.forEach((site, index) => {
        const city = foundCity(civ.id, site, state.map, state.idCounters);
        state.cities[city.id] = city;
        civ.cities.push(city.id);
        owned(civ, 'visibility').tiles[hexKey(site)] = 'visible';
        const threatTile = Object.values(state.map.tiles)
          .filter(tile => hexDistance(site, tile.coord) === 1)
          .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
        const raider = createUnit('warrior', 'barbarian', fixtureValue(threatTile).coord, state.idCounters);
        raider.id = `overflow-raider-${index}`;
        state.units[raider.id] = raider;
        owned(civ, 'visibility').tiles[hexKey(fixtureValue(threatTile).coord)] = 'visible';
      });
      for (let index = 0; index < spareWarriors; index++) {
        const warrior = createUnit('warrior', civ.id, fixtureValue(sites[index % sites.length]), state.idCounters);
        state.units[warrior.id] = warrior;
        civ.units.push(warrior.id);
      }
      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      const overflow = prepared.forceDemands.find(demand =>
        demand.sourcePlanIds.some(id => id.startsWith('defense-overflow:')));
      return { prepared, overflow };
    };

    const short = build(0);
    expect(short.overflow).toMatchObject({ role: 'frontline' });
    expect(short.overflow!.missing).toBeGreaterThan(0);

    const reserved = build(15);
    expect(Object.keys(reserved.prepared.portfolio.defensePlansByCityId)).toHaveLength(4);
    expect(reserved.overflow).toMatchObject({ role: 'frontline', missing: 0 });
    expect(reserved.overflow!.sourcePlanIds.some(id => id.startsWith('defense-overflow:'))).toBe(true);
  });

  it('ignores malformed observed tile snapshots when building its known path map', () => {
    const state = createNewGame(undefined, 'prepared-malformed-intel', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const key = Object.keys(state.map.tiles)[0];
    owned(civ, 'visibility').tiles[fixtureValue(key)] = 'fog';
    owned(civ, 'visibility').lastSeen ??= {};
    fixtureValue(owned(civ, 'visibility').lastSeen)[fixtureValue(key)] = draftOf({
      source: 'observed',
      observedTurn: state.turn,
      coord: null,
    } as unknown as NonNullable<NonNullable<typeof civ>['visibility']['lastSeen']>[string]);

    expect(() => prepareMajorCivStrategicPlan(state, 'ai-1')).not.toThrow();
  });

  it('penalizes an offensive objective more when the perceived defender is stronger', () => {
    function captureScore(defenderType: 'warrior' | 'tank'): number {
      const state = createNewGame(undefined, `prepared-strength-${defenderType}`, 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
      const cityTile = Object.values(state.map.tiles)
        .filter(tile =>
          hexDistance(anchor, tile.coord) === 1
          && findPath(anchor, tile.coord, state.map, 'land') !== null)
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
      const city = foundCity('player', fixtureValue(cityTile).coord, state.map, state.idCounters);
      state.cities[city.id] = city;
      owned(state.civilizations, 'player').cities.push(city.id);
      const defender = createUnit(defenderType, 'player', city.position, state.idCounters);
      defender.id = `visible-${defenderType}`;
      state.units[defender.id] = defender;
      owned(state.civilizations, 'player').units.push(defender.id);
      civ.knownCivilizations = ['player'];
      ownedDiplomacy(civ).atWarWith = ['player'];
      owned(civ, 'visibility').tiles = {
        [hexKey(anchor)]: 'visible',
        [hexKey(city.position)]: 'visible',
      };

      const trace = prepareMajorCivStrategicPlan(state, 'ai-1').traces[0];
      return fixtureValue(trace).candidates.find(entry => entry.id.includes(city.id))!.score;
    }

    expect(captureScore('tank')).toBeLessThan(captureScore('warrior'));
  });

  it('does not inflate unseen rival reserves from another civilization advancing the global era', () => {
    function captureScore(globalEra: number): number {
      const state = createNewGame(undefined, 'prepared-actor-era', 'small');
      state.era = globalEra;
      const civ = owned(state.civilizations, 'ai-1');
      const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
      const cityTile = Object.values(state.map.tiles)
        .filter(tile =>
          hexDistance(anchor, tile.coord) === 1
          && findPath(anchor, tile.coord, state.map, 'land') !== null)
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
      const city = foundCity('player', fixtureValue(cityTile).coord, state.map, state.idCounters);
      state.cities[city.id] = city;
      owned(state.civilizations, 'player').cities.push(city.id);
      civ.knownCivilizations = ['player'];
      ownedDiplomacy(civ).atWarWith = ['player'];
      owned(civ, 'visibility').tiles = {
        [hexKey(anchor)]: 'visible',
        [hexKey(city.position)]: 'visible',
      };

      return fixtureValue(prepareMajorCivStrategicPlan(state, 'ai-1').traces[0])
        .candidates.find(entry => entry.id.includes(city.id))!.score;
    }

    expect(captureScore(10)).toBeCloseTo(captureScore(1));
  });

  // #608/#1693: builds two full games. Measured 5.7-8.7 s run alone on a loaded host (load 38-76) and 17 s inside a
  // full-suite run at load 76, the same on main, which timed out a hand-picked 15 s. 16.3 s in a loaded full-suite
  // profile (load ~84); budget from scripts/test-budget.mjs (#2085).
  it('scores from the nearest friendly city regardless of roster order', { timeout: simTimeout(8_146) }, () => {
    function captureScore(nearFirst: boolean): number {
      const state = createNewGame(undefined, 'prepared-nearest-city', 'medium');
      const civ = owned(state.civilizations, 'ai-1');
      const landTiles = Object.values(state.map.tiles)
        .filter(tile => findPath(tile.coord, tile.coord, state.map, 'land') !== null);
      const targetTile = landTiles.find(tile =>
        landTiles.some(candidate =>
          hexDistance(tile.coord, candidate.coord) === 1
          && findPath(candidate.coord, tile.coord, state.map, 'land') !== null)
        && landTiles.some(candidate =>
          hexDistance(tile.coord, candidate.coord) >= 7
          && findPath(candidate.coord, tile.coord, state.map, 'land') !== null))!;
      const nearTile = landTiles
        .filter(tile =>
          hexDistance(targetTile.coord, tile.coord) === 1
          && findPath(tile.coord, targetTile.coord, state.map, 'land') !== null)
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
      const farTile = landTiles
        .filter(tile =>
          hexDistance(targetTile.coord, tile.coord) >= 7
          && findPath(tile.coord, targetTile.coord, state.map, 'land') !== null)
        .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
      const nearCity = foundCity(fixtureValue(civ).id, fixtureValue(nearTile).coord, state.map, state.idCounters);
      const farCity = foundCity(fixtureValue(civ).id, fixtureValue(farTile).coord, state.map, state.idCounters);
      state.cities[nearCity.id] = nearCity;
      state.cities[farCity.id] = farCity;
      fixtureValue(civ).cities = nearFirst
        ? [nearCity.id, farCity.id]
        : [farCity.id, nearCity.id];
      const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
      state.cities[targetCity.id] = targetCity;
      owned(state.civilizations, 'player').cities.push(targetCity.id);
      fixtureValue(civ).knownCivilizations = ['player'];
      ownedDiplomacy(fixtureValue(civ)).atWarWith = ['player'];
      owned(civ, 'visibility').tiles = Object.fromEntries(
        Object.keys(state.map.tiles).map(key => [key, 'visible' as const]),
      );

      return fixtureValue(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).traces[0])
        .candidates.find(entry => entry.id.includes(targetCity.id))!.score;
    }

    expect(captureScore(false)).toBeCloseTo(captureScore(true));
  });

  it('does not assign a land unit with no known legal path to the plan', () => {
    const state = createNewGame(undefined, 'prepared-unit-path', 'medium');
    const civ = owned(state.civilizations, 'ai-1');
    for (const tile of Object.values(owned(state, 'map').tiles)) tile.resource = null;
    for (const unitId of fixtureValue(state.civilizations.player).units) delete state.units[unitId];
    owned(state.civilizations, 'player').units = [];
    const warrior = fixtureValue(civ).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'warrior')!;
    const candidateTiles = Object.values(state.map.tiles)
      .filter(tile =>
        hexDistance(tile.coord, warrior.position) >= 5
        && findPath(tile.coord, tile.coord, state.map, 'land') !== null);
    const targetTile = candidateTiles.find(tile =>
      candidateTiles.some(neighbor =>
        hexDistance(tile.coord, neighbor.coord) === 1
        && findPath(neighbor.coord, tile.coord, state.map, 'land') !== null))!;
    const homeTile = candidateTiles
      .filter(tile =>
        hexDistance(tile.coord, targetTile.coord) === 1
        && findPath(tile.coord, targetTile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
    const homeCity = foundCity(fixtureValue(civ).id, fixtureValue(homeTile).coord, state.map, state.idCounters);
    state.cities[homeCity.id] = homeCity;
    fixtureValue(civ).cities = [homeCity.id];
    const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
    state.cities[targetCity.id] = targetCity;
    owned(state.civilizations, 'player').cities.push(targetCity.id);
    for (const neighbor of getWrappedHexNeighbors(warrior.position, state.map.width)) {
      const tile = owned(state, 'map').tiles[hexKey(neighbor)];
      if (tile) tile.terrain = 'ocean';
    }
    fixtureValue(civ).knownCivilizations = ['player'];
    ownedDiplomacy(fixtureValue(civ)).atWarWith = ['player'];
    owned(civ, 'visibility').tiles = Object.fromEntries(
      Object.keys(state.map.tiles).map(key => [key, 'visible' as const]),
    );

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.portfolio.primaryPlan?.target).toMatchObject({
      kind: 'city',
      id: targetCity.id,
    });
    expect(prepared.assignments.assignmentsByPlanId[prepared.portfolio.primaryPlan!.id])
      .not.toContain(warrior.id);
  });

  it('drafts a repel plan against a pirate fleet sieging the civ when aiPressure is "pirates" (#528 MR2)', () => {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch', 'small');
    state.settings = { ...state.settings, aiPressure: 'pirates' };
    const civ = owned(state.civilizations, 'ai-1');
    const [warshipPosition, strait, shipPosition] = [2, 3, 4].map(q => ({ q, r: 2 }));
    for (const position of [warshipPosition, strait, shipPosition]) {
      owned(state, 'map').tiles[hexKey(fixtureValue(position))]!.terrain = 'coast';
    }
    owned(civ, 'visibility').tiles = {
      [hexKey(fixtureValue(warshipPosition))]: 'visible',
      [hexKey(fixtureValue(strait))]: 'visible',
      [hexKey(fixtureValue(shipPosition))]: 'visible',
    };
    const warship = owned(state.units, giveWarship(state, fixtureValue(civ).id, fixtureValue(warshipPosition)));
    state.units['pirate-ship'] = {
      id: 'pirate-ship', type: 'pirate_frigate', owner: 'pirate-1', position: fixtureValue(shipPosition),
      movementPointsLeft: 4, health: 100, experience: 0,
      hasMoved: false, hasActed: false, isResting: false,
    };
    state.pirates = {
      ...state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: fixtureValue(shipPosition), integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: 'ai-1', targetCityId: fixtureValue(civ).cities[0], plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };

    const route = () => findPath(warship.position, fixtureValue(shipPosition), buildKnownPathMap(state, fixtureValue(civ).id), 'naval', { unit: warship });
    expect(route()).toEqual([warshipPosition, strait, shipPosition]);
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'repel',
      target: { kind: 'unit', id: 'pirate-ship' },
      assignedUnitIds: [warship.id],
    });

    ownedOpponentAI(state).majorCivs[fixtureValue(civ).id] = draftOf(prepared.portfolio);
    warship.health = getPreparedAssignmentProfile(state).retreatHealthPercent - 1;
    const repairing = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    expect(repairing.assignments.recoveryUnitIds).toContain(warship.id);
    expect(repairing.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(repairing.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)).toBe(false);

    warship.health = 100;
    // #1866: a depleted ship must sail home before it can fight, so it cannot answer the fleet either. Sending it held
    // the primary plan on a repel the ship could never fly, for 130 rounds of a late-era campaign.
    warship.navalOps = { awayTurns: 16 };
    const depleted = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    expect(depleted.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(depleted.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)).toBe(false);
    delete warship.navalOps;

    owned(civ, 'visibility').tiles[hexKey(fixtureValue(strait))] = 'unexplored';
    expect(route()).toBeNull();
    expect(findPath(warship.position, fixtureValue(shipPosition), state.map, 'naval', { unit: warship })).not.toBeNull();
    const uncharted = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    expect(uncharted.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(uncharted.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)).toBe(false);

    owned(civ, 'visibility').tiles[hexKey(fixtureValue(strait))] = 'visible';
    expect(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).portfolio.primaryPlan?.assignedUnitIds).toEqual([warship.id]);
  });

  // A hunt crisis ends only when its foe dies; before this the AI never went after one, and a beast hunt
  // (beasts are off-limits to the AI unless aiContestsBeasts is on) could never end at all.
  function stageHunt(state: GameState, flavorId: string, huntEntityId: string): void {
    state.activeCrises = {
      hunt: {
        id: 'hunt', flavorId, archetype: 'hunt', targetCivId: 'ai-1', cityIds: [], tileKeys: [],
        startedTurn: state.turn, stage: 'menacing', turnsInStage: 1, huntEntityId,
      },
    };
  }

  it('drafts a repel plan against the beast of its own beast hunt, beast contests off', () => {
    const state = createNewGame(undefined, 'prepared-beast-hunt', 'small');
    state.settings = { ...state.settings, aiPressure: 'full', aiContestsBeasts: false };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'warrior')!.position;
    const beastPosition = fixtureValue(Object.values(state.map.tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 2 && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]).coord;
    state.units['hunt-beast'] = {
      id: 'hunt-beast', type: 'beast_wolf', owner: 'beasts', position: beastPosition,
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    owned(civ, 'visibility').tiles[hexKey(beastPosition)] = 'visible';
    stageHunt(state, 'beast-awakening', 'hunt-beast');

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'repel',
      target: { kind: 'unit', id: 'hunt-beast' },
    });
  });

  it('drafts a repel plan against the camp of its own bandit hunt', () => {
    const state = createNewGame(undefined, 'prepared-camp-hunt', 'small');
    state.settings = { ...state.settings, aiPressure: 'full' };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'warrior')!.position;
    const campPosition = fixtureValue(Object.values(state.map.tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 3 && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]).coord;
    state.barbarianCamps['hunt-camp'] = { id: 'hunt-camp', position: campPosition, strength: 3, spawnCooldown: 5 };
    owned(civ, 'visibility').tiles[hexKey(campPosition)] = 'visible';
    stageHunt(state, 'bandit-uprising', 'hunt-camp');

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'repel',
      target: { kind: 'camp', id: 'hunt-camp' },
    });
  });

  // #1934: a hunt camp no unit can reach left its `repel` unstaffed every round, and the empty repel asked production
  // for one more frontline unit each time. None of them could reach it either: one civ fielded 179 units at 5 cities.
  it('trains nothing for a hunt camp that its free units cannot reach (#1934)', () => {
    const state = createNewGame(undefined, 'prepared-camp-hunt', 'small');
    state.settings = { ...state.settings, aiPressure: 'full' };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'warrior')!.position;
    const campPosition = fixtureValue(Object.values(state.map.tiles)
      .filter(tile => !['ocean', 'coast', 'lake'].includes(tile.terrain)
        && findPath(anchor, tile.coord, state.map, 'land') === null)
      .sort((left, right) => hexDistance(anchor, left.coord) - hexDistance(anchor, right.coord)
        || hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]).coord;
    state.barbarianCamps['hunt-camp'] = { id: 'hunt-camp', position: campPosition, strength: 3, spawnCooldown: 5 };
    owned(civ, 'visibility').tiles[hexKey(campPosition)] = 'visible';
    stageHunt(state, 'bandit-uprising', 'hunt-camp');

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(prepared.forceDemands.filter(demand => demand.role === 'frontline' && demand.missing > 0)).toEqual([]);
  });

  it('drafts no hunt plan when world crises are not aimed at AI civs', () => {
    const state = createNewGame(undefined, 'prepared-beast-hunt-off', 'small');
    state.settings = { ...state.settings, aiPressure: 'off' };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'warrior')!.position;
    state.units['hunt-beast'] = {
      id: 'hunt-beast', type: 'beast_wolf', owner: 'beasts', position: { q: anchor.q + 1, r: anchor.r },
      movementPointsLeft: 1, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
    };
    owned(civ, 'visibility').tiles[hexKey({ q: anchor.q + 1, r: anchor.r })] = 'visible';
    stageHunt(state, 'beast-awakening', 'hunt-beast');

    expect(prepareMajorCivStrategicPlan(state, 'ai-1').portfolio.primaryPlan?.objective).not.toBe('repel');
  });

  it('pirate dispatch competes on score, not automatic priority: a strong nearby at-war capture beats it at explorer difficulty (#528 MR2)', () => {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch-compete-lose', 'small');
    state.opponentChallenge = 'explorer'; // crisisDispatchWeight 0.5 -> pirate score 50
    state.settings = { ...state.settings, aiPressure: 'pirates' };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;

    // Strong, nearby, at-war capture opportunity: strategicValue 75 + distantReasonBonus 35,
    // minimal distance/loss/supply penalty at travelTurns 1 -- scores well over 50.
    const cityTile = Object.values(state.map.tiles)
      .filter(tile =>
        hexDistance(anchor, tile.coord) === 1
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0];
    const city = foundCity('player', fixtureValue(cityTile).coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities.push(city.id);
    civ.knownCivilizations = ['player'];
    ownedDiplomacy(civ).atWarWith = ['player'];
    owned(civ, 'visibility').tiles[hexKey(anchor)] = 'visible';
    owned(civ, 'visibility').tiles[hexKey(city.position)] = 'visible';

    // Visible pirate fleet also targeting this civ.
    const [warshipPosition, shipPosition] = [2, 3].map(q => ({ q, r: 2 }));
    for (const position of [warshipPosition, shipPosition]) {
      owned(state, 'map').tiles[hexKey(fixtureValue(position))]!.terrain = 'coast';
      owned(civ, 'visibility').tiles[hexKey(fixtureValue(position))] = 'visible';
    }
    giveWarship(state, civ.id, fixtureValue(warshipPosition));
    state.units['pirate-ship'] = {
      id: 'pirate-ship', type: 'pirate_frigate', owner: 'pirate-1', position: fixtureValue(shipPosition),
      movementPointsLeft: 4, health: 100, experience: 0,
      hasMoved: false, hasActed: false, isResting: false,
    };
    owned(civ, 'visibility').tiles[hexKey(fixtureValue(shipPosition))] = 'visible';
    state.pirates = {
      ...state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: fixtureValue(shipPosition), integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: 'ai-1', targetCityId: civ.cities[0], plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: city.id },
    });
  });

  it('pirate dispatch competes on score, not automatic priority: it beats a weak distant peaceful-neighbor resource opportunity at veteran difficulty (#528 MR2)', () => {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch-compete-win', 'small');
    state.opponentChallenge = 'veteran'; // crisisDispatchWeight 1.5 -> pirate score 150
    state.settings = { ...state.settings, aiPressure: 'pirates' };
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;

    // Weak, distant resource opportunity: strategicValue capped at 55, no distant-reason
    // bonus, and a real distance penalty -- scores well under 150.
    const resourceTile = fixtureValue(Object.values(owned(state, 'map').tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 5)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]);
    resourceTile.resource = 'iron';
    resourceTile.owner = null;
    owned(civ, 'visibility').tiles[hexKey(resourceTile.coord)] = 'visible';
    owned(civ, 'visibility').tiles[hexKey(anchor)] = 'visible';

    const [warshipPosition, shipPosition] = [2, 3].map(q => ({ q, r: 2 }));
    for (const position of [warshipPosition, shipPosition]) {
      owned(state, 'map').tiles[hexKey(fixtureValue(position))]!.terrain = 'coast';
      owned(civ, 'visibility').tiles[hexKey(fixtureValue(position))] = 'visible';
    }
    state.units['pirate-ship'] = {
      id: 'pirate-ship', type: 'pirate_frigate', owner: 'pirate-1', position: fixtureValue(shipPosition),
      movementPointsLeft: 4, health: 100, experience: 0,
      hasMoved: false, hasActed: false, isResting: false,
    };
    owned(civ, 'visibility').tiles[hexKey(fixtureValue(shipPosition))] = 'visible';
    state.pirates = {
      ...state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: fixtureValue(shipPosition), integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: 'ai-1', targetCityId: civ.cities[0], plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };

    // There is neither a warship nor a port. The pirate cannot take the primary slot or request a hull.
    const unarmed = prepareMajorCivStrategicPlan(state, 'ai-1');
    expect(unarmed.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(unarmed.forceDemands.some(demand => demand.role === 'naval-combat' && demand.missing > 0)).toBe(false);

    const warshipId = giveWarship(state, 'ai-1', fixtureValue(warshipPosition));
    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'repel',
      target: { kind: 'unit', id: 'pirate-ship' },
      assignedUnitIds: [warshipId],
    });
  });

  it.each(['galley', 'trireme'] as const)('queues one reachable %s through the scheduler with a hull and a queue in another basin', type => {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch-port', 'small');
    state.settings = { ...state.settings, aiPressure: 'pirates' };
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').completed = type === 'galley' ? ['galleys'] : ['galleys', 'triremes'];
    civ.gold = 0;
    const [isolatedPortPosition, isolatedCoast, portPosition, connectedCoast, piratePosition] =
      [2, 3, 8, 9, 10].map(q => ({ q, r: 2 }));
    for (const position of [isolatedPortPosition, portPosition]) {
      Object.assign(state.map.tiles[hexKey(fixtureValue(position))]!, { terrain: 'plains', resource: null });
    }
    for (const position of [isolatedCoast, connectedCoast, piratePosition]) {
      Object.assign(state.map.tiles[hexKey(fixtureValue(position))]!, { terrain: 'coast', resource: null });
    }
    const isolatedPort = foundCity(civ.id, fixtureValue(isolatedPortPosition), state.map, state.idCounters);
    const port = foundCity(civ.id, fixtureValue(portPosition), state.map, state.idCounters);
    state.cities[isolatedPort.id] = isolatedPort;
    state.cities[port.id] = port;
    civ.cities = [isolatedPort.id, port.id];
    // Fill ordinary land defense and worker needs so the fixture isolates naval eligibility.
    for (const city of [isolatedPort, port]) {
      for (const unitType of ['warrior', 'archer', 'worker'] as const) {
        const unit = createUnit(unitType, civ.id, city.position, state.idCounters);
        state.units[unit.id] = unit;
        civ.units.push(unit.id);
      }
    }
    owned(civ, 'visibility').tiles = Object.fromEntries(
      [isolatedPortPosition, isolatedCoast, portPosition, connectedCoast, piratePosition]
        .map(position => [hexKey(fixtureValue(position)), 'visible']),
    );
    const deployed = state.units[giveWarship(state, civ.id, fixtureValue(isolatedCoast))]!;
    const queued = enqueueCityProduction(state, isolatedPort.id, type);
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error('Fixture requires an existing order at the isolated port');
    queued.state.units['pirate-ship'] = {
      ...createUnit('pirate_frigate', 'pirate-1', fixtureValue(piratePosition), queued.state.idCounters),
      id: 'pirate-ship',
    };
    queued.state.pirates = {
      ...queued.state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: fixtureValue(piratePosition), integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: civ.id, targetCityId: port.id, plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };
    const map = buildKnownPathMap(queued.state, civ.id);
    const hull = { owner: civ.id, type };
    const trainable = getTrainableUnitsForCity(port, civ.techState.completed, map, civ.civType);
    expect(trainable.map(unit => unit.type).filter(unitType => getAIStrategicRoles(unitType).includes('naval-combat')))
      .toEqual([type]);
    expect(findPath(deployed.position, fixtureValue(piratePosition), map, 'naval', { unit: deployed })).toBeNull();
    expect(findPath(port.position, fixtureValue(piratePosition), map, 'naval', { unit: hull })).toHaveLength(3);
    expect(findPath(isolatedPort.position, fixtureValue(piratePosition), map, 'naval', { unit: hull })).toBeNull();

    const prepared = prepareMajorCivStrategicPlan(queued.state, civ.id);
    expect(prepared.forceDemands.find(demand => demand.role === 'naval-combat')).toMatchObject({
      missing: 1, eligibleUnitTypesByCity: { [port.id]: [type] },
    });
    expect(prepared.forceDemands.some(demand => demand.priority >= 500 && demand.missing > 0)).toBe(false);
    expect(prepared.forceDemands.some(demand => demand.role === 'worker' && demand.missing > 0)).toBe(false);
    const result = processNonHumanMajorRound(queued.state, new EventBus());

    expect(result.planningErrors).toEqual([]);
    expect(fixtureValue(result.state.opponentAI?.majorCivs[civ.id]).primaryPlan?.objective).not.toBe('repel');
    expect(fixtureValue(result.state.cities[port.id]).productionQueue).toEqual([type]);
    expect(fixtureValue(result.state.cities[isolatedPort.id]).productionQueue).toEqual([type]);
  });

  // #1876: a pirate ship can neither capture nor bombard a city (its profile targets units; pirates never attack
  // cities), yet it counted as a city threat. That raised an emergency land defense (priority 500+) at an undefended
  // port, and a warrior outbid the galley that could actually answer it. The fixture is the one above, without the
  // land garrison.
  function undefendedPiratePort(options: { landRaider?: boolean } = {}) {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch-port', 'small');
    state.settings = { ...state.settings, aiPressure: 'pirates' };
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').completed = ['galleys'];
    civ.gold = 0;
    const [portPosition, connectedCoast, piratePosition, raiderPosition] =
      [{ q: 8, r: 2 }, { q: 9, r: 2 }, { q: 10, r: 2 }, { q: 8, r: 3 }];
    Object.assign(state.map.tiles[hexKey(portPosition)]!, { terrain: 'plains', resource: null });
    Object.assign(state.map.tiles[hexKey(raiderPosition)]!, { terrain: 'plains', resource: null });
    for (const position of [connectedCoast, piratePosition]) {
      Object.assign(state.map.tiles[hexKey(position)]!, { terrain: 'coast', resource: null });
    }
    for (const unitId of [...civ.units]) delete state.units[unitId];
    civ.units = [];
    const port = foundCity(civ.id, portPosition, state.map, state.idCounters);
    state.cities[port.id] = port;
    civ.cities = [port.id];
    // A worker keeps worker demand quiet; there is no land combat unit at all.
    const worker = createUnit('worker', civ.id, port.position, state.idCounters);
    state.units[worker.id] = worker;
    civ.units.push(worker.id);
    owned(civ, 'visibility').tiles = Object.fromEntries(
      [portPosition, connectedCoast, piratePosition, raiderPosition].map(position => [hexKey(position), 'visible']),
    );
    state.units['pirate-ship'] = { ...createUnit('pirate_frigate', 'pirate-1', piratePosition, state.idCounters), id: 'pirate-ship' };
    state.pirates = {
      ...state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: piratePosition, integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: civ.id, targetCityId: port.id, plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };
    if (options.landRaider) {
      state.units['raider'] = { ...createUnit('warrior', 'barbarian', raiderPosition, state.idCounters), id: 'raider' };
    }
    return { state, civ, port };
  }

  it('does not raise a land defense against a pirate ship alone; the galley competes normally (#1876)', () => {
    const { state, civ, port } = undefendedPiratePort();
    // Both responses are legal at this port, and the frigate can reach it; it simply cannot take or shell the city.
    const map = buildKnownPathMap(state, fixtureValue(civ).id);
    expect(getTrainableUnitsForCity(port, fixtureValue(civ).techState.completed, map, fixtureValue(civ).civType).map(unit => unit.type))
      .toEqual(expect.arrayContaining(['warrior', 'galley']));
    expect(findPath(port.position, state.units['pirate-ship']!.position, map, 'naval', { unit: { owner: fixtureValue(civ).id, type: 'galley' } }))
      .not.toBeNull();

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    expect(prepared.portfolio.defensePlansByCityId[port.id]).toBeUndefined();
    expect(prepared.forceDemands.some(demand => demand.priority >= 500 && demand.missing > 0)).toBe(false);
    expect(prepared.forceDemands.find(demand => demand.role === 'naval-combat')).toMatchObject({
      missing: 1, eligibleUnitTypesByCity: { [port.id]: ['galley'] },
    });
    // #1866: like port scouting, the land scout waits while a reachable crisis needs this civ's production.
    expect(prepared.forceDemands.some(demand => demand.sourcePlanIds.includes('land-reconnaissance'))).toBe(false);

    // The pirate adds the galley request and nothing on land: frontline demand, the warrior's value and the
    // queue are exactly what the same port asks for with no pirate at all (it owns no land combat unit yet).
    const calm = undefendedPiratePort();
    delete calm.state.units['pirate-ship'];
    calm.state.pirates = { ...calm.state.pirates!, factions: {} };
    const calmPrepared = prepareMajorCivStrategicPlan(calm.state, fixtureValue(calm.civ).id);
    const frontline = (demands: typeof prepared.forceDemands) => demands.find(demand => demand.role === 'frontline');
    expect(frontline(prepared.forceDemands)).toEqual(frontline(calmPrepared.forceDemands));
    const personality = resolveCivDefinition(state, fixtureValue(civ).civType)!.personality;
    const score = (candidates: ReturnType<typeof generateAIProductionCandidates>, itemId: string) =>
      candidates.find(candidate => candidate.itemId === itemId)?.score;
    expect(score(generateAIProductionCandidates(state, fixtureValue(civ).id, port.id, prepared.forceDemands, personality), 'warrior'))
      .toBe(score(generateAIProductionCandidates(calm.state, fixtureValue(calm.civ).id, calm.port.id, calmPrepared.forceDemands, personality), 'warrior'));

    const result = processNonHumanMajorRound(state, new EventBus());
    const calmResult = processNonHumanMajorRound(calm.state, new EventBus());
    expect(result.planningErrors).toEqual([]);
    expect(fixtureValue(result.state.cities[port.id]).productionQueue).toEqual(fixtureValue(calmResult.state.cities[calm.port.id]).productionQueue);

    // Once that order is funded, the residual land need is met and the galley is the port's next choice.
    const next = generateAIProductionCandidates(result.state, fixtureValue(civ).id, port.id, prepared.forceDemands, personality);
    expect(next[0]?.itemId).toBe('galley');
  });

  it('still raises the land defense when a raider that can take the port stands beside it (#1876)', () => {
    const { state, civ, port } = undefendedPiratePort({ landRaider: true });
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    expect(prepared.portfolio.defensePlansByCityId[port.id]).toBeDefined();
    expect(prepared.forceDemands.find(demand => demand.role === 'frontline')).toMatchObject({
      missing: expect.any(Number),
    });
    expect(prepared.forceDemands.some(demand => demand.role === 'frontline' && demand.priority >= 500 && demand.missing > 0))
      .toBe(true);
  });

  it('does not draft a repel plan against pirates when aiPressure is explicitly off', () => {
    const state = createNewGame(undefined, 'prepared-pirate-dispatch-off', 'small');
    state.settings = { ...state.settings, aiPressure: 'off' };
    const civ = fixtureValue(state.civilizations['ai-1']);
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const shipPosition = { q: anchor.q + 2, r: anchor.r };
    state.units['pirate-ship'] = {
      id: 'pirate-ship', type: 'pirate_frigate', owner: 'pirate-1', position: shipPosition,
      movementPointsLeft: 4, health: 100, experience: 0,
      hasMoved: false, hasActed: false, isResting: false,
    };
    state.pirates = {
      ...state.pirates!,
      factions: {
        'pirate-1': {
          id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'blockading',
          maritimeStage: 3, notoriety: 5, shipIds: ['pirate-ship'],
          headquarters: { kind: 'coastal-enclave', position: shipPosition, integrity: 100, maxIntegrity: 100 },
          tributeByCiv: {}, demandByCiv: {}, contract: null,
          intent: { kind: 'blockade', targetCivId: 'ai-1', targetCityId: civ.cities[0], plannedRound: state.turn },
          transitionGuards: { emittedEventKeys: [] },
        },
      },
    };

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    // #1064: primaryPlan is no longer guaranteed null -- an eligible `expand` candidate
    // can now legitimately win by default when nothing else competes. This test's actual
    // claim, per its title, is narrower: no repel plan against the pirate was drafted.
    expect(prepared.portfolio.primaryPlan?.objective).not.toBe('repel');
  });

  it.each(['explorer', 'standard', 'veteran'] as const)('admits a legal, reachable reported independent city for aggressive Domination pursuit on %s', challenge => {
    const state = createNewGame(undefined, 'prepared-domination-pursuit', 'small');
    state.turn = 10;
    state.opponentChallenge = challenge;
    const civ = owned(state.civilizations, 'ai-1');
    civ.civType = 'rome';
    owned(civ, 'techState').completed = ['espionage-scouting'];
    state.espionage = { ...state.espionage, [civ.id]: { ...createEspionageCivState(), maxSpies: 1 } };
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const targetTile = Object.values(state.map.tiles)
      .filter(tile =>
        hexDistance(anchor, tile.coord) === 1
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    const ownCity = foundCity(civ.id, anchor, state.map, state.idCounters);
    const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
    state.cities[ownCity.id] = ownCity;
    state.cities[targetCity.id] = targetCity;
    civ.cities = [ownCity.id];
    owned(state.civilizations, 'player').cities = [targetCity.id];
    const warrior = createUnit('warrior', civ.id, anchor, state.idCounters);
    warrior.id = 'domination-warrior';
    state.units[warrior.id] = warrior;
    civ.units.push(warrior.id);
    civ.knownCivilizations = ['player'];
    owned(civ, 'visibility').tiles = {
      [hexKey(anchor)]: 'visible',
      [hexKey(targetCity.position)]: 'visible',
    };
    state.dominationIntel = {
      [civ.id]: {
        defeatsByCivId: {},
        reportsByContenderId: {
          player: {
            contenderId: 'player', observedTurn: state.turn, contenderRole: 'independent',
            directVassalIds: [], defeatedCivIds: [],
          },
        },
      },
    };

    const prepared = prepareMajorCivStrategicPlan(state, civ.id);

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: targetCity.id },
      // An aggressive civ is also a personality war target (#1866), so the plan carries both reasons.
      reasonCodes: ['domination-pursuit', 'personality-war'],
    });
    expect(prepared.forceDemands.some(demand => demand.role === 'espionage')).toBe(false);
  });

  it('assembles a counted critical force for a visibly fortified and garrisoned capture target', () => {
    const { state, civ, targetCity } = setupVisibleDefendedCapture('prepared-defended-capture-force');

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: targetCity.id },
      requiredRoles: { capture: 1 },
    });
    // #1934: the frontline count is priced against the seen garrison (`captureForce`), never below two.
    expect(prepared.portfolio.primaryPlan!.requiredRoles.frontline).toBeGreaterThanOrEqual(2);
    const capturePlanId = prepared.portfolio.primaryPlan!.id;
    const frontlineDemand = prepared.forceDemands.find(demand => demand.role === 'frontline');
    const captureDemand = prepared.forceDemands.find(demand => demand.role === 'capture');
    // The visible garrison also creates an urgent home-defense plan. That plan may
    // legitimately take the only warrior first, but the capture operation must still
    // retain its counted shortage in the shared production demand.
    expect(frontlineDemand).toMatchObject({ role: 'frontline' });
    expect(frontlineDemand!.desired).toBeGreaterThanOrEqual(2);
    expect(frontlineDemand!.missing).toBeGreaterThanOrEqual(1);
    expect(frontlineDemand!.sourcePlanIds).toContain(capturePlanId);
    expect(captureDemand?.sourcePlanIds).toContain(capturePlanId);
    expect(prepared.portfolio.primaryPlan?.supportRoles).toBeUndefined();
  });

  it('keeps observed capture-force requirements equally competent on every challenge', () => {
    const asked = (['explorer', 'standard', 'veteran'] as const).map(challenge => {
      const { state, civ, targetCity } = setupVisibleDefendedCapture('prepared-defended-capture-challenges');
      state.opponentChallenge = challenge;
      const plan = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).portfolio.primaryPlan;
      expect(plan).toMatchObject({ objective: 'capture', target: { kind: 'city', id: targetCity.id } });
      return plan!.requiredRoles;
    });

    expect(asked[1]).toEqual(asked[0]);
    expect(asked[2]).toEqual(asked[0]);
  });

  it('requests optional ranged support only when a defended capture target is visibly observed and it is legal to train', () => {
    const { state, civ } = setupVisibleDefendedCapture('prepared-defended-capture-support', {
      archery: true,
    });

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    // #2210: two, because this civ's warriors alone would never wear the garrison down (`captureForce`).
    expect(prepared.portfolio.primaryPlan?.supportRoles).toEqual({ ranged: 2 });
    const rangedDemand = prepared.forceDemands.find(demand => demand.role === 'ranged');
    expect(rangedDemand).toBeDefined();
    expect(rangedDemand!.desired).toBeGreaterThanOrEqual(1);
    expect(rangedDemand!.missing).toBeGreaterThanOrEqual(1);
    expect(rangedDemand!.sourcePlanIds).toContain(prepared.portfolio.primaryPlan!.id);
  });

  it('carries a fortified capture shortage into the real production queue', () => {
    const { state, civ, ownCity, targetCity } = setupVisibleDefendedCapture(
      'prepared-defended-capture-production',
      { garrison: false },
    );
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: targetCity.id },
      requiredRoles: { frontline: 2, capture: 1 },
    });
    // #1934: at war, the civ's only warrior stands in its only city and is held there as its garrison, so the plan
    // is short both frontline soldiers and production owes it two.
    const garrison = fixtureValue(civ).units.find(id => state.units[id]?.type === 'warrior')!;
    expect(prepared.assignments.rejectedByUnitId[garrison]).toEqual(['garrison']);
    expect(prepared.forceDemands.find(demand => demand.role === 'frontline')).toMatchObject({
      desired: 2, assigned: 0, missing: 2,
    });

    const next = applyAIProduction(state, fixtureValue(civ).id, prepared.forceDemands, {
      traits: [], warLikelihood: 0.5, diplomacyFocus: 0.5, expansionDrive: 0.5,
    });

    expect(next.cities[ownCity.id]!.productionQueue[0]).toBe('warrior');
  });

  it('does not retain an incomplete capture plan when no owned city can replenish its critical role', () => {
    const { state, civ, ownCity, targetCity } = setupVisibleDefendedCapture(
      'prepared-cityless-capture-shortfall',
    );
    // The last warrior is a valid operational anchor, but it cannot satisfy the
    // fortified target's second frontline slot and a cityless civ has no production
    // source for that shortage. Catalog trainability alone must not create a plan.
    delete state.cities[ownCity.id];
    fixtureValue(civ).cities = [];

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.portfolio.primaryPlan).not.toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: targetCity.id },
    });
  });

  it('does not size a remembered capture force from a defender first placed while hidden', () => {
    let state = createNewGame(undefined, 'prepared-hidden-capture-defender', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const targetTile = Object.values(state.map.tiles)
      .filter(tile =>
        hexDistance(anchor, tile.coord) === 1
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    const ownCity = foundCity(civ.id, anchor, state.map, state.idCounters);
    const targetCity = foundCity('player', targetTile.coord, state.map, state.idCounters);
    state.cities[ownCity.id] = ownCity;
    state.cities[targetCity.id] = targetCity;
    civ.cities = [ownCity.id];
    owned(state.civilizations, 'player').cities = [targetCity.id];
    civ.knownCivilizations = ['player'];
    ownedDiplomacy(civ).atWarWith = ['player'];
    owned(civ, 'visibility').tiles = {
      [hexKey(anchor)]: 'visible',
      [hexKey(targetCity.position)]: 'visible',
    };
    state = refreshMajorCivIntel(state, civ.id);
    owned(owned(state.civilizations, civ.id), 'visibility').tiles[hexKey(targetCity.position)] = 'fog';
    const hiddenGarrison = createUnit('warrior', 'player', targetCity.position, state.idCounters);
    state.units[hiddenGarrison.id] = hiddenGarrison;
    owned(state.civilizations, 'player').units.push(hiddenGarrison.id);

    const prepared = prepareMajorCivStrategicPlan(state, civ.id);

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'capture',
      target: { kind: 'city', id: targetCity.id },
      requiredRoles: { capture: 1 },
    });
    expect(prepared.portfolio.primaryPlan?.supportRoles).toBeUndefined();
  });

  it('feeds one frontline demand from an earned Domination threat', () => {
    const state = createNewGame({
      civType: 'rome', mapSize: 'small', opponentCount: 4, gameTitle: 'Counterplay', seed: 'prepared-domination-counterplay',
    });
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const ownCity = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[ownCity.id] = ownCity;
    civ.cities = [ownCity.id];
    state.dominationIntel = {
      [civ.id]: {
        defeatsByCivId: {},
        reportsByContenderId: {
          'ai-2': {
            contenderId: 'ai-2', observedTurn: state.turn, contenderRole: 'independent',
            directVassalIds: ['ai-3', 'ai-4'], defeatedCivIds: ['player'],
          },
        },
      },
    };

    const demand = prepareMajorCivStrategicPlan(state, civ.id).forceDemands
      .find(candidate => candidate.sourcePlanIds.includes('domination-threat:ai-2'));

    expect(demand).toMatchObject({ role: 'frontline', priority: 220 });
    expect(demand?.sourcePlanIds).toContain('domination-threat:ai-2');

    // #1693: the reserve is one free frontline unit, not one more every round.
    const seed = { role: 'frontline' as const, sourceId: 'domination-threat:ai-2', priority: 220 };
    expect(dominationCounterplayDemandSeeds(seed, 0)).toEqual([{ ...seed, desired: 1, assigned: 0 }]);
    expect(dominationCounterplayDemandSeeds(seed, 3)).toEqual([{ ...seed, desired: 1, assigned: 1 }]);
    expect(dominationCounterplayDemandSeeds(null, 3)).toEqual([]);
  });
});

describe('incrementalDemandSeed', () => {
  it('asks for one when the civilization owns none', () => {
    expect(incrementalDemandSeed('worker', 'worker-infrastructure', 40, 0, 4))
      .toEqual([{
        role: 'worker',
        sourceId: 'worker-infrastructure',
        priority: 40,
        desired: 1,
        assigned: 0,
      }]);
  });

  it('asks for exactly one MORE, never the whole gap', () => {
    expect(incrementalDemandSeed('worker', 'worker-infrastructure', 40, 1, 4))
      .toEqual([{
        role: 'worker',
        sourceId: 'worker-infrastructure',
        priority: 40,
        desired: 2,
        assigned: 1,
      }]);
  });

  it('is satisfied at the cap', () => {
    const [seed] = incrementalDemandSeed('settlement', 'objective-readiness', 90, 1, 1);
    expect(seed).toMatchObject({ desired: 1, assigned: 1 });
  });

  it('returns nothing when already over cap, never a negative shortfall', () => {
    expect(incrementalDemandSeed('worker', 'worker-infrastructure', 40, 3, 2)).toEqual([]);
  });

  it('always merges to a missing of 0 or 1, for every owned/cap pair', () => {
    for (let owned = 0; owned <= 6; owned++) {
      for (let cap = 0; cap <= 6; cap++) {
        const merged = mergePreparedForceDemands(
          [],
          incrementalDemandSeed('worker', 'worker-infrastructure', 40, owned, cap),
        );
        const missing = merged.find(entry => entry.role === 'worker')?.missing ?? 0;
        expect(missing, `owned=${owned} cap=${cap}`).toBeGreaterThanOrEqual(0);
        expect(missing, `owned=${owned} cap=${cap}`).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('#1064 bounded force demands', () => {
  it('demands one worker when a civilization owns none', () => {
    const state = createNewGame(undefined, 'demand-worker-none', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);   // found exactly one city; a cityless civ has no worker cap
    for (const unitId of [...fixtureValue(civ).units]) {
      if (state.units[unitId]?.type === 'worker') {
        delete state.units[unitId];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== unitId);
      }
    }

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'worker');

    expect(demand).toMatchObject({ missing: 1, priority: 40 });
  });

  it('stops demanding workers once the city-count cap is met', () => {
    const state = createNewGame(undefined, 'demand-worker-capped', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);   // found exactly one city -> cap 1
    const home = state.cities[fixtureValue(civ).cities[0]!]!;
    // One city -> cap 1. Give it one worker.
    const existing = fixtureValue(civ).units.filter(id => state.units[id]?.type === 'worker');
    for (const extra of existing.slice(1)) {
      delete state.units[extra];
      fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== extra);
    }
    if (existing.length === 0) {
      const worker = createUnit('worker', fixtureValue(civ).id, home.position, state.idCounters);
      state.units[worker.id] = worker;
      fixtureValue(civ).units.push(worker.id);
    }

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'worker');

    expect(demand?.missing ?? 0).toBe(0);
  });

  it('never demands more workers than WORKER_SOFT_CAP however many cities it holds', () => {
    const state = createNewGame(undefined, 'demand-worker-softcap', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, WORKER_SOFT_CAP + 3);

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'worker');

    expect(fixtureValue(civ).cities.length).toBeGreaterThan(WORKER_SOFT_CAP);
    expect(demand?.desired ?? 0).toBeLessThanOrEqual(WORKER_SOFT_CAP);
  });

  // #1480: the buyer half of the commerce pipeline (rank a known seller, price the route, write
  // standing orders, load at the supplier) was fully wired but unreachable, because no AI demand
  // ever asked production for a trade unit -- `idleCaravans` was always empty. Measured on
  // `lh-late-era-medium`: zero AI civs owned a trade unit in 750 civ-round samples.
  describe('#1480 bounded trader demand', () => {
    /** One city whose active head needs `iron` the civ cannot get, plus trade partners. */
    function tradeNeedFixture(
      seed: string,
      options: { head?: string | null; partners?: readonly string[] } = {},
    ): GameState {
      const state = createNewGame(undefined, seed, 'small');
      const civ = owned(state.civilizations, 'ai-1');
      addSpacedCities(state, fixtureValue(civ).id, 0);       // exactly one AI city
      addSpacedCities(state, 'player', 0);     // a partner that holds territory
      if (!fixtureValue(civ).techState.completed.includes('trade-routes')) {
        owned(fixtureValue(civ), 'techState').completed = [...fixtureValue(civ).techState.completed, 'trade-routes'];
      }
      for (const tile of Object.values(owned(state, 'map').tiles)) {
        if (tile.resource === 'iron') tile.resource = null;
      }
      const head = options.head === undefined ? 'steel_mill' : options.head;
      if (head) owned(state.cities, fixtureValue(civ).cities[0]!).productionQueue = [head];
      const partners = options.partners ?? ['player'];
      for (const partner of partners) {
        const treaty = {
          type: 'trade_agreement' as const,
          civA: partner,
          civB: fixtureValue(civ).id,
          turnsRemaining: -1,
        };
        ownedDiplomacy(owned(state.civilizations, partner)).treaties.push(treaty);
        ownedDiplomacy(fixtureValue(civ)).treaties.push({ ...treaty });
      }
      return state;
    }

    const tradeDemand = (state: GameState) => prepareMajorCivStrategicPlan(state, fixtureValue(state.civilizations['ai-1']).id)
      .forceDemands.find(entry => entry.role === 'trade');

    it('asks for one trader when a production head is material-blocked and a partner is permitted', () => {
      const state = tradeNeedFixture('trade-demand-need');

      expect(tradeDemand(state)).toMatchObject({
        role: 'trade',
        desired: 1,
        assigned: 0,
        missing: 1,
      });
    });

    it('never asks for a trader when no production head is material-blocked', () => {
      const state = tradeNeedFixture('trade-demand-no-need', { head: null });

      expect(tradeDemand(state)).toBeUndefined();
    });

    it('never asks for a trader without a permitted partner', () => {
      const state = tradeNeedFixture('trade-demand-no-partner', { partners: [] });

      expect(tradeDemand(state)).toBeUndefined();
    });

    it('stops asking once the city-count cap is met', () => {
      const state = tradeNeedFixture('trade-demand-capped');
      const civ = owned(state.civilizations, 'ai-1');
      // One city -> cap is one trader.
      const city = state.cities[fixtureValue(civ).cities[0]!]!;
      const trader = createUnit('merchant_wagon', fixtureValue(civ).id, city.position, state.idCounters);
      state.units[trader.id] = trader;
      fixtureValue(civ).units.push(trader.id);

      const demand = tradeDemand(state);

      expect(demand?.missing ?? 0).toBe(0);
      expect(demand?.desired ?? 0).toBeLessThanOrEqual(1);
    });

    it('never asks for more traders than the per-cities ceiling however many cities it holds', () => {
      const state = tradeNeedFixture('trade-demand-softcap');
      const civ = owned(state.civilizations, 'ai-1');
      addSpacedCities(state, fixtureValue(civ).id, TRADE_ROUTES_PER_CITIES * 2);

      const demand = tradeDemand(state);

      expect(fixtureValue(civ).cities.length).toBeGreaterThan(TRADE_ROUTES_PER_CITIES);
      expect(demand?.desired ?? 0).toBeLessThanOrEqual(
        Math.ceil(fixtureValue(civ).cities.length / TRADE_ROUTES_PER_CITIES),
      );
    });

    it('turns the demand into a real trade-unit production candidate, and only with the demand', () => {
      const state = tradeNeedFixture('trade-demand-candidate');
      const civ = owned(state.civilizations, 'ai-1');
      const cityId = civ.cities[0]!;
      const personality = {
        traits: ['trader' as const], warLikelihood: 0.2, diplomacyFocus: 0.5, expansionDrive: 0.5,
      };
      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      const tradeCandidates = (demands: typeof prepared.forceDemands) =>
        generateAIProductionCandidates(state, civ.id, cityId, demands, personality)
          .filter(candidate => candidate.roles.includes('trade'));

      // Conjunctive: the demand alone is not enough -- production must also offer a trainable
      // trade unit -- and the unit alone is not enough, or the AI would produce traders forever.
      expect(tradeCandidates(prepared.forceDemands).length).toBeGreaterThan(0);
      expect(tradeCandidates([])).toHaveLength(0);
    });
  });

  it('re-opens a readiness demand only while the civilization owns no unit of that role', () => {
    // This MUST be built so a readiness demand is guaranteed to exist. A peaceful
    // fresh civ often produces no objective candidates at all, in which case
    // `choice.demands` is empty and a filter-then-assert test passes vacuously
    // while proving nothing.
    const state = createNewGame(undefined, 'demand-readiness-frontline', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);           // ai-1 needs a city to place the warrior in
    addSpacedCities(state, 'player', 0);         // player needs a city to be a capture target
    fixtureValue(civ).knownCivilizations = ['player'];
    ownedDiplomacy(fixtureValue(civ)).atWarWith = ['player'];
    // Reveal the enemy capital so a capture candidate (frontline + capture) exists.
    const enemyCity = state.cities[fixtureValue(state.civilizations.player).cities[0]!]!;
    for (const coord of mapHexesInRange(state.map, enemyCity.position, 2)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    // Strip every combat unit so `frontline` is genuinely unowned.
    for (const unitId of [...fixtureValue(civ).units]) {
      if (UNIT_DEFINITIONS[state.units[unitId]!.type].strength > 0) {
        delete state.units[unitId];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== unitId);
      }
    }

    const readiness = (demands: ReturnType<typeof prepareMajorCivStrategicPlan>['forceDemands']) =>
      demands.find(entry =>
        entry.role === 'capture' && entry.sourcePlanIds.includes('objective-readiness'));

    const before = readiness(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands);
    // Fails loudly rather than vacuously if the fixture produced no candidate.
    expect(before?.missing).toBe(1);

    const warrior = createUnit(
      'warrior', fixtureValue(civ).id, state.cities[fixtureValue(civ).cities[0]!]!.position, state.idCounters,
    );
    state.units[warrior.id] = warrior;
    fixtureValue(civ).units.push(warrior.id);

    const after = readiness(prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands);
    expect(after?.missing ?? 0).toBe(0);
  });
});

// createNewGame stands a civ's first settler wherever its start was. A fixture that rebuilds the map around a city of its
// own puts that settler beside the city (a settler the city trained) or removes it, so it is not stranded on the rest of
// the generated map, where expansion now measures from it (#1934).
function standStartSettlers(state: GameState, civId: string, at: HexCoord | null): void {
  const civ = owned(state.civilizations, civId);
  for (const unitId of [...civ.units]) {
    const unit = owned(state.units, unitId);
    if (unit?.type !== 'settler') continue;
    if (at) unit.position = { ...at };
    else delete state.units[unitId];
  }
  civ.units = civ.units.filter(unitId => state.units[unitId]);
}

describe('#1064 expand objective candidates', () => {
  it('never targets a site within MIN_CITY_CENTER_DISTANCE of the civilization\'s OWN city', () => {
    // Regression: perception.knownCities is built ONLY from OTHER civs' cities the
    // actor has observed -- the actor's own city lives separately in
    // perception.ownCities. Omitting it from the belief layer's exclusion set let a
    // site one tile from the civ's own capital win as "best" (nothing else competed
    // in the small fog bubble around a fresh city), which is always illegal and
    // permanently froze the assigned settler once it arrived.
    //
    // This test deliberately does NOT use addSpacedCities' broad radius-8 visibility
    // reveal (added for Task 3/4's tests, which need a wide known area) -- with that
    // much visible, many legitimate distant sites compete and the highest-scoring one
    // can incidentally already clear MIN_CITY_CENTER_DISTANCE regardless of whether the
    // own-city exclusion is applied, silently failing to catch this exact bug. Real
    // city vision is a fixed radius 2 (`fog-of-war.ts`'s updateVisibility), which is
    // entirely inside MIN_CITY_CENTER_DISTANCE=4 -- so a fresh city's own immediate
    // neighbourhood is the ONLY area visible, forcing the belief layer to consider (and,
    // pre-fix, wrongly accept) a site adjacent to its own capital.
    const state = createNewGame(undefined, 'expand-excludes-own-city', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const startingPosition = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const home = foundCity(civ.id, startingPosition, state.map, state.idCounters);
    state.cities[home.id] = home;
    civ.cities.push(home.id);
    owned(civ, 'visibility').tiles = {};
    for (const coord of mapHexesInRange(state.map, home.position, 2)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }

    const prepared = prepareMajorCivStrategicPlan(state, civ.id);
    const expandCandidate = prepared.traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    // With only a radius-2 bubble visible around the capital, a legal site (>= distance
    // 4 away) genuinely cannot exist -- so the correct, fixed behaviour is NO expand
    // candidate at all. This assertion IS the regression pin: pre-fix, the adjacent
    // (illegal) tile was wrongly accepted as a candidate here.
    expect(expandCandidate).toBeUndefined();
  });

  it('demands a settler when a cityless civilization has nowhere to put one yet', () => {
    // createNewGame starts every civ cityless (settler + warrior only) -- this IS
    // the real turn-1 state, not a contrived one. Anchors fall back to unit positions.
    const state = createNewGame(undefined, 'expand-demand-settler', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    for (const unitId of [...fixtureValue(civ).units]) {
      if (state.units[unitId]?.type === 'settler') {
        delete state.units[unitId];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== unitId);
      }
    }

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'settlement');

    expect(demand).toMatchObject({ missing: 1, priority: 90 });
    expect(demand?.sourcePlanIds).toContain('objective-readiness');
  });

  it('stops demanding a settler once one is alive', () => {
    const state = createNewGame(undefined, 'expand-settler-alive', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);
    const home = state.cities[fixtureValue(civ).cities[0]!]!;
    const settler = createUnit('settler', fixtureValue(civ).id, home.position, state.idCounters);
    state.units[settler.id] = settler;
    fixtureValue(civ).units.push(settler.id);

    const demand = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).forceDemands
      .find(entry => entry.role === 'settlement');

    expect(demand?.missing ?? 0).toBe(0);
  });

  it('makes the expand candidate eligible once a settler exists', () => {
    // Asserted on ELIGIBILITY, not on winning primaryPlan. Whether expand outranks a
    // resource candidate depends on map scoring, so asserting `primaryPlan.objective
    // === 'expand'` would be flaky, and wrapping the assertion in an `if` would make
    // it pass vacuously -- which proves nothing.
    const state = createNewGame(undefined, 'expand-assigns-settler', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);
    const home = state.cities[fixtureValue(civ).cities[0]!]!;
    // createNewGame starts every civ WITH a settler already -- strip it so
    // "withoutSettler" is genuinely enforced rather than assumed.
    for (const unitId of [...fixtureValue(civ).units]) {
      if (state.units[unitId]?.type === 'settler') {
        delete state.units[unitId];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== unitId);
      }
    }

    const withoutSettler = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    expect(withoutSettler?.eligible).toBe(false);

    const settler = createUnit('settler', fixtureValue(civ).id, home.position, state.idCounters);
    state.units[settler.id] = settler;
    fixtureValue(civ).units.push(settler.id);

    const withSettler = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    expect(withSettler?.eligible).toBe(true);
  });

  it('emits exactly one expand candidate however many sites qualify', () => {
    const state = createNewGame(undefined, 'expand-single-candidate', 'small');
    const civ = owned(state.civilizations, 'ai-1');

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const expandIds = (prepared.traces.find(entry => entry.decision === 'objective')
      ?.candidates ?? []).filter(candidate => candidate.id.startsWith('expand:'));

    // `toBe(1)`, never `toBeLessThanOrEqual(1)` -- the latter passes at zero and would
    // hide a generator that emits nothing at all.
    //
    // If this fails with 0, this seed's map has no legal site within
    // EXPANSION_SEARCH_RADIUS of the capital. Pick a different seed; do NOT relax the
    // assertion to `<= 1`.
    expect(expandIds).toHaveLength(1);
  });

  it('keeps the objective trace inside the 12-candidate ceiling under load', () => {
    // assertLegalChoices in the long-horizon fixture HARD THROWS above 12, and the
    // trace carries EVERY analysed candidate. At peace there are no capture
    // candidates at all, so a peaceful fixture would pass this trivially -- the civ
    // must be at war with everyone, with the whole map revealed, to create real load.
    const state = createNewGame(undefined, 'expand-trace-ceiling', 'small');
    const allCivIds = Object.keys(state.civilizations);
    for (const civ of ownedAll(state.civilizations)) {
      civ.knownCivilizations = allCivIds.filter(id => id !== civ.id);
      ownedDiplomacy(civ).atWarWith = allCivIds.filter(id => id !== civ.id);
      for (const key of Object.keys(state.map.tiles)) owned(civ, 'visibility').tiles[key] = 'visible';
    }

    for (const civId of allCivIds) {
      if (state.civilizations[civId]!.isHuman) continue;
      const trace = prepareMajorCivStrategicPlan(state, civId).traces
        .find(entry => entry.decision === 'objective');
      expect(trace?.candidates.length ?? 0, civId).toBeLessThanOrEqual(12);
    }
  });

  it('produces no expand candidate at the expansion soft cap', () => {
    const state = createNewGame(undefined, 'expand-soft-cap', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    // Past any soft cap (the maximum is 6), on real, legally spaced tiles. Founded
    // FIRST so civ.cities[0] exists below -- `addSpacedCities` is the helper added to
    // this same file in Task 3 Step 1.
    addSpacedCities(state, fixtureValue(civ).id, 8);
    const settler = createUnit(
      'settler', fixtureValue(civ).id, state.cities[fixtureValue(civ).cities[0]!]!.position, state.idCounters,
    );
    state.units[settler.id] = settler;
    fixtureValue(civ).units.push(settler.id);

    const trace = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).traces
      .find(entry => entry.decision === 'objective');

    expect((trace?.candidates ?? []).some(c => c.id.startsWith('expand:'))).toBe(false);
  });

  it('still names a settling site for a settler the civ already owns at the soft cap, without an expand objective (#1934)', () => {
    // lh-standard-small: the AI-played seat reached its cap holding a settler, and with no expand candidate the side
    // settlement had no site, so the settler stood in a city for 230 rounds. The cap stops settler demand, not the
    // use of one already owned.
    const state = createNewGame(undefined, 'expand-soft-cap', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 6);
    for (const id of fixtureValue(civ).units.filter(id => state.units[id]?.type === 'settler')) delete state.units[id];
    fixtureValue(civ).units = fixtureValue(civ).units.filter(id => state.units[id] !== undefined);
    const withoutSettler = prepareMajorCivStrategicPlan(structuredClone(state), fixtureValue(civ).id);
    expect(withoutSettler.settlementSite).toBeNull();

    const settler = createUnit('settler', fixtureValue(civ).id, state.cities[fixtureValue(civ).cities[0]!]!.position, state.idCounters);
    state.units[settler.id] = settler;
    fixtureValue(civ).units.push(settler.id);
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(prepared.settlementSite).not.toBeNull();
    const trace = prepared.traces.find(entry => entry.decision === 'objective');
    expect((trace?.candidates ?? []).some(candidate => candidate.id.startsWith('expand:'))).toBe(false);
    expect(prepared.forceDemands.some(demand => demand.role === 'settlement')).toBe(false);
  });

  it('names no expand site the civ can reach only through another civ\'s unit it can see (#1934)', () => {
    const state = createNewGame(undefined, 'expand-single-candidate', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const expandId = (current: GameState) => prepareMajorCivStrategicPlan(current, fixtureValue(civ).id).traces
      .find(entry => entry.decision === 'objective')?.candidates.find(entry => entry.id.startsWith('expand:'))?.id;
    const before = expandId(structuredClone(state));
    expect(before).toBeDefined();
    const [q, r] = before!.slice('expand:region:settle:'.length).split(',').map(Number);
    const site = { q: q!, r: r! };
    // A stranger's scout stands on the site itself; the civ sees it, so it is skipped while it stands there.
    const otherId = Object.keys(state.civilizations).find(id => id !== fixtureValue(civ).id)!;
    const scout = createUnit('scout', otherId, site, state.idCounters);
    state.units[scout.id] = scout;
    owned(state.civilizations, otherId).units.push(scout.id);
    owned(civ, 'visibility').tiles[hexKey(site)] = 'visible';

    const after = expandId(state);
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
  });

  it('names no expand site on a barbarian camp the civ has explored, even out of sight (#1934)', () => {
    const state = createNewGame(undefined, 'expand-single-candidate', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const expandId = (current: GameState) => prepareMajorCivStrategicPlan(current, fixtureValue(civ).id).traces
      .find(entry => entry.decision === 'objective')?.candidates.find(entry => entry.id.startsWith('expand:'))?.id;
    const before = expandId(structuredClone(state));
    expect(before).toBeDefined();
    const [q, r] = before!.slice('expand:region:settle:'.length).split(',').map(Number);
    const site = { q: q!, r: r! };
    // A settler may never enter a camp's tile, so a site on one is refused at its last step every round
    // (lh-standard-small: an ai-2 settler, rounds 121-132). The civ remembers a camp it has seen, like a city.
    state.barbarianCamps['site-camp'] = { id: 'site-camp', position: site, strength: 3, spawnCooldown: 5 };
    owned(civ, 'visibility').tiles[hexKey(site)] = 'fog';

    const after = expandId(state);
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
  });

  it('makes an otherwise-unreachable expand candidate eligible once a sea crossing exists (#1066)', () => {
    function setTerrain(coord: HexCoord, terrain: TerrainType, regionKey: string | undefined) {
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord,
        terrain,
        elevation: existing?.elevation ?? 'lowland',
        resource: existing?.resource ?? null,
        improvement: existing?.improvement ?? 'none',
        owner: existing?.owner ?? null,
        improvementTurnsLeft: existing?.improvementTurnsLeft ?? 0,
        hasRiver: existing?.hasRiver ?? false,
        wonder: existing?.wonder ?? null,
        regionKey,
      };
    }

    const state = createNewGame(undefined, 'amphibious-expand-eligible', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const home = foundCity(fixtureValue(civ).id, { q: 15, r: 15 }, state.map, state.idCounters);
    state.cities[home.id] = home;
    fixtureValue(civ).cities.push(home.id);
    standStartSettlers(state, fixtureValue(civ).id, home.position);

    // Give the city's own tile a regionKey that exists NOWHERE else on the
    // real generated map. Without this, `findRegionCrossings` -- correctly,
    // by design -- also treats every other real tile still tagged with the
    // map's original regionKey (e.g. 'continent-0', likely most of the map)
    // as a valid seed, including ones the moat below has physically cut off
    // from the city. `regionKey` is meant to be a static, precomputed fact
    // about real connectivity; hand-editing terrain around one city without
    // relabeling it is what breaks that invariant, not a bug in the BFS.
    const homeTerrain = state.map.tiles[hexKey(home.position)]?.terrain ?? 'grassland';
    setTerrain(home.position, homeTerrain, 'test-origin-region');

    // Seal the city off with a full disc of open water out to radius 3 --
    // topologically, any path from inside to outside this disc must cross
    // it, so whatever terrain the real generated map happens to have
    // elsewhere cannot accidentally provide a land route around it. (A thin
    // one-tile ring is NOT enough: real land immediately past the ring
    // would share the city's own regionKey too widely -- see above.)
    for (const coord of mapHexesInRange(state.map, home.position, 3)) {
      if (hexKey(coord) === hexKey(home.position)) continue;
      setTerrain(coord, 'coast', undefined);
    }

    // A legal, positively-scored expansion site on a distinct landmass,
    // hexDistance 6 away (within EXPANSION_SEARCH_RADIUS=8, past
    // MIN_CITY_CENTER_DISTANCE=4), reachable only by sea.
    const targetCenter = { q: home.position.q + 6, r: home.position.r };
    for (const coord of mapHexesInRange(state.map, targetCenter, 2)) {
      setTerrain(coord, 'grassland', 'test-target-region');
    }

    owned(civ, 'visibility').tiles = {};
    for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }

    const withoutTransport = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const expandCandidate = withoutTransport.traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));

    // Pre-#1066: this candidate never even appears in the trace -- the
    // land-only travel resolver marks it Infinity/unreachable and
    // `bestExpand` in `objectiveCandidates` filters it out entirely before
    // it's ever added to the candidate list. Post-#1066: it's present (with
    // a real, finite composed travel time), but not yet ELIGIBLE -- it now
    // demands a transport the civ doesn't own yet, exactly like #1064's own
    // settlement-demand pattern above.
    expect(expandCandidate).toBeDefined();
    expect(expandCandidate?.eligible).toBe(false);
    const transportDemand = withoutTransport.forceDemands.find(entry => entry.role === 'transport');
    expect(transportDemand).toMatchObject({ missing: 1, priority: 90 });

    // Once the civ actually has a transport, the same candidate becomes
    // eligible -- the whole loop (reachability -> demand -> eligibility)
    // closes, mirroring "makes the expand candidate eligible once a settler
    // exists" above.
    const transport = createUnit('transport', fixtureValue(civ).id, home.position, state.idCounters);
    state.units[transport.id] = transport;
    fixtureValue(civ).units.push(transport.id);

    const withTransport = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const eligibleExpandCandidate = withTransport.traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    expect(eligibleExpandCandidate?.eligible).toBe(true);
  });

  it('routes an expansion from where the settler stands, not from the nearest city (#1934)', () => {
    // lh-standard-medium: the player held a city on a second landmass, so a site there counted as reachable over land
    // from that city, with no crossing. Its only settler stood on the first landmass; ordered to walk there, it found no
    // route, every round for 130 rounds.
    function setTerrain(state: GameState, coord: HexCoord, terrain: TerrainType, regionKey: string | undefined) {
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord, terrain, elevation: existing?.elevation ?? 'lowland', resource: existing?.resource ?? null,
        improvement: existing?.improvement ?? 'none', owner: existing?.owner ?? null,
        improvementTurnsLeft: existing?.improvementTurnsLeft ?? 0, hasRiver: existing?.hasRiver ?? false,
        wonder: existing?.wonder ?? null, regionKey,
      };
    }
    const build = (settlerOnTarget: boolean) => {
      const state = createNewGame(undefined, 'expand-from-settler', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);
      // A sealed home island (the same construction as the #1066 test above) and a second landmass east of it.
      setTerrain(state, home.position, state.map.tiles[hexKey(home.position)]?.terrain ?? 'grassland', 'test-origin-region');
      for (const coord of mapHexesInRange(state.map, home.position, 3)) {
        if (hexKey(coord) !== hexKey(home.position)) setTerrain(state, coord, 'coast', undefined);
      }
      const targetCenter = { q: home.position.q + 8, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, targetCenter, 4)) setTerrain(state, coord, 'grassland', 'test-target-region');
      const colony = foundCity(civ.id, { q: home.position.q + 11, r: home.position.r }, state.map, state.idCounters);
      state.cities[colony.id] = colony;
      civ.cities.push(colony.id);
      const settler = createUnit('settler', civ.id, settlerOnTarget ? { q: home.position.q + 6, r: home.position.r + 1 } : home.position, state.idCounters);
      const transport = createUnit('transport', civ.id, home.position, state.idCounters);
      for (const unit of [settler, transport]) {
        state.units[unit.id] = unit;
        civ.units.push(unit.id);
      }
      owned(civ, 'visibility').tiles = {};
      for (const city of [home, colony]) {
        for (const coord of mapHexesInRange(state.map, city.position, EXPANSION_SEARCH_RADIUS)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }
      return { state, civId: civ.id };
    };

    const fromIsland = build(false);
    const prepared = prepareMajorCivStrategicPlan(fromIsland.state, fromIsland.civId);
    const primary = prepared.assignments.portfolio.primaryPlan;
    expect(primary?.objective).toBe('expand');
    const site = primary?.target.kind === 'region' ? primary.target.anchor : undefined;
    expect(site && fromIsland.state.map.tiles[hexKey(site)]?.regionKey).toBe('test-target-region');
    expect(prepared.primaryCrossing).toBeDefined();
    expect(fromIsland.state.map.tiles[hexKey(prepared.primaryCrossing!.embarkTile)]?.regionKey).toBe('test-origin-region');

    // Control: the same settler already on the second landmass walks there; it needs no crossing.
    const onTarget = build(true);
    const walking = prepareMajorCivStrategicPlan(onTarget.state, onTarget.civId);
    expect(walking.assignments.portfolio.primaryPlan?.objective).toBe('expand');
    expect(walking.primaryCrossing).toBeUndefined();
  });

  describe('a settler only for a site it can reach (#1934)', () => {
    function setTerrain(state: GameState, coord: HexCoord, terrain: TerrainType, regionKey: string | undefined) {
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord, terrain, elevation: existing?.elevation ?? 'lowland', resource: existing?.resource ?? null,
        improvement: existing?.improvement ?? 'none', owner: existing?.owner ?? null,
        improvementTurnsLeft: existing?.improvementTurnsLeft ?? 0, hasRiver: existing?.hasRiver ?? false,
        wonder: existing?.wonder ?? null, regionKey,
      };
    }
    /** A home island west of a coastal city, sea out to radius 4, and land across the water to the east. */
    function islandCiv(seed: string) {
      const state = createNewGame(undefined, seed, 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);
      standStartSettlers(state, civ.id, null);
      for (const coord of mapHexesInRange(state.map, home.position, 4)) {
        const land = mapDistance(state.map, coord, home.position) <= 2 && coord.q <= home.position.q;
        setTerrain(state, coord, land ? 'grassland' : 'coast', land ? 'test-origin-region' : undefined);
      }
      for (const coord of mapHexesInRange(state.map, { q: 22, r: 15 }, 2)) setTerrain(state, coord, 'grassland', 'test-target-region');
      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      return { state, civ, home };
    }
    const settlerDemand = (prepared: ReturnType<typeof prepareMajorCivStrategicPlan>) =>
      prepared.forceDemands.find(demand => demand.role === 'settlement');

    it('orders no settler for a site across water while a plan the expansion cannot displace holds the slot', () => {
      // lh-standard-medium: the player's seat trained a settler for a site across the sea while a capture held the one
      // primary slot at three times the expansion's score, and the settler waited in its capital for 150 rounds.
      const { state, civ, home } = islandCiv('crossing-settler-outranked');
      const warrior = createUnit('warrior', civ.id, home.position, state.idCounters);
      state.units[warrior.id] = warrior;
      civ.units.push(warrior.id);
      const campAt = { q: home.position.q - 2, r: home.position.r };
      state.barbarianCamps = { 'home-camp': { id: 'home-camp', position: campAt, strength: 1, spawnCooldown: 5 } };

      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      expect(prepared.assignments.portfolio.primaryPlan?.objective).toBe('repel');
      const expand = prepared.traces.find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));
      expect(expand).toBeDefined();
      expect(settlerDemand(prepared)?.missing ?? 0).toBe(0);
    });

    it('orders the settler when nothing holds the slot (control)', () => {
      const { state, civ } = islandCiv('crossing-settler-free-slot');
      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      expect(prepared.assignments.portfolio.primaryPlan).toBeNull();
      expect(settlerDemand(prepared)).toMatchObject({ missing: 1 });
    });

    it('finds a site around a settler standing beyond the reach of its cities', () => {
      // lh-standard-medium: a settler landed on its site and found a rival city three tiles away. Sites were sought only
      // around the civ's cities, so it saw none on the island it stood on and waited there for 80 rounds.
      const { state, civ } = islandCiv('stranded-settler');
      const farCenter = { q: 27, r: 22 };
      for (const coord of mapHexesInRange(state.map, farCenter, 4)) {
        const land = mapDistance(state.map, coord, farCenter) <= 2;
        setTerrain(state, coord, land ? 'grassland' : 'coast', land ? 'test-far-region' : undefined);
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }
      const settler = createUnit('settler', civ.id, { q: farCenter.q - 1, r: farCenter.r }, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);
      expect(mapDistance(state.map, farCenter, { q: 15, r: 15 })).toBeGreaterThan(EXPANSION_SEARCH_RADIUS + 2);

      const prepared = prepareMajorCivStrategicPlan(state, civ.id);
      const primary = prepared.assignments.portfolio.primaryPlan;
      const site = primary?.objective === 'expand' && primary.target.kind === 'region'
        ? primary.target.anchor
        : prepared.settlementSite?.anchor;
      expect(site && state.map.tiles[hexKey(site)]?.regionKey).toBe('test-far-region');
    });
  });

  it('drops a sea crossing no port of the civ could launch a hull for (#1866)', () => {
    // Persia in lh-late-era-medium: a resource across the sea from a shore it knew, but no port on water it knew
    // reached that shore. The plan held the primary slot for 100+ rounds and its demand trained hulls that could
    // never sail. Here the same sealed island as the #1066 case, except the city's own ring is land: no port at all.
    function setTerrain(coord: HexCoord, terrain: TerrainType, regionKey: string | undefined) {
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord,
        terrain,
        elevation: existing?.elevation ?? 'lowland',
        resource: existing?.resource ?? null,
        improvement: existing?.improvement ?? 'none',
        owner: existing?.owner ?? null,
        improvementTurnsLeft: existing?.improvementTurnsLeft ?? 0,
        hasRiver: existing?.hasRiver ?? false,
        wonder: existing?.wonder ?? null,
        regionKey,
      };
    }

    const state = createNewGame(undefined, 'amphibious-expand-eligible', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const home = foundCity(fixtureValue(civ).id, { q: 15, r: 15 }, state.map, state.idCounters);
    state.cities[home.id] = home;
    fixtureValue(civ).cities.push(home.id);
    standStartSettlers(state, fixtureValue(civ).id, home.position);
    for (const coord of mapHexesInRange(state.map, home.position, 3)) {
      setTerrain(coord, 'coast', undefined);
    }
    for (const coord of mapHexesInRange(state.map, home.position, 1)) {
      setTerrain(coord, 'grassland', 'test-origin-region');
    }
    const targetCenter = { q: home.position.q + 6, r: home.position.r };
    for (const coord of mapHexesInRange(state.map, targetCenter, 2)) {
      setTerrain(coord, 'grassland', 'test-target-region');
    }
    owned(civ, 'visibility').tiles = {};
    for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }

    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const expandCandidate = prepared.traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    expect(expandCandidate).toBeUndefined();
    expect(prepared.forceDemands.find(entry => entry.role === 'transport')?.missing ?? 0).toBe(0);
  });

  describe('#1107 — coastal-access recovery bias', () => {
    function setTerrain(state: GameState, coord: HexCoord, terrain: TerrainType) {
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord,
        terrain,
        elevation: existing?.elevation ?? 'lowland',
        resource: existing?.resource ?? null,
        improvement: existing?.improvement ?? 'none',
        owner: existing?.owner ?? null,
        improvementTurnsLeft: existing?.improvementTurnsLeft ?? 0,
        hasRiver: existing?.hasRiver ?? false,
        wonder: existing?.wonder ?? null,
      };
    }

    // Shared geometry for both tests below: a home city at a fixed absolute
    // position (avoids any real-map-generation wrap/edge risk, same
    // convention as the #1066 test above), an inland site with strictly
    // better raw terrain (all grassland) and a coastal site with strictly
    // worse raw terrain (plains, plus one ocean neighbour making it
    // isPositionCoastal) -- both hexDistance 6 from home (legal, within
    // EXPANSION_SEARCH_RADIUS).
    function buildGeometry(state: GameState, civId: string) {
      const home = foundCity(civId, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      owned(state.civilizations, civId).cities.push(home.id);

      // Blanket the ENTIRE search+scoring area with a neutral, non-coastal
      // terrain first -- otherwise real map-generated ocean/coast elsewhere
      // in this radius could itself pass isPositionCoastal and win the bias
      // instead of the deliberately-constructed coastalAnchor site below.
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)) {
        setTerrain(state, coord, 'desert');
      }
      // #1107 -- a real generated map can place a minor civ (city-state)
      // anywhere, including inside this test's controlled area. Since
      // getKnownExpansionSites' legality filter now correctly excludes sites
      // too close to a visible minor-civ city (the exact bug this describe
      // block's later "drops a committed target" test covers), a coincidental
      // real minor civ here would silently disqualify a deliberately-placed
      // site and make this fixture's own geometry assumptions wrong. Remove
      // any minor civ inside the controlled radius so only the terrain this
      // test actually sets up determines the outcome.
      for (const [minorCivId, minorCiv] of Object.entries(state.minorCivs)) {
        const city = state.cities[minorCiv.cityId];
        if (city && mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)
          .some(coord => hexKey(coord) === hexKey(city.position))) {
          delete state.cities[minorCiv.cityId];
          delete state.minorCivs[minorCivId];
        }
      }

      const inlandAnchor: HexCoord = { q: home.position.q + 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, inlandAnchor, 2)) {
        setTerrain(state, coord, 'grassland');
      }

      const coastalAnchor: HexCoord = { q: home.position.q - 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, coastalAnchor, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: coastalAnchor.q, r: coastalAnchor.r - 1 }, 'ocean');

      const civ = owned(state.civilizations, civId);
      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }

      return { home, inlandAnchor, coastalAnchor };
    }

    it('promotes the coastal site over a better-terrain inland one when the civ has no coastal city', () => {
      const state = createNewGame(undefined, 'coastal-recovery-bias-on', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const { home, coastalAnchor } = buildGeometry(state, civ.id);
      // Guarantee the home city itself is NOT coastal -- its own tile and
      // every immediate neighbour are grassland.
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      const expandCandidate = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(expandCandidate?.id).toBe(`expand:region:settle:${hexKey(coastalAnchor)}`);
    });

    it('does not bias site selection when the civ already has a coastal city', () => {
      const state = createNewGame(undefined, 'coastal-recovery-bias-off', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const { home, inlandAnchor } = buildGeometry(state, civ.id);
      // Make the home city ITSELF coastal (one neighbour is ocean) rather than
      // adding a second owned city -- adding a second city would push
      // ownCities.length to 2, which can trip the expansion soft cap and
      // suppress the expand candidate entirely for reasons unrelated to this
      // test.
      setTerrain(state, home.position, 'grassland');
      const homeNeighbors = getWrappedHexNeighbors(home.position, state.map.width);
      setTerrain(state, homeNeighbors[0]!, 'ocean');
      for (const neighbor of homeNeighbors.slice(1)) {
        setTerrain(state, neighbor, 'grassland');
      }

      const expandCandidate = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(expandCandidate?.id).toBe(`expand:region:settle:${hexKey(inlandAnchor)}`);
    });

    // A rival city three tiles beyond the best site, outside the civ's sight. Belief cannot know
    // it until a settler stands on the site and is refused, exactly as a player is told
    // "Too close to <city>". Found on an explorer campaign with the human seat played by the AI:
    // the settler stood on the refused site from round 20 to round 80.
    function placeHiddenRivalBeyond(state: GameState, inlandAnchor: HexCoord) {
      const rivalId = Object.keys(state.civilizations).find(id => id !== 'ai-1')!;
      const rivalCity = foundCity(rivalId, { q: inlandAnchor.q + 3, r: inlandAnchor.r }, state.map, state.idCounters);
      state.cities[rivalCity.id] = rivalCity;
      owned(state.civilizations, rivalId).cities.push(rivalCity.id);
      return rivalCity;
    }

    // A coastal home turns the #1107 coastal bias off, so the better-terrain inland site wins.
    function makeHomeCoastal(state: GameState, home: { position: HexCoord }) {
      setTerrain(state, home.position, 'grassland');
      const homeNeighbors = getWrappedHexNeighbors(home.position, state.map.width);
      setTerrain(state, homeNeighbors[0]!, 'ocean');
      for (const neighbor of homeNeighbors.slice(1)) setTerrain(state, neighbor, 'grassland');
    }

    it('belief alone still picks a site whose blocking city it has never seen', () => {
      const state = createNewGame(undefined, 'hidden-blocker-unseen', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const { home, inlandAnchor } = buildGeometry(state, civ.id);
      makeHomeCoastal(state, home);
      const rival = placeHiddenRivalBeyond(state, inlandAnchor);
      expect(civ.visibility.tiles[hexKey(rival.position)]).toBeUndefined();

      const expandCandidate = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(expandCandidate?.id).toBe(`expand:region:settle:${hexKey(inlandAnchor)}`);
    });

    it('a settler refused on its site learns the blocking city and the site is not chosen again', () => {
      const state = createNewGame(undefined, 'hidden-blocker-learned', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const { home, inlandAnchor } = buildGeometry(state, civ.id);
      makeHomeCoastal(state, home);
      placeHiddenRivalBeyond(state, inlandAnchor);
      for (const unitId of [...civ.units]) {
        if (state.units[unitId]?.type === 'settler') delete state.units[unitId];
      }
      civ.units = civ.units.filter(unitId => state.units[unitId]);
      const settler = createUnit('settler', civ.id, inlandAnchor, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);

      const expandCandidate = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(expandCandidate).toBeDefined();
      expect(expandCandidate!.id).not.toBe(`expand:region:settle:${hexKey(inlandAnchor)}`);
    });

    it('end-to-end: ai-1 under the swapped lh-late-era-medium seed targets a genuinely coastal site', async () => {
      // Exercises Tasks 1-5 together against the REAL generated map (not a
      // synthetic fixture) -- the exact scenario/civ the #1107 design doc's
      // seed swap (lh-1107-search-0) was chosen to make genuinely solvable.
      const { scenarioBySeed, runScenario } = await import('../simulation/long-horizon/campaign-scenarios');
      const { civHasCoastalCity: civHasCoastalCityFn, isPositionCoastal: isPositionCoastalFn } =
        await import('@/systems/city-system');

      const scenario = scenarioBySeed('lh-late-era-medium');
      expect(scenario.mapSeed).toBe('lh-1107-search-0');
      const run = runScenario(scenario, { turns: 1 });
      const state = run.finalState;

      expect(state.civilizations['ai-1']).toBeDefined();
      expect(civHasCoastalCityFn(state, 'ai-1')).toBe(false);

      const expandCandidate = prepareMajorCivStrategicPlan(state, 'ai-1').traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:region:settle:'));

      expect(expandCandidate).toBeDefined();
      const [q, r] = expandCandidate!.id.replace('expand:region:settle:', '').split(',').map(Number);
      expect(isPositionCoastalFn({ q: fixtureValue(q), r: fixtureValue(r) }, state.map)).toBe(true);
    }, 30000);

    it('excludes a site too close to a visible minor civ (city-state), not just visible major-civ cities', () => {
      // Found investigating #1107's own Task 7 verification against the real
      // long-horizon campaign: MajorCivPerception.knownCities is built ONLY
      // from contacted MAJOR civs (buildMajorCivPerception's remembered-city
      // and contacted-civ loops never touch minor-civ cities at all), so
      // knownCityPositions could never correctly avoid a real, currently
      // visible city-state -- the belief layer kept re-proposing a site 2
      // tiles from a real minor civ forever, because it structurally had no
      // way to ever learn the site was illegal.
      const state = createNewGame(undefined, 'coastal-recovery-minor-civ-legality', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const { home, inlandAnchor, coastalAnchor } = buildGeometry(state, civ.id);
      standStartSettlers(state, civ.id, home.position);
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      // inlandAnchor (all-grassland, no bonus) outscores coastalAnchor
      // (plains+ocean) on raw terrain when needsCoastalAccess is false -- but
      // this civ needs coastal access, so coastalAnchor would normally win
      // (per the "promotes the coastal site" test above). Place a real minor
      // civ's city 2 tiles from coastalAnchor -- inside MIN_CITY_CENTER_
      // DISTANCE(4) -- and mark it visible, so coastalAnchor becomes
      // canonically illegal despite still passing the belief layer's own
      // terrain/coastal checks in isolation.
      const [minorCivId, minorCiv] = Object.entries(state.minorCivs)[0]!;
      const minorCivCity = owned(state.cities, minorCiv.cityId);
      const relocated: HexCoord = { q: coastalAnchor.q + 2, r: coastalAnchor.r };
      setTerrain(state, relocated, 'grassland');
      owned(state, 'map').tiles[hexKey(minorCivCity.position)]!.owner = null;
      minorCivCity.position = { ...relocated };
      owned(state, 'map').tiles[hexKey(relocated)]!.owner = minorCivId;
      owned(civ, 'visibility').tiles[hexKey(relocated)] = 'visible';

      const expandCandidate = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(expandCandidate?.id).not.toBe(`expand:region:settle:${hexKey(coastalAnchor)}`);
      expect(expandCandidate?.id).toBe(`expand:region:settle:${hexKey(inlandAnchor)}`);
    });

    it('stays committed to the currently-assigned expand site even when a marginally-higher-scoring one exists (oscillation fix)', () => {
      // Found investigating #1107's own Task 7 verification: ai-1 under the
      // real swapped seed never actually founded its second city despite
      // consistently proposing a coastal target -- its settler kept getting
      // redirected to a DIFFERENT coastal site every few rounds as fog
      // revealed more terrain and shifted which of several close-scoring
      // coastal candidates currently ranked #1. bestExpand (ai-prepared-turn.ts)
      // recomputed "the single best reachable site" fresh every round with no
      // memory of the currently in-progress target, so the settler's travel
      // progress toward the OLD target was discarded every time a new one
      // edged ahead -- it never completed a single journey. Two coastal sites
      // are built here with A scoring marginally higher than B; a plan already
      // committed to B (with an assigned settler) must stay on B, not switch
      // to A just because A nominally scores a little higher this round.
      const state = createNewGame(undefined, 'coastal-recovery-sticky-target', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);

      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)) {
        setTerrain(state, coord, 'desert');
      }
      // #1107 -- clear any real minor civ inside the controlled radius; see
      // the identical comment in buildGeometry above for why.
      for (const [minorCivId, minorCiv] of Object.entries(state.minorCivs)) {
        const mcCity = state.cities[minorCiv.cityId];
        if (mcCity && mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)
          .some(coord => hexKey(coord) === hexKey(mcCity.position))) {
          delete state.cities[minorCiv.cityId];
          delete state.minorCivs[minorCivId];
        }
      }
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      // Site A (home + (6,0)): plains + ocean neighbour, PLUS one extra
      // grassland tile in its neighbourhood -- scores marginally higher than B.
      const siteA: HexCoord = { q: home.position.q + 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, siteA, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: siteA.q, r: siteA.r - 1 }, 'ocean');
      setTerrain(state, { q: siteA.q + 2, r: siteA.r }, 'grassland');

      // Site B (home + (-6,0)): identical plains + ocean neighbour, no bonus tile.
      const siteB: HexCoord = { q: home.position.q - 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, siteB, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: siteB.q, r: siteB.r - 1 }, 'ocean');

      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }

      const settler = createUnit('settler', civ.id, home.position, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);

      // Confirm the fixture actually produces the intended A > B raw score
      // gap before asserting anything about stickiness -- otherwise this test
      // would pass vacuously if the terrain tweak had no effect.
      const freshPlan = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));
      expect(freshPlan?.id).toBe(`expand:region:settle:${hexKey(siteA)}`);

      // Now seed a pre-existing plan already committed to site B, as if the
      // settler had been walking there for several rounds.
      ownedOpponentAI(state).majorCivs[civ.id] = {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: {
          id: `ai-plan:${civ.id}:expand:region:settle:${hexKey(siteB)}:1`,
          actorId: civ.id,
          objective: 'expand',
          target: { kind: 'region', id: `settle:${hexKey(siteB)}`, anchor: { ...siteB } },
          theaterId: `local:${siteB.q},${siteB.r}`,
          phase: 'mobilizing',
          reasonCodes: [],
          commitment: 0.25,
          createdTurn: 1,
          reconsiderAfterTurn: 4,
          expiresAfterTurn: 13,
          lastProgressTurn: 1,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [settler.id],
        },
      };

      const stickyPlan = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));
      expect(stickyPlan?.id).toBe(`expand:region:settle:${hexKey(siteB)}`);
    });

    it('switches away from a committed target once a dramatically better candidate is available, instead of staying sticky forever', () => {
      // Found investigating the same "dig into both" follow-up as the
      // distance-bound test above: after that fix landed, ai-1 in the real
      // campaign STAYED on its committed target (score 46.75) even though it
      // genuinely qualified as "in reach" (a real wraparound route across the
      // map, not a stale/unreachable pin -- see the distance-bound test's own
      // comment) -- because "still findable in rankedExpand" was the ONLY
      // criterion for staying committed, with no comparison against how much
      // better the alternatives were. Three local candidates scoring 71-73
      // sat completely untried the whole time. The switching-margin fix
      // mirrors selectPrimaryPlan's own switchingBonus hysteresis: a SMALL
      // score gap (the "stays committed" test above) must not evict the
      // current target, but a LARGE one must.
      const state = createNewGame(undefined, 'coastal-recovery-switch-large-gap', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);

      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)) {
        setTerrain(state, coord, 'desert');
      }
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      // Site A: all-grassland neighbourhood -- dramatically outscores the
      // desert committed site below (neither is coastal, so #1107's bias
      // plays no role in this test).
      const siteA: HexCoord = { q: home.position.q + 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, siteA, 2)) {
        setTerrain(state, coord, 'grassland');
      }

      // The committed site: left as desert (the blanket fill above), a real,
      // legal, in-reach, but dramatically worse site.
      const weakCommittedSite: HexCoord = { q: home.position.q - 6, r: home.position.r };

      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }

      const settler = createUnit('settler', civ.id, home.position, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);

      ownedOpponentAI(state).majorCivs[civ.id] = {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: {
          id: `ai-plan:${civ.id}:expand:region:settle:${hexKey(weakCommittedSite)}:1`,
          actorId: civ.id,
          objective: 'expand',
          target: { kind: 'region', id: `settle:${hexKey(weakCommittedSite)}`, anchor: { ...weakCommittedSite } },
          theaterId: `local:${weakCommittedSite.q},${weakCommittedSite.r}`,
          phase: 'advancing',
          reasonCodes: [],
          commitment: 0.25,
          createdTurn: 1,
          reconsiderAfterTurn: 4,
          expiresAfterTurn: 13,
          lastProgressTurn: 1,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [settler.id],
        },
      };

      const result = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(result?.id).not.toBe(`expand:region:settle:${hexKey(weakCommittedSite)}`);
      expect(result?.id).toBe(`expand:region:settle:${hexKey(siteA)}`);
    });

    it('drops a committed target once it falls outside EXPANSION_SEARCH_RADIUS of every current anchor, instead of pinning it forever', () => {
      // Found investigating a further "dig into both" request after the four
      // Task-7 fixes above landed: ai-1 in the real campaign stayed pinned to
      // an expand target 42+ tiles from either of its cities (score 46.75)
      // for 150+ rounds, while THREE genuinely local, legal candidates
      // scoring 71-73 sat completely untried -- confirmed directly via
      // getKnownExpansionSites called without the pin. The sticky/pinned
      // preference above has no distance bound at all: once a target becomes
      // "current" it stays preferred forever, even long after it drifts out
      // of the EXPANSION_SEARCH_RADIUS the belief layer's own normal search
      // respects (e.g. after the civ founds a second city elsewhere, shifting
      // its operational anchors). A committed target must stay bounded by
      // that same radius, or it isn't a "settler en route," it's a
      // permanently stuck plan pointed at an unreachable-in-practice site.
      const state = createNewGame(undefined, 'coastal-recovery-drop-distant-target', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);

      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)) {
        setTerrain(state, coord, 'desert');
      }
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      // A single legal, local, genuinely coastal site within reach.
      const siteA: HexCoord = { q: home.position.q + 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, siteA, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: siteA.q, r: siteA.r - 1 }, 'ocean');

      // The committed target: legal (own terrain patch, no rival city), but
      // 30 tiles away -- well beyond EXPANSION_SEARCH_RADIUS(8) of home.
      // r-offset, not q-offset: the map wraps horizontally (small = width 30),
      // so a q+30 offset wraps back to almost exactly home's own position --
      // r is never wrapped, so this stays genuinely far regardless of width.
      const farSite: HexCoord = { q: home.position.q, r: home.position.r + 30 };
      setTerrain(state, farSite, 'plains');
      for (const neighbor of getWrappedHexNeighbors(farSite, state.map.width)) {
        setTerrain(state, neighbor, 'plains');
      }
      // Clear a walkable land corridor all the way from home to farSite --
      // otherwise real (uncontrolled) generated terrain between the two could
      // block findPath entirely, making farSite unreachable (travelTurns:
      // Infinity) for a reason unrelated to this test's actual point (that a
      // reachable-but-far target must still be dropped once out of range).
      for (let r = home.position.r; r <= farSite.r; r++) {
        setTerrain(state, { q: home.position.q, r }, 'grassland');
      }

      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }
      // findPath (via resolveObjectiveTravelCandidates) is called with the
      // FOG-BOUNDED knownMap, not the full real map -- a civ cannot path
      // through territory it hasn't observed. Reveal the whole corridor, not
      // just farSite's own tile, or travelTurns comes back Infinity for a
      // reason unrelated to this test's actual point.
      for (let r = home.position.r; r <= farSite.r; r++) {
        owned(civ, 'visibility').tiles[hexKey({ q: home.position.q, r })] = 'visible';
      }

      const settler = createUnit('settler', civ.id, home.position, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);

      ownedOpponentAI(state).majorCivs[civ.id] = {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: {
          id: `ai-plan:${civ.id}:expand:region:settle:${hexKey(farSite)}:1`,
          actorId: civ.id,
          objective: 'expand',
          target: { kind: 'region', id: `settle:${hexKey(farSite)}`, anchor: { ...farSite } },
          theaterId: `local:${farSite.q},${farSite.r}`,
          phase: 'advancing',
          reasonCodes: [],
          commitment: 0.25,
          createdTurn: 1,
          reconsiderAfterTurn: 4,
          expiresAfterTurn: 13,
          lastProgressTurn: 1,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [settler.id],
        },
      };

      const result = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(result?.id).not.toBe(`expand:region:settle:${hexKey(farSite)}`);
      expect(result?.id).toBe(`expand:region:settle:${hexKey(siteA)}`);
    });

    it('drops a committed target once it is proven canonically illegal, instead of pinning it forever', () => {
      // Found investigating #1107's own Task 7 verification: the sticky-target
      // fix above (stays committed to an in-progress site) had a real gap --
      // if the belief layer's site turns out to be actually illegal by the
      // time the settler arrives (e.g. another civ founded a real city
      // nearby in the meantime, unseen due to fog), canFoundCityAt correctly
      // refuses to found there, but the settler had nothing else to do and
      // the OLD stickiness kept re-proposing the same illegal anchor every
      // round forever -- confirmed against the real long-horizon campaign,
      // where ai-1's settler sat on an illegal site for 120+ rounds. Once a
      // committed target is canonically illegal, it must stop being
      // pinned/preferred so the civ can pick a genuinely different site.
      const state = createNewGame(undefined, 'coastal-recovery-drop-illegal-target', 'small');
      const civ = owned(state.civilizations, 'ai-1');
      const home = foundCity(civ.id, { q: 15, r: 15 }, state.map, state.idCounters);
      state.cities[home.id] = home;
      civ.cities.push(home.id);
      standStartSettlers(state, civ.id, null);

      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS + 2)) {
        setTerrain(state, coord, 'desert');
      }
      setTerrain(state, home.position, 'grassland');
      for (const neighbor of getWrappedHexNeighbors(home.position, state.map.width)) {
        setTerrain(state, neighbor, 'grassland');
      }

      // A single legal, genuinely coastal site -- the only real candidate.
      const siteA: HexCoord = { q: home.position.q + 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, siteA, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: siteA.q, r: siteA.r - 1 }, 'ocean');

      // The site the plan is ALREADY committed to -- but a real, OTHER civ's
      // city now sits 1 tile away (well inside MIN_CITY_CENTER_DISTANCE),
      // making it canonically illegal. canFoundCityAt reads every real city
      // unconditionally, not just known ones, so this is legal-check-real
      // even though ai-1 never "discovered" the rival city via fog.
      const illegalSite: HexCoord = { q: home.position.q - 6, r: home.position.r };
      for (const coord of mapHexesInRange(state.map, illegalSite, 2)) {
        setTerrain(state, coord, 'plains');
      }
      setTerrain(state, { q: illegalSite.q, r: illegalSite.r - 1 }, 'ocean');
      const rivalCity = foundCity('player', { q: illegalSite.q + 1, r: illegalSite.r }, state.map, state.idCounters);
      state.cities[rivalCity.id] = rivalCity;
      owned(state.civilizations, 'player').cities.push(rivalCity.id);

      owned(civ, 'visibility').tiles = {};
      for (const coord of mapHexesInRange(state.map, home.position, EXPANSION_SEARCH_RADIUS)) {
        owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
      }

      const settler = createUnit('settler', civ.id, illegalSite, state.idCounters);
      state.units[settler.id] = settler;
      civ.units.push(settler.id);

      ownedOpponentAI(state).majorCivs[civ.id] = {
        ...createEmptyMajorCivPortfolio(),
        primaryPlan: {
          id: `ai-plan:${civ.id}:expand:region:settle:${hexKey(illegalSite)}:1`,
          actorId: civ.id,
          objective: 'expand',
          target: { kind: 'region', id: `settle:${hexKey(illegalSite)}`, anchor: { ...illegalSite } },
          theaterId: `local:${illegalSite.q},${illegalSite.r}`,
          phase: 'advancing',
          reasonCodes: [],
          commitment: 0.25,
          createdTurn: 1,
          reconsiderAfterTurn: 4,
          expiresAfterTurn: 13,
          lastProgressTurn: 1,
          requiredRoles: { settlement: 1 },
          assignedUnitIds: [settler.id],
        },
      };

      const result = prepareMajorCivStrategicPlan(state, civ.id).traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('expand:'));

      expect(result?.id).not.toBe(`expand:region:settle:${hexKey(illegalSite)}`);
      expect(result?.id).toBe(`expand:region:settle:${hexKey(siteA)}`);
    });
  });
});

describe('#1064 difficulty invariance', () => {
  it.each(['explorer', 'standard', 'veteran'] as const)(
    'produces the same expand legality on %s',
    challenge => {
      const state = createNewGame(undefined, 'expand-difficulty-invariant', 'small');
      state.opponentChallenge = challenge;
      const civ = state.civilizations['ai-1'];

      const trace = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id).traces
        .find(entry => entry.decision === 'objective');
      const expandIds = (trace?.candidates ?? [])
        .filter(candidate => candidate.id.startsWith('expand:'))
        .map(candidate => candidate.id);

      // Core legality is difficulty-invariant. Challenge profiles tune scores and
      // timing (maxPrimaryForce, mobilizationRounds), never what is legal.
      expect(expandIds).toEqual(
        (prepareMajorCivStrategicPlan(
          { ...state, opponentChallenge: 'standard' },
          fixtureValue(civ).id,
        ).traces.find(entry => entry.decision === 'objective')?.candidates ?? [])
          .filter(candidate => candidate.id.startsWith('expand:'))
          .map(candidate => candidate.id),
      );
    },
  );
});

describe('#1086 national intent integration', () => {
  const ALL_INTENTS = new Set(['expand', 'develop', 'dominate', 'deter', 'recover']);

  it('a prepared plan carries a nationalIntent and an intent decision trace', () => {
    const { state, civ } = setupVisibleDefendedCapture('intent-trace');
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);

    expect(ALL_INTENTS.has(prepared.nationalIntent.current)).toBe(true);
    const intentTrace = prepared.traces.find(entry => entry.decision === 'intent');
    expect(intentTrace).toBeDefined();
    expect(intentTrace!.selectedId).toBe(prepared.nationalIntent.current);
  });

  it("posture.captureBias shifts a capture candidate's final score by exactly its own value, proving it is applied exactly once (not double-counted with doctrine)", () => {
    // scoreObjectiveCandidate adds strategicValue linearly (verified directly against
    // ai-objective-scoring.ts), so injecting two different persisted intents against an
    // otherwise-identical fixture isolates posture.captureBias's exact contribution --
    // any double-counting (e.g. captureBias applied twice, or summed with
    // doctrine.captureValueBonus incorrectly) would shift the delta away from the
    // documented table value.
    function withIntent(intent: 'develop' | 'dominate') {
      const { state, civ } = setupVisibleDefendedCapture('intent-capture-sum', { garrison: false });
      state.opponentAI = {
        version: 1,
        migrationGraceRoundsRemaining: 0,
        majorCivs: {},
        barbarianCamps: {},
        barbarianHomeCampByUnitId: {},
        minorCivs: {},
        pressureByCiv: {},
        nationalIntentByCiv: {
          [fixtureValue(civ).id]: {
            current: intent, previous: null, selectedTurn: state.turn,
            reconsiderAfterTurn: state.turn + 999, shockActive: false, shockFreeStreak: 0,
            reasonCodes: [],
          },
        },
        lastPlannedRound: null, lastProcessedRound: null, lastFinalizedRound: null,
      };
      const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
      const captureCandidate = prepared.traces
        .find(entry => entry.decision === 'objective')
        ?.candidates.find(entry => entry.id.startsWith('capture:'));
      expect(captureCandidate).toBeDefined();
      return captureCandidate!.score;
    }

    const developScore = withIntent('develop');
    const dominateScore = withIntent('dominate');
    // NATIONAL_INTENT_POSTURE.develop.captureBias=0, .dominate.captureBias=18.
    expect(dominateScore - developScore).toBe(18);
  });

  it('applyAIProduction does not throw and stays intent-aware with no persisted intent yet (pre-first-round state)', () => {
    // Regression guard for the ai-production.ts read seam: it reads
    // state.opponentAI?.nationalIntentByCiv[civId]?.current ?? 'develop' directly
    // rather than requiring a value to already exist -- a fresh game with no AI round
    // processed yet must not crash city production scoring.
    const { state, civ } = setupVisibleDefendedCapture('intent-production-seam');
    expect(state.opponentAI?.nationalIntentByCiv[fixtureValue(civ).id]).toBeUndefined();
    expect(() => applyAIProduction(state, fixtureValue(civ).id, [], { traits: [], warLikelihood: 0.5, diplomacyFocus: 0.5, expansionDrive: 0.5 }))
      .not.toThrow();
  });
});

// #1693: expansion needs only a settler, but it competed for the one primary plan, so a settler sat idle while a
// resource or `repel` plan held the slot (ai-3, lh-late-era-medium: ~150 rounds with one city and no research).
describe('what a civilization holds (#1934)', () => {
  it('counts a unit aboard its own ship, which carries it, and not one aboard a ship it does not own', () => {
    // A boarded settler counted as no settler: its expand plan lost the role it needed, dissolved, and the readiness
    // demand trained a second settler while the first sat on the transport.
    const counters = createNewGame(undefined, 'cargo-roles').idCounters;
    const ship = createUnit('transport', 'ai-1', { q: 1, r: 0 }, counters);
    const settler = { ...createUnit('settler', 'ai-1', { q: 1, r: 0 }, counters), transportId: ship.id };
    expect(availableRoleCounts({ ownUnits: [ship, settler] }).settlement).toBe(1);
    expect(availableRoleCounts({ ownUnits: [{ ...settler, transportId: 'someone-elses-ship' }] }).settlement ?? 0).toBe(0);
  });
});

describe('a settler does not wait for the primary plan (#1693)', () => {
  function stateWithSpareSettler(seed: string) {
    const state = createNewGame(undefined, seed, 'small');
    const civ = owned(state.civilizations, 'ai-1');
    addSpacedCities(state, fixtureValue(civ).id, 0);
    for (const unitId of [...fixtureValue(civ).units]) {
      if (state.units[unitId]?.type === 'settler') {
        delete state.units[unitId];
        fixtureValue(civ).units = fixtureValue(civ).units.filter(id => id !== unitId);
      }
    }
    const home = state.cities[fixtureValue(civ).cities[0]!]!;
    const settler = createUnit('settler', fixtureValue(civ).id, home.position, state.idCounters);
    state.units[settler.id] = settler;
    fixtureValue(civ).units.push(settler.id);
    return { state, civ, settler };
  }

  it('names the best known site only while another plan holds the primary slot', () => {
    const { state, civ } = stateWithSpareSettler('expand-assigns-settler');
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const expandTrace = prepared.traces
      .find(entry => entry.decision === 'objective')
      ?.candidates.find(entry => entry.id.startsWith('expand:'));
    expect(expandTrace?.eligible).toBe(true);
    const site = prepared.portfolio.primaryPlan?.objective === 'expand'
      ? prepared.portfolio.primaryPlan.target
      : undefined;
    const anchor = site?.kind === 'region' ? site.anchor : prepared.settlementSite?.anchor;
    expect(anchor).toBeDefined();

    const candidate = {
      objective: 'expand' as const,
      target: { kind: 'region' as const, id: `settle:${hexKey(anchor!)}`, anchor: anchor! },
      theaterId: 'local', travelTurns: 2, strategicValue: 50, expectedLossRatio: 0, supplyDistance: 2,
      explicitDistantReasons: [], requiredRoles: { settlement: 1 },
    };
    const otherPlan = { ...prepared.portfolio.primaryPlan!, objective: 'secure-resource' as const };
    expect(sideSettlementSite([candidate], otherPlan)).toEqual({ id: candidate.target.id, anchor });
    expect(sideSettlementSite([candidate], null)).toEqual({ id: candidate.target.id, anchor });
    expect(sideSettlementSite([candidate], { ...otherPlan, objective: 'expand' })).toBeNull();
    expect(sideSettlementSite([{ ...candidate, travelTurns: Number.POSITIVE_INFINITY }], null)).toBeNull();
  });

  it('never names a site only a ship reaches: the side order is a walk (#1934)', () => {
    // lh-standard-medium: the AI-played seat's island was full, so its one site lay across water. The side order
    // sent its settler on a land journey there; the journey had no path, was refused and cleared, and the same site
    // was named again next round, for 30 rounds.
    const anchor = { q: 31, r: 9 };
    const overseas = {
      objective: 'expand' as const,
      target: { kind: 'region' as const, id: 'settle:31,9', anchor },
      theaterId: 'local', travelTurns: 2, strategicValue: 50, expectedLossRatio: 0, supplyDistance: 2,
      explicitDistantReasons: [], requiredRoles: { settlement: 1, transport: 1 },
      crossing: { targetRegionKey: 'continent-1', embarkTile: { q: 31, r: 13 }, disembarkTile: anchor, navalDistance: 3 },
    };
    expect(sideSettlementSite([overseas], null)).toBeNull();
  });

  it('never names a site another civ\'s unit stands on in sight: it cannot be entered (#1934)', () => {
    // lh-standard-small: a barbarian warrior stood on ai-2's site, one step from its settler. The side order sent the
    // settler onto the warrior's tile, was refused, and was given again the next round.
    const anchor = { q: 10, r: 2 };
    const site = {
      objective: 'expand' as const,
      target: { kind: 'region' as const, id: 'settle:10,2', anchor },
      theaterId: 'local', travelTurns: 1, strategicValue: 50, expectedLossRatio: 0, supplyDistance: 1,
      explicitDistantReasons: [], requiredRoles: { settlement: 1 },
    };
    expect(sideSettlementSite([site], null, new Set(['10,2']))).toBeNull();
    expect(sideSettlementSite([site], null, new Set(['10,3']))).toEqual({ id: 'settle:10,2', anchor });
  });

  it('sends the idle settler to that site with a journey order', () => {
    const { state, civ, settler } = stateWithSpareSettler('expand-assigns-settler');
    const prepared = prepareMajorCivStrategicPlan(state, fixtureValue(civ).id);
    const target = prepared.portfolio.primaryPlan?.target;
    const anchor = target?.kind === 'region' ? target.anchor : prepared.settlementSite!.anchor;
    // Another plan holds the slot, as a `repel` against a stampede did for ai-3: the settler is assigned nowhere.
    const sidelined = {
      ...prepared,
      portfolio: { ...prepared.portfolio, primaryPlan: null },
      assignments: { ...prepared.assignments, assignmentsByPlanId: {} },
      settlementSite: { id: `settle:${hexKey(anchor)}`, anchor },
    };

    const after = processPreparedAITurn(structuredClone(state), sidelined, new EventBus()).state;
    expect(after.units[settler.id]?.automation).toEqual({ mode: 'journey', destination: anchor });

    const withoutSite = processPreparedAITurn(structuredClone(state), { ...sidelined, settlementSite: null }, new EventBus()).state;
    expect(withoutSite.units[settler.id]?.automation?.mode).not.toBe('journey');
  });
});

describe('clearing a barbarian camp near an own city', () => {
  /**
   * ai-1 founds its capital where its warrior stands and loses its settler, so no expansion plan can be staffed. A
   * camp is placed `campDistance` tiles away on reachable land with the given fog state.
   */
  function setupCamp(
    seed: string,
    options: { campDistance: number; visibility: 'visible' | 'fog' | 'unexplored'; keepCombatUnits?: boolean },
  ) {
    let state = createNewGame(undefined, seed, 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const warrior = civ.units.map(id => state.units[id]!).find(unit => unit.type === 'warrior')!;
    const anchor = warrior.position;
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    for (const unitId of [...civ.units]) {
      const unit = state.units[unitId]!;
      const combat = UNIT_DEFINITIONS[unit.type].strength > 0;
      if (combat && options.keepCombatUnits !== false) continue;
      delete state.units[unitId];
      civ.units = civ.units.filter(id => id !== unitId);
    }
    const campTile = Object.values(state.map.tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === options.campDistance
        && isCityCenterTerrain(tile.terrain)
        && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    // Only the camp under test: the generated map seeds camps of its own.
    state.barbarianCamps = {};
    state.barbarianCamps['near-camp'] = { id: 'near-camp', position: campTile.coord, strength: 3, spawnCooldown: 5 };
    for (const coord of mapHexesInRange(state.map, anchor, options.campDistance)) {
      owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    // A fogged tile is remembered from when it was last seen.
    state = refreshLastSeenPresentationsForCiv(state, civ.id);
    owned(owned(state.civilizations, civ.id), 'visibility').tiles[hexKey(campTile.coord)] = options.visibility;
    return { state, civ: state.civilizations[civ.id]! };
  }

  const campCandidateIds = (state: GameState) =>
    (prepareMajorCivStrategicPlan(state, 'ai-1').traces.find(entry => entry.decision === 'objective')?.candidates ?? [])
      .map(candidate => candidate.id)
      .filter(id => id.includes(':camp:'));

  it.each(['visible', 'fog'] as const)('drafts a plan to clear an explored camp near its city (%s)', visibility => {
    const { state } = setupCamp('clear-near-camp', { campDistance: 4, visibility });

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan).toMatchObject({
      objective: 'repel',
      target: { kind: 'camp', id: 'near-camp' },
      requiredRoles: { frontline: 1 },
    });
  });

  it('drafts nothing against a camp the civ has never explored', () => {
    const { state } = setupCamp('clear-unexplored-camp', { campDistance: 4, visibility: 'unexplored' });

    expect(campCandidateIds(state)).toEqual([]);
  });

  it('drafts nothing against a camp beyond the local radius', () => {
    const { state } = setupCamp('clear-distant-camp', { campDistance: EXPANSION_SEARCH_RADIUS + 1, visibility: 'visible' });

    expect(campCandidateIds(state)).toEqual([]);
  });

  it('asks for a unit, and drafts no unstaffable plan, when it owns nothing that can clear the camp', () => {
    const { state } = setupCamp('clear-camp-no-army', { campDistance: 4, visibility: 'visible', keepCombatUnits: false });

    const prepared = prepareMajorCivStrategicPlan(state, 'ai-1');

    expect(prepared.portfolio.primaryPlan?.target.kind).not.toBe('camp');
    expect(campCandidateIds(state)).toEqual(['repel:camp:near-camp']);
    expect(prepared.forceDemands).toContainEqual(expect.objectContaining({
      role: 'frontline',
      sourcePlanIds: expect.arrayContaining(['objective-readiness']),
    }));
  });

  it('offers at most one camp, the nearest, when several are near', () => {
    const { state, civ } = setupCamp('clear-two-camps', { campDistance: 4, visibility: 'visible' });
    const anchor = state.cities[civ.cities[0]!]!.position;
    const farther = Object.values(state.map.tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 6 && findPath(anchor, tile.coord, state.map, 'land') !== null)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    state.barbarianCamps['far-camp'] = { id: 'far-camp', position: farther.coord, strength: 3, spawnCooldown: 5 };
    owned(civ, 'visibility').tiles[hexKey(farther.coord)] = 'visible';

    expect(campCandidateIds(state)).toEqual(['repel:camp:near-camp']);
  });

  // #1922: only the nearest camp is offered, so a nearer camp on an islet the civ cannot walk to hid one on its own land.
  it('offers a camp on its own landmass before a nearer one across water', () => {
    const { state, civ } = setupCamp('clear-islet-camp', { campDistance: 6, visibility: 'visible' });
    const anchor = state.cities[civ.cities[0]!]!.position;
    const reachable = state.barbarianCamps['near-camp']!.position;
    const islet = Object.values(state.map.tiles)
      .filter(tile => hexDistance(anchor, tile.coord) === 3 && hexDistance(reachable, tile.coord) > 2
        && isCityCenterTerrain(tile.terrain))
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!.coord;
    for (const coord of mapHexesInRange(state.map, islet, 1)) {
      if (hexKey(coord) !== hexKey(islet)) owned(state, 'map').tiles[hexKey(coord)]!.terrain = 'ocean';
    }
    owned(state, 'map').tiles[hexKey(islet)]!.regionKey = 'island-test';
    state.barbarianCamps['islet-camp'] = { id: 'islet-camp', position: islet, strength: 3, spawnCooldown: 5 };
    expect(findPath(anchor, reachable, state.map, 'land')).not.toBeNull();

    expect(campCandidateIds(state)).toEqual(['repel:camp:near-camp']);
  });

  it.each(['explorer', 'veteran'] as const)('offers the same camp on %s as on standard', challenge => {
    const { state } = setupCamp('clear-camp-difficulty', { campDistance: 4, visibility: 'visible' });
    const standard = campCandidateIds({ ...state, opponentChallenge: 'standard' });

    expect(campCandidateIds({ ...state, opponentChallenge: challenge })).toEqual(standard);
    expect(standard).toEqual(['repel:camp:near-camp']);
  });
});

describe('sea reconnaissance for contact (#1934)', () => {
  /**
   * A peaceful Greek ai-1 with one port: the sea east of its city is open ocean, and only the tiles within three of the
   * city are explored. Greece is neither warlike nor expansionist, so the older port scouting never looked; a civ on
   * its own island then never met anyone (lh-standard-medium).
   */
  function islandPort(seed = 'sea-recon') {
    const state = createNewGame(undefined, seed, 'small');
    state.turn = 40;
    const civ = owned(state.civilizations, 'ai-1');
    civ.civType = 'greece';
    civ.knownCivilizations = [];
    owned(civ, 'techState').completed = ['triremes'];
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      const distance = mapDistance(state.map, tile.coord, anchor);
      const east = tile.coord.q > anchor.q || (tile.coord.q === anchor.q && tile.coord.r < anchor.r);
      if (distance >= 1 && distance <= 10 && east) {
        tile.terrain = 'ocean';
        tile.resource = null;
        tile.improvement = 'none';
        tile.wonder = null;
      }
    }
    for (const unitId of [...civ.units]) {
      const unit = state.units[unitId]!;
      if (state.map.tiles[hexKey(unit.position)]!.terrain === 'ocean') {
        delete state.units[unitId];
        civ.units = civ.units.filter(id => id !== unitId);
      }
    }
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    owned(civ, 'visibility').tiles = {};
    for (const coord of mapHexesInRange(state.map, anchor, 3)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    const sea = mapHexesInRange(state.map, anchor, 1)
      .find(coord => state.map.tiles[hexKey(coord)]?.terrain === 'ocean')!;
    return { state, civ, city, sea };
  }
  const demand = (state: GameState) => prepareMajorCivStrategicPlan(state, 'ai-1').forceDemands
    .find(entry => entry.sourcePlanIds.includes('naval-reconnaissance'));
  const addShip = (state: GameState, position: HexCoord) => {
    const ship = { ...createUnit('trireme', 'ai-1', position, state.idCounters), id: 'sea-scout' };
    state.units[ship.id] = ship;
    owned(state.civilizations, 'ai-1').units.push(ship.id);
    return ship;
  };

  it('asks a peaceful civ for one ocean ship while sea it can sail is unexplored', () => {
    const { state } = islandPort();
    expect(demand(state)).toMatchObject({ role: 'naval-combat', missing: 1 });
  });

  it('does not once every tile of sea it can reach is explored', () => {
    const { state, civ } = islandPort();
    for (const tile of Object.values(state.map.tiles)) owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';
    expect(demand(state)?.missing ?? 0).toBe(0);
  });

  it('sends its ocean ship to the nearest unexplored edge of the sea, however far from home', () => {
    const { state, civ, sea } = islandPort();
    addShip(state, sea);
    const destination = prepareMajorCivStrategicPlan(state, 'ai-1').pathfinderJourneys
      ?.find(journey => journey.unitId === 'sea-scout')?.destination;
    expect(destination).toBeDefined();
    expect(state.map.tiles[hexKey(destination!)]!.terrain).toBe('ocean');
    expect(mapHexesInRange(state.map, destination!, 1)
      .some(coord => state.map.tiles[hexKey(coord)] && civ.visibility.tiles[hexKey(coord)] === undefined)).toBe(true);
  });

  it('leaves a ship already on its way alone', () => {
    const { state, sea } = islandPort();
    const ship = addShip(state, sea);
    state.units[ship.id] = { ...ship, automation: { mode: 'journey', destination: { ...sea } } };
    expect(prepareMajorCivStrategicPlan(state, 'ai-1').pathfinderJourneys
      ?.some(journey => journey.unitId === ship.id) ?? false).toBe(false);
  });
});

describe('land reconnaissance demand (#1866)', () => {
  /** ai-1 with one city at its start and only the tiles within two of it explored, so its own landmass has a frontier. */
  function civWithFrontier(seed = 'land-recon-demand') {
    const state = createNewGame(undefined, seed, 'small');
    state.turn = 10;
    const civ = owned(state.civilizations, 'ai-1');
    const anchor = civ.units.map(id => state.units[id]).find(Boolean)!.position;
    const city = foundCity(civ.id, anchor, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    for (const unitId of [...civ.units]) {
      if (state.units[unitId]!.type === 'scout') {
        delete state.units[unitId];
        civ.units = civ.units.filter(id => id !== unitId);
      }
    }
    owned(civ, 'visibility').tiles = {};
    for (const coord of mapHexesInRange(state.map, anchor, 2)) owned(civ, 'visibility').tiles[hexKey(coord)] = 'visible';
    return { state, civ, city };
  }
  const demand = (state: GameState) => prepareMajorCivStrategicPlan(state, 'ai-1').forceDemands
    .find(entry => entry.sourcePlanIds.includes('land-reconnaissance'));

  it('asks for one scout while unexplored land it can walk to remains', () => {
    const { state } = civWithFrontier();
    expect(demand(state)).toMatchObject({ role: 'recon', missing: 1 });
  });

  it('is absent while the civ owns a scout', () => {
    const { state, civ, city } = civWithFrontier();
    const scout = createUnit('scout', civ.id, city.position, state.idCounters);
    state.units[scout.id] = scout;
    civ.units.push(scout.id);
    expect(demand(state)?.missing ?? 0).toBe(0);
  });

  it('is absent while one is queued', () => {
    const { state, city } = civWithFrontier();
    city.productionQueue = ['scout'];
    expect(demand(state)?.missing ?? 0).toBe(0);
  });

  it('is absent without a frontier: everything is explored', () => {
    const { state, civ } = civWithFrontier();
    for (const key of Object.keys(state.map.tiles)) owned(civ, 'visibility').tiles[hexKey(state.map.tiles[key]!.coord)] = 'visible';
    expect(demand(state)).toBeUndefined();
  });

  it('sends home a scout with nothing left to explore, instead of leaving it wherever it stopped (#1934)', () => {
    // lh-veteran-medium: ai-4's scout finished exploring on a one-tile land bridge inside ai-1, twenty tiles from home,
    // and stood there. ai-1's settler could not cross to its site for 26 rounds.
    const { state, civ, city } = civWithFrontier();
    for (const key of Object.keys(state.map.tiles)) owned(civ, 'visibility').tiles[hexKey(state.map.tiles[key]!.coord)] = 'visible';
    const home = state.map.tiles[hexKey(city.position)]!;
    const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
    const abroad = Object.values(state.map.tiles)
      .filter(tile => tile.regionKey === home.regionKey && tile.owner !== civ.id && !occupied.has(hexKey(tile.coord))
        && !['ocean', 'coast', 'lake', 'mountain'].includes(tile.terrain)
        && mapDistance(state.map, tile.coord, city.position) >= 6)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[0]!;
    const scout = { ...createUnit('scout', civ.id, abroad.coord, state.idCounters), id: 'done-scout' };
    state.units[scout.id] = scout;
    civ.units.push(scout.id);
    const journey = (s: GameState) => prepareMajorCivStrategicPlan(s, 'ai-1').pathfinderJourneys
      ?.find(entry => entry.unitId === scout.id)?.destination;
    expect(journey(state)).toEqual(city.position);

    // At home it stays: there is nothing to send it to. Inside its own territory too.
    state.units[scout.id] = { ...scout, position: { ...city.position } };
    expect(journey(state)).toBeUndefined();
    owned(state, 'map').tiles[hexKey(abroad.coord)] = { ...draftOf(abroad), owner: civ.id };
    state.units[scout.id] = scout;
    expect(journey(state)).toBeUndefined();
  });

  it('sends a scout only as far as its civ can see, so a city founded out of sight cannot hold it in place (#1934)', () => {
    // lh-standard-small: ai-1's scout was sent to a frontier whose only way ran through a city ai-2 founded after ai-1
    // last saw the tile. The journey was refused before the scout moved, so it never saw the city, and the same
    // journey was ordered again every round for 40 rounds.
    const { state, civ } = civWithFrontier();
    owned(state, 'map').wrapsHorizontally = false;
    for (const key of Object.keys(state.map.tiles)) {
      owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'ocean', owner: null, wonder: null, regionKey: 'sea' };
    }
    const row = 5;
    const corridor = Array.from({ length: 26 }, (_, q) => ({ q, r: row }));
    for (const coord of corridor) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', regionKey: 'strip' };
    }
    for (const id of Object.keys(state.units)) delete state.units[id];
    for (const id of Object.keys(state.cities)) delete state.cities[id];
    for (const other of ownedAll(state.civilizations)) { other.units = []; other.cities = []; }
    owned(civ, 'visibility').tiles = {};
    owned(civ, 'visibility').lastSeen = {};
    // Everything is charted but the corridor's far end; only the first three tiles are in sight.
    for (const key of Object.keys(state.map.tiles)) owned(civ, 'visibility').tiles[key] = 'fog';
    for (const coord of corridor) owned(civ, 'visibility').tiles[hexKey(coord)] = coord.q <= 2 ? 'visible' : 'fog';
    delete owned(civ, 'visibility').tiles[hexKey(corridor[25]!)];
    // Remembered as it was before the city stood there.
    for (const coord of corridor.slice(3, 25)) {
      owned(civ, 'visibility').lastSeen![hexKey(coord)] = draftOf(createLastSeenTilePresentation(state, civ.id, state.map.tiles[hexKey(coord)]!));
    }
    const hidden = foundCity('player', { q: 12, r: row }, state.map, state.idCounters);
    state.cities[hidden.id] = hidden;
    owned(state.civilizations, 'player').cities = [hidden.id];
    const scout = { ...createUnit('scout', civ.id, { q: 0, r: row }, state.idCounters), id: 'far-scout' };
    state.units[scout.id] = scout;
    civ.units = [scout.id];

    const destination = prepareMajorCivStrategicPlan(state, 'ai-1').pathfinderJourneys
      ?.find(entry => entry.unitId === scout.id)?.destination;
    expect(destination).toEqual({ q: 2, r: row });
    expect(findPath(scout.position, destination!, state.map, 'land', {
      unit: scout, blockedHexKeys: getBlockingMapEntityKeys(state, scout),
    })).not.toBeNull();
  });

  it('stops a scout short of a unit it sees there, whoever owns it (#1934)', () => {
    // lh-standard-medium round 225: ai-2's scout was sent to the last tile in sight, where a unit of an owner the AI's
    // perception leaves out stood in plain view. The move was refused there, and on the next tile the round after.
    const { state, civ } = civWithFrontier();
    owned(state, 'map').wrapsHorizontally = false;
    for (const key of Object.keys(state.map.tiles)) {
      owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), terrain: 'ocean', owner: null, wonder: null, regionKey: 'sea' };
    }
    const row = 5;
    const corridor = Array.from({ length: 26 }, (_, q) => ({ q, r: row }));
    for (const coord of corridor) {
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(coord)]!), terrain: 'grassland', regionKey: 'strip' };
    }
    for (const id of Object.keys(state.units)) delete state.units[id];
    for (const id of Object.keys(state.cities)) delete state.cities[id];
    for (const other of ownedAll(state.civilizations)) { other.units = []; other.cities = []; }
    owned(civ, 'visibility').tiles = {};
    owned(civ, 'visibility').lastSeen = {};
    for (const key of Object.keys(state.map.tiles)) owned(civ, 'visibility').tiles[key] = 'fog';
    for (const coord of corridor) owned(civ, 'visibility').tiles[hexKey(coord)] = coord.q <= 3 ? 'visible' : 'fog';
    delete owned(civ, 'visibility').tiles[hexKey(corridor[25]!)];
    for (const coord of corridor.slice(4, 25)) {
      owned(civ, 'visibility').lastSeen![hexKey(coord)] = draftOf(createLastSeenTilePresentation(state, civ.id, state.map.tiles[hexKey(coord)]!));
    }
    const scout = { ...createUnit('scout', civ.id, { q: 0, r: row }, state.idCounters), id: 'far-scout' };
    state.units[scout.id] = scout;
    civ.units = [scout.id];
    const stranger = { ...createUnit('warrior', 'player', { q: 3, r: row }, state.idCounters), id: 'stranger' };
    state.units[stranger.id] = stranger;
    owned(state.civilizations, 'player').units = [stranger.id];

    const destination = prepareMajorCivStrategicPlan(state, 'ai-1').pathfinderJourneys
      ?.find(entry => entry.unitId === scout.id)?.destination;

    expect(destination).toEqual({ q: 2, r: row });
  });

  it('scout stays trainable in Era 9, so a late-era civ can still ask for one', () => {
    const { state, civ } = civWithFrontier();
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= 9).map(tech => tech.id);
    expect(demand(state)).toMatchObject({ role: 'recon', missing: 1 });
  });
});

describe('demand saturation invariants (#2251)', () => {
  it('counts live and embarked units toward recon, naval-recon, worker, and crisis-readiness caps without re-requesting saturated roles', () => {
    const state = createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'Demand saturation',
      seed: 'wave1-demand-saturation',
    });
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').completed = ['sailing', 'shipbuilding'];

    // Clear existing units and place a coastal city with unimproved land + unexplored land & sea
    for (const unitId of [...civ.units]) delete state.units[unitId];
    civ.units = [];
    for (const cityId of [...civ.cities]) delete state.cities[cityId];
    civ.cities = [];

    const coastalCityTile = Object.values(state.map.tiles).find(
      tile =>
        isCityCenterTerrain(tile.terrain)
        && getWrappedHexNeighbors(tile.coord, state.map.width).some(
          neighbor => state.map.tiles[hexKey(neighbor)]?.terrain === 'coast',
        ),
    )!;
    const city = foundCity(civ.id, coastalCityTile.coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];

    const coastTile = getWrappedHexNeighbors(
      city.position,
      state.map.width,
    ).find(coord => state.map.tiles[hexKey(coord)]?.terrain === 'coast')!;

    const civVisibility = owned(civ, 'visibility');
    for (const coord of mapHexesInRange(state.map, city.position, 2)) {
      civVisibility.tiles[hexKey(coord)] = 'visible';
    }

    // Embark a worker + scout + frontline warrior onto a transport on the coast tile, plus an active naval-recon/combat galley
    const transport = createUnit('transport', civ.id, coastTile, state.idCounters);
    const embarkedWorker = {
      ...createUnit('worker', civ.id, coastTile, state.idCounters),
      transportId: transport.id,
    };
    const embarkedScout = {
      ...createUnit('scout', civ.id, coastTile, state.idCounters),
      transportId: transport.id,
    };
    const embarkedGuard = {
      ...createUnit('warrior', civ.id, coastTile, state.idCounters),
      transportId: transport.id,
    };
    const garrison = createUnit('warrior', civ.id, city.position, state.idCounters);
    const galley = createUnit('galley', civ.id, coastTile, state.idCounters);
    transport.cargoUnitIds = [embarkedWorker.id, embarkedScout.id, embarkedGuard.id];

    for (const unit of [transport, embarkedWorker, embarkedScout, embarkedGuard, garrison, galley]) {
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }

    // Add both a land hunt crisis and a naval hunt crisis targeting ai-1
    state.activeCrises = {
      'crisis-land': {
        id: 'crisis-land',
        flavorId: 'bandit-uprising',
        archetype: 'hunt',
        targetCivId: civ.id,
        cityIds: [city.id],
        tileKeys: [hexKey(city.position)],
        startedTurn: state.turn,
        stage: 'menacing',
        turnsInStage: 1,
      },
      'crisis-sea': {
        id: 'crisis-sea',
        flavorId: 'pirate-armada',
        archetype: 'hunt',
        targetCivId: civ.id,
        cityIds: [city.id],
        tileKeys: [hexKey(coastTile)],
        startedTurn: state.turn,
        stage: 'menacing',
        turnsInStage: 1,
      },
    };

    const prepared = prepareMajorCivStrategicPlan(state, civ.id);
    const byRole = new Map(prepared.forceDemands.map(entry => [entry.role, entry]));

    expect(byRole.get('worker')?.missing ?? 0).toBe(0);
    expect(byRole.get('recon')?.missing ?? 0).toBe(0);
    expect(byRole.get('naval-combat')?.missing ?? 0).toBe(0);
    expect(
      prepared.forceDemands
        .filter(
          entry =>
            entry.sourcePlanIds.includes('crisis-response-readiness')
            || entry.sourcePlanIds.includes('naval-crisis-readiness')
            || entry.sourcePlanIds.includes('naval-reconnaissance'),
        )
        .every(entry => entry.missing === 0),
    ).toBe(true);

    // Queue saturation: without an owned scout (and no active crisis suppressing recon), recon demand is 1;
    // once a city already has a scout queued, both prepareMajorCivStrategicPlan and applyAIProduction emit 0 extra copies
    for (const unitId of [embarkedScout.id]) {
      delete state.units[unitId];
      civ.units = civ.units.filter(id => id !== unitId);
    }
    transport.cargoUnitIds = [embarkedWorker.id, embarkedGuard.id];
    state.activeCrises = {};
    const unsuppliedReconPlan = prepareMajorCivStrategicPlan(state, civ.id);
    expect(unsuppliedReconPlan.forceDemands.find(entry => entry.role === 'recon')?.missing).toBe(1);

    city.productionQueue = ['scout'];
    expect(prepareMajorCivStrategicPlan(state, civ.id).forceDemands.find(entry => entry.role === 'recon')?.missing ?? 0).toBe(0);

    const personality = resolveCivDefinition(state, civ.civType)!.personality;
    const afterProduction = applyAIProduction(structuredClone(state), civ.id, unsuppliedReconPlan.forceDemands, personality);
    const queuedScouts = fixtureValue(afterProduction.cities[city.id]).productionQueue.filter(item => item === 'scout');
    expect(queuedScouts).toHaveLength(1);
  });
});

describe('challenge-scaled concurrent expansion and wartime garrison demands (#1956)', () => {
  const expandCandidate = (id: string, travelTurns: number) => ({
    objective: 'expand',
    target: { kind: 'region', id },
    travelTurns,
  });

  const baseParams = () => ({
    challenge: 'standard' as const,
    atMajorWar: false,
    settlementSite: { id: 'site-1' },
    candidates: [expandCandidate('site-1', 4)],
    hasUrgentDefense: false,
    intent: 'expand' as const,
    ownCityCount: 2,
    expansionSoftCap: 6,
    hasReadinessSettlementDemand: false,
    availableSettlers: 0,
  });

  it('registers CONCURRENT_EXPANSION_SOURCE_ID as a plan-agnostic demand source', () => {
    expect(PLAN_AGNOSTIC_DEMAND_SOURCE_IDS.has(CONCURRENT_EXPANSION_SOURCE_ID)).toBe(true);
  });

  it('keeps concurrent expansion off on explorer and emits incremental demand on standard and veteran', () => {
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), challenge: 'explorer' })).toEqual([]);
    expect(concurrentExpansionDemandSeeds(baseParams())).toEqual([
      { role: 'settlement', sourceId: CONCURRENT_EXPANSION_SOURCE_ID, priority: 65, desired: 1, assigned: 0 },
    ]);
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), challenge: 'veteran' })).toEqual([
      { role: 'settlement', sourceId: CONCURRENT_EXPANSION_SOURCE_ID, priority: 68, desired: 1, assigned: 0 },
    ]);
  });

  it('skips concurrent expansion during major war, urgent defense, recovery, cap, or distant sites', () => {
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), atMajorWar: true })).toEqual([]);
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), hasUrgentDefense: true })).toEqual([]);
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), intent: 'recover' })).toEqual([]);
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), ownCityCount: 6, expansionSoftCap: 6 })).toEqual([]);
    expect(concurrentExpansionDemandSeeds({ ...baseParams(), hasReadinessSettlementDemand: true })).toEqual([]);
    expect(concurrentExpansionDemandSeeds({
      ...baseParams(),
      candidates: [expandCandidate('site-1', CONCURRENT_EXPANSION_MAX_TRAVEL_TURNS + 1)],
    })).toEqual([]);
  });

  it('raises wartime garrison priority on standard and veteran while leaving explorer unchanged', () => {
    const perception = {
      actorId: 'ai-1',
      ownCities: [{ id: 'c-0', position: { q: 0, r: 0 } }, { id: 'c-1', position: { q: 5, r: 0 } }],
      ownUnits: [
        { id: 'u-0', type: 'warrior', position: { q: 0, r: 0 } },
        { id: 'u-1', type: 'warrior', position: { q: 10, r: 0 } },
        { id: 'u-2', type: 'warrior', position: { q: 11, r: 0 } },
      ],
    } as unknown as MajorCivPerception;

    expect(homeGuardDemandSeeds({ challenge: 'explorer', atMajorWar: true, perception })).toEqual([
      { role: 'frontline', sourceId: HOME_GUARD_SOURCE_ID, priority: HOME_GUARD_PRIORITY, desired: 3, assigned: 3 },
    ]);
    expect(homeGuardDemandSeeds({ challenge: 'standard', atMajorWar: true, perception })).toEqual([
      { role: 'frontline', sourceId: HOME_GUARD_SOURCE_ID, priority: 85, desired: 2, assigned: 1 },
    ]);
    expect(homeGuardDemandSeeds({ challenge: 'veteran', atMajorWar: true, perception })).toEqual([
      { role: 'frontline', sourceId: HOME_GUARD_SOURCE_ID, priority: 85, desired: 2, assigned: 1 },
    ]);
  });
});

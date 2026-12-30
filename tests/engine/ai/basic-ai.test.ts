import { shortOf } from '../../helpers/force-demand';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { vi } from 'vitest';
import * as tradeExecutor from '@/domain/minor-civs/quest-aware-trade.commands';
import { getGovernanceCapacity, getGovernanceLoad } from '@/domain/governance/governance-capacity.queries';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { executeAction } from '@/engine/ai/ai-major-turn';
import { canDeclareWarForPreparedPlan } from '@/engine/ai/ai-diplomacy-turn';
import { applyAiCityLevyPolicy, chooseAiGovernorMove } from '@/engine/ai/ai-governance-turn';
import { fortifyIdleAIGarrisons } from '@/engine/ai/ai-idle-rest';
import { chooseAiSpyTarget } from '@/engine/ai/ai-spy-decisions';
import { getLivingNonHumanMajorIds, processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { applyAiCityStateWar, wantsCityStateConquest } from '@/engine/ai/ai-diplomacy';
import { createOperationalRouting, getOperationalRoute } from '@/engine/ai/ai-operational-routing';
import { NATIONAL_INTENT_POSTURE } from '@/engine/ai/ai-national-intent-posture';
import { buildMajorCivPerception } from '@/engine/ai/ai-perception';
import { assignGovernor, GOVERNOR_REASSIGNMENT_LOCK_TURNS } from '@/domain/governance/governor.queries';
import {
  prepareMajorCivStrategicPlan,
  type PreparedMajorCivPlan,
} from '@/engine/ai/ai-prepared-turn';
import { announced, EventBus, published } from '@/kernel/event-bus';
import { createEmptyMajorCivPlanPortfolio } from '@/domain/civs/empty-opponent-ai-state.catalog';
import type { City, GameEvents, GameState, HexCoord, UnitType } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { appeaseFaction, getCityAppeaseCost } from '@/domain/governance/faction-commands.commands';
import { setFederalismStance, FEDERALISM_LOCK_TURNS } from '@/domain/governance/faction-federalism.queries';
import { createEspionageCivState, createSpyFromUnit } from '@/systems/espionage-system';
import { hexKey, mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { setMinorCivWarState } from '@/domain/minor-civs/minor-civ-actions.commands';
import { declareMajorWar, makeMajorPeace } from '@/domain/diplomacy/diplomacy-war.commands';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { tickLegendaryWonderProjects } from '@/domain/wonders/wonder-race.turn';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { removeUnits } from '@/domain/units/unit-removal.commands';

function runAiTurn(state: GameState, civId: string, bus: EventBus): WorkingState {
  const living = getLivingNonHumanMajorIds(state);
  if (living.length === 1 && living[0] === civId) {
    return workingStateOf(processNonHumanMajorRound(state, bus).state);
  }
  const working = structuredClone(state);
  const prepared = prepareMajorCivStrategicPlan(structuredClone(working), civId);
  return workingStateOf(processPreparedAITurn(working, prepared, bus).state);
}
import { getEraAdvancementTechs } from '@/domain/research/civilization-era.queries';
import { getAIStrategicRoles } from '@/domain/units/strategic-roles.queries';
import { generateAIProductionCandidates } from '@/engine/ai/ai-production';
import type { ResourceType } from '@/core/types';
import { makeVassalageFixture } from '../../systems/helpers/vassalage-fixture';
import { assertBilateralWar } from '../../helpers/save-state-invariants';
import { buildKnownPathMap, findLandFrontier } from '@/engine/ai/ai-path-knowledge';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { withReportTurn } from '../../helpers/domination-intel';
import { owned, ownedAll, ownedDiplomacy, ownedFirst, ownedOpponentAI } from '../../helpers/owned-state';
import { createMicroBoard, createSmallGameBoard } from '../../helpers/micro-board';
import { completeCivs } from '../../helpers/complete-civs';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('#1784 city-state conquest through the AI turn', () => {
  const aiId = 'ai-1';

  function processNextTurn(state: WorkingState, bus = new EventBus()) {
    state.turn += 1;
    for (const unitId of fixtureValue(state.civilizations[aiId]).units) {
      state.units[unitId] = resetUnitTurn(fixtureValue(state.units[unitId]));
    }
    return runAiTurn(state, aiId, bus);
  }

  function setup(unreachable = false) {
    let state = createSmallGameBoard({ seed: 'city-state-conquest-1784' });
    const minor = Object.values(state.minorCivs).find(entry => !entry.isDestroyed)!;
    const target = state.cities[minor.cityId];
    state = workingStateOf(removeUnits(state, [...fixtureValue(state.civilizations[aiId]).units, ...minor.units], { reason: 'eliminated' }).state);
    state.turn = 45;
    const civ = owned(state.civilizations, aiId);
    civ.civType = 'zulu';
    owned(civ, 'techState').completed = [1, 2].flatMap(era => getEraAdvancementTechs(era).map(tech => tech.id));
    owned(civ, 'visibility').tiles = {};
    owned(civ, 'visibility').lastSeen = {};
    const localTiles = Object.values(owned(state, 'map').tiles)
      .filter(tile => mapDistance(state.map, tile.coord, fixtureValue(target).position) <= 6);
    const ownSite = localTiles.find(tile => mapDistance(state.map, tile.coord, fixtureValue(target).position) === 4
      && !Object.values(state.cities).some(city => hexKey(city.position) === hexKey(tile.coord)))!;
    const approach = localTiles.filter(tile => mapDistance(state.map, tile.coord, fixtureValue(target).position) === 2
      && !Object.values(state.units).some(unit => hexKey(unit.position) === hexKey(tile.coord)));
    for (const tile of localTiles) {
      tile.terrain = 'grassland';
      tile.owner = null;
      tile.resource = null;
      owned(civ, 'visibility').tiles[hexKey(tile.coord)] = 'visible';
    }
    fixtureValue(owned(state, 'map').tiles[hexKey(fixtureValue(target).position)]).owner = minor.id;
    if (unreachable) {
      for (const coord of mapNeighbors(state.map, fixtureValue(target).position)) {
        fixtureValue(owned(state, 'map').tiles[hexKey(coord)]).terrain = 'ocean';
      }
    }
    const city = foundCity(aiId, ownSite.coord, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities.push(city.id);
    for (const tile of approach.slice(0, 4)) {
      const unit = createUnit('swordsman', aiId, tile.coord, state.idCounters);
      state.units[unit.id] = unit;
      civ.units.push(unit.id);
    }
    return { state, minorId: minor.id, target };
  }

  it('makes bilateral peace when the city-state is unreachable despite the same conquest preference', () => {
    const { state, minorId } = setup(true);
    const personality = resolveCivDefinition(state, 'zulu')!.personality;
    const atPeace = runAiTurn(state, aiId, new EventBus());
    expect(fixtureValue(atPeace.civilizations[aiId]).diplomacy.atWarWith).not.toContain(minorId);
    const war = setMinorCivWarState(state, aiId, minorId, true).state;
    expect(fixtureValue(war.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);
    expect(fixtureValue(war.minorCivs[minorId]).diplomacy.atWarWith).toContain(aiId);
    expect(wantsCityStateConquest(war, aiId, minorId, personality, NATIONAL_INTENT_POSTURE.develop)).toBe(true);

    const next = runAiTurn(war, aiId, new EventBus());

    expect(fixtureValue(next.civilizations[aiId]).diplomacy.atWarWith).not.toContain(minorId);
    expect(fixtureValue(next.minorCivs[minorId]).diplomacy.atWarWith).not.toContain(aiId);
    expect(fixtureValue(next.civilizations[aiId]).diplomacy.events.filter(event => event.otherCiv === minorId)
      .map(event => event.type)).toEqual(['war_declared', 'peace_made']);
  });

  it('declares for a reachable capture plan and follows through with the shared conquest action', () => {
    const { state, minorId, target } = setup();
    const bus = new EventBus();
    const destroyed = vi.fn();
    bus.on('minor-civ:destroyed', destroyed);
    const next = runAiTurn(state, aiId, bus);

    expect(next.opponentAI?.majorCivs[aiId]?.primaryPlan).toMatchObject({
      objective: 'capture', target: { kind: 'city', id: fixtureValue(target).id },
    });
    expect(fixtureValue(next.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);
    expect(fixtureValue(next.minorCivs[minorId]).diplomacy.atWarWith).toContain(aiId);

    const conquered = processNextTurn(next, bus);
    expect(fixtureValue(conquered.cities[fixtureValue(target).id]).owner).toBe(aiId);
    expect(fixtureValue(conquered.minorCivs[minorId]).isDestroyed).toBe(true);
    expect(fixtureValue(conquered.civilizations[aiId]).diplomacy.atWarWith).not.toContain(minorId);
    expect(fixtureValue(conquered.minorCivs[minorId]).diplomacy.atWarWith).toEqual([]);
    expect(destroyed).toHaveBeenCalledOnce();
  });

  it('makes peace when the active target is dropped and gives the settlement time to hold', () => {
    const { state, minorId, target } = setup();
    const atWar = runAiTurn(state, aiId, new EventBus());
    expect(atWar.opponentAI?.majorCivs[aiId]?.primaryPlan?.target).toMatchObject({ kind: 'city', id: fixtureValue(target).id });
    expect(fixtureValue(atWar.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);

    // Close the land approach and return the force to the far side of it.
    const approach = mapNeighbors(atWar.map, fixtureValue(target).position);
    for (const coord of approach) fixtureValue(owned(atWar, 'map').tiles[hexKey(coord)]).terrain = 'ocean';
    for (const unitId of fixtureValue(atWar.civilizations[aiId]).units) {
      owned(atWar.units, unitId).position = { ...fixtureValue(state.units[unitId]).position };
    }
    const peace = processNextTurn(atWar);
    expect(peace.opponentAI?.majorCivs[aiId]?.primaryPlan?.target).not.toMatchObject({ kind: 'city', id: fixtureValue(target).id });
    expect(fixtureValue(peace.civilizations[aiId]).diplomacy.atWarWith).not.toContain(minorId);
    expect(fixtureValue(peace.minorCivs[minorId]).diplomacy.atWarWith).not.toContain(aiId);

    for (const coord of approach) fixtureValue(owned(peace, 'map').tiles[hexKey(coord)]).terrain = 'grassland';
    const next = processNextTurn(peace);
    expect(fixtureValue(next.civilizations[aiId]).diplomacy.events.filter(event => event.otherCiv === minorId)
      .map(event => event.type)).toEqual(['war_declared', 'peace_made']);
  });

  it('keeps an old war while the capture force is making progress', () => {
    const { state, minorId, target } = setup();
    const atWar = workingStateOf(setMinorCivWarState(state, aiId, minorId, true).state);
    atWar.turn += 20;

    const next = runAiTurn(atWar, aiId, new EventBus());

    expect(next.opponentAI?.majorCivs[aiId]?.primaryPlan?.target).toMatchObject({ kind: 'city', id: fixtureValue(target).id });
    expect(fixtureValue(next.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);
    expect(fixtureValue(next.minorCivs[minorId]).diplomacy.atWarWith).toContain(aiId);
  });

  it('requires a staged capture force to renew a settled war after the cooldown', () => {
    const { state, minorId, target } = setup();
    const bus = new EventBus();
    const atWar = runAiTurn(state, aiId, bus);
    const plan = fixtureValue(atWar.opponentAI!.majorCivs[aiId]).primaryPlan!;
    expect(plan).toMatchObject({ phase: 'advancing', target: { kind: 'city', id: fixtureValue(target).id } });
    expect(fixtureValue(atWar.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);
    const peace = workingStateOf(announced(bus, setMinorCivWarState(atWar, aiId, minorId, false)).state);
    peace.turn += 6;
    for (const unitId of plan.assignedUnitIds) {
      owned(peace.units, unitId).position = { ...fixtureValue(state.units[unitId]).position };
    }
    const unit = owned(peace.units, fixtureValue(plan.assignedUnitIds[0]));
    expect(mapDistance(peace.map, fixtureValue(unit).position, fixtureValue(target).position)).toBe(2);
    const route = getOperationalRoute(peace, fixtureValue(unit), fixtureValue(target).position, createOperationalRouting());
    expect(route?.length).toBeGreaterThan(2);
    const personality = resolveCivDefinition(peace, 'zulu')!.personality;
    const attempt = () => applyAiCityStateWar(peace, aiId, personality, NATIONAL_INTENT_POSTURE.develop, bus, () => {});

    expect(fixtureValue(attempt().civilizations[aiId]).diplomacy.atWarWith).not.toContain(minorId);

    fixtureValue(unit).position = route!.at(-2)!;
    const staged = attempt();
    expect(fixtureValue(staged.civilizations[aiId]).diplomacy.atWarWith).toContain(minorId);
    expect(fixtureValue(staged.minorCivs[minorId]).diplomacy.atWarWith).toContain(aiId);
  });
});

describe('purposeful AI war gating', () => {
  it('allows war only for the known primary target after mobilization', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-war-gate' });
    const aiId = 'ai-1';
    const playerSettler = fixtureValue(state.civilizations.player).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler');
    if (!playerSettler) throw new Error('missing player settler');
    const city = foundCity(
      'player',
      playerSettler.position,
      state.map,
      state.idCounters,
    );
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state.civilizations, aiId).knownCivilizations = ['player'];
    owned(owned(state.civilizations, aiId), 'visibility').tiles[hexKey(city.position)] = 'visible';
    const portfolio = createEmptyMajorCivPlanPortfolio();
    portfolio.primaryPlan = {
      id: 'capture-player',
      actorId: aiId,
      objective: 'capture',
      target: {
        kind: 'city',
        id: city.id,
        lastKnownPosition: city.position,
      },
      theaterId: 'player-front',
      phase: 'mobilizing',
      reasonCodes: ['continue-active-war'],
      commitment: 0.8,
      createdTurn: state.turn,
      reconsiderAfterTurn: state.turn + 2,
      expiresAfterTurn: state.turn + 8,
      lastProgressTurn: state.turn,
      requiredRoles: { capture: 1 },
      assignedUnitIds: [],
    };
    const perception = buildMajorCivPerception(state, aiId);
    const prepared: PreparedMajorCivPlan = {
      civId: aiId,
      perception,
      portfolio,
      assignments: {
        portfolio,
        assignmentsByPlanId: {},
        recoveryUnitIds: [],
        forceDemands: [],
        rejectedByUnitId: {},
      },
      forceDemands: [],
      traces: [],
      nationalIntent: {
        current: 'develop', previous: null, selectedTurn: 0, reconsiderAfterTurn: 0,
        shockActive: false, shockFreeStreak: 0, reasonCodes: [],
      },
    };

    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(false);
    portfolio.primaryPlan.phase = 'advancing';
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(true);

    const atWar = declareMajorWar(state, aiId, 'player').state;
    expect(fixtureValue(atWar.civilizations[aiId]).diplomacy.atWarWith).toContain('player');
    const settled = makeMajorPeace({ ...atWar, turn: atWar.turn + 1 }, aiId, 'player').state;
    expect(fixtureValue(settled.civilizations[aiId]).diplomacy.atWarWith).not.toContain('player');
    expect(canDeclareWarForPreparedPlan(settled, prepared, 'player')).toBe(false);

    portfolio.primaryPlan.reasonCodes = ['domination-pursuit'];
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(false);
    state.dominationIntel = {
      [aiId]: {
        defeatsByCivId: {},
        reportsByContenderId: {
          player: {
            contenderId: 'player',
            observedTurn: state.turn,
            contenderRole: 'independent',
            directVassalIds: [],
            defeatedCivIds: [],
          },
        },
      },
    };
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(true);
    state.dominationIntel[aiId] = withReportTurn(fixtureValue(state.dominationIntel[aiId]), 'player', state.turn - 6);
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(false);
    state.dominationIntel[aiId] = withReportTurn(fixtureValue(state.dominationIntel[aiId]), 'player', state.turn);
    expect(canDeclareWarForPreparedPlan(state, prepared, 'ai-2'))
      .toBe(false);
    state.cities[city.id] = {
      ...fixtureValue(state.cities[city.id]),
      owner: 'third-party-owner',
    };
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(false);
    state.cities[city.id] = city;
    if (!state.opponentAI) throw new Error('missing opponent AI state');
    ownedOpponentAI(state).migrationGraceRoundsRemaining = 1;
    expect(canDeclareWarForPreparedPlan(state, prepared, 'player'))
      .toBe(false);
  });
});

describe('purposeful AI administrative intel', () => {
  it('uses prepared force demand instead of enabled-path one-off production', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-production-demand' });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    owned(civ, 'techState').completed = ['gathering', 'siege-warfare'];
    const tile = fixtureValue(owned(state, 'map').tiles[hexKey(city.position)]);
    tile.resource = 'stone';
    tile.owner = civ.id;
    // #1506 task 10: selection funds the whole recipe, so give the AI real stone, not just access.
    state.materialReservesByCiv = {
      ...(state.materialReservesByCiv ?? {}),
      'ai-1': {
        balances: { [resourceGoodId('stone')]: { native: 10, imported: 0 } },
        reservations: [],
        incoming: [],
        lastAccruedTurn: -1,
      },
    };
    const prepared = prepareMajorCivStrategicPlan(state, civ.id);
    prepared.forceDemands = [{
      role: 'siege',
      desired: 1,
      assigned: 0,
      missing: 1,
      priority: 200,
      shortfallBySource: shortOf(['primary']),
    }];
    prepared.assignments.forceDemands = prepared.forceDemands;

    const result = processPreparedAITurn(state, prepared, new EventBus()).state;

    expect(fixtureValue(result.cities[city.id]).productionQueue).toEqual(['catapult']);
  });

  // #1066 follow-up (see docs/superpowers/specs/2026-09-17-issue-1066-auto-explore-recency-trap-design.md
  // §7.4): before this fix, nothing ever cleared a unit's administrative
  // `auto-explore` automation once a plan claimed it for the round, so
  // turn-manager.ts's per-civ turn-start loop kept re-issuing its exploration
  // move indefinitely, consuming its movement before tactical dispatch ever ran.
  it('clears auto-explore automation for a unit a plan claims this round', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-reclaim-explorer' });
    const aiId = 'ai-1';
    const civ = owned(state.civilizations, aiId);
    // Found this civ's first city so getCivilizationLiveness's reason is no longer
    // 'settler' -- otherwise processAIResettlement legitimately mutates state before
    // this test's hand-crafted `prepared` is used, discarding it in favor of a freshly
    // recomputed one (processAITurnInternal resets `preparedForTurn` whenever
    // resettlement actually changes state).
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const warrior = ownedFirst(state.units, unit => unit.owner === aiId && unit.type === 'warrior');
    if (!warrior) throw new Error('missing ai warrior');
    warrior.automation = { mode: 'auto-explore', startedTurn: state.turn, lastTargets: [] };
    const prepared = prepareMajorCivStrategicPlan(state, aiId);
    prepared.assignments.assignmentsByPlanId = { 'fake-plan': [warrior.id] };

    const result = processPreparedAITurn(state, prepared, new EventBus()).state;

    expect(result.units[warrior.id]?.automation).toBeUndefined();
  });

  it('promotes the valid research queue on the enabled path', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-research-queue' });
    const civ = owned(state.civilizations, 'ai-1');
    owned(civ, 'techState').currentResearch = null;
    owned(civ, 'techState').researchProgress = 7;
    owned(civ, 'techState').researchQueue = ['fire', 'writing'];
    const prepared = prepareMajorCivStrategicPlan(state, civ.id);

    const result = processPreparedAITurn(state, prepared, new EventBus()).state;

    expect(fixtureValue(result.civilizations[civ.id]).techState).toMatchObject({
      currentResearch: 'fire',
      researchProgress: 7,
      researchQueue: ['writing'],
    });
  });

  it('does not select a live foreign city absent from prepared perception', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-hidden-spy-city' });
    const aiId = 'ai-1';
    const playerSettler = fixtureValue(state.civilizations.player).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler');
    if (!playerSettler) throw new Error('missing player settler');
    const city = foundCity(
      'player',
      playerSettler.position,
      state.map,
      state.idCounters,
    );
    state.cities[city.id] = city;
    owned(state.civilizations, 'player').cities = [city.id];
    owned(state.civilizations, aiId).knownCivilizations = ['player'];
    const perception = { ...buildMajorCivPerception(state, aiId), knownCities: [] };

    expect(chooseAiSpyTarget(state, aiId, perception)).toBeNull();
  });

  it('plans production from remembered resource ownership instead of hidden live changes', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-remembered-resource' });
    const aiId = 'ai-1';
    state.turn = 10;
    const settler = fixtureValue(state.civilizations[aiId]).units
      .map(id => state.units[id])
      .find(unit => unit?.type === 'settler');
    if (!settler) throw new Error('missing AI settler');
    const city = foundCity(
      aiId,
      settler.position,
      state.map,
      state.idCounters,
    );
    state.cities[city.id] = city;
    owned(state.civilizations, aiId).cities = [city.id];
    for (const unitId of fixtureValue(state.civilizations[aiId]).units) {
      delete state.units[unitId];
    }
    owned(state.civilizations, aiId).units = [];
    owned(owned(state.civilizations, aiId), 'techState').completed = ['gathering', 'foraging'];
    state.builtNationalProjects = Object.fromEntries(
      Object.entries(BUILDINGS)
        .filter(([, building]) => Boolean(building.nationalProject))
        .map(([buildingId]) => [
          `${aiId}:${buildingId}`,
          { civId: aiId, cityId: city.id, eraBuilt: state.era },
        ]),
    );

    const resourceTile = Object.values(owned(state, 'map').tiles).find(tile => {
      const distance = hexDistance(city.position, tile.coord);
      return distance >= 2 && distance <= 8;
    });
    if (!resourceTile) throw new Error('missing nearby resource tile');
    const resourceKey = hexKey(resourceTile.coord);
    owned(owned(state.civilizations, aiId), 'visibility').tiles = {
      [resourceKey]: 'fog',
    };
    owned(owned(state.civilizations, aiId), 'visibility').lastSeen = {
      [resourceKey]: {
        coord: { ...resourceTile.coord },
        terrain: resourceTile.terrain,
        elevation: resourceTile.elevation,
        resource: 'stone',
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: resourceTile.hasRiver,
        wonder: resourceTile.wonder,
        observedTurn: state.turn - 1,
        source: 'observed',
      },
    };
    resourceTile.resource = 'stone';
    resourceTile.owner = 'player';
    resourceTile.improvement = 'quarry';

    expect(buildMajorCivPerception(state, aiId).knownResources)
      .toContainEqual(expect.objectContaining({
        resource: 'stone',
        owner: null,
        confidence: 'remembered',
      }));

    const result = runAiTurn(state, aiId, new EventBus());

    expect(fixtureValue(result.cities[city.id]).productionQueue[0]).toBe('expedition');
    expect(fixtureValue(result.civilizations[aiId]).techState.currentResearch).not.toBeNull();
  });

  it('does not move an exhausted spy toward a known foreign city', () => {
    const state = createSmallGameBoard({ seed: 'purposeful-exhausted-spy' });
    const aiId = 'ai-1';
    const spyStart = { q: 0, r: 0 };
    const targetTile = Object.values(state.map.tiles).find(tile =>
      hexDistance(spyStart, tile.coord) === 2);
    if (!targetTile) throw new Error('missing spy target tile');
    const targetCity = foundCity(
      'player',
      targetTile.coord,
      state.map,
      state.idCounters,
    );
    state.cities[targetCity.id] = targetCity;
    owned(state.civilizations, 'player').cities = [targetCity.id];
    owned(state.civilizations, aiId).knownCivilizations = ['player'];
    owned(owned(state.civilizations, aiId), 'visibility').tiles = {
      [hexKey(targetCity.position)]: 'visible',
    };
    state.units = {
      'exhausted-spy': {
        ...createUnit('spy_scout', aiId, spyStart, state.idCounters),
        id: 'exhausted-spy',
        movementPointsLeft: 0,
      },
    };
    owned(state.civilizations, aiId).units = ['exhausted-spy'];
    owned(state.civilizations, 'player').units = [];
    state.espionage ??= {};
    state.espionage[aiId] = createEspionageCivState();

    const result = runAiTurn(state, aiId, new EventBus());

    expect(fixtureValue(result.units['exhausted-spy']).position).toEqual(spyStart);
  });

  /** Two strips of land parted by a strait, a rival city on each; the spy stands on the southern strip. */
  function straitGame(start: HexCoord) {
    const state = createSmallGameBoard({ seed: 'spy-across-the-strait' });
    const aiId = 'ai-1';
    const template = draftOf(fixtureValue(Object.values(state.map.tiles)[0]));
    state.map = { width: 12, height: 5, wrapsHorizontally: false, rivers: [], tiles: {} };
    for (let q = 0; q < 12; q += 1) {
      for (let r = 0; r < 5; r += 1) {
        owned(state, 'map').tiles[hexKey({ q, r })] = {
          ...template, coord: { q, r }, terrain: r === 2 ? 'ocean' : 'plains', elevation: 'lowland',
          resource: null, improvement: 'none', owner: null, hasRiver: false, wonder: null,
        };
      }
    }
    const acrossWater = foundCity('player', { q: 1, r: 1 }, state.map, state.idCounters);
    const onFoot = foundCity('player', { q: 8, r: 3 }, state.map, state.idCounters);
    state.cities = { [acrossWater.id]: acrossWater, [onFoot.id]: onFoot };
    owned(state.civilizations, 'player').cities = [acrossWater.id, onFoot.id];
    owned(state.civilizations, 'player').units = [];
    const civ = owned(state.civilizations, aiId);
    civ.knownCivilizations = ['player'];
    owned(civ, 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
    state.units = { spy: { ...createUnit('spy_scout', aiId, start, state.idCounters), id: 'spy' } };
    civ.units = ['spy'];
    state.espionage ??= {};
    state.espionage[aiId] = createEspionageCivState();
    return { state: refreshLastSeenPresentationsForCiv(state, aiId), aiId, onFoot };
  }

  it('sends a spy to the nearest city it can walk to when a nearer one lies across the water (#1934)', () => {
    const start = { q: 1, r: 3 };
    const { state, aiId, onFoot } = straitGame(start);

    const result = runAiTurn(state, aiId, new EventBus());

    expect(mapDistance(state.map, fixtureValue(result.units.spy).position, onFoot.position))
      .toBeLessThan(mapDistance(state.map, start, onFoot.position));
  });

  it('never sends a spy exploring, and calls back one that an older save left exploring (#1934)', () => {
    const start = { q: 4, r: 3 };
    const { state, aiId, onFoot } = straitGame(start);
    expect(fixtureValue(runAiTurn(structuredClone(state), aiId, new EventBus()).units.spy).automation).toBeUndefined();

    owned(state.units, 'spy').automation = { mode: 'auto-explore', startedTurn: 1, lastTargets: [] };
    const result = runAiTurn(state, aiId, new EventBus());

    expect(fixtureValue(result.units.spy).automation).toBeUndefined();
    expect(mapDistance(state.map, fixtureValue(result.units.spy).position, onFoot.position))
      .toBeLessThan(mapDistance(state.map, start, onFoot.position));
  });
});

function makeAiRebelState(): WorkingState {
  return completeCivs({
    turn: 12,
    era: 2,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'ai-1',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
        '1,0': {
          coord: { q: 1, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {
      'unit-ai': {
        id: 'unit-ai',
        type: 'warrior',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        movementPointsLeft: 2,
        health: 100,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
      'unit-rebel': {
        id: 'unit-rebel',
        type: 'warrior',
        owner: 'rebels',
        position: { q: 1, r: 0 },
        movementPointsLeft: 2,
        health: 1,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
    },
    cities: {
      'city-ai': {
        id: 'city-ai',
        name: 'Thebes',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 2,
        unrestTurns: 0,
        spyUnrestBonus: 20,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'rome',
        cities: ['city-ai'],
        units: ['unit-ai'],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: {},
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 1 },
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as WorkingState);
}

describe('AI attack targeting', () => {
  it('does not let AI melee units attack non-adjacent targets', () => {
    const state = createSmallGameBoard({ seed: 'ai-melee-range' });
    const attacker = createUnit('warrior', 'ai-1', { q: 0, r: 0 }, mkC());
    attacker.id = 'ai-warrior';
    const defender = createUnit('warrior', 'player', { q: 2, r: 0 }, mkC());
    defender.id = 'player-warrior';
    state.units = { [attacker.id]: attacker, [defender.id]: defender };
    owned(state.civilizations, 'ai-1').units = [attacker.id];
    owned(state.civilizations, 'player').units = [defender.id];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    const combatEvents: unknown[] = [];
    const bus = new EventBus();
    bus.on('combat:resolved', payload => combatEvents.push(payload));

    runAiTurn(state, 'ai-1', bus);

    expect(combatEvents).toHaveLength(0);
    expect(state.units[attacker.id]).toBeDefined();
    expect(state.units[defender.id]).toBeDefined();
  });

  it('does not launch an unplanned ranged attack from contact alone', () => {
    const state = createSmallGameBoard({ seed: 'ai-archer-range' });
    const attacker = createUnit('archer', 'ai-1', { q: 0, r: 0 }, mkC());
    attacker.id = 'ai-archer';
    const defender = createUnit('warrior', 'player', { q: 2, r: 0 }, mkC());
    defender.id = 'player-warrior';
    state.units = { [attacker.id]: attacker, [defender.id]: defender };
    owned(state.civilizations, 'ai-1').units = [attacker.id];
    owned(state.civilizations, 'player').units = [defender.id];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    const combatEvents: unknown[] = [];
    const bus = new EventBus();
    bus.on('combat:resolved', payload => combatEvents.push(payload));

    runAiTurn(state, 'ai-1', bus);

    expect(combatEvents).toHaveLength(0);
    expect(state.units[attacker.id]?.position).toEqual({ q: 0, r: 0 });
  });

  it('pillages an enemy improved tile it is already at war with, using its action (#541)', () => {
    const state = createSmallGameBoard({ seed: 'ai-pillage-at-war' });
    const raider = createUnit('warrior', 'ai-1', { q: 3, r: 3 }, mkC());
    raider.id = 'raider';
    state.units = { [raider.id]: raider };
    owned(state.civilizations, 'ai-1').units = [raider.id];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(state, 'map').tiles['3,3'] = {
      ...draftOf(fixtureValue(state.map.tiles['3,3'])),
      owner: 'player', improvement: 'farm', improvementTurnsLeft: 0,
    };

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.units[raider.id]).hasActed).toBe(true);
    expect(fixtureValue(result.map.tiles['3,3']).improvement).toBe('none');
  });

  it('does not pillage a tile owned by a civ it is not at war with (#541)', () => {
    const state = createSmallGameBoard({ seed: 'ai-no-pillage-at-peace' });
    const raider = createUnit('warrior', 'ai-1', { q: 3, r: 3 }, mkC());
    raider.id = 'raider';
    state.units = { [raider.id]: raider };
    owned(state.civilizations, 'ai-1').units = [raider.id];
    owned(state, 'map').tiles['3,3'] = {
      ...draftOf(fixtureValue(state.map.tiles['3,3'])),
      owner: 'player', improvement: 'farm', improvementTurnsLeft: 0,
    };

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.map.tiles['3,3']).improvement).toBe('farm');
  });

  it('pillages a null-owner (unclaimed) improved tile without needing a war check (#541 second-pass review)', () => {
    // canPillageTile treats null-owner tiles as pillageable (no diplomatic owner to be at
    // war with), same as the player's own Pillage action -- the AI loop's original
    // `!tile.owner` guard rejected null-owner tiles outright, an inconsistency between what
    // the player could pillage and what the AI would even attempt.
    const state = createSmallGameBoard({ seed: 'ai-pillage-unclaimed' });
    const raider = createUnit('warrior', 'ai-1', { q: 3, r: 3 }, mkC());
    raider.id = 'raider';
    state.units = { [raider.id]: raider };
    owned(state.civilizations, 'ai-1').units = [raider.id];
    owned(state, 'map').tiles['3,3'] = {
      ...draftOf(fixtureValue(state.map.tiles['3,3'])),
      owner: null, improvement: 'farm', improvementTurnsLeft: 0,
    };

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.units[raider.id]).hasActed).toBe(true);
    expect(fixtureValue(result.map.tiles['3,3']).improvement).toBe('none');
  });

  it('does not make AI units opportunistically attack minor-civ units', () => {
    const state = createSmallGameBoard({ seed: 'ai-minor-neutral-range' });
    const attacker = createUnit('warrior', 'ai-1', { q: 0, r: 0 }, mkC());
    attacker.id = 'ai-warrior';
    const defender = createUnit('warrior', 'mc-sparta', { q: 1, r: 0 }, mkC());
    defender.id = 'minor-warrior';
    state.units = { [attacker.id]: attacker, [defender.id]: defender };
    owned(state.civilizations, 'ai-1').units = [attacker.id];
    const combatEvents: unknown[] = [];
    const bus = new EventBus();
    bus.on('combat:resolved', payload => combatEvents.push(payload));

    runAiTurn(state, 'ai-1', bus);

    expect(combatEvents).toHaveLength(0);
    expect(state.units[defender.id]).toBeDefined();
  });
});

function makeAiDefenseSpyState(): WorkingState {
  return completeCivs({
    turn: 12,
    era: 3,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'ai-1',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
        '4,0': {
          coord: { q: 4, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'player',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {},
    cities: {
      'city-ai': {
        id: 'city-ai',
        name: 'Capital',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-player': {
        id: 'city-player',
        name: 'Target',
        owner: 'player',
        position: { q: 4, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 4, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'annuvin',
        cities: ['city-ai'],
        units: [],
        techState: {
          completed: ['espionage-scouting', 'espionage-informants', 'spy-networks'],
          currentResearch: null,
          researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { player: -30 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
      player: {
        id: 'player',
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'egypt',
        cities: ['city-player'],
        units: [],
        techState: {
          completed: [],
          currentResearch: null,
          researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { 'ai-1': -30 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    espionage: {
      'ai-1': { ...createEspionageCivState(), maxSpies: 2 },
      player: createEspionageCivState(),
    },
  } as WorkingState);
}

function makeAiBreakawayState(): GameState {
  return completeCivs({
    turn: 25,
    era: 4,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'ai-1',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
        '4,0': {
          coord: { q: 4, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'breakaway-city-border',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {},
    cities: {
      'city-ai': {
        id: 'city-ai',
        name: 'Capital',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-border': {
        id: 'city-border',
        name: 'Free Border',
        owner: 'breakaway-city-border',
        position: { q: 4, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 4, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'rome',
        cities: ['city-ai'],
        units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { 'breakaway-city-border': 20 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
      'breakaway-city-border': {
        id: 'breakaway-city-border',
        name: 'Free Border',
        color: '#c2410c',
        isHuman: false,
        civType: 'generic',
        cities: ['city-border'],
        units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { 'ai-1': 20 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
        breakaway: {
          originOwnerId: 'ai-1',
          originCityId: 'city-border',
          startedTurn: 5,
          establishesOnTurn: 55,
          status: 'secession',
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as GameState);
}

function makeAdjacentExposedCityState({ population }: { population: number }): GameState {
  const state = createSmallGameBoard({ seed: 'ai-city-capture' });
  state.currentPlayer = 'ai-1';
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -60;
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -60;

  const template = Object.values(state.units).find(unit => unit.owner === 'ai-1' && unit.type === 'warrior');
  if (!template) {
    throw new Error('missing ai warrior fixture');
  }

  // #1064: delete the ORIGINAL stray units (createNewGame's default settler + warrior)
  // -- reassigning civ.units below does not remove them from state.units, and
  // getCivilizationLiveness scans state.units by OWNERSHIP, not civ.units membership.
  // Leaving them in place made this civ falsely "living, reason: settler", which
  // triggered processAIResettlement against the wrong (stray) unit and produced a
  // nonsensical operational anchor for candidate generation.
  for (const id of [...fixtureValue(state.civilizations['ai-1']).units]) {
    delete state.units[id];
  }

  state.units['ai-attacker'] = {
    ...template,
    id: 'ai-attacker',
    owner: 'ai-1',
    position: { q: 0, r: 0 },
    movementPointsLeft: 2,
    hasMoved: false,
  };
  owned(state.civilizations, 'ai-1').units = ['ai-attacker'];

  // #1064: a real city, so the civ is genuinely "living" (reason: city) with a sensible
  // operational anchor -- matching what this fixture's own name already claimed. mkC()
  // matches this file's existing convention (used by city-player just below) -- its
  // auto-generated id is always overridden by an explicit id right after, so the
  // counter resetting to 1 every call never collides with the map's existing cities.
  state.cities['city-ai1'] = {
    ...foundCity('ai-1', { q: 0, r: 0 }, state.map, mkC()),
    id: 'city-ai1',
  };
  owned(state.civilizations, 'ai-1').cities = ['city-ai1'];

  state.cities['city-player'] = {
    ...foundCity('player', { q: 1, r: 0 }, state.map, mkC()),
    id: 'city-player',
    name: 'Memphis',
    owner: 'player',
    position: { q: 1, r: 0 },
    population,
    ownedTiles: [{ q: 1, r: 0 }],
  };
  owned(state.civilizations, 'player').cities = ['city-player'];
  fixtureValue(owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })]).owner = 'player';

  // #1064: reveal the target properly -- perception requires actual visibility, and
  // this fixture never granted it, so no capture candidate could ever be generated at
  // all (a second, independent reason the pre-existing "no moves" assertion passed for
  // the wrong reason: no plan ever existed to progress in the first place).
  owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
  owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey({ q: 1, r: 0 })] = 'visible';
  owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey({ q: 0, r: 0 })] = 'visible';

  return state;
}

function makeAiPeaceRequestState(): WorkingState {
  const state = createSmallGameBoard({ seed: 'ai-peace-request' });
  state.currentPlayer = 'ai-1';
  ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 10;
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 10;
  state.pendingDiplomacyRequests = [];
  return state;
}

function makeLegendaryWonderAiFixture(options: { duplicateLostRace?: boolean } = {}): GameState {
  const state = completeCivs({
    turn: 40,
    era: 4,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'ai-1',
          improvementTurnsLeft: 0,
          hasRiver: true,
          wonder: null,
        },
        '4,0': {
          coord: { q: 4, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'player',
          improvementTurnsLeft: 0,
          hasRiver: true,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {},
    cities: {
      'city-ai': {
        id: 'city-ai',
        name: 'Capital',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: ['legendary:grand-canal'],
        productionProgress: 40,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-player': {
        id: 'city-player',
        name: 'Rival',
        owner: 'player',
        position: { q: 4, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: [],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 4, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'rome',
        cities: ['city-ai'],
        units: [],
        techState: { completed: ['city-planning', 'printing'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { player: -10 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
      player: {
        id: 'player',
        name: 'Player',
        color: '#4a90d9',
        isHuman: true,
        civType: 'egypt',
        cities: ['city-player'],
        units: [],
        techState: { completed: ['city-planning', 'printing'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 100,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: { 'ai-1': -10 },
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 },
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    espionage: {
      'ai-1': {
        spies: {
          'spy-ai-1': {
            id: 'spy-ai-1',
            owner: 'ai-1',
            name: 'Agent Cipher',
            unitType: 'spy_scout',
            targetCivId: 'player',
            targetCityId: 'city-player',
            position: { q: 4, r: 0 },
            status: 'stationed',
            experience: 0,
            currentMission: null,
            cooldownTurns: 0,
            promotionAvailable: false,
          },
        },
        maxSpies: 1,
        counterIntelligence: {},
      },
      player: createEspionageCivState(),
    },
    legendaryWonderProjects: {
      'grand-canal': {
        wonderId: 'grand-canal',
        ownerId: 'ai-1',
        cityId: 'city-ai',
        phase: 'building',
        investedProduction: 40,
        transferableProduction: 0,
        questSteps: [],
      },
      'grand-canal-rival': {
        wonderId: 'grand-canal',
        ownerId: 'player',
        cityId: 'city-player',
        phase: 'building',
        investedProduction: 180,
        transferableProduction: 0,
        questSteps: [],
      },
    },
  } as WorkingState);

  if (options.duplicateLostRace) {
    owned(state, 'map').tiles['1,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 1, r: 0 },
      owner: 'ai-1',
      hasRiver: false,
    };
    owned(state, 'map').tiles['0,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['0,0'])),
      coord: { q: 0, r: 1 },
      owner: 'ai-1',
      hasRiver: false,
    };
    owned(state, 'map').tiles['5,0'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 5, r: 0 },
      owner: 'player',
      hasRiver: false,
    };
    owned(state, 'map').tiles['4,1'] = {
      ...draftOf(fixtureValue(state.map.tiles['4,0'])),
      coord: { q: 4, r: 1 },
      owner: 'player',
      hasRiver: false,
    };
    state.cities['city-ai-2'] = {
      ...fixtureValue(state.cities['city-ai']),
      id: 'city-ai-2',
      name: 'Second Capital',
      position: { q: 0, r: 1 },
      productionQueue: ['legendary:oracle-of-delphi'],
      productionProgress: 60,
      ownedTiles: [{ q: 0, r: 1 }, { q: 1, r: 0 }],
    };
    state.cities['city-player-2'] = {
      ...fixtureValue(state.cities['city-player']),
      id: 'city-player-2',
      name: 'Second Rival',
      position: { q: 4, r: 1 },
      ownedTiles: [{ q: 4, r: 1 }, { q: 5, r: 0 }],
    };
    owned(state.civilizations, 'ai-1').cities.push('city-ai-2');
    owned(state.civilizations, 'player').cities.push('city-player-2');
    owned(state.espionage, 'ai-1').spies['spy-ai-2'] = {
      id: 'spy-ai-2',
      owner: 'ai-1',
      name: 'Agent Ember',
      unitType: 'spy_scout',
      targetCivId: 'player',
      targetCityId: 'city-player-2',
      position: { q: 4, r: 1 },
      status: 'stationed',
      experience: 0,
      currentMission: null,
      cooldownTurns: 0,
      promotionAvailable: false,
    };
    state.legendaryWonderProjects!['oracle-ai'] = {
      wonderId: 'oracle-of-delphi',
      ownerId: 'ai-1',
      cityId: 'city-ai-2',
      phase: 'building',
      investedProduction: 60,
      transferableProduction: 0,
      questSteps: [],
    };
    state.legendaryWonderProjects!['oracle-rival'] = {
      wonderId: 'oracle-of-delphi',
      ownerId: 'player',
      cityId: 'city-player-2',
      phase: 'building',
      investedProduction: 180,
      transferableProduction: 0,
      questSteps: [],
    };
  }

  return state;
}

function makeLegendaryWonderOpportunityFixture(): GameState {
  return completeCivs({
    turn: 44,
    era: 4,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 10,
      height: 8,
      tiles: {
        '0,0': { coord: { q: 0, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: true, wonder: null },
        '1,0': { coord: { q: 1, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: 'stone', improvement: 'quarry', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: true, wonder: null },
        '2,0': { coord: { q: 2, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        '5,0': { coord: { q: 5, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: true, wonder: null },
        '6,0': { coord: { q: 6, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: true, wonder: null },
        '7,0': { coord: { q: 7, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {},
    cities: {
      'city-ai-1': {
        id: 'city-ai-1',
        name: 'Capital',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 6,
        food: 0,
        foodNeeded: 20,
        buildings: ['granary', 'workshop', 'market'],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 0, r: 0 }, { q: 1, r: 0 }, { q: 2, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-ai-2': {
        id: 'city-ai-2',
        name: 'Harbor',
        owner: 'ai-1',
        position: { q: 5, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: ['granary', 'library', 'market'],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 5, r: 0 }, { q: 6, r: 0 }, { q: 7, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
      'city-ai-3': {
        id: 'city-ai-3',
        name: 'Archive',
        owner: 'ai-1',
        position: { q: 8, r: 0 },
        population: 4,
        food: 0,
        foodNeeded: 20,
        buildings: ['granary', 'library', 'market'],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 8, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'rome',
        cities: ['city-ai-1', 'city-ai-2', 'city-ai-3'],
        units: [],
        techState: {
          completed: ['gathering', 'philosophy', 'sacred-sites', 'city-planning', 'printing', 'banking', 'agricultural-science', 'astronomy', 'navigation'],
          currentResearch: null,
          researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 200,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: {},
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 3, peakMilitary: 0 },
        },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {
      '0,0': ['ai-1'],
      '1,0': ['ai-1'],
    },
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    legendaryWonderProjects: {
      'ai-1:city-ai-1:oracle-of-delphi': {
        wonderId: 'oracle-of-delphi',
        ownerId: 'ai-1',
        cityId: 'city-ai-1',
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'discover-natural-wonder', description: 'Discover a natural wonder', completed: true },
          { id: 'complete-pilgrimage-route', description: 'Complete a pilgrimage route', completed: true },
        ],
      },
      'ai-1:city-ai-2:grand-canal': {
        wonderId: 'grand-canal',
        ownerId: 'ai-1',
        cityId: 'city-ai-2',
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'connect-two-cities', description: 'Connect two cities', completed: true },
          { id: 'grow-river-city', description: 'Grow a river city', completed: true },
        ],
      },
      'ai-1:city-ai-3:world-archive': {
        wonderId: 'world-archive',
        ownerId: 'ai-1',
        cityId: 'city-ai-3',
        phase: 'ready_to_build',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'complete-four-communication-techs', description: 'Complete four communication techs', completed: true },
          { id: 'discover-natural-wonder', description: 'Discover a natural wonder', completed: true },
        ],
      },
    },
  } as GameState);
}

function makeAiBarbarianCampAttackState(): GameState {
  return completeCivs({
    turn: 22,
    era: 3,
    currentPlayer: 'ai-1',
    gameOver: false,
    winner: null,
    map: {
      width: 8,
      height: 8,
      tiles: {
        '0,0': {
          coord: { q: 0, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: 'ai-1',
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
        '1,0': {
          coord: { q: 1, r: 0 },
          terrain: 'plains',
          elevation: 'lowland',
          resource: null,
          improvement: 'none',
          owner: null,
          improvementTurnsLeft: 0,
          hasRiver: false,
          wonder: null,
        },
      },
      wrapsHorizontally: false,
      rivers: [],
    },
    units: {
      'unit-ai': {
        id: 'unit-ai',
        type: 'warrior',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        movementPointsLeft: 2,
        health: 100,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
      'unit-barbarian': {
        id: 'unit-barbarian',
        type: 'warrior',
        owner: 'barbarian',
        position: { q: 1, r: 0 },
        movementPointsLeft: 2,
        health: 1,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
    },
    cities: {
      'city-ai': {
        id: 'city-ai',
        name: 'Capital',
        owner: 'ai-1',
        position: { q: 0, r: 0 },
        population: 5,
        food: 0,
        foodNeeded: 20,
        buildings: ['granary', 'market'],
        productionQueue: [],
        productionProgress: 0,
        ownedTiles: [{ q: 0, r: 0 }],
        workedTiles: [],
        focus: 'balanced',
        maturity: 'outpost',
        grid: [[null]],
        gridSize: 3,
        unrestLevel: 0,
        unrestTurns: 0,
        spyUnrestBonus: 0,
      },
    },
    civilizations: {
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'rome',
        cities: ['city-ai'],
        units: ['unit-ai'],
        techState: {
          completed: ['architecture-arts', 'theology-tech'],
          currentResearch: null,
          researchProgress: 0,
          researchQueue: [],
          trackPriorities: {} as any,
        },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: {
          relationships: {},
          treaties: [],
          events: [],
          atWarWith: [],
          treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 1 },
        },
      },
    },
    barbarianCamps: {
      'camp-1': {
        id: 'camp-1',
        position: { q: 1, r: 0 },
        strength: 5,
        spawnCooldown: 0,
      },
    },
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    legendaryWonderProjects: {
      'sun-spire:ai-1:city-ai': {
        wonderId: 'sun-spire',
        ownerId: 'ai-1',
        cityId: 'city-ai',
        phase: 'questing',
        investedProduction: 0,
        transferableProduction: 0,
        questSteps: [
          { id: 'complete-sacred-route', description: 'Establish a sacred trade route.', completed: true },
          { id: 'defeat-nearby-stronghold', description: 'Clear a nearby barbarian stronghold.', completed: false },
        ],
      },
    },
  } as GameState);
}

describe('processAITurn', () => {
  it('does not auto-force peace on a human player', () => {
    const state = makeAiPeaceRequestState();
    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
    expect(result.pendingDiplomacyRequests).toContainEqual(
      expect.objectContaining({ fromCivId: 'ai-1', toCivId: 'player', type: 'peace' }),
    );
  });

  it('does not enqueue a duplicate reciprocal peace request when one already exists', () => {
    const state = makeAiPeaceRequestState();
    state.pendingDiplomacyRequests = [
      {
        id: 'peace:player:ai-1:1',
        type: 'peace',
        fromCivId: 'player',
        toCivId: 'ai-1',
        turnIssued: state.turn,
      },
    ];

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(result.pendingDiplomacyRequests).toHaveLength(1);
    expect(result.pendingDiplomacyRequests?.[0]?.fromCivId).toBe('player');
    expect(result.pendingDiplomacyRequests?.[0]?.toCivId).toBe('ai-1');
  });

  it('uses one current Domination counterplay peace request and never duplicates it', () => {
    const state = makeAiPeaceRequestState();
    state.dominationIntel = {
      'ai-1': {
        defeatsByCivId: {},
        reportsByContenderId: {
          'ai-2': {
            contenderId: 'ai-2', observedTurn: state.turn, contenderRole: 'independent',
            directVassalIds: ['ai-3', 'ai-4'], defeatedCivIds: [],
          },
          player: {
            contenderId: 'player', observedTurn: state.turn, contenderRole: 'independent',
            directVassalIds: [], defeatedCivIds: [],
          },
        },
      },
    };

    const once = runAiTurn(state, 'ai-1', new EventBus());
    expect(once.pendingDiplomacyRequests).toEqual([
      expect.objectContaining({ type: 'peace', fromCivId: 'ai-1', toCivId: 'player' }),
    ]);
    assertBilateralWar(once);

    const twice = runAiTurn(once, 'ai-1', new EventBus());
    expect(twice.pendingDiplomacyRequests).toEqual(once.pendingDiplomacyRequests);
    assertBilateralWar(twice);
  });

  // #2308: the army walks into a city that stands open, whatever its plan has got to.
  it.each([
    ['takes an exposed city beside its army at war, and says so', true],
    ['leaves it and its land alone at peace', false],
  ] as const)('%s', (_name, atWar) => {
    const state = workingStateOf(makeAdjacentExposedCityState({ population: 5 }));
    if (!atWar) {
      for (const [civId, other] of [['ai-1', 'player'], ['player', 'ai-1']] as const) {
        Object.assign(ownedDiplomacy(owned(state.civilizations, civId)), { atWarWith: [], relationships: { [other]: 20 } });
      }
    }
    owned(state, 'map').tiles[hexKey({ q: 1, r: 0 })] = {
      ...draftOf(fixtureValue(state.map.tiles[hexKey({ q: 1, r: 0 })])),
      terrain: 'grassland',
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };
    const bus = new EventBus();
    const captures: GameEvents['city:captured'][] = [];
    const flips: GameEvents['territory:tile-flipped'][] = [];
    bus.on('city:captured', event => captures.push(event));
    bus.on('territory:tile-flipped', event => flips.push(event));

    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(result.cities['city-player']).owner).toBe(atWar ? 'ai-1' : 'player');
    expect(captures).toHaveLength(atWar ? 1 : 0);
    expect(flips.length > 0).toBe(atWar);
  });

  it('does not throw on a fresh game', () => {
    const state = createSmallGameBoard({ seed: 'ai-test' });
    const bus = new EventBus();
    expect(() => runAiTurn(state, 'ai-1', bus)).not.toThrow();
  });

  it('returns a modified game state', () => {
    const state = createSmallGameBoard({ seed: 'ai-test' });
    const bus = new EventBus();
    const newState = runAiTurn(state, 'ai-1', bus);
    expect(newState).toBeDefined();
  });

  it('does not declare war on the opening turn in a fresh-contact state', () => {
    const state = createSmallGameBoard({ seed: 'ai-war-gate' });
    state.turn = 1;
    owned(state.civilizations, 'ai-1').civType = 'rome';
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -60;
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -60;

    const playerWarrior = ownedFirst(state.units, u => u.owner === 'player' && u.type === 'warrior');
    if (playerWarrior) {
      playerWarrior.health = 10;
    }

    const bus = new EventBus();
    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
  });

  it('counts visible rival combined arms instead of only rival warriors', () => {
    const state = createSmallGameBoard({ seed: 'ai-symmetric-visible-strength' });
    state.turn = 20;
    owned(state.civilizations, 'ai-1').civType = 'rome';
    owned(state.civilizations, 'ai-1').knownCivilizations = ['player'];
    owned(state.civilizations, 'player').knownCivilizations = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -60;
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = -60;

    const anchor = fixtureValue(state.civilizations['ai-1']).units
      .map(id => state.units[id])
      .find(Boolean)!.position;
    const rivalPosition = {
      q: (anchor.q + 2) % state.map.width,
      r: anchor.r,
    };
    for (const type of ['swordsman', 'swordsman'] as const) {
      const unit = createUnit(type, 'ai-1', anchor, state.idCounters);
      unit.id = `ai-${type}-${fixtureValue(state.civilizations['ai-1']).units.length}`;
      unit.movementPointsLeft = 0;
      state.units[unit.id] = unit;
      owned(state.civilizations, 'ai-1').units.push(unit.id);
    }
    for (const type of ['tank', 'jet_fighter'] as const) {
      const unit = createUnit(type, 'player', rivalPosition, state.idCounters);
      unit.id = `player-${type}`;
      state.units[unit.id] = unit;
      owned(state.civilizations, 'player').units.push(unit.id);
    }
    for (const id of fixtureValue(state.civilizations['ai-1']).units) {
      if (state.units[id]) owned(state.units, id).movementPointsLeft = 0;
    }

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
  });

  it('AI settler founds a city when possible', () => {
    const state = createSmallGameBoard({ seed: 'ai-test' });
    const bus = new EventBus();
    const founded: GameEvents['city:founded'][] = [];
    bus.on('city:founded', event => founded.push(event));
    const newState = runAiTurn(state, 'ai-1', bus);
    const aiCiv = newState.civilizations['ai-1'];
    // AI should try to found a city with its settler
    expect(fixtureValue(aiCiv).cities.length + Object.values(newState.units).filter(
      u => u.owner === 'ai-1' && u.type === 'settler'
    ).length).toBeGreaterThanOrEqual(1);
    expect(founded).toHaveLength(fixtureValue(aiCiv).cities.length);
    expect(founded[0]).toMatchObject({
      founderId: 'ai-1',
      city: {
        id: fixtureValue(aiCiv).cities[0],
        owner: 'ai-1',
      },
    });
    expect(fixtureValue(newState.cities[fixtureValue(fixtureValue(aiCiv).cities[0])]).productionQueue.length).toBeGreaterThan(0);
  });

  it('does not found an AI city inside the shared city spacing boundary', () => {
    const state = createSmallGameBoard({ seed: 'ai-city-spacing' });
    const bus = new EventBus();
    const playerCity = foundCity('player', { q: 10, r: 10 }, state.map, mkC());
    state.cities[playerCity.id] = playerCity;
    owned(state.civilizations, 'player').cities = [playerCity.id];
    owned(state.civilizations, 'ai-1').cities = [];

    const settlerId = 'unit-ai-settler-spacing';
    state.units = {
      [settlerId]: {
        id: settlerId,
        type: 'settler',
        owner: 'ai-1',
        position: { q: 12, r: 10 },
        movementPointsLeft: 2,
        health: 100,
        experience: 0,
        hasMoved: false,
        hasActed: false,
        isResting: false,
      },
    };
    owned(state.civilizations, 'ai-1').units = [settlerId];
    owned(state, 'map').tiles['12,10'] = {
      ...draftOf(fixtureValue(state.map.tiles['12,10'])),
      terrain: 'grassland',
      owner: null,
    };

    const result = runAiTurn(state, 'ai-1', bus);

    const foundedCities = Object.values(result.cities).filter(city => city.owner === 'ai-1');
    expect(foundedCities).toHaveLength(0);
    expect(result.units[settlerId]).toBeDefined();
  });

  it('does not use the removed opportunistic rebel chase', () => {
    const state = makeAiRebelState();
    const bus = new EventBus();

    const newState = runAiTurn(state, 'ai-1', bus);

    expect(newState.units['unit-rebel']).toBeDefined();
  });

  it('does not resolve unplanned attacks across either open or river edges', () => {
    const openState = makeAiRebelState();
    const crossingState = makeAiRebelState();
    owned(openState.units, 'unit-rebel').health = 100;
    owned(crossingState.units, 'unit-rebel').health = 100;
    owned(crossingState, 'map').rivers = [{
      from: fixtureValue(crossingState.units['unit-ai']).position,
      to: fixtureValue(crossingState.units['unit-rebel']).position,
    }];

    const resolveAttack = (state: GameState) => {
      const events: GameEvents['combat:resolved'][] = [];
      const bus = new EventBus();
      bus.on('combat:resolved', event => events.push(event));

      runAiTurn(state, 'ai-1', bus);

      return events;
    };

    expect(resolveAttack(openState)).toEqual([]);
    expect(resolveAttack(crossingState)).toEqual([]);
  });

  it('does not award combat rewards when no planned combat occurred', () => {
    const state = makeAiRebelState();
    state.units['unit-ai'] = { ...fixtureValue(state.units['unit-ai']), health: 60 };
    state.units['unit-rebel'] = { ...fixtureValue(state.units['unit-rebel']), health: 1 };
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    expect(result.units['unit-rebel']).toBeDefined();
    expect(fixtureValue(result.units['unit-ai']).experience).toBe(0);
  });

  it('keeps a lone operative mobile instead of embedding it in the capital (#1722)', () => {
    const state = makeAiDefenseSpyState();
    state.units['unit-spy-ai'] = {
      id: 'unit-spy-ai', type: 'spy_scout', owner: 'ai-1',
      position: { q: 0, r: 0 }, movement: 2, maxMovement: 2,
      health: 100, maxHealth: 100, status: 'idle',
    } as any;
    owned(state.civilizations, 'ai-1').units = ['unit-spy-ai'];
    state.espionage!['ai-1'] = createSpyFromUnit(
      fixtureValue(state.espionage!['ai-1']), 'unit-spy-ai', 'ai-1', 'spy_scout', 'seed-lone-operative',
    ).state;

    const newState = runAiTurn(state, 'ai-1', new EventBus());

    const spies = Object.values(fixtureValue(newState.espionage!['ai-1']).spies);
    expect(spies).toHaveLength(1);
    // Embedding the only operative defends the capital for the rest of the game while
    // preventing that spy from ever starting a mission.
    expect(fixtureValue(spies[0]).status).toBe('idle');
    expect(fixtureValue(newState.espionage!['ai-1']).counterIntelligence['city-ai'] ?? 0).toBe(0);
  });

  it('stations a defensive spy in the capital only when a spare operative remains', () => {
    const state = makeAiDefenseSpyState();
    for (const unitId of ['unit-spy-ai', 'unit-spy-ai-2']) {
      state.units[unitId] = {
        id: unitId, type: 'spy_scout', owner: 'ai-1',
        position: { q: 0, r: 0 }, movement: 2, maxMovement: 2,
        health: 100, maxHealth: 100, status: 'idle',
      } as any;
    }
    owned(state.civilizations, 'ai-1').units = ['unit-spy-ai', 'unit-spy-ai-2'];
    let aiEsp = state.espionage!['ai-1'];
    ({ state: aiEsp } = createSpyFromUnit(fixtureValue(aiEsp), 'unit-spy-ai', 'ai-1', 'spy_scout', 'seed-spare-1'));
    ({ state: aiEsp } = createSpyFromUnit(aiEsp, 'unit-spy-ai-2', 'ai-1', 'spy_scout', 'seed-spare-2'));
    state.espionage!['ai-1'] = aiEsp;

    const newState = runAiTurn(state, 'ai-1', new EventBus());

    const spies = Object.values(fixtureValue(newState.espionage!['ai-1']).spies);
    expect(spies).toHaveLength(2);
    const embedded = spies.filter(spy => spy.status === 'embedded');
    expect(embedded).toHaveLength(1);
    expect(fixtureValue(embedded[0]).targetCivId).toBeNull();
    expect(fixtureValue(embedded[0]).targetCityId).toBe('city-ai');
    expect(fixtureValue(newState.espionage!['ai-1']).counterIntelligence['city-ai']).toBeGreaterThan(0);
    expect(spies.some(spy => spy.status !== 'embedded')).toBe(true);
  });

  it('does not bypass strategic war gates for a newly seen secession state', () => {
    const state = makeAiBreakawayState();
    const bus = new EventBus();

    const newState = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(newState.civilizations['ai-1']).diplomacy.atWarWith)
      .not.toContain('breakaway-city-border');
  });

  it('abandons a legendary wonder race when a rival is far ahead and reuses the carryover in the same city', () => {
    const state = makeLegendaryWonderAiFixture();
    // Keep gold at 0 so applyAIGoldSpending does not immediately rush-buy the fallback warrior and reset progress.
    owned(state.civilizations, 'ai-1').gold = 0;
    // Without fortification tech, walls are illegal so fallback must pick a legal unit ('warrior'), never locked walls (#1901).
    const bus = new EventBus();
    const lostEvents: Array<{ civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));

    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(result.legendaryWonderProjects!['grand-canal']).phase).toBe('lost_race');
    expect(fixtureValue(result.cities['city-ai']).productionQueue[0]).toBe('herbalist');
    expect(fixtureValue(result.cities['city-ai']).productionProgress).toBeGreaterThan(0);
    expect(lostEvents).toEqual([
      { civId: 'ai-1', cityId: 'city-ai', wonderId: 'grand-canal', goldRefund: 10, transferableProduction: 10 },
    ]);

    // When walls ARE legally unlocked, fallback selects walls.
    const withWalls = makeLegendaryWonderAiFixture();
    owned(withWalls.civilizations, 'ai-1').gold = 0;
    owned(owned(withWalls.civilizations, 'ai-1'), 'techState').completed.push('fortification');
    const resultWithWalls = runAiTurn(withWalls, 'ai-1', new EventBus());
    expect(fixtureValue(resultWithWalls.cities['city-ai']).productionQueue[0]).toBe('walls');
    expect(fixtureValue(resultWithWalls.cities['city-ai']).productionProgress).toBeGreaterThan(0);
  });

  it('preserves legendary-wonder administration on the feature-enabled path', () => {
    const state = makeLegendaryWonderAiFixture();
    const bus = new EventBus();
    const lostEvents: Array<{ wonderId: string; cityId: string }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));

    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(result.legendaryWonderProjects!['grand-canal']).phase)
      .toBe('lost_race');
    expect(lostEvents).toEqual([
      expect.objectContaining({
        wonderId: 'grand-canal',
        cityId: 'city-ai',
      }),
    ]);
  });

  it('emits wonder-loss only on the turn an ai wonder race is abandoned', () => {
    const state = makeLegendaryWonderAiFixture();
    const bus = new EventBus();
    const lostEvents: Array<{ civId: string; cityId: string; wonderId: string; goldRefund: number; transferableProduction: number }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));

    const afterFirstTurn = runAiTurn(state, 'ai-1', bus);
    const afterSecondTurn = runAiTurn(afterFirstTurn, 'ai-1', bus);

    expect(fixtureValue(afterSecondTurn.legendaryWonderProjects!['grand-canal']).phase).toBe('lost_race');
    expect(lostEvents).toHaveLength(1);
    expect(lostEvents[0]).toEqual(expect.objectContaining({
      civId: 'ai-1',
      cityId: 'city-ai',
      wonderId: 'grand-canal',
    }));
  });

  it('processes every lost ai wonder race in the same turn', () => {
    const state = makeLegendaryWonderAiFixture({ duplicateLostRace: true });
    const bus = new EventBus();
    const lostEvents: Array<{ wonderId: string; cityId: string }> = [];
    bus.on('wonder:legendary-lost', event => lostEvents.push(event));

    const result = runAiTurn(state, 'ai-1', bus);
    const lostProjects = Object.values(result.legendaryWonderProjects ?? {}).filter(project =>
      project.ownerId === 'ai-1' && project.phase === 'lost_race',
    );

    expect(lostProjects).toHaveLength(2);
    // #1094: the carried-over replacement item can now be fully rush-bought
    // (and so removed from the queue) in the same turn it's queued, once the
    // AI's gold comfortably covers it -- an empty queue is an equally valid
    // "no leftover wonder id" outcome as a queued non-wonder item.
    expect(fixtureValue(result.cities['city-ai']).productionQueue[0] ?? '').not.toMatch(/^legendary:/);
    expect(fixtureValue(result.cities['city-ai-2']).productionQueue[0] ?? '').not.toMatch(/^legendary:/);
    expect(lostEvents).toHaveLength(2);
  });

  it('does not target a hidden city for a remote cyber mission', () => {
    const state = makeAiDefenseSpyState();
    const bus = new EventBus();
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [
      'espionage-scouting',
      'espionage-informants',
      'spy-networks',
      'digital-surveillance',
      'cyber-intelligence',
    ];
    state.espionage!['ai-1'] = {
      spies: {
        'spy-ai-1': {
          id: 'spy-ai-1',
          owner: 'ai-1',
          name: 'Agent Cipher',
          unitType: 'spy_scout',
          targetCivId: null,
          targetCityId: null,
          position: null,
          status: 'idle',
          experience: 0,
          currentMission: null,
          cooldownTurns: 0,
          promotionAvailable: false,
          feedsFalseIntel: false,
        },
      },
      maxSpies: 1,
      // Pre-set CI so shouldAiStationDefensiveSpy returns false (CI > 0 → no embed needed)
      counterIntelligence: { 'city-ai': 20 },
    };

    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(fixtureValue(result.espionage!['ai-1']).spies['spy-ai-1']).currentMission).toBeNull();
  });

  it('records first contact when ai visibility refresh reveals the player during its turn', () => {
    const state = makeAiDefenseSpyState();
    const bus = new EventBus();
    state.units['unit-ai-scout'] = {
      id: 'unit-ai-scout',
      type: 'scout',
      owner: 'ai-1',
      position: { q: 3, r: 0 },
      movementPointsLeft: 0,
      health: 100,
      experience: 0,
      hasMoved: false,
      hasActed: false,
      isResting: false,
    };
    owned(state.civilizations, 'ai-1').units = ['unit-ai-scout'];
    owned(state.civilizations, 'ai-1').knownCivilizations = [];
    owned(state.civilizations, 'player').knownCivilizations = [];

    const result = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(result.civilizations['ai-1']).knownCivilizations).toContain('player');
  });

  it('starts a small number of high-fit legendary wonder builds instead of flooding every city', () => {
    const state = makeLegendaryWonderOpportunityFixture();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    const legendaryQueues = Object.values(result.cities)
      .filter(city => city.owner === 'ai-1')
      .map(city => city.productionQueue[0])
      .filter((queue): queue is string => typeof queue === 'string' && queue.startsWith('legendary:'));

    expect(legendaryQueues.length).toBeGreaterThan(0);
    expect(legendaryQueues.length).toBeLessThanOrEqual(2);
  });

  it('does not start the same legendary wonder in multiple cities for one civ', () => {
    const state = makeLegendaryWonderOpportunityFixture();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    const buildingProjects = Object.values(result.legendaryWonderProjects ?? {}).filter(project =>
      project.ownerId === 'ai-1' && project.phase === 'building',
    );
    const wonderIds = buildingProjects.map(project => project.wonderId);

    expect(new Set(wonderIds).size).toBe(wonderIds.length);
  });

  it('does not record stronghold history without a planned camp attack', () => {
    const state = makeAiBarbarianCampAttackState();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    expect(result.legendaryWonderHistory?.destroyedStrongholds).toEqual([]);
    expect(result.barbarianCamps['camp-1']).toBeDefined();
  });

  it('does not complete a stronghold quest without a canonical camp clear', () => {
    const state = makeAiBarbarianCampAttackState();
    const bus = new EventBus();

    const afterCombat = runAiTurn(state, 'ai-1', bus);
    const afterTick = published(new EventBus(), tickLegendaryWonderProjects(afterCombat));
    const project = Object.values(afterTick.legendaryWonderProjects ?? {}).find(candidate =>
      candidate.ownerId === 'ai-1' && candidate.wonderId === 'sun-spire',
    );

    expect(project?.questSteps.find(step => step.id === 'defeat-nearby-stronghold')?.completed)
      .toBe(false);
  });
});

describe('S4b — AI resource-aware production', () => {
  function makeSingleCivState(options: {
    tiles?: Record<string, GameState['map']['tiles'][string]>;
    resources?: ResourceType[];
    completedTechs?: string[];
  } = {}): GameState {
    // Minimal state with one AI civ and one city
    const tile = {
      coord: { q: 0, r: 0 }, terrain: 'grassland' as const,
      elevation: 'lowland' as const, resource: null, improvement: 'none' as const,
      owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    const resourceTile = options.resources?.length ? {
      coord: { q: 1, r: 0 }, terrain: 'hills' as const,
      elevation: 'lowland' as const,
      resource: options.resources[0] as ResourceType,
      improvement: 'mine' as const,
      owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    } : undefined;

    const tiles: Record<string, GameState['map']['tiles'][string]> = {
      '0,0': tile,
      ...(resourceTile ? { '1,0': resourceTile } : {}),
      ...(options.tiles ?? {}),
    };

    const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const map = { width: 8, height: 8, tiles, wrapsHorizontally: false, rivers: [] };
    const city = foundCity('ai-1', { q: 0, r: 0 }, map, counters);

    return completeCivs({
      turn: 5,
      era: 1,
      currentPlayer: 'ai-1',
      gameOver: false,
      winner: null,
      // #1064: generateWithResidual now legitimately considers settler/worker
      // candidates (an incremental settlement/worker demand can exist where none did
      // before), and projectedUnitMaintenanceImpact needs a real idCounters to project
      // a unit -- this fixture founded its city with a local `counters` but never
      // attached it to the returned state, so it crashed the instant that new code
      // path was actually exercised.
      idCounters: counters,
      settings: {},
      map,
      units: {},
      cities: { [city.id]: city },
      civilizations: {
        'ai-1': {
          id: 'ai-1',
          name: 'Test AI',
          color: '#ff0000',
          isHuman: false,
          civType: 'generic',
          cities: [city.id],
          units: [],
          techState: {
            researchQueue: [],
            completed: options.completedTechs ?? [],
            current: null,
            progress: 0,
          },
          gold: 50,
          visibility: { tiles: {} },
          score: 0,
          diplomacy: { relationships: {}, atWarWith: [], treaties: [], treatyRequestsSent: [], treatyRequestsReceived: [], vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
        },
      },
      barbarianCamps: {},
      tribalVillages: {},
      minorCivs: {},
      marketplace: { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] },
      espionage: {},
      legendaryWonderProjects: {},
    } as unknown as GameState);
  }

  it('AI never queues resource-blocked unit', () => {
    // AI has stone-weapons but no copper — should not queue axeman
    const state = makeSingleCivState({ completedTechs: ['stone-weapons'] });
    const bus = new EventBus();
    const newState = runAiTurn(state, 'ai-1', bus);
    const city = Object.values(newState.cities).find(c => c.owner === 'ai-1')!;
    expect(city.productionQueue).not.toContain('axeman');
  });

  it('AI considers an axeman only when copper is available', () => {
    const considered = (resources: ResourceType[]) => {
      const state = makeSingleCivState({ completedTechs: ['stone-weapons'], resources });
      const cityId = fixtureValue(fixtureValue(state.civilizations['ai-1']).cities[0]);
      const demand = { role: fixtureValue(getAIStrategicRoles('axeman')[0]), desired: 1, assigned: 0, missing: 1, priority: 100, shortfallBySource: shortOf(['primary']) };
      return generateAIProductionCandidates(state, 'ai-1', cityId, [demand], fixtureValue(resolveCivDefinition(state, 'rome')).personality).map(candidate => candidate.itemId);
    };
    expect(considered(['copper'])).toContain('axeman');
    expect(considered([])).not.toContain('axeman');
  });

  it('AI does not queue resource-blocked building', () => {
    // AI has stone-weapons but no copper — should not queue bronze-workshop
    const state = makeSingleCivState({ completedTechs: ['stone-weapons'] });
    const bus = new EventBus();
    const newState = runAiTurn(state, 'ai-1', bus);
    const city = Object.values(newState.cities).find(c => c.owner === 'ai-1')!;
    expect(city.productionQueue).not.toContain('bronze-workshop');
  });
});

describe('Expedition AI parity', () => {
  function makeExpeditionAiState(opts: {
    completedTechs: string[];
    expeditionUnit?: { pos: { q: number; r: number }; resource: string; techForResource: string };
  }): GameState {
    const cityTile = {
      coord: { q: 0, r: 0 }, terrain: 'grassland' as const,
      elevation: 'lowland' as const, resource: null, improvement: 'none' as const,
      owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };
    // Resource tile far outside city territory (distance ~7)
    const farResourcePos = { q: 5, r: 0 };
    const farResourceTile = {
      coord: farResourcePos, terrain: 'forest' as const,
      elevation: 'lowland' as const, resource: 'ivory' as const,
      improvement: 'none' as const, owner: null,
      improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    };

    const tiles: Record<string, GameState['map']['tiles'][string]> = {
      '0,0': cityTile,
      [hexKey(farResourcePos)]: farResourceTile,
    };

    // If testing expedition use, also put the expedition's resource tile in
    let expeditionUnitEntry: Record<string, GameState['units'][string]> = {};
    let civUnitIds: string[] = [];

    if (opts.expeditionUnit) {
      const { pos, resource } = opts.expeditionUnit;
      const resourceKey = hexKey(pos);
      tiles[resourceKey] = {
        coord: pos, terrain: 'hills' as const,
        elevation: 'lowland' as const, resource: resource as never,
        improvement: 'none' as const, owner: null,
        improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
      expeditionUnitEntry = {
        'ai-exp-1': {
          id: 'ai-exp-1', type: 'expedition' as const, owner: 'ai-1',
          position: { ...pos }, movementPointsLeft: 3, health: 100, experience: 0,
          hasMoved: false, hasActed: false, isResting: false,
        } as never,
      };
      civUnitIds = ['ai-exp-1'];
    }

    const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const map = { width: 20, height: 20, tiles, wrapsHorizontally: false, rivers: [] };
    const city = foundCity('ai-1', { q: 0, r: 0 }, map, counters);

    return completeCivs({
      turn: 5, era: 1, currentPlayer: 'ai-1', gameOver: false, winner: null,
      // #1064: see makeSingleCivState's comment above -- the local `counters` founded
      // the city but was never attached to the returned state.
      idCounters: counters,
      settings: {},
      map,
      units: expeditionUnitEntry,
      cities: { [city.id]: city },
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'Test AI', color: '#ff0000',
          isHuman: false, civType: 'generic',
          cities: [city.id],
          units: civUnitIds,
          techState: {
            researchQueue: [],
            completed: opts.completedTechs,
            current: null, progress: 0,
          },
          gold: 50,
          visibility: { tiles: {} },
          score: 0,
          diplomacy: { relationships: {}, atWarWith: [], treaties: [], treatyRequestsSent: [], treatyRequestsReceived: [], vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
        },
      },
      barbarianCamps: {}, tribalVillages: {}, minorCivs: {},
      marketplace: { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] },
      espionage: {},
      legendaryWonderProjects: {},
    } as unknown as GameState);
  }

  it('does not queue an Expedition from a hidden resource tile', () => {
    const state = makeExpeditionAiState({ completedTechs: ['foraging'] });
    const bus = new EventBus();
    const newState = runAiTurn(state, 'ai-1', bus);
    const city = Object.values(newState.cities).find(c => c.owner === 'ai-1')!;
    expect(city.productionQueue).not.toContain('expedition');
  });

  it('calls performEstablishOutpost when Expedition is on an eligible resource tile', () => {
    const pos = { q: 8, r: 0 };
    const state = makeExpeditionAiState({
      completedTechs: ['foraging', 'bronze-working'],
      expeditionUnit: { pos, resource: 'iron', techForResource: 'bronze-working' },
    });
    const bus = new EventBus();
    const newState = runAiTurn(state, 'ai-1', bus);
    // Unit should be consumed by outpost
    expect(newState.units['ai-exp-1']).toBeUndefined();
    // Tile should have an outpost
    expect(fixtureValue(newState.map.tiles[hexKey(pos)]).improvement).toBe('resource_outpost');
  });

  it('refuses to found an outpost using another civilization’s Expedition', () => {
    const pos = { q: 8, r: 0 };
    const state = makeExpeditionAiState({
      completedTechs: ['foraging', 'bronze-working'],
      expeditionUnit: { pos, resource: 'iron', techForResource: 'bronze-working' },
    });
    const result = executeAction(state, { kind: 'establish-outpost', unitId: 'ai-exp-1' }, 'player', new EventBus());
    expect(result.succeeded).toBe(false);
    expect(result.state).toBe(state);
    expect(result.followUps).toEqual([]);
  });
});

describe('#553 MR1-3/4 — idle trade-unit AI parity (caravan, Naval Trader, land + air trade lines)', () => {
  // Two AI-owned cities. 'water' mode cuts a q=1 ocean column between them (no land
  // bridge) so only a naval- or air-domain trade unit can path between them; 'land' mode
  // leaves the map as plain grassland.
  function makeIdleTradeUnitAiState(opts: {
    unitType: 'caravan' | 'naval_trader' | 'merchant_wagon' | 'freight_convoy' | 'air_freighter';
    crossing: 'land' | 'water';
  }): GameState {
    const tiles: Record<string, GameState['map']['tiles'][string]> = {};
    for (let q = 0; q < 5; q++) {
      for (let r = 0; r < 5; r++) {
        tiles[hexKey({ q, r })] = {
          coord: { q, r }, terrain: 'grassland' as const,
          elevation: 'lowland' as const, resource: null, improvement: 'none' as const,
          owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        };
      }
    }
    if (opts.crossing === 'water') {
      for (let r = 0; r < 5; r++) {
        tiles[hexKey({ q: 1, r })] = { ...tiles[hexKey({ q: 1, r })]!, terrain: 'ocean' as const };
      }
    }

    const counters = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const map = { width: 5, height: 5, tiles, wrapsHorizontally: false, rivers: [] };
    const city1 = foundCity('ai-1', { q: 0, r: 0 }, map, counters);
    const city2 = foundCity('ai-1', { q: 2, r: 0 }, map, counters);

    const tradeUnitId = 'ai-trade-1';

    return completeCivs({
      turn: 5, era: 5, currentPlayer: 'ai-1', gameOver: false, winner: null,
      settings: {},
      map,
      units: {
        [tradeUnitId]: {
          id: tradeUnitId, type: opts.unitType, owner: 'ai-1',
          position: { ...city1.position }, movementPointsLeft: 3, health: 100, experience: 0,
          hasMoved: false, hasActed: false, isResting: false,
        } as never,
      },
      cities: { [city1.id]: city1, [city2.id]: city2 },
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'Test AI', color: '#ff0000',
          isHuman: false, civType: 'generic',
          cities: [city1.id, city2.id],
          units: [tradeUnitId],
          techState: { researchQueue: [], completed: ['trade-routes', 'colonial-trade'], current: null, progress: 0 },
          gold: 50,
          // #1500 MR03: assignments need discovered destinations and explored corridors.
          visibility: { tiles: Object.fromEntries(Object.keys(map.tiles).map(key => [key, 'fog'])) },
          score: 0,
          diplomacy: { relationships: {}, atWarWith: [], treaties: [], treatyRequestsSent: [], treatyRequestsReceived: [], vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
        },
      },
      barbarianCamps: {}, tribalVillages: {}, minorCivs: {},
      marketplace: { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, tradeRoutes: [] },
      espionage: {},
      legendaryWonderProjects: {},
      idCounters: counters,
    } as unknown as GameState);
  }

  it.each([
    ['caravan', 'land'],
    ['naval_trader', 'water'],
    ['merchant_wagon', 'land'],
    ['freight_convoy', 'land'],
    ['air_freighter', 'water'],
  ] as const)('idle %s gets a route proposed by basic-ai.ts (%s crossing)', (unitType, crossing) => {
    const state = makeIdleTradeUnitAiState({ unitType, crossing });
    const bus = new EventBus();
    const executor = vi.spyOn(tradeExecutor, 'establishQuestAwareRoute');
    let newState: GameState;
    try {
      newState = runAiTurn(state, 'ai-1', bus);
      expect(executor.mock.results.map(result => result.type === 'return' && result.value.ok)).toEqual([true]);
    } finally {
      executor.mockRestore();
    }
    const tradeUnit = newState.units['ai-trade-1'];
    expect(tradeUnit?.committedToRouteId, `${unitType} should have a route committed`).toBeTruthy();
    expect(newState.marketplace!.tradeRoutes).toHaveLength(1);
  });
});

describe('AI transport load/unload', () => {
  const baseDiplomacy = (atWarWith: string[] = []) => ({
    relationships: {} as Record<string, number>,
    treaties: [] as any[],
    events: [] as any[],
    atWarWith,
    treacheryScore: 0,
    vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 1 },
  });

  function makeTransportLoadState(): GameState {
    const transport = createUnit('transport', 'ai-1', { q: 1, r: 0 }, mkC());
    transport.id = 'transport-1';
    transport.cargoUnitIds = [];

    const warrior = createUnit('warrior', 'ai-1', { q: 0, r: 0 }, mkC());
    warrior.id = 'warrior-1';

    return completeCivs({
      turn: 1, era: 1, currentPlayer: 'ai-1', gameOver: false, winner: null,
      map: {
        width: 6, height: 6, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '1,0': { coord: { q: 1, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: { [transport.id]: transport, [warrior.id]: warrior },
      cities: {},
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'AI', color: '#d94a4a', isHuman: false, civType: 'generic',
          cities: [], units: [transport.id, warrior.id],
          techState: { completed: ['galleys'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: { '0,0': 'visible', '1,0': 'visible' } },
          score: 0, knownCivilizations: [],
          diplomacy: baseDiplomacy(),
        },
      },
      barbarianCamps: {}, minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
      embargoes: [], defensiveLeagues: [],
      idCounters: { nextUnitId: 3, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
      pendingDiplomacyRequests: [], legendaryWonderIntel: {},
      legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    } as GameState);
  }

  function makeTransportUnloadState(): GameState {
    const warrior = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    warrior.id = 'warrior-1';
    warrior.transportId = 'transport-1';
    warrior.hasMoved = false;
    warrior.hasActed = false;
    warrior.movementPointsLeft = 2;

    const transport = createUnit('transport', 'ai-1', { q: 1, r: 0 }, mkC());
    transport.id = 'transport-1';
    transport.cargoUnitIds = ['warrior-1'];

    return completeCivs({
      turn: 1, era: 1, currentPlayer: 'ai-1', gameOver: false, winner: null,
      map: {
        width: 6, height: 6, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '1,0': { coord: { q: 1, r: 0 }, terrain: 'coast', elevation: 'lowland', resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: { [transport.id]: transport, [warrior.id]: warrior },
      cities: {},
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'AI', color: '#d94a4a', isHuman: false, civType: 'generic',
          cities: [], units: [transport.id, warrior.id],
          techState: { completed: ['galleys'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: { '0,0': 'visible', '1,0': 'visible' } },
          score: 0, knownCivilizations: ['player'],
          diplomacy: baseDiplomacy(['player']),
        },
        player: {
          id: 'player', name: 'Player', color: '#4a90d9', isHuman: true, civType: 'generic',
          cities: [], units: [],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: {} }, score: 0, knownCivilizations: ['ai-1'],
          diplomacy: baseDiplomacy(['ai-1']),
        },
      },
      barbarianCamps: {}, minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
      embargoes: [], defensiveLeagues: [],
      idCounters: { nextUnitId: 3, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
      pendingDiplomacyRequests: [], legendaryWonderIntel: {},
      legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    } as GameState);
  }

  // #1693: the administrative loop used to load any idle land unit onto any idle transport, which nothing then
  // sailed. At peace the cargo never came ashore, and the stranded units could not be assigned to the plans that
  // wanted them, so those plans kept ordering more (144 expeditions and 92 transports idle in one campaign).
  it('a transport no plan owns does not take an idle land unit aboard', () => {
    const state = makeTransportLoadState();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    expect(result.units['warrior-1']?.transportId).toBeUndefined();
    expect(result.units['transport-1']?.cargoUnitIds ?? []).toEqual([]);
  });

  // #1866: a plan never claims a depleted ship (it cannot fight until it recovers), and only plan-owned ships ran
  // the tactical withdrawal, so an idle depleted submarine sat one hex outside port range for 140 rounds.
  it('sails a depleted ship no plan owns back toward its port', () => {
    const state = createSmallGameBoard({ seed: 'idle-depleted-ship' });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      if (tile.coord.q > city.position.q) tile.terrain = 'ocean';
    }
    owned(civ, 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
    const ship = createUnit('frigate', civ.id, { q: city.position.q + 8, r: city.position.r }, state.idCounters);
    ship.navalOps = { awayTurns: 16 };
    state.units[ship.id] = ship;
    civ.units.push(ship.id);
    const before = mapDistance(state.map, ship.position, city.position);

    const result = runAiTurn(state, civ.id, new EventBus());

    expect(mapDistance(result.map, result.units[ship.id]!.position, city.position)).toBeLessThan(before);
  });

  it('transport unloads cargo onto an adjacent enemy-owned tile', () => {
    const state = makeTransportUnloadState();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    expect(result.units['warrior-1']?.transportId).toBeUndefined();
    expect(result.units['warrior-1']?.position).toEqual({ q: 0, r: 0 });
  });

  it('puts ashore, on its own land, cargo stranded aboard a transport no plan owns (#1693)', () => {
    // A worker and an expedition were left aboard at peace (the old loader's legacy, and any older save).
    // Nothing will sail this transport, so the cargo comes ashore rather than staying out of play forever.
    const transport = createUnit('transport', 'ai-1', { q: 1, r: 0 }, mkC());
    transport.id = 'transport-1';
    transport.cargoUnitIds = ['warrior-1', 'warrior-2'];

    const warrior1 = createUnit('worker', 'ai-1', { q: 1, r: 0 }, mkC());
    warrior1.id = 'warrior-1';
    warrior1.transportId = 'transport-1';
    const warrior2 = createUnit('expedition', 'ai-1', { q: 1, r: 0 }, mkC());
    warrior2.id = 'warrior-2';
    warrior2.transportId = 'transport-1';

    const state: GameState = completeCivs({
      turn: 1, era: 1, currentPlayer: 'ai-1', gameOver: false, winner: null,
      map: {
        width: 6, height: 6, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '1,0': { coord: { q: 1, r: 0 }, terrain: 'coast',     elevation: 'lowland', resource: null, improvement: 'none', owner: null,   improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '2,0': { coord: { q: 2, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'ai-1', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: { [transport.id]: transport, [warrior1.id]: warrior1, [warrior2.id]: warrior2 },
      cities: {},
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'AI', color: '#d94a4a', isHuman: false, civType: 'generic',
          cities: [], units: [transport.id, warrior1.id, warrior2.id],
          techState: { completed: ['galleys'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' } },
          score: 0, knownCivilizations: [],
          diplomacy: baseDiplomacy(),
        },
      },
      barbarianCamps: {}, minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
      embargoes: [], defensiveLeagues: [],
      idCounters: { nextUnitId: 4, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
      pendingDiplomacyRequests: [], legendaryWonderIntel: {},
      legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    } as GameState);

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(result.units['warrior-1']?.transportId).toBeUndefined();
    expect(result.units['warrior-2']?.transportId).toBeUndefined();
    expect(result.units['transport-1']?.cargoUnitIds ?? []).toEqual([]);
    for (const id of ['warrior-1', 'warrior-2']) {
      expect(result.map.tiles[`${result.units[id]!.position.q},${result.units[id]!.position.r}`]?.owner).toBe('ai-1');
    }
  });

  it('transport unloads ALL eligible cargo in one turn when multiple enemy tiles are adjacent', () => {
    // Two warriors aboard; transport flanked by two enemy-owned grassland tiles.
    // Both warriors should be unloaded in a single AI turn.
    const warrior1 = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    warrior1.id = 'warrior-1';
    warrior1.transportId = 'transport-1';
    warrior1.hasMoved = false;
    warrior1.hasActed = false;
    warrior1.movementPointsLeft = 2;

    const warrior2 = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    warrior2.id = 'warrior-2';
    warrior2.transportId = 'transport-1';
    warrior2.hasMoved = false;
    warrior2.hasActed = false;
    warrior2.movementPointsLeft = 2;

    const transport = createUnit('transport', 'ai-1', { q: 1, r: 0 }, mkC());
    transport.id = 'transport-1';
    transport.cargoUnitIds = ['warrior-1', 'warrior-2'];

    const state: GameState = completeCivs({
      turn: 1, era: 1, currentPlayer: 'ai-1', gameOver: false, winner: null,
      map: {
        width: 6, height: 6, wrapsHorizontally: false, rivers: [],
        tiles: {
          '0,0': { coord: { q: 0, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '1,0': { coord: { q: 1, r: 0 }, terrain: 'coast',     elevation: 'lowland', resource: null, improvement: 'none', owner: null,     improvementTurnsLeft: 0, hasRiver: false, wonder: null },
          '2,0': { coord: { q: 2, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', improvementTurnsLeft: 0, hasRiver: false, wonder: null },
        },
      },
      units: { [transport.id]: transport, [warrior1.id]: warrior1, [warrior2.id]: warrior2 },
      cities: {},
      civilizations: {
        'ai-1': {
          id: 'ai-1', name: 'AI', color: '#d94a4a', isHuman: false, civType: 'generic',
          cities: [], units: [transport.id, warrior1.id, warrior2.id],
          techState: { completed: ['galleys'], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' } },
          score: 0, knownCivilizations: ['player'],
          diplomacy: baseDiplomacy(['player']),
        },
        player: {
          id: 'player', name: 'Player', color: '#4a90d9', isHuman: true, civType: 'generic',
          cities: [], units: [],
          techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
          gold: 0, visibility: { tiles: {} }, score: 0, knownCivilizations: ['ai-1'],
          diplomacy: baseDiplomacy(['ai-1']),
        },
      },
      barbarianCamps: {}, minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
      tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
      embargoes: [], defensiveLeagues: [],
      idCounters: { nextUnitId: 4, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
      pendingDiplomacyRequests: [], legendaryWonderIntel: {},
      legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    } as GameState);

    const result = runAiTurn(state, 'ai-1', new EventBus());

    expect(result.units['warrior-1']?.transportId).toBeUndefined();
    expect(result.units['warrior-2']?.transportId).toBeUndefined();
    // Warriors landed on the two flanking enemy tiles (one each)
    const positions = [result.units['warrior-1']?.position, result.units['warrior-2']?.position];
    expect(positions).toContainEqual({ q: 0, r: 0 });
    expect(positions).toContainEqual({ q: 2, r: 0 });
  });
});

describe('AI naval warship movement', () => {
  function makeNavalWarshipState(): WorkingState {
    function coastTile(q: number, r: number) {
      return {
        coord: { q, r },
        terrain: 'coast' as const,
        elevation: 'lowland' as const,
        resource: null,
        improvement: 'none' as const,
        owner: null,
        improvementTurnsLeft: 0,
        hasRiver: false,
        wonder: null,
      };
    }

    const aiGalley = createUnit('galley', 'ai-1', { q: 2, r: 0 }, mkC());
    aiGalley.id = 'ai-galley';

    const enemyGalley = createUnit('galley', 'player', { q: 4, r: 0 }, mkC());
    enemyGalley.id = 'enemy-galley';

    return completeCivs({
      turn: 1,
      era: 1,
      currentPlayer: 'ai-1',
      gameOver: false,
      winner: null,
      map: {
        width: 8,
        height: 8,
        tiles: {
          '0,0': coastTile(0, 0),
          '1,0': coastTile(1, 0),
          '2,0': coastTile(2, 0),
          '3,0': coastTile(3, 0),
          '4,0': coastTile(4, 0),
        },
        wrapsHorizontally: false,
        rivers: [],
      },
      units: { [aiGalley.id]: aiGalley, [enemyGalley.id]: enemyGalley },
      cities: {},
      civilizations: {
        'ai-1': {
          id: 'ai-1',
          name: 'AI',
          color: '#d94a4a',
          isHuman: false,
          civType: 'generic',
          cities: [],
          units: [aiGalley.id],
          techState: {
            completed: ['galleys'],
            currentResearch: null,
            researchProgress: 0,
            researchQueue: [],
            trackPriorities: {} as any,
          },
          gold: 0,
          visibility: {
            tiles: { '2,0': 'visible', '3,0': 'visible', '4,0': 'visible' },
          },
          score: 0,
          knownCivilizations: ['player'],
          diplomacy: {
            relationships: { player: -80 },
            treaties: [],
            events: [],
            atWarWith: ['player'],
            treacheryScore: 0,
            vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 1 },
          },
        },
        player: {
          id: 'player',
          name: 'Player',
          color: '#4a90d9',
          isHuman: true,
          civType: 'generic',
          cities: [],
          units: [enemyGalley.id],
          techState: {
            completed: ['galleys'],
            currentResearch: null,
            researchProgress: 0,
            researchQueue: [],
            trackPriorities: {} as any,
          },
          gold: 0,
          visibility: { tiles: {} },
          score: 0,
          knownCivilizations: ['ai-1'],
          diplomacy: {
            relationships: { 'ai-1': -80 },
            treaties: [],
            events: [],
            atWarWith: ['ai-1'],
            treacheryScore: 0,
            vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 1, peakMilitary: 1 },
          },
        },
      },
      barbarianCamps: {},
      minorCivs: {},
      tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
      settings: {
        mapSize: 'small', soundEnabled: false, musicEnabled: false,
        musicVolume: 0, sfxVolume: 0, tutorialEnabled: false,
        advisorsEnabled: {} as any, councilTalkLevel: 'normal',
      },
      tribalVillages: {},
      discoveredWonders: {},
      wonderDiscoverers: {},
      embargoes: [],
      defensiveLeagues: [],
      idCounters: { nextUnitId: 3, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
      pendingDiplomacyRequests: [],
      legendaryWonderIntel: {},
      legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    } as WorkingState);
  }

  it('does not run the removed opportunistic naval chase', () => {
    // Setup: AI galley at (2,0), enemy galley at (4,0).
    // (0,0) and (1,0) are unexplored — current code would pick those.
    // (3,0) is explored and closest reachable tile to enemy — fixed code picks it.
    const state = makeNavalWarshipState();
    const bus = new EventBus();

    const result = runAiTurn(state, 'ai-1', bus);

    const galley = result.units['ai-galley'];
    const initialDist = hexDistance({ q: 2, r: 0 }, { q: 4, r: 0 }); // 2
    const finalDist = hexDistance(fixtureValue(galley).position, { q: 4, r: 0 });
    // Never closer to the enemy. It may sail off to explore: ship auto-explore works since #1693 (it once never
    // found a move at sea, which is all that kept this galley still).
    expect(finalDist).toBeGreaterThanOrEqual(initialDist);
  });

  // #2307, #2308: a ship no plan owns takes a fight from where it stands when that is worth having. It never sails after one.
  it.each([
    ['galley', 30, true],
    ['trireme', 100, false],
    // It cannot get away from this one, so it fires before it goes down.
    ['battleship', 100, true],
  ] as const)('judges a fight with the %s beside it at health %i on its worth: %s', (type, health, fights) => {
    const state = makeNavalWarshipState();
    state.units['enemy-galley'] = { ...fixtureValue(state.units['enemy-galley']), type, health, position: { q: 3, r: 0 } };
    const bus = new EventBus();
    const combatEvents: unknown[] = [];
    bus.on('combat:resolved', payload => combatEvents.push(payload));

    runAiTurn(state, 'ai-1', bus);

    expect(combatEvents.length > 0).toBe(fights);
  });
});

describe('AI grenadier production priority', () => {
  function makeGrenadierState(): WorkingState {
    const state = makeAiRebelState();
    // Give AI a city with an empty production queue
    state.cities = {
      'city-ai': {
        id: 'city-ai', owner: 'ai-1', name: 'Rome',
        position: { q: 0, r: 0 },
        population: 3, food: 0, foodNeeded: 20,
        buildings: ['granary', 'blacksmith'],
        productionQueue: [], productionProgress: 0,
        ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'town',
      } as any,
    };
    owned(state.civilizations, 'ai-1').cities = ['city-ai'];
    owned(state, 'map').tiles['0,0'] = {
      coord: { q: 0, r: 0 }, terrain: 'plains', elevation: 'lowland',
      resource: null, improvement: 'none', owner: 'ai-1',
      improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    } as any;
    return state;
  }

  it('does not queue grenadier when grenade-warfare is not researched', () => {
    const state = makeGrenadierState();
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = [];
    runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(state.cities['city-ai']).productionQueue).not.toContain('grenadier');
  });

  it('uses catalog scoring instead of hardcoding grenadier as first priority', () => {
    const state = makeGrenadierState();
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['grenade-warfare', 'iron-forging', 'swords'];
    const result = runAiTurn(state, 'ai-1', new EventBus());
    const updatedCity = result.cities['city-ai'];
    expect(fixtureValue(updatedCity).productionQueue[0]).not.toBe('grenadier');
  });

  it('does not queue a second grenadier when one already exists', () => {
    const state = makeGrenadierState();
    owned(owned(state.civilizations, 'ai-1'), 'techState').completed = ['grenade-warfare', 'iron-forging', 'swords'];
    const grenadier = createUnit('grenadier', 'ai-1', { q: 0, r: 0 }, mkC());
    grenadier.id = 'unit-grenadier';
    state.units[grenadier.id] = grenadier;
    owned(state.civilizations, 'ai-1').units.push(grenadier.id);
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.cities['city-ai']).productionQueue[0]).not.toBe('grenadier');
  });
});

describe('#436 — AI appease uses the shared helper', () => {
  // createNewGame starts each civ with a Settler and zero founded cities — the AI
  // founds its own starting city via its settler during its first processAITurn
  // call. Run one real turn first so aiCityId refers to an actual, well-formed
  // City record (with a real position) before layering unrest onto it, instead of
  // assuming civ.cities[0] is already populated right after game creation.
  function makeSettledAiState(seed: string): { state: WorkingState; aiCityId: string } {
    const bus = new EventBus();
    let state = createSmallGameBoard({ seed: seed });
    state = runAiTurn(state, 'ai-1', bus);
    state.turn += 1;
    const aiCityId = fixtureValue(state.civilizations['ai-1']).cities[0];
    expect(aiCityId).toBeDefined();
    return { state, aiCityId: fixtureValue(aiCityId) };
  }

  it('AI appeasing unrest produces the same city result as a direct appeaseFaction call, and spends at least the appease cost', () => {
    const { state, aiCityId } = makeSettledAiState('436-ai-appease');
    state.cities[aiCityId] = {
      ...fixtureValue(state.cities[aiCityId]),
      unrestLevel: 2,
      unrestTurns: 5,
      spyUnrestBonus: 10,
    };
    owned(state.civilizations, 'ai-1').gold = 1000;
    const cost = getCityAppeaseCost(fixtureValue(state.cities[aiCityId]));

    const expected = appeaseFaction(structuredClone(state), aiCityId, 'ai-1');

    const bus = new EventBus();
    const afterAiTurn = runAiTurn(state, 'ai-1', bus);

    // Unrest-specific city fields are only ever touched by appease within a single
    // AI turn, so these compare exactly against a direct appeaseFaction call.
    expect(fixtureValue(afterAiTurn.cities[aiCityId]).unrestLevel).toBe(fixtureValue(expected.state.cities[aiCityId]).unrestLevel);
    expect(fixtureValue(afterAiTurn.cities[aiCityId]).unrestTurns).toBe(fixtureValue(expected.state.cities[aiCityId]).unrestTurns);
    expect(fixtureValue(afterAiTurn.cities[aiCityId]).spyUnrestBonus).toBe(fixtureValue(expected.state.cities[aiCityId]).spyUnrestBonus);
    // Gold is not compared for exact equality: processAITurn runs the AI's entire
    // turn (research, production, possibly other spending), not just appease, so
    // the only property that must hold is that at least the appease cost was spent.
    expect(fixtureValue(afterAiTurn.civilizations['ai-1']).gold).toBeLessThanOrEqual(1000 - cost);
  });

  it('AI does not appease when it cannot afford the cost (unchanged unrest)', () => {
    const { state, aiCityId } = makeSettledAiState('436-ai-appease-poor');
    state.cities[aiCityId] = { ...fixtureValue(state.cities[aiCityId]), unrestLevel: 2, unrestTurns: 5 };
    owned(state.civilizations, 'ai-1').gold = 0;

    const bus = new EventBus();
    const afterAiTurn = runAiTurn(state, 'ai-1', bus);

    expect(fixtureValue(afterAiTurn.cities[aiCityId]).unrestLevel).toBe(2);
    expect(fixtureValue(afterAiTurn.civilizations['ai-1']).gold).toBe(0);
  });
});

describe('#591 MR4 — AI boon choice', () => {
  function withPendingReligion(seed: string): { state: WorkingState; aiCityId: string; religionId: string } {
    let state = createSmallGameBoard({ seed: seed });
    state = runAiTurn(state, 'ai-1', new EventBus());
    state.turn += 1;
    const aiCityId = fixtureValue(state.civilizations['ai-1']).cities[0];
    if (!aiCityId) throw new Error('ai-1 has no city after its first turn');
    const religionId = 'religion-ai-1';
    state.religions = { [religionId]: { id: religionId, name: 'Order of Test', ownerCivId: 'ai-1', foundedTurn: 1 } };
    state.cityFaith = { [aiCityId]: { religionId, isHolyCity: true } };
    return { state, aiCityId, religionId };
  }

  it('AI never leaves its own religion pending -- chooses a boon within one turn', () => {
    const { state, religionId } = withPendingReligion('591-ai-boon-choose');
    const next = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(next.religions![religionId]).boon).toBeDefined();
  });

  it('picks serenity when the AI has unhappy cities', () => {
    const { state, aiCityId, religionId } = withPendingReligion('591-ai-boon-unhappy');
    state.cities[aiCityId] = { ...fixtureValue(state.cities[aiCityId]), unrestLevel: 2 };
    const next = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(next.religions![religionId]).boon).toBe('serenity');
  });

  it('picks fervor when at war and not unhappy', () => {
    const { state, religionId } = withPendingReligion('591-ai-boon-war');
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    const next = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(next.religions![religionId]).boon).toBe('fervor');
  });

  it('picks tithes when neither unhappy nor at war', () => {
    const { state, religionId } = withPendingReligion('591-ai-boon-peace');
    const next = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(next.religions![religionId]).boon).toBe('tithes');
  });
});

describe('#592 MR5 — AI missionary dispatch', () => {
  function withMissionaryAndUnconvertedCity(seed: string): { state: WorkingState; unconvertedCityId: string; missionaryId: string } {
    let state = createSmallGameBoard({ seed: seed });
    state = runAiTurn(state, 'ai-1', new EventBus());
    state.turn += 1;
    const holyCityId = fixtureValue(state.civilizations['ai-1']).cities[0];
    if (!holyCityId) throw new Error('ai-1 has no city after its first turn');
    const religionId = 'religion-ai-1';
    state.religions = { [religionId]: { id: religionId, name: 'Order of Test', ownerCivId: 'ai-1', foundedTurn: 1 } };
    state.cityFaith = { [holyCityId]: { religionId, isHolyCity: true } };

    const holyCityPos = state.cities[holyCityId]!.position;
    const unconvertedPos: HexCoord = { q: holyCityPos.q + 3, r: holyCityPos.r };
    const unconvertedCity: City = {
      id: 'ai-second-city', name: 'ai-second-city', owner: 'ai-1', position: unconvertedPos,
      population: 4, food: 0, foodNeeded: 20, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [unconvertedPos], workedTiles: [], focus: 'balanced', maturity: 'outpost',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
    };
    state.cities[unconvertedCity.id] = unconvertedCity;
    owned(state.civilizations, 'ai-1').cities.push(unconvertedCity.id);
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(unconvertedPos)] = 'visible';
    // no cityFaith entry for unconvertedCity -- it does not yet follow ai-1's own faith

    const missionary = createUnit('missionary', 'ai-1', unconvertedPos, state.idCounters);
    missionary.chargesRemaining = 2;
    state.units[missionary.id] = missionary;
    owned(state.civilizations, 'ai-1').units.push(missionary.id);

    return { state, unconvertedCityId: unconvertedCity.id, missionaryId: missionary.id };
  }

  it('an idle AI missionary preaches its own unconverted city (own cities dispatched before minor civs)', () => {
    const { state, unconvertedCityId, missionaryId } = withMissionaryAndUnconvertedCity('592-ai-missionary-own-city');
    const before = state.units[missionaryId]!.chargesRemaining;
    const next = runAiTurn(state, 'ai-1', new EventBus());
    expect(next.units[missionaryId]?.chargesRemaining).toBeLessThan(before!);
    expect(next.cityFaith?.[unconvertedCityId]?.conversionProgress?.['religion-ai-1']).toBeGreaterThan(0);
  });

  it('is deterministic given the same seed/state (repeated runs produce identical cityFaith)', () => {
    const { state } = withMissionaryAndUnconvertedCity('592-ai-missionary-determinism');
    const runA = runAiTurn(structuredClone(state), 'ai-1', new EventBus());
    const runB = runAiTurn(structuredClone(state), 'ai-1', new EventBus());
    expect(runA.cityFaith).toEqual(runB.cityFaith);
  });

  // Regression: missionaryTargets must pick a strategic target regardless of
  // current distance, not filter candidates down to only those already in preach range —
  // otherwise a missionary starting more than 1 tile from every eligible city would never
  // move (the target-selection step itself would return null for every real candidate).
  it('an idle AI missionary starting more than 1 tile away WALKS toward its target instead of staying put', () => {
    const { state, unconvertedCityId, missionaryId } = withMissionaryAndUnconvertedCity('592-ai-missionary-walk');
    const missionary = state.units[missionaryId]!;
    const targetPos = state.cities[unconvertedCityId]!.position;
    // Move the missionary back to the holy city (3 tiles from the target) so it must walk.
    const farPos: HexCoord = { q: targetPos.q - 3, r: targetPos.r };
    state.units[missionaryId] = { ...missionary, position: farPos };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(farPos)] = 'visible';
    // Guarantee a walkable land corridor between farPos and targetPos -- random map
    // generation can otherwise place impassable terrain (ocean/mountain) in between,
    // which would make findPath return null for a reason unrelated to what this test
    // actually checks (target selection + move-toward-target dispatch logic).
    for (let q = farPos.q; q <= targetPos.q; q++) {
      const coord: HexCoord = { q, r: targetPos.r };
      const key = hexKey(coord);
      const existing = state.map.tiles[key];
      owned(state, 'map').tiles[key] = {
        coord, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
        owner: existing?.owner ?? null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
        regionKey: existing?.regionKey,
      };
    }

    const next = runAiTurn(state, 'ai-1', new EventBus());
    const movedUnit = next.units[missionaryId];
    expect(movedUnit).toBeDefined();
    expect(movedUnit!.position).not.toEqual(farPos);
    expect(hexDistance(movedUnit!.position, targetPos)).toBeLessThan(hexDistance(farPos, targetPos));
    // Charges must be untouched -- it moved, it did not preach yet (still out of range).
    expect(movedUnit!.chargesRemaining).toBe(missionary.chargesRemaining);

    // The direct route is now blocked. An equally visible land corridor
    // beside it still reaches preaching range.
    const blocked = movedUnit!.position;
    state.barbarianCamps.camp = { id: 'camp', position: blocked, strength: 5, spawnCooldown: 2 };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(blocked)] = 'visible';
    for (let q = farPos.q; q <= targetPos.q; q++) {
      const coord = { q, r: farPos.r + 1 };
      owned(state, 'map').tiles[hexKey(coord)] = { ...draftOf(state.map.tiles[hexKey(farPos)]!), coord, owner: null };
      owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(coord)] = 'visible';
    }
    const detour = runAiTurn(state, 'ai-1', new EventBus()).units[missionaryId]!;
    expect(detour.position).not.toEqual(farPos);
    expect(detour.position).not.toEqual(blocked);
  });

  it('walks to a city it can reach when a better-ranked one is cut off (#1934)', () => {
    const { state, unconvertedCityId, missionaryId } = withMissionaryAndUnconvertedCity('592-ai-missionary-cut-off');
    const target = state.cities[unconvertedCityId]!;
    const from: HexCoord = { q: target.position.q - 3, r: target.position.r };
    state.units[missionaryId] = { ...state.units[missionaryId]!, position: from };
    const tiles = owned(state, 'map').tiles;
    const visible = owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles;
    const lay = (coord: HexCoord, terrain: 'grassland' | 'ocean') => {
      const key = hexKey(coord);
      if (!tiles[key]) return;
      tiles[key] = { ...tiles[key]!, terrain, owner: null, regionKey: 'one-land', hasRiver: false };
      visible[key] = 'visible';
    };
    for (let q = from.q; q <= target.position.q; q++) lay({ q, r: from.r }, 'grassland');
    // Nearer, and first by id, but ringed by water.
    const cutOff: HexCoord = { q: from.q, r: from.r + 2 };
    for (const coord of mapNeighbors(state.map, cutOff)) lay(coord, 'ocean');
    lay(cutOff, 'grassland');
    state.cities['a-cut-off'] = { ...structuredClone(target), id: 'a-cut-off', position: cutOff, ownedTiles: [cutOff] };
    owned(state.civilizations, 'ai-1').cities.push('a-cut-off');

    const moved = runAiTurn(state, 'ai-1', new EventBus()).units[missionaryId]!;

    expect(hexDistance(moved.position, target.position)).toBeLessThan(hexDistance(from, target.position));
  });

  // Regression: the friendly-minor-civ branch of missionaryTargets must
  // skip a minor city that already follows the civ's own faith -- otherwise the AI
  // wastes a missionary charge (and its cooldown) re-preaching a city with no
  // conversion progress left to make.
  it('does not waste a charge re-preaching a friendly minor-civ city that already follows the civ\'s own faith', () => {
    const { state, unconvertedCityId, missionaryId } = withMissionaryAndUnconvertedCity('592-ai-missionary-minor-skip');
    const missionary = state.units[missionaryId]!;
    const minor = Object.values(state.minorCivs)[0];
    if (!minor) throw new Error('missing generated minor civilization');
    const minorCity = state.cities[minor.cityId];
    if (!minorCity) throw new Error('missing minor civ city');

    // Empty the "own unconverted" branch so dispatch falls through to the minor-civ
    // branch -- otherwise the still-unconverted own city would win first regardless of
    // what this test is checking.
    state.cityFaith![unconvertedCityId] = { religionId: 'religion-ai-1' };
    // Minor city already follows ai-1's own faith -- no progress left to gain there.
    state.cityFaith![minor.cityId] = { religionId: 'religion-ai-1' };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(minorCity.position)] = 'visible';
    // Place the missionary right next to the minor city so it WOULD be preached this
    // turn if the dispatch logic incorrectly selected it as a target.
    state.units[missionaryId] = { ...missionary, position: minorCity.position };

    const next = runAiTurn(state, 'ai-1', new EventBus());
    // Charges must be unchanged -- confirms the missionary did not preach the
    // already-converted minor city (no conversionProgress bucket was opened there).
    expect(next.units[missionaryId]?.chargesRemaining).toBe(missionary.chargesRemaining);
    expect(next.cityFaith?.[minor.cityId]?.conversionProgress).toBeUndefined();
  });
});

describe('AI strategic launch doctrine (#545 MR5)', () => {
  it('a veteran AI under existential threat launches a real strike via processAITurn', () => {
    const state = createSmallGameBoard({ seed: 'mr5-veteran-first-use' });
    state.opponentChallenge = 'veteran';
    const aiId = 'ai-1';
    const enemyId = 'ai-2';
    owned(state.civilizations, aiId).cities = ['ai-1-capital', 'ai-1-silo'];
    owned(state.civilizations, aiId).strategicArsenal = 1;
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith = [enemyId];
    state.civilizations[enemyId] = {
      ...fixtureValue(state.civilizations[aiId]),
      id: enemyId, name: 'Enemy', cities: ['enemy-capital'], strategicArsenal: 0,
      diplomacy: { ...fixtureValue(state.civilizations[aiId]).diplomacy, atWarWith: [aiId] },
    };
    const mkCity = (id: string, owner: string, position: { q: number; r: number }, overrides: Record<string, unknown> = {}) => ({
      id, name: id, owner, position,
      population: 5, food: 0, foodNeeded: 20, buildings: [],
      productionQueue: [], productionProgress: 0,
      ownedTiles: [position], workedTiles: [],
      focus: 'balanced', maturity: 'outpost',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
      ...overrides,
    }) as any;
    state.cities['ai-1-capital'] = mkCity('ai-1-capital', aiId, { q: 0, r: 0 }, { name: 'Capital', hp: 10 });
    state.cities['ai-1-silo'] = mkCity('ai-1-silo', aiId, { q: 0, r: 1 }, { name: 'Silo', buildings: ['missile_silo'] });
    state.cities['enemy-capital'] = mkCity('enemy-capital', enemyId, { q: 5, r: 5 }, { name: 'EnemyCapital' });
    owned(owned(state.civilizations, aiId), 'visibility').tiles[hexKey({ q: 5, r: 5 })] = 'visible';
    state.units['hostile-adjacent'] = createUnit('warrior', enemyId, { q: 1, r: 0 }, state.idCounters);

    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('city:strategic-strike', payload => events.push(payload));

    const result = runAiTurn(state, aiId, bus);

    expect(fixtureValue(result.cities['enemy-capital']).hp).toBe(1);
    expect(fixtureValue(result.civilizations[aiId]).strategicArsenal).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ cityId: 'enemy-capital', recipientCivId: enemyId, actorCivId: aiId });
  });
});

describe('AI arms-control-pact proposing (#545 MR6)', () => {
  function addLivingCity(state: WorkingState, id: string, owner: string, position: { q: number; r: number }): void {
    state.cities[id] = {
      id, name: id, owner, position, population: 3, food: 0, foodNeeded: 15,
      buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [position], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    } as any;
    owned(state.civilizations, owner).cities = [id];
  }

  it('an AI with the national project, known capability, and a friendly known-capable neighbor signs a pact via processAITurn', () => {
    const state = createSmallGameBoard({ seed: 'mr6-arms-control-propose' });
    const aiId = 'ai-1';
    const neighborId = 'ai-2';
    state.builtNationalProjects = { [`${aiId}:arms_control_treaty`]: { civId: aiId, cityId: 'c1', eraBuilt: 11 } };
    state.builtNationalProjects[`${aiId}:manhattan_project`] = { civId: aiId, cityId: 'c1', eraBuilt: 10 };
    state.builtNationalProjects[`${neighborId}:manhattan_project`] = { civId: neighborId, cityId: 'c2', eraBuilt: 10 };
    // getPersonality falls back to { diplomacyFocus: 0.5, ... } when
    // resolveCivDefinition finds no match for civType -- an unknown civType
    // deterministically clears this test's >0.4 bar, regardless of which
    // real civ createNewGame's seeded roster happened to assign to 'ai-1'.
    // Using whatever real civType 'ai-1' got by default would make this test
    // depend on an unrelated civ-selection seed's specific personality data.
    owned(state.civilizations, aiId).civType = '__mr6_test_neutral_personality__';
    owned(state.civilizations, aiId).knownCivilizations = [neighborId];
    // Spread aiId's own shape to get a full, valid Civilization object cheaply
    // (matching MR5 Task 8's proven pattern) -- but cities/units MUST be reset
    // to [], not inherited, or neighborId would silently claim ownership of
    // cities/units it doesn't actually control in state.cities/state.units,
    // confusing unrelated systems (production/military-strength scoring) that
    // this test doesn't otherwise touch. builtNationalProjects lives on
    // GameState, never on Civilization -- nothing to reset there.
    state.civilizations[neighborId] = {
      ...fixtureValue(state.civilizations[aiId]),
      id: neighborId, name: 'Neighbor', knownCivilizations: [aiId],
      cities: [], units: [],
    };
    ownedDiplomacy(owned(state.civilizations, aiId)).relationships[neighborId] = 20; // clears the >0 bar
    ownedDiplomacy(owned(state.civilizations, neighborId)).relationships[aiId] = 20;
    addLivingCity(state, 'c1', aiId, { q: 1, r: 1 });
    addLivingCity(state, 'c2', neighborId, { q: 3, r: 1 });

    const result = runAiTurn(state, aiId, new EventBus());

    expect(fixtureValue(result.civilizations[aiId]).diplomacy.treaties).toContainEqual(
      expect.objectContaining({ type: 'arms_control_pact', civA: aiId, civB: neighborId }),
    );
    expect(fixtureValue(result.civilizations[neighborId]).diplomacy.treaties).toContainEqual(
      expect.objectContaining({ type: 'arms_control_pact', civA: neighborId, civB: aiId }),
    );
  });

  it('does not re-sign a duplicate pact on a second consecutive turn once already signed (#545 MR6 review finding)', () => {
    const state = createSmallGameBoard({ seed: 'mr6-arms-control-no-duplicate' });
    const aiId = 'ai-1';
    const neighborId = 'ai-2';
    state.builtNationalProjects = { [`${aiId}:arms_control_treaty`]: { civId: aiId, cityId: 'c1', eraBuilt: 11 } };
    state.builtNationalProjects[`${aiId}:manhattan_project`] = { civId: aiId, cityId: 'c1', eraBuilt: 10 };
    state.builtNationalProjects[`${neighborId}:manhattan_project`] = { civId: neighborId, cityId: 'c2', eraBuilt: 10 };
    owned(state.civilizations, aiId).civType = '__mr6_test_neutral_personality__';
    owned(state.civilizations, aiId).knownCivilizations = [neighborId];
    state.civilizations[neighborId] = {
      ...fixtureValue(state.civilizations[aiId]),
      id: neighborId, name: 'Neighbor', knownCivilizations: [aiId],
      cities: [], units: [],
    };
    ownedDiplomacy(owned(state.civilizations, aiId)).relationships[neighborId] = 20;
    ownedDiplomacy(owned(state.civilizations, neighborId)).relationships[aiId] = 20;
    addLivingCity(state, 'c1', aiId, { q: 1, r: 1 });
    addLivingCity(state, 'c2', neighborId, { q: 3, r: 1 });

    // Every condition that made the first turn sign a pact (relationship,
    // personality, both national projects/capabilities) still holds on the
    // second turn -- without the getAvailableActions not-already-signed
    // guard, evaluateDiplomacy would re-decide to propose and basic-ai.ts's
    // AI<->AI branch would immediately sign a second duplicate treaty entry.
    const afterFirstTurn = runAiTurn(state, aiId, new EventBus());
    const afterSecondTurn = runAiTurn({ ...afterFirstTurn, turn: afterFirstTurn.turn + 1 }, aiId, new EventBus());

    const armsControlTreaties = fixtureValue(afterSecondTurn.civilizations[aiId]).diplomacy.treaties
      .filter(t => t.type === 'arms_control_pact' && t.civB === neighborId);
    expect(armsControlTreaties).toHaveLength(1);
  });
});

describe('#927 Rung 6 — AI Federal Autonomy', () => {
  function buildWideAiState(cityCount: number, seed: string): WorkingState {
    const state = createSmallGameBoard({ seed: seed });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    civ.cities = [];
    for (let i = 1; i <= cityCount; i++) {
      const position = { q: settler.position.q + (i % 5), r: settler.position.r + Math.floor(i / 5) };
      const city = foundCity(civ.id, position, state.map, state.idCounters);
      city.id = i === 1 ? 'ai1-capital' : `ai1-city-${i}`;
      city.buildings = [];
      city.productionQueue = [];
      state.cities[city.id] = city;
      civ.cities.push(city.id);
    }
    civ.techState = { ...civ.techState, completed: [...civ.techState.completed, 'decolonization'], currentResearch: null, researchQueue: [] };
    civ.gold = 1000;
    return state;
  }

  it('enables Federal Autonomy for a wide, overextended AI empire', () => {
    // 15 cities -> Empire overextension (15-6)*3 = 27 on every city, well
    // above the 2-pressured-city gate.
    const state = buildWideAiState(15, 'mr6-federalism-wide');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.civilizations['ai-1']).federalismEnabled).toBe(true);
    expect(fixtureValue(result.civilizations['ai-1']).federalismChangedTurn).toBe(state.turn);
  });

  it('does not enable Federal Autonomy for a compact, unpressured AI empire', () => {
    // 3 cities -> no Empire overextension row at all.
    const state = buildWideAiState(3, 'mr6-federalism-tall');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.civilizations['ai-1']).federalismEnabled).not.toBe(true);
  });

  it('does not enable Federal Autonomy when the treasury is under critical strain', () => {
    const state = buildWideAiState(15, 'mr6-federalism-broke');
    // processAITurn (unlike the full processTurn pipeline) does not itself
    // compute economyStatusByCiv -- force the same "critical" shape a real
    // prior processTurn would have already stored, matching the shortcut
    // unrest-guidance.test.ts's own criticalEconomy fixture uses.
    state.economyStatusByCiv = { 'ai-1': { unpaidMaintenance: 999 } as never };
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.civilizations['ai-1']).federalismEnabled).not.toBe(true);
  });

  it('never re-enables the same turn it was disabled (lock respected across AI turns)', () => {
    let state = buildWideAiState(15, 'mr6-federalism-lock');
    state = workingStateOf(runAiTurn(state, 'ai-1', new EventBus()));
    expect(fixtureValue(state.civilizations['ai-1']).federalismEnabled).toBe(true);

    const disabled = setFederalismStance(state, 'ai-1', false);
    expect(disabled.ok).toBe(false); // still locked immediately after enabling

    const afterLockExpires = {
      ...state,
      turn: state.turn + FEDERALISM_LOCK_TURNS,
      civilizations: {
        ...state.civilizations,
        'ai-1': { ...fixtureValue(state.civilizations['ai-1']), techState: { ...fixtureValue(state.civilizations['ai-1']).techState, currentResearch: null } },
      },
    };
    const disabledLater = setFederalismStance(afterLockExpires, 'ai-1', false);
    expect(disabledLater.ok).toBe(true);
    const nextAiTurn = runAiTurn(disabledLater.state, 'ai-1', new EventBus());
    // Re-enabling is immediately locked again by the same toggle, so the AI
    // cannot thrash it back on the very next turn.
    expect(fixtureValue(nextAiTurn.civilizations['ai-1']).federalismEnabled).toBe(false);
  });
});

describe('#987 AI governance policies', () => {
  function buildAiStateWithCities(cityCount: number, seed: string): GameState {
    const state = createSmallGameBoard({ seed: seed });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    civ.cities = [];
    for (let i = 1; i <= cityCount; i++) {
      const position = { q: settler.position.q + (i % 5), r: settler.position.r + Math.floor(i / 5) };
      const city = foundCity(civ.id, position, state.map, state.idCounters);
      city.id = i === 1 ? 'ai1-capital' : `ai1-city-${i}`;
      city.buildings = [];
      city.productionQueue = [];
      state.cities[city.id] = city;
      civ.cities.push(city.id);
    }
    civ.gold = 1000;
    return state;
  }

  it('adopts angering-but-affordable policies for a compact, unpressured empire with governance headroom', () => {
    // 2 close-together cities -> no Empire overextension row, governance load
    // stays low (all cities near the capital), so there is room to adopt both
    // policies that trade a small pressure cost for their intended benefit.
    const state = buildAiStateWithCities(2, 'mr987-compact');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['conscription-levy']).toBe(true);
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['free-trade-charter']).toBe(true);
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['local-autonomy-writ']).not.toBe(true);
  });

  it('adopts the relief policy (not the angering ones) for a wide, pressured empire', () => {
    // 15 cities -> Empire overextension pressure on every city, well above
    // the AI's pressured threshold (average >= 20).
    const state = buildAiStateWithCities(15, 'mr987-wide');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['local-autonomy-writ']).toBe(true);
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['conscription-levy']).not.toBe(true);
    expect(fixtureValue(result.civilizations['ai-1']).governancePolicies?.['free-trade-charter']).not.toBe(true);
  });

  it('never toggles a locked policy twice in a row (no thrash across AI turns)', () => {
    let state = buildAiStateWithCities(2, 'mr987-lock');
    state = runAiTurn(state, 'ai-1', new EventBus());
    const changedTurn = fixtureValue(state.civilizations['ai-1']).governancePolicyChangedTurn?.['conscription-levy'];
    expect(changedTurn).toBe(state.turn);

    const nextTurn = { ...state, turn: state.turn + 1 };
    const secondPass = runAiTurn(nextTurn, 'ai-1', new EventBus());
    // Still locked -- the changed-turn stamp must not move again immediately.
    expect(fixtureValue(secondPass.civilizations['ai-1']).governancePolicyChangedTurn?.['conscription-levy']).toBe(changedTurn);
  });
});

describe('#928 AI governor assignment', () => {
  function buildAiStateWithCities(cityCount: number, seed: string): GameState {
    const state = createSmallGameBoard({ seed: seed });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    civ.cities = [];
    for (let i = 1; i <= cityCount; i++) {
      const position = { q: settler.position.q + (i % 5), r: settler.position.r + Math.floor(i / 5) };
      const city = foundCity(civ.id, position, state.map, state.idCounters);
      city.id = i === 1 ? 'ai1-capital' : `ai1-city-${i}`;
      city.buildings = [];
      city.productionQueue = [];
      state.cities[city.id] = city;
      civ.cities.push(city.id);
    }
    civ.gold = 1000;
    return state;
  }

  it('does not assign a governor for a compact, unpressured empire', () => {
    const state = buildAiStateWithCities(2, 'mr928-compact');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(Object.keys(fixtureValue(result.civilizations['ai-1']).governorAssignments ?? {})).toHaveLength(0);
  });

  it('assigns a governor for a wide, pressured empire, within governance capacity', () => {
    // 15 cities -> Empire overextension pressure on every city, well above
    // the AI's own 20-pressure threshold for both policies and governors.
    const state = buildAiStateWithCities(15, 'mr928-wide');
    const result = runAiTurn(state, 'ai-1', new EventBus());
    const assignments = fixtureValue(result.civilizations['ai-1']).governorAssignments ?? {};
    expect(Object.keys(assignments).length).toBeGreaterThan(0);
    for (const cityId of Object.keys(assignments)) {
      expect(result.cities[cityId]?.owner).toBe('ai-1');
    }
  });

  it('never re-assigns a locked city twice in a row (no thrash across AI turns)', () => {
    let state = buildAiStateWithCities(15, 'mr928-lock');
    state = runAiTurn(state, 'ai-1', new EventBus());
    const changedTurnByCity = { ...fixtureValue(state.civilizations['ai-1']).governorAssignmentChangedTurn };
    expect(Object.keys(changedTurnByCity).length).toBeGreaterThan(0);

    const nextTurn = { ...state, turn: state.turn + 1 };
    const secondPass = runAiTurn(nextTurn, 'ai-1', new EventBus());
    // Every city touched on the first pass keeps its original changed-turn
    // stamp -- still locked, so no immediate reassignment.
    for (const [cityId, turn] of Object.entries(changedTurnByCity)) {
      expect(fixtureValue(secondPass.civilizations['ai-1']).governorAssignmentChangedTurn?.[cityId]).toBe(turn);
    }
  });
});

// The AI only ever assigned governors. With no room for another, a governor stayed in a city that had calmed
// down while a city in serious unrest went without, for the rest of the game.
describe('AI governor moves', () => {
  function governedEmpire(seed: string): GameState {
    const state = createSmallGameBoard({ seed: seed });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    civ.cities = [];
    for (const [index, id] of ['ai1-capital', 'ai1-calm', 'ai1-troubled'].entries()) {
      const city = foundCity(civ.id, { q: settler.position.q + index, r: settler.position.r }, state.map, state.idCounters);
      city.id = id;
      state.cities[id] = city;
      civ.cities.push(id);
    }
    // Fill every governor slot: the capital and the calm city.
    let governed: GameState = state;
    for (const cityId of ['ai1-capital', 'ai1-calm']) {
      const assigned = assignGovernor(governed, 'ai-1', cityId);
      if (!assigned.ok) throw new Error(assigned.message);
      governed = assigned.state;
    }
    if (assignGovernor(governed, 'ai-1', 'ai1-troubled').ok) throw new Error('fixture left a free slot');
    return { ...governed, turn: governed.turn + GOVERNOR_REASSIGNMENT_LOCK_TURNS };
  }
  // The capital stays in enough unrest (18, 24 without its governor) to keep its own governor.
  const pressures = (calm: number, troubled: number) =>
    new Map([['ai1-capital', 18], ['ai1-calm', calm], ['ai1-troubled', troubled]]);

  it('moves a governor from a city that would stay calm without it to a city in serious unrest', () => {
    const state = governedEmpire('governor-move');
    expect(chooseAiGovernorMove(state, 'ai-1', pressures(5, 30))).toEqual({ fromCityId: 'ai1-calm', toCityId: 'ai1-troubled' });
  });

  it('does not move a governor when the empire has fallen below its existing load', () => {
    const state = governedEmpire('governor-overload');
    owned(state.civilizations, 'ai-1').federalismEnabled = true;
    expect(getGovernanceLoad(state, 'ai-1').total).toBeGreaterThan(getGovernanceCapacity(state, 'ai-1').total);
    expect(chooseAiGovernorMove(state, 'ai-1', pressures(5, 30))).toBeNull();
  });

  it('keeps a governor whose city would fall back into unrest without it', () => {
    const state = governedEmpire('governor-keep');
    // 15 now, with the governor's 6 relief: 21 without it, over the AI's bar of 20.
    expect(chooseAiGovernorMove(state, 'ai-1', pressures(15, 30))).toBeNull();
  });

  it('does not move while the governor is still locked', () => {
    const state = governedEmpire('governor-locked');
    const locked = { ...state, turn: state.turn - 1 };
    expect(chooseAiGovernorMove(locked, 'ai-1', pressures(5, 30))).toBeNull();
  });

  it('does not move when no other city needs one', () => {
    const state = governedEmpire('governor-no-need');
    expect(chooseAiGovernorMove(state, 'ai-1', pressures(5, 10))).toBeNull();
  });
});

// A fortified defender fights at +25%. The AI never fortified, not even the home guard it stations in its cities.
describe('fortifyIdleAIGarrisons', () => {
  function garrisoned(seed: string) {
    const state = createSmallGameBoard({ seed: seed });
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity('ai-1', settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const guard = createUnit('warrior', 'ai-1', city.position, state.idCounters);
    const field = createUnit('warrior', 'ai-1', { q: city.position.q + 2, r: city.position.r }, state.idCounters);
    for (const unit of [guard, field]) { state.units[unit.id] = unit; civ.units.push(unit.id); }
    return { state, guard, field };
  }

  it('fortifies an idle land combat unit standing in its own city', () => {
    const { state, guard } = garrisoned('fortify-guard');
    expect(fixtureValue(fortifyIdleAIGarrisons(state, 'ai-1').units[guard.id]).isFortified).toBe(true);
  });

  it('leaves a unit outside its cities, one that moved this turn, and a civilian alone', () => {
    const { state, guard, field } = garrisoned('fortify-skip');
    state.units[guard.id] = { ...fixtureValue(state.units[guard.id]), hasMoved: true };
    const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(id => state.units[id]?.type === 'settler')!;
    const next = fortifyIdleAIGarrisons(state, 'ai-1');
    expect(fixtureValue(next.units[guard.id]).isFortified).toBeFalsy();
    expect(fixtureValue(next.units[field.id]).isFortified).toBeFalsy();
    expect(fixtureValue(next.units[settlerId]).isFortified).toBeFalsy();
  });

  it('never fortifies a human player\'s units', () => {
    const { state } = garrisoned('fortify-human');
    owned(state.civilizations, 'ai-1').isHuman = true;
    expect(fortifyIdleAIGarrisons(state, 'ai-1')).toBe(state);
  });
});

// #910 exercises the shipped turn, not only its offer-scoring helper.
describe('#910 AI vassalage offer wiring', () => {
  it.each([true, false])('creates a real offer/commit for recipient human=%s using personal era', human => {
    const state = makeVassalageFixture(false, human);
    state.era = 1;
    for (const id of fixtureValue(state.civilizations.overlord).units) {
      const unit = state.units[id];
      owned(owned(state.civilizations, 'vassal'), 'visibility').tiles[hexKey(fixtureValue(unit).position)] = 'visible';
    }
    for (const id of fixtureValue(state.civilizations.vassal).units) {
      owned(state.units, id).hasMoved = true;
      owned(state.units, id).hasActed = true;
    }
    const result = runAiTurn(state, 'vassal', new EventBus());
    if (human) {
      expect(result.pendingDiplomacyRequests).toContainEqual(expect.objectContaining({
        treatyType: 'vassalage', fromCivId: 'vassal', toCivId: 'overlord',
      }));
    } else {
      expect(fixtureValue(result.civilizations.vassal).diplomacy.vassalage.overlord).toBe('overlord');
    }
  });

  it('does not let an existing AI vassal join an embargo or defensive league', () => {
    const state = makeVassalageFixture(false, false);
    ownedDiplomacy(owned(state.civilizations, 'vassal')).vassalage.overlord = 'overlord';
    ownedDiplomacy(owned(state.civilizations, 'overlord')).vassalage.vassals = ['vassal'];
    ownedDiplomacy(owned(state.civilizations, 'vassal')).relationships.overlord = 100;
    ownedDiplomacy(owned(state.civilizations, 'vassal')).relationships.third = -100;
    state.embargoes = [{ id: 'embargo', targetCivId: 'third', participants: ['overlord'], proposedTurn: 19 }];
    state.defensiveLeagues = [{ id: 'league', members: ['overlord'], formedTurn: 19 }];
    for (const id of fixtureValue(state.civilizations.vassal).units) {
      owned(state.units, id).hasMoved = true;
      owned(state.units, id).hasActed = true;
    }

    const result = runAiTurn(state, 'vassal', new EventBus());

    expect(fixtureValue(result.embargoes[0]).participants).toEqual(['overlord']);
    expect(fixtureValue(result.defensiveLeagues[0]).members).toEqual(['overlord']);
  });
});

describe('#1064 idle-unit auto-explore', () => {
  it('sends a genuinely idle combat unit to explore', () => {
    const state = createSmallGameBoard({ seed: 'explore-idle-warrior' });
    const civ = fixtureValue(state.civilizations['ai-1']);
    const warriorId = civ.units.find(id => state.units[id]?.type === 'warrior')!;
    const before = { ...state.units[warriorId] };
    const visibleBefore = Object.values(civ.visibility.tiles).filter(v => v === 'visible').length;

    const bus = new EventBus();
    const after = runAiTurn(state, 'ai-1', bus);
    const warriorAfter = after.units[warriorId];

    // The warrior must have actually moved (or, on a fully-boxed fixture, at
    // least been considered) -- position OR automation changing proves the
    // loop ran, not just that the field was set and nothing happened.
    expect(warriorAfter?.automation?.mode).toBe('auto-explore');
    const civAfter = after.civilizations['ai-1'];
    const visibleAfter = Object.values(fixtureValue(civAfter).visibility.tiles).filter(v => v === 'visible').length;
    expect(visibleAfter, 'exploring should reveal at least one new tile').toBeGreaterThan(visibleBefore);
    expect(warriorAfter?.position).not.toEqual(before.position);
  });
});

describe('a unit with no plan, no safe tile to explore and an enemy beside it (#1934)', () => {
  // corpus-rome: a cannon at full health stood beside one barbarian warrior for 28 rounds.
  function cornered(own: UnitType, foe: UnitType, foeCount: number) {
    const state = createSmallGameBoard({ seed: 'cornered-cannon' });
    const civ = owned(state.civilizations, 'ai-1');
    const seen = owned(owned(civ, 'visibility'), 'tiles');
    const home = fixtureValue(state.units[civ.units.find(id => state.units[id]?.type === 'settler')!]).position;
    for (const id of Object.keys(state.units)) delete state.units[id];
    state.barbarianCamps = {};
    for (const coord of mapHexesInRange(state.map, home, 9)) {
      Object.assign(fixtureValue(state.map.tiles[hexKey(coord)]), { terrain: 'plains', elevation: 'lowland', owner: null, regionKey: 'home', wonder: null });
      seen[hexKey(coord)] = 'visible';
    }
    const city = foundCity('ai-1', home, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const guard = { ...createUnit('warrior', 'ai-1', home, state.idCounters), id: 'guard' };
    const at = mapHexesInRange(state.map, home, 6).find(coord => mapDistance(state.map, coord, home) === 6)!;
    const mine = { ...createUnit(own, 'ai-1', at, state.idCounters), id: 'mine' };
    state.units = { guard, mine };
    civ.units = ['guard', 'mine'];
    const beside = mapNeighbors(state.map, at)
      .sort((left, right) => mapDistance(state.map, right, home) - mapDistance(state.map, left, home));
    for (let index = 0; index < foeCount; index++) {
      const id = `foe-${index}`;
      state.units[id] = { ...createUnit(foe, 'barbarian', beside[index]!, state.idCounters), id };
    }
    // The civ remembers the ground it no longer sees.
    return { state: refreshLastSeenPresentationsForCiv(state, 'ai-1'), home };
  }

  it('attacks when the odds are good', () => {
    const { state } = cornered('cannon', 'warrior', 1);
    const after = runAiTurn(state, 'ai-1', new EventBus());
    expect(after.units['foe-0']?.health ?? 0).toBeLessThan(100);
    expect(after.units['mine']?.automation).toBeUndefined();
  });

  it('heads home when they are not', () => {
    const { state, home } = cornered('swordsman', 'tank', 1);
    const after = runAiTurn(state, 'ai-1', new EventBus());
    expect(after.units['foe-0']?.health).toBe(100);
    const mine = fixtureValue(after.units['mine']);
    expect(mine.automation?.mode).toBe('journey');
    const goal = mine.automation?.mode === 'journey' ? mine.automation.destination : mine.position;
    expect(mapDistance(state.map, goal, home)).toBeLessThan(mapDistance(state.map, mine.position, home));
  });
});

describe('AI Imperial Levy policy (#1338)', () => {
  function setupAiConqueredCity(
    seed: string,
    overrides: Partial<City> = {},
  ): { state: WorkingState; aiId: string; cityId: string } {
    const state = createSmallGameBoard({ seed: seed });
    const aiId = 'ai-1';
    const settler = fixtureValue(state.civilizations[aiId]).units.map(id => state.units[id]).find(unit => unit?.type === 'settler');
    if (!settler) throw new Error('missing ai settler');
    const city = foundCity(aiId, settler.position, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, aiId).cities = [city.id];
    state.turn = 20;
    state.cities[city.id] = { ...fixtureValue(state.cities[city.id]), conquestTurn: 19, ...overrides };
    return { state, aiId, cityId: city.id };
  }

  it('places the light levy on a safe recently-conquered city under gold pressure', () => {
    const { state, aiId, cityId } = setupAiConqueredCity('ai-levy-place');
    state.economyStatusByCiv = { [aiId]: { unpaidMaintenance: 100 } } as GameState['economyStatusByCiv'];
    expect(fixtureValue(applyAiCityLevyPolicy(state, aiId).cities[cityId]).levy).toBe('light');
  });

  it('ends a levy when the city’s unrest margin becomes unsafe', () => {
    const { state, aiId, cityId } = setupAiConqueredCity('ai-levy-unrest', {
      levy: 'light', levyChangedTurn: 0, spyUnrestBonus: 100,
    });
    state.economyStatusByCiv = { [aiId]: { strainLevel: 'high' } } as GameState['economyStatusByCiv'];
    expect(fixtureValue(applyAiCityLevyPolicy(state, aiId).cities[cityId]).levy).toBeUndefined();
  });

  it('ends a levy when the gold need passes', () => {
    const { state, aiId, cityId } = setupAiConqueredCity('ai-levy-end', { levy: 'light', levyChangedTurn: 0 });
    state.economyStatusByCiv = { [aiId]: { strainLevel: 'none' } } as GameState['economyStatusByCiv'];
    expect(fixtureValue(applyAiCityLevyPolicy(state, aiId).cities[cityId]).levy).toBeUndefined();
  });

  it('never levies a founded (non-conquered) city', () => {
    const { state, aiId, cityId } = setupAiConqueredCity('ai-levy-founded', { conquestTurn: undefined });
    state.economyStatusByCiv = { [aiId]: { strainLevel: 'high' } } as GameState['economyStatusByCiv'];
    expect(fixtureValue(applyAiCityLevyPolicy(state, aiId).cities[cityId]).levy).toBeUndefined();
  });

  it('does not let pre-tactical pillaging steal a plan-assigned captor unit\'s turn (#1901)', () => {
    const state = createSmallGameBoard({ seed: 'ai-pillage-after-tactics' });
    const aiId = 'ai-1';
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'grassland';
      tile.elevation = 'lowland';
      tile.owner = null;
      tile.improvement = 'none';
      tile.improvementTurnsLeft = 0;
    }
    const aiCity = foundCity(aiId, { q: 10, r: 10 }, state.map, mkC());
    const playerCity = foundCity('player', { q: 4, r: 4 }, state.map, mkC());
    playerCity.population = 1;
    playerCity.buildings = [];
    playerCity.hp = 10;
    state.cities = { [aiCity.id]: aiCity, [playerCity.id]: playerCity };
    owned(state.civilizations, aiId).cities = [aiCity.id];
    owned(state.civilizations, 'player').cities = [playerCity.id];
    const captor = createUnit('tank', aiId, { q: 3, r: 4 }, mkC());
    captor.id = 'captor-1';
    state.units = { [captor.id]: captor };
    owned(state.civilizations, aiId).units = [captor.id];
    owned(state.civilizations, 'player').units = [];
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiId];
    owned(state, 'map').tiles['3,4'] = {
      ...draftOf(fixtureValue(state.map.tiles['3,4'])),
      owner: 'player',
      improvement: 'farm',
      improvementTurnsLeft: 0,
    };
    owned(owned(state.civilizations, aiId), 'visibility').tiles['3,4'] = 'visible';
    owned(owned(state.civilizations, aiId), 'visibility').tiles['4,4'] = 'visible';
    const prepared = prepareMajorCivStrategicPlan(state, aiId);
    // Ensure our captor is assigned to capture playerCity.
    const plan = {
      id: 'plan-capture-pillage',
      actorId: aiId,
      objective: 'capture' as const,
      target: { kind: 'city' as const, id: playerCity.id, lastKnownPosition: { ...playerCity.position } },
      theaterId: 'theater-1',
      phase: 'attacking' as const,
      reasonCodes: ['continue-active-war' as const],
      commitment: 1,
      createdTurn: 1,
      reconsiderAfterTurn: 5,
      expiresAfterTurn: 10,
      lastProgressTurn: 1,
      requiredRoles: { capture: 1 },
      assignedUnitIds: [captor.id],
    };
    prepared.portfolio = { ...prepared.portfolio, primaryPlan: plan };
    prepared.assignments.portfolio = prepared.portfolio;
    prepared.assignments.assignmentsByPlanId[plan.id] = [captor.id];

    const result = processPreparedAITurn(state, prepared, new EventBus()).state;

    // Captor should capture the undefended 10-HP city instead of burning its action pillaging tile 3,4.
    expect(fixtureValue(result.cities[playerCity.id]).owner).toBe(aiId);
    expect(fixtureValue(result.map.tiles['3,4']).improvement).toBe('farm');
  });

  it('does not prematurely found a city with a walking settler en route on a journey (#1901)', () => {
    const state = createSmallGameBoard({ seed: 'ai-settler-journey-no-early-found' });
    const aiId = 'ai-1';
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'grassland';
      tile.elevation = 'lowland';
      tile.owner = null;
    }
    const aiCity = foundCity(aiId, { q: 2, r: 2 }, state.map, mkC());
    state.cities = { [aiCity.id]: aiCity };
    owned(state.civilizations, aiId).cities = [aiCity.id];
    const walker = createUnit('settler', aiId, { q: 6, r: 2 }, mkC());
    walker.id = 'settler-journey';
    walker.automation = { mode: 'journey', destination: { q: 12, r: 2 } };
    state.units = { [walker.id]: walker };
    owned(state.civilizations, aiId).units = [walker.id];

    const result = runAiTurn(state, aiId, new EventBus());

    expect(result.units[walker.id]).toBeDefined();
    expect(Object.values(result.cities).filter(city => city.owner === aiId)).toHaveLength(1);
  });

  describe('a settler that arrived spent waits to found where it stands (#1866)', () => {
    // A journey spends the turn's whole movement, so a side settler reaches its site with none left and cannot found
    // until the next turn. It used to count as idle and be sent to whatever site was now best, round after round.
    function spentSettlerAt(position: { q: number; r: number }) {
      const state = createSmallGameBoard({ seed: 'ai-spent-settler-waits' });
      const aiId = 'ai-1';
      for (const tile of Object.values(owned(state, 'map').tiles)) {
        tile.terrain = 'grassland';
        tile.elevation = 'lowland';
        tile.owner = null;
      }
      const aiCity = foundCity(aiId, { q: 2, r: 2 }, state.map, mkC());
      state.cities = { [aiCity.id]: aiCity };
      owned(state.civilizations, aiId).cities = [aiCity.id];
      const settler = createUnit('settler', aiId, position, mkC());
      settler.id = 'settler-spent';
      settler.movementPointsLeft = 0;
      state.units = { [settler.id]: settler };
      owned(state.civilizations, aiId).units = [settler.id];
      // The planner names only sites its civ knows a way to; a settler walks only the part of the way in sight (#1934).
      owned(owned(state.civilizations, aiId), 'visibility').tiles = Object.fromEntries(Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
      const prepared = prepareMajorCivStrategicPlan(state, aiId);
      prepared.portfolio = { ...prepared.portfolio, primaryPlan: null };
      prepared.assignments.portfolio = prepared.portfolio;
      prepared.assignments.assignmentsByPlanId = {};
      prepared.settlementSite = { id: 'settle:12,2', anchor: { q: 12, r: 2 } };
      return { state, prepared, settlerId: settler.id };
    }

    it('keeps a spent settler on a tile it can found on, with no new journey', () => {
      const { state, prepared, settlerId } = spentSettlerAt({ q: 6, r: 2 });
      const result = processPreparedAITurn(state, prepared, new EventBus()).state;
      expect(result.units[settlerId]!.position).toEqual({ q: 6, r: 2 });
      expect(result.units[settlerId]!.automation).toBeUndefined();
    });

    it('still sends a spent settler on when it cannot found where it stands', () => {
      const { state, prepared, settlerId } = spentSettlerAt({ q: 3, r: 2 });
      const result = processPreparedAITurn(state, prepared, new EventBus()).state;
      expect(result.units[settlerId]!.automation).toEqual({ mode: 'journey', destination: { q: 12, r: 2 } });
    });
  });

  it('does not dump cargo from a plan-assigned transport during the administrative transport loop (#1901)', () => {
    const state = createSmallGameBoard({ seed: 'ai-planned-transport-no-early-dump' });
    const aiId = 'ai-1';
    for (const tile of Object.values(owned(state, 'map').tiles)) {
      tile.terrain = 'ocean';
      tile.elevation = 'lowland';
      tile.owner = null;
    }
    // Hostile 1-tile island adjacent to transport at (4,4), separate from target city at (8,8).
    owned(state, 'map').tiles['3,4'] = { ...draftOf(fixtureValue(state.map.tiles['3,4'])), terrain: 'plains', owner: 'player' };
    owned(state, 'map').tiles['8,8'] = { ...draftOf(fixtureValue(state.map.tiles['8,8'])), terrain: 'plains', owner: 'player' };
    const aiCity = foundCity(aiId, { q: 1, r: 1 }, state.map, mkC());
    owned(state, 'map').tiles['1,1'] = { ...draftOf(fixtureValue(state.map.tiles['1,1'])), terrain: 'plains', owner: aiId };
    const targetCity = foundCity('player', { q: 8, r: 8 }, state.map, mkC());
    state.cities = { [aiCity.id]: aiCity, [targetCity.id]: targetCity };
    owned(state.civilizations, aiId).cities = [aiCity.id];
    owned(state.civilizations, 'player').cities = [targetCity.id];
    ownedDiplomacy(owned(state.civilizations, aiId)).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [aiId];

    const ship = createUnit('carrack', aiId, { q: 4, r: 4 }, mkC());
    ship.id = 'ship-planned';
    const rider = createUnit('warrior', aiId, { q: 4, r: 4 }, mkC());
    rider.id = 'rider-planned';
    rider.transportId = ship.id;
    ship.cargoUnitIds = [rider.id];
    state.units = { [ship.id]: ship, [rider.id]: rider };
    owned(state.civilizations, aiId).units = [ship.id, rider.id];
    owned(owned(state.civilizations, aiId), 'visibility').tiles['4,4'] = 'visible';
    owned(owned(state.civilizations, aiId), 'visibility').tiles['3,4'] = 'visible';
    owned(owned(state.civilizations, aiId), 'visibility').tiles['8,8'] = 'visible';

    const prepared = prepareMajorCivStrategicPlan(state, aiId);
    const plan = {
      id: 'plan-amphib-hold-cargo',
      actorId: aiId,
      objective: 'capture' as const,
      target: { kind: 'city' as const, id: targetCity.id, lastKnownPosition: { ...targetCity.position } },
      theaterId: 'theater-sea',
      phase: 'advancing' as const,
      reasonCodes: ['continue-active-war' as const],
      commitment: 1,
      createdTurn: 1,
      reconsiderAfterTurn: 5,
      expiresAfterTurn: 10,
      lastProgressTurn: 1,
      requiredRoles: { capture: 1, transport: 1 },
      assignedUnitIds: [ship.id, rider.id],
    };
    prepared.portfolio = { ...prepared.portfolio, primaryPlan: plan };
    prepared.assignments.portfolio = prepared.portfolio;
    prepared.assignments.assignmentsByPlanId[plan.id] = [ship.id, rider.id];

    const result = processPreparedAITurn(state, prepared, new EventBus()).state;

    // Rider must NOT be stranded on the disconnected 1-tile hostile island at (3,4).
    expect(result.units[rider.id]?.position).not.toEqual({ q: 3, r: 4 });
    expect(result.units[rider.id]?.transportId).toBe(ship.id);
  });
});

describe('AI fog-of-war discovery and diplomatic contact gates (#1903)', () => {
  it('does not dispatch a missionary toward an undiscovered minor civ city', () => {
    let state = createSmallGameBoard({ seed: '1903-missionary-undiscovered-minor' });
    const aiId = 'ai-1';
    state = runAiTurn(state, aiId, new EventBus());
    const holyCityId = state.civilizations[aiId]!.cities[0]!;
    const holyCity = state.cities[holyCityId]!;
    const religionId = 'rel-ai-1';
    state.religions = {
      [religionId]: {
        id: religionId,
        name: 'Solaris',
        ownerCivId: aiId,
        foundedTurn: 1,
      },
    };
    state.cityFaith = {
      [holyCityId]: { religionId, isHolyCity: true },
    };
    const minor = Object.values(state.minorCivs)[0]!;
    const minorCity = state.cities[minor.cityId]!;
    // Keep the minor city unexplored so hasDiscoveredMinorCiv is false.
    owned(owned(state.civilizations, aiId), 'visibility').tiles[hexKey(minorCity.position)] = 'unexplored';
    const missionary = createUnit('missionary', aiId, { ...holyCity.position }, state.idCounters);
    missionary.chargesRemaining = 2;
    state.units[missionary.id] = missionary;
    owned(state.civilizations, aiId).units.push(missionary.id);

    const next = runAiTurn(state, aiId, new EventBus());

    // Missionary must stay at holyCity rather than marching toward an undiscovered minor civ city.
    expect(next.units[missionary.id]?.position).toEqual(holyCity.position);
    expect(next.units[missionary.id]?.chargesRemaining).toBe(2);
  });

  it('does not join an embargo or defensive league with unmet civilizations', () => {
    const state = createMicroBoard({ seed: '1903-unmet-embargo-league', width: 20, height: 20, civs: { player: { civType: 'rome' }, 'ai-1': {}, 'ai-2': {} } });
    const aiIds = Object.keys(state.civilizations).filter(id => id !== 'player');
    const aiId = aiIds[0]!;
    const otherId = aiIds[1]!;
    state.turn = 20;
    // Clear contacts and visibility so aiId has met neither player nor otherId.
    for (const civ of ownedAll(state.civilizations)) {
      civ.knownCivilizations = [];
      owned(civ, 'visibility').tiles = {};
    }
    ownedDiplomacy(owned(state.civilizations, aiId)).relationships[otherId] = 100;
    ownedDiplomacy(owned(state.civilizations, aiId)).relationships.player = -100;
    state.embargoes = [{ id: 'embargo-1', targetCivId: 'player', participants: [otherId], proposedTurn: 19 }];
    state.defensiveLeagues = [{ id: 'league-1', members: [otherId], formedTurn: 19 }];
    for (const id of state.civilizations[aiId]!.units) {
      owned(state.units, id).hasMoved = true;
      owned(state.units, id).hasActed = true;
    }

    const next = runAiTurn(state, aiId, new EventBus());

    expect(next.embargoes[0]!.participants).toEqual([otherId]);
    expect(next.defensiveLeagues[0]!.members).toEqual([otherId]);
  });
});

describe('the land pathfinder scout (#1866)', () => {
  /**
   * ai-1 alone on an all-grassland small map, one city and one scout on row 2. Every tile on a row below
   * `exploredRows` is explored; the rest is unexplored, so the nearest unexplored land is `exploredRows - 2` rows away.
   */
  function scoutAlone(exploredRows: number) {
    const state = createSmallGameBoard({ seed: 'land-pathfinder-scout' });
    for (const tile of Object.values(state.map.tiles)) Object.assign(tile, { terrain: 'grassland', resource: null, improvement: 'none', owner: null });
    state.units = {};
    state.cities = {};
    state.barbarianCamps = {};
    for (const civ of ownedAll(state.civilizations)) { civ.units = []; civ.cities = []; }
    const civ = owned(state.civilizations, 'ai-1');
    const start = Object.values(state.map.tiles).filter(tile => tile.coord.r === 2)
      .sort((left, right) => hexKey(left.coord).localeCompare(hexKey(right.coord)))[5]!.coord;
    const city = foundCity(civ.id, start, state.map, state.idCounters);
    state.cities[city.id] = city;
    civ.cities = [city.id];
    const scout = createUnit('scout', civ.id, start, state.idCounters);
    state.units[scout.id] = scout;
    civ.units = [scout.id];
    owned(civ, 'visibility').tiles = Object.fromEntries(Object.values(state.map.tiles)
      .filter(tile => tile.coord.r < exploredRows)
      .map(tile => [hexKey(tile.coord), 'visible' as const]));
    return { state, civ, city, scout };
  }

  it('explores past the 8-tile leash from its nearest city', () => {
    const { state, city, scout } = scoutAlone(12);
    const result = runAiTurn(state, 'ai-1', new EventBus());
    const moved = result.units[scout.id]!;
    expect(mapDistance(state.map, city.position, moved.position)).toBeGreaterThan(0);
    expect(moved.automation?.mode).toBe('auto-explore');
  });

  it('travels to the nearest land frontier when none lies within auto-explore\'s search', () => {
    const { state, civ, scout } = scoutAlone(22);
    const frontier = findLandFrontier(
      buildKnownPathMap(state, civ.id),
      [scout.position],
      coord => civ.visibility.tiles[hexKey(coord)] === undefined,
    );
    expect(frontier?.r).toBe(21);
    const result = runAiTurn(state, 'ai-1', new EventBus());
    expect(result.units[scout.id]!.automation).toEqual({ mode: 'journey', destination: frontier });
  });
});

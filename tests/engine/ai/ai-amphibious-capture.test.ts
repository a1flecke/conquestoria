import { demandSourceKeys } from '@/engine/ai/ai-demand-sources';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { draftOf } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import { getPersonalityWarTargets } from '@/engine/ai/ai-diplomacy';
import { NATIONAL_INTENT_POSTURE } from '@/engine/ai/ai-national-intent-posture';
import { resolveCivDefinition } from '@/domain/civs/civ-registry.queries';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processMajorCivStrategicTurn } from '@/engine/ai/ai-major-turn';
import { canDeclareWarForPreparedPlan } from '@/engine/ai/ai-diplomacy-turn';
import { buildMajorCivPerception } from '@/engine/ai/ai-perception';
import { buildKnownPathMap, prepareMajorCivStrategicPlan, type PreparedMajorCivPlan } from '@/engine/ai/ai-prepared-turn';
import { getRendezvousGoal, rankUnitTacticalActions, type AITacticalAction } from '@/engine/ai/ai-tactics';
import { createOperationalRouting, getPickupShore } from '@/engine/ai/ai-operational-routing';
import { hasReadyAmphibiousCapture } from '@/engine/ai/ai-amphibious-routing';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { createEmptyMajorCivPlanPortfolio } from '@/domain/civs/empty-opponent-ai-state.catalog';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import type { AIStrategicPlan, GameState, HexCoord, Unit, UnitType } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { updateVisibility } from '@/domain/visibility/sight.commands';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy-war.commands';
import { hexKey } from '@/kernel/hex-utils';
import { refreshLastSeenPresentationsForCiv } from '@/domain/visibility/last-seen.commands';
import { loadUnitOntoTransport, syncTransportCargoPositions } from '@/domain/units/transport.commands';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { findPath } from '@/domain/units/pathfinding.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { parseSaveFile, serializeSaveFile } from '@/adapters/storage/save-file-transfer';
import { assertSimulationEquivalent } from '../../helpers/deterministic-state';
import { assertAirBaseIntegrity, assertBilateralWar, assertCargoReciprocity } from '../../helpers/save-state-invariants';
import { owned, ownedAll, ownedDiplomacy, ownedOpponentAI } from '../../helpers/owned-state';
import { aimAt } from '../../helpers/ai-plan-fixture';

/**
 * #1434 -- an AI force that has to cross water must finish the job. Every scenario drives
 * `processMajorCivStrategicTurn` turn after turn (with the canonical `resetUnitTurn` between
 * calls) exactly as the issue's reproduction does, so a regression in ranking, execution or
 * plan bookkeeping shows up as a stuck or oscillating force, not as an isolated score.
 *
 * Geometry (small non-wrapped map, everything else coast): origin (0,0), enemy city (5,0),
 * the human's second city (0,4) so the war outlives the capture, and -- when `landing` --
 * the only landing tile (4,1), which is adjacent to the city.
 */
const AI = 'ai-1';
const HUMAN = 'player';
const CITY = 'enemy-city';

interface Options {
  landing?: boolean;
  garrison?: boolean;
  noShip?: boolean;
  peace?: boolean;
  /** A tile the ship can reach with no land route to the city. */
  strandedLanding?: boolean;
  /** #1866: the captor starts inland on its own island and the ship starts far away. */
  inland?: boolean;
}

/** #1866: an island whose centre touches no water. */
const INLAND = { q: 10, r: 10 };
const INLAND_ISLAND = ['10,10', '11,10', '9,10', '10,11', '10,9', '11,9', '9,11'];

function makeState(options: Options): WorkingState {
  const state = createNewGame({
    civType: 'egypt', mapSize: 'small', opponentCount: 1,
    gameTitle: 'Amphibious', seed: 'major-turn', opponentChallenge: 'veteran',
  });
  state.turn = 21;
  state.units = {};
  state.cities = {};
  state.barbarianCamps = {};
  owned(state, 'map').wrapsHorizontally = false;
  const land = new Set(['0,0', '5,0', '0,4']);
  if (options.landing) land.add('4,1');
  if (options.strandedLanding) land.add('2,1');
  if (options.inland) INLAND_ISLAND.forEach(key => land.add(key));
  for (const [key, tile] of Object.entries(owned(state, 'map').tiles)) {
    tile.terrain = land.has(key) ? 'grassland' : 'coast';
    tile.elevation = 'lowland';
    tile.owner = null;
    tile.resource = null;
    tile.improvement = 'none';
    tile.improvementTurnsLeft = 0;
  }
  for (const civ of ownedAll(state.civilizations)) { civ.units = []; civ.cities = []; }
  owned(owned(state.civilizations, AI), 'visibility').tiles = Object.fromEntries(
    Object.keys(state.map.tiles).map(key => [key, 'visible' as const]));
  return state;
}

function addUnit(state: WorkingState, id: string, type: UnitType, owner: string, position: HexCoord, o: Partial<Unit> = {}): Unit {
  const unit = { ...createUnit(type, owner, position, state.idCounters), id, ...o };
  state.units[id] = unit;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
  return unit;
}

function addCity(state: WorkingState, id: string, owner: string, position: HexCoord) {
  const city = foundCity(owner, position, state.map, state.idCounters);
  city.id = id;
  state.cities[id] = city;
  if (state.civilizations[owner]) owned(state.civilizations, owner).cities.push(id);
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).owner = owner;
  return city;
}

function prepared(state: GameState, plan: AIStrategicPlan): PreparedMajorCivPlan {
  const portfolio = { ...createEmptyMajorCivPlanPortfolio(), primaryPlan: plan, lastPlannedTurn: state.turn };
  return {
    civId: AI, perception: buildMajorCivPerception(state, AI), portfolio,
    assignments: { portfolio, assignmentsByPlanId: { [plan.id]: [...plan.assignedUnitIds] }, recoveryUnitIds: [], forceDemands: [], rejectedByUnitId: {} },
    forceDemands: [], traces: [],
    nationalIntent: { current: 'develop', previous: null, selectedTurn: 0, reconsiderAfterTurn: 0, shockActive: false, shockFreeStreak: 0, reasonCodes: [] },
  };
}

function fixture(options: Options): { state: WorkingState; plan: AIStrategicPlan } {
  let state = makeState(options);
  addUnit(state, 'captor', 'swordsman', AI, options.inland ? INLAND : { q: 0, r: 0 });
  if (!options.noShip) addUnit(state, 'ship', 'transport', AI, options.inland ? { q: 3, r: 14 } : { q: 1, r: 0 });
  // The AI holds no city, so a parked settler keeps it alive for the war transition (liveness).
  addUnit(state, 'ai-survival-settler', 'settler', AI, { q: 0, r: 0 }, { movementPointsLeft: 0, hasActed: true });
  const city = addCity(state, CITY, HUMAN, { q: 5, r: 0 });
  addCity(state, 'human-home', HUMAN, { q: 0, r: 4 });
  if (options.garrison) addUnit(state, 'garrison', 'warrior', HUMAN, city.position);
  const plan: AIStrategicPlan = {
    id: 'major-plan', actorId: AI, objective: 'capture',
    target: { kind: 'city', id: city.id, lastKnownPosition: city.position },
    theaterId: 'local:test', phase: 'advancing', reasonCodes: ['continue-active-war'],
    commitment: 0.7, createdTurn: 18, reconsiderAfterTurn: 22, expiresAfterTurn: 80,
    lastProgressTurn: 19, requiredRoles: { capture: 1, transport: 1 },
    assignedUnitIds: options.noShip ? ['captor'] : ['captor', 'ship'],
  };
  // Liveness is checked by the war transition, so the war is declared once both sides hold assets.
  if (!options.peace) state = workingStateOf(declareMajorWar(state, AI, HUMAN).state);
  state = workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
  return { state, plan };
}

interface Round {
  turn: number;
  actions: AITacticalAction[];
  captured: number;
  lastProgressTurn: number | undefined;
}

function nextTurn(state: GameState): GameState {
  return {
    ...state, turn: state.turn + 1,
    units: Object.fromEntries(Object.entries(state.units).map(([id, unit]) => [id, resetUnitTurn(unit)])),
  };
}

function runOperation(start: { state: GameState; plan: AIStrategicPlan }, turns: number, reloadAfter?: number) {
  let { state, plan } = start;
  const rounds: Round[] = [];
  for (let i = 0; i < turns; i += 1) {
    const bus = new EventBus();
    let captured = 0;
    bus.on('city:captured', () => { captured += 1; });
    const result = processMajorCivStrategicTurn(structuredClone(state), prepared(state, plan), bus);
    rounds.push({
      turn: state.turn,
      actions: result.actions,
      captured,
      lastProgressTurn: result.state.opponentAI?.majorCivs[AI]?.primaryPlan?.lastProgressTurn,
    });
    state = nextTurn(result.state);
    if (reloadAfter === i) {
      const parsed = parseSaveFile(serializeSaveFile(state));
      if (parsed.status !== 'success') throw new Error(parsed.message);
      state = normalizeLoadedState(parsed.state);
    }
    plan = state.opponentAI?.majorCivs[AI]?.primaryPlan ?? plan;
    assertBilateralWar(state);
    assertCargoReciprocity(state);
    assertAirBaseIntegrity(state);
  }
  return { state, rounds };
}

/** Places the loaded hull (and its cargo) on `to`, as a completed sail would. */
function moveTransport(state: GameState, shipId: string, to: HexCoord): GameState {
  const moved = { ...state, units: { ...state.units, [shipId]: { ...state.units[shipId]!, position: { ...to } } } };
  return syncTransportCargoPositions(moved, shipId);
}

const kinds = (rounds: Round[]) => rounds.flatMap(round => round.actions.map(action => action.kind));

describe('#1434 amphibious city capture', () => {
  it('loads, sails, lands, and takes the city once without ever re-boarding', () => {
    const { state, rounds } = runOperation(fixture({ landing: true }), 12);
    expect(state.cities[CITY]!.owner).toBe(AI);
    expect(rounds.reduce((sum, round) => sum + round.captured, 0)).toBe(1);
    // Boarding happens exactly once, on the first turn; the landed force walks the rest.
    expect(rounds[0]!.actions.map(action => action.kind)).toContain('load');
    expect(kinds(rounds.slice(1))).not.toContain('load');
    expect(fixtureValue(state.civilizations[AI]).cities).toContain(CITY);
    expect(fixtureValue(state.civilizations[HUMAN]).cities).not.toContain(CITY);
    // Bilateral war survives the capture (the human still holds a city), and the history recorded it once.
    expect(fixtureValue(state.civilizations[AI]).diplomacy.atWarWith).toContain(HUMAN);
    const events = Object.values(state.wars ?? {}).flatMap(record => record.events);
    expect(events.filter(event => event.type === 'city-captured' && event.cityId === CITY)).toHaveLength(1);
  });

  it('takes a coastal city straight from the ship when there is nowhere to land', () => {
    const { state, rounds } = runOperation(fixture({}), 8);
    expect(state.cities[CITY]!.owner).toBe(AI);
    expect(rounds.reduce((sum, round) => sum + round.captured, 0)).toBe(1);
    expect(kinds(rounds)).toContain('capture-city');
    // After the assault the unit is a land unit in the city, not cargo of the ship.
    expect(state.units.captor!.transportId).toBeUndefined();
    expect(state.units.ship!.cargoUnitIds ?? []).not.toContain('captor');
    expect(state.units.captor!.position).toEqual(state.cities[CITY]!.position);
  });

  it('clears a garrison from the ship, then takes the city once', () => {
    const { state, rounds } = runOperation(fixture({ garrison: true }), 8);
    // The defender is struck from the boat before the city can be taken -- never the other way round.
    const order = kinds(rounds).filter(kind => kind === 'embarked-attack' || kind === 'capture-city');
    expect(order[0]).toBe('embarked-attack');
    expect(state.units.garrison).toBeUndefined();
    expect(state.cities[CITY]!.owner).toBe(AI);
    expect(rounds.reduce((sum, round) => sum + round.captured, 0)).toBe(1);
    expect(kinds(rounds.slice(1))).not.toContain('load');
  });

  it('never cycles between unloading and reloading on a landing with no route to the city', () => {
    const { rounds } = runOperation(fixture({ strandedLanding: true }), 10);
    expect(kinds(rounds.slice(1))).not.toContain('load');
    expect(kinds(rounds)).not.toContain('unload');
  });

  it('an inland force walks to the shore and its distant ship comes to collect it (#1866)', () => {
    // Before #1866 the captor had no land route to the city and never moved, and the empty ship sailed for the
    // city on its own, so the two never met and the city was never taken.
    const { state, rounds } = runOperation(fixture({ inland: true }), 16);
    const firstMove = rounds[0]!.actions.find(action => action.unitId === 'captor');
    expect(firstMove?.kind).toBe('move');
    expect(kinds(rounds)).toContain('load');
    expect(state.cities[CITY]!.owner).toBe(AI);
    expect(rounds.reduce((sum, round) => sum + round.captured, 0)).toBe(1);
  });

  it('an empty ship sails to collect its passenger, not to the target (#1866)', () => {
    const { state, plan } = fixture({ inland: true });
    const context = { state, actorId: AI, plan, assignedUnitIds: ['captor', 'ship'], allowOffensiveActions: true };
    const best = rankUnitTacticalActions(context, 'ship')[0]!.action;
    expect(best.kind).toBe('move');
    const destination = (best as Extract<AITacticalAction, { kind: 'move' }>).destination;
    const towardCaptor = (coord: HexCoord) => Math.max(Math.abs(coord.q - INLAND.q), Math.abs(coord.r - INLAND.r),
      Math.abs(coord.q + coord.r - INLAND.q - INLAND.r));
    expect(towardCaptor(destination)).toBeLessThan(towardCaptor(state.units.ship!.position));
  });

  // #1866 (Mongolia, lh-late-era-medium): the first unit to board made the transport "loaded", and a loaded
  // transport sailed for the target and the declaration gate counted only its cargo. One tank aboard could not take
  // the city alone, so the rest were never collected, the gate never opened and the war was never declared.
  function partlyLoaded(options: { capture: number; peace?: boolean }) {
    const start = fixture({ inland: true, landing: true, peace: options.peace });
    const state = workingStateOf(start.state);
    addUnit(state, 'rider', 'swordsman', AI, state.units.ship!.position, { transportId: 'ship' });
    state.units.ship = { ...state.units.ship!, cargoUnitIds: ['rider'] };
    const plan: AIStrategicPlan = {
      ...start.plan,
      requiredRoles: { capture: options.capture, transport: 1 },
      assignedUnitIds: ['captor', 'rider', 'ship'],
    };
    return { state, plan };
  }

  it('a transport whose cargo cannot take the city goes on collecting its passengers (#1866)', () => {
    const { state, plan } = partlyLoaded({ capture: 2 });
    expect(state.units.ship!.cargoUnitIds).toEqual(['rider']);
    const context = { state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds, allowOffensiveActions: true };
    const best = rankUnitTacticalActions(context, 'ship')[0]!.action;
    expect(best.kind).toBe('move');
    const destination = (best as Extract<AITacticalAction, { kind: 'move' }>).destination;
    const towardCaptor = (coord: HexCoord) => Math.max(Math.abs(coord.q - INLAND.q), Math.abs(coord.r - INLAND.r),
      Math.abs(coord.q + coord.r - INLAND.q - INLAND.r));
    expect(towardCaptor(destination)).toBeLessThan(towardCaptor(state.units.ship!.position));
  });

  it('a transport whose cargo can take the city alone sails for it (#1866)', () => {
    const { state, plan } = partlyLoaded({ capture: 1 });
    const context = { state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds, allowOffensiveActions: true };
    const best = rankUnitTacticalActions(context, 'ship')[0]!.action;
    expect(best.kind).toBe('move');
    const destination = (best as Extract<AITacticalAction, { kind: 'move' }>).destination;
    const city = state.cities[CITY]!.position;
    const towardCity = (coord: HexCoord) => Math.max(Math.abs(coord.q - city.q), Math.abs(coord.r - city.r),
      Math.abs(coord.q + coord.r - city.q - city.r));
    expect(towardCity(destination)).toBeLessThan(towardCity(state.units.ship!.position));
  });

  // #1866 (Persia, lh-late-era-medium): only a capture needs a unit that can occupy a city. A transport carrying the
  // expedition of a resource plan treated its cargo as "unable to take the city", went back for passengers that did
  // not exist, and the plan never moved while its demand trained 36 transports and 29 expeditions.
  it('a transport carrying everything a non-capture plan needs sails for its target (#1866)', () => {
    const { state, plan: base } = fixture({ inland: true, landing: true });
    addUnit(state, 'rider', 'expedition', AI, state.units.ship!.position, { transportId: 'ship' });
    state.units.ship = { ...state.units.ship!, cargoUnitIds: ['rider'] };
    // A second expedition waits ashore: the plan does not need it, so the ship must not go back for it.
    addUnit(state, 'spare', 'expedition', AI, INLAND);
    const resource = { q: 4, r: 1 };
    const plan: AIStrategicPlan = {
      ...base,
      objective: 'secure-resource',
      target: { kind: 'resource', resource: 'wine', position: resource },
      requiredRoles: { 'resource-expedition': 1, transport: 1 },
      assignedUnitIds: ['rider', 'spare', 'ship'],
    };
    const context = { state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds, allowOffensiveActions: true };
    // Sailing for the target is `null`; going back for the spare would name its pickup shore.
    expect(getRendezvousGoal(context, state.units.ship!)).toBeNull();
    // The same cargo on a capture plan still collects the rest first: only a capture needs an occupier.
    const capture = { ...plan, ...aimAt(base.target, 'capture'), requiredRoles: { capture: 1, transport: 1 } };
    expect(getRendezvousGoal({ ...context, plan: capture }, state.units.ship!)).not.toBeNull();
  });

  it('counts the passengers a partly loaded transport can still collect before declaring (#1866)', () => {
    const { state, plan } = partlyLoaded({ capture: 2, peace: true });
    const routing = createOperationalRouting();
    const crossing = {
      targetRegionKey: 'region-1',
      embarkTile: getPickupShore(state, state.units.captor!, state.cities[CITY]!.position, routing)!,
      disembarkTile: { q: 4, r: 1 },
      navalDistance: 0,
    };
    expect(hasReadyAmphibiousCapture(state, state.map, plan, HUMAN, crossing)).toBe(true);
    // Without the passenger ashore the cargo alone is still too small.
    const alone = { ...plan, assignedUnitIds: ['rider', 'ship'] };
    expect(hasReadyAmphibiousCapture(state, state.map, alone, HUMAN, crossing)).toBe(false);
  });

  it('a partly loaded force collects the rest and takes the city once (#1866)', () => {
    const { state, rounds } = runOperation(partlyLoaded({ capture: 2 }), 24);
    expect(state.cities[CITY]!.owner).toBe(AI);
    expect(rounds.reduce((sum, round) => sum + round.captured, 0)).toBe(1);
  });

  it('waits on a shore it can stop on, not one a friendly unit already holds (#1866)', () => {
    const { state } = fixture({ inland: true });
    const target = state.cities[CITY]!.position;
    // Of the island's coastal tiles, (10,9) and (9,10) are nearest the city; the hex key settles the tie.
    expect(getPickupShore(state, state.units.captor!, target, createOperationalRouting())).toEqual({ q: 10, r: 9 });
    addUnit(state, 'sentry', 'warrior', AI, { q: 10, r: 9 });
    expect(getPickupShore(state, state.units.captor!, target, createOperationalRouting())).toEqual({ q: 9, r: 10 });
  });

  it('a settler bound overseas boards the transport beside it (#1866)', () => {
    const { state } = fixture({ landing: true });
    addCity(state, 'ai-home', AI, { q: 0, r: 0 });
    addUnit(state, 'pioneer', 'settler', AI, { q: 0, r: 0 });
    const plan: AIStrategicPlan = {
      id: 'settle-plan', actorId: AI, objective: 'expand',
      target: { kind: 'region', id: 'settle:4,1', anchor: { q: 4, r: 1 } },
      theaterId: 'local:test', phase: 'advancing', reasonCodes: [],
      commitment: 0.7, createdTurn: 20, reconsiderAfterTurn: 22, expiresAfterTurn: 80,
      lastProgressTurn: 20, requiredRoles: { settlement: 1, transport: 1 },
      assignedUnitIds: ['pioneer', 'ship'],
    };
    const context = { state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds, allowOffensiveActions: false };
    expect(rankUnitTacticalActions(context, 'pioneer')[0]!.action).toEqual({ kind: 'load', unitId: 'pioneer', transportId: 'ship' });
  });

  it('neither loads nor captures when no ship exists', () => {
    const { state, rounds } = runOperation(fixture({ noShip: true }), 5);
    expect(kinds(rounds)).not.toContain('load');
    expect(kinds(rounds)).not.toContain('capture-city');
    expect(state.cities[CITY]!.owner).toBe(HUMAN);
  });

  it('offers no assault on a city the civ cannot currently see', () => {
    const { state, plan } = fixture({});
    const boarded = loadUnitOntoTransport(state, 'captor', 'ship');
    if (!boarded.ok) throw new Error('fixture could not board the cargo');
    // Boarding spends the cargo's action; a fresh turn gives it back, as the real round does.
    const adjacent = nextTurn(moveTransport(boarded.state, 'ship', { q: 4, r: 0 }));
    const context = { state: adjacent, actorId: AI, plan, assignedUnitIds: ['captor', 'ship'], allowOffensiveActions: true };
    expect(rankUnitTacticalActions(context, 'captor').map(ranked => ranked.action.kind)).toContain('capture-city');
    owned(owned(adjacent.civilizations, AI), 'visibility').tiles['5,0'] = 'fog';
    expect(rankUnitTacticalActions(context, 'captor').map(ranked => ranked.action.kind)).not.toContain('capture-city');
  });

  it('does not capture across a peace', () => {
    const { state, rounds } = runOperation(fixture({ peace: true }), 4);
    expect(kinds(rounds)).not.toContain('capture-city');
    expect(state.cities[CITY]!.owner).toBe(HUMAN);
  });

  it('is deterministic and unchanged by a save/reload mid-voyage', () => {
    const base = fixture({ landing: true });
    base.state = workingStateOf(normalizeLoadedState(base.state));
    const straight = runOperation(structuredClone(base), 8);
    const repeated = runOperation(structuredClone(base), 8);
    const reloaded = runOperation(structuredClone(base), 8, 0);
    expect(repeated.rounds.map(round => round.actions)).toEqual(straight.rounds.map(round => round.actions));
    expect(reloaded.rounds.map(round => round.actions)).toEqual(straight.rounds.map(round => round.actions));
    assertSimulationEquivalent(straight.state, repeated.state, 'repeat');
    assertSimulationEquivalent(straight.state, reloaded.state, 'save/reload');
  });
});

describe('an operation across water is staffed through the real planning path (#1693)', () => {
  // Before #1693 the scorer routed a target across water through a crossing, but unit assignment costed every unit
  // straight to the target (unreachable for a land unit and for a ship alike) and never set the embarkation flag.
  // No unit could ever be assigned, so the plan's demand re-ordered an expedition and a transport every few turns:
  // one late-era AI ended with 144 expeditions and 92 transports idle in port.
  function resourceAcrossWater(): GameState {
    const state = makeState({});
    const home = ['0,0', '0,1'];
    const isle = ['4,0', '5,0'];
    for (const key of [...home, ...isle]) owned(state, 'map').tiles[key]!.terrain = 'grassland';
    for (const key of home) owned(state, 'map').tiles[key]!.regionKey = 'home';
    for (const key of isle) owned(state, 'map').tiles[key]!.regionKey = 'isle';
    owned(state, 'map').tiles['5,0']!.resource = 'cattle';
    // #1866: an expedition is sent only to a resource it could claim, which takes the resource's tech.
    owned(owned(state.civilizations, AI), 'techState').completed.push('domestication');
    const city = foundCity(AI, { q: 0, r: 0 }, state.map, state.idCounters);
    state.cities[city.id] = city;
    owned(state.civilizations, AI).cities = [city.id];
    addUnit(state, 'expedition-1', 'expedition', AI, { q: 0, r: 0 });
    addUnit(state, 'ship', 'transport', AI, { q: 1, r: 0 });
    return state;
  }

  it('assigns the expedition and the transport it already has, and asks for no more', () => {
    const prepared = prepareMajorCivStrategicPlan(resourceAcrossWater(), AI);
    const plan = prepared.portfolio.primaryPlan;
    expect(plan).toMatchObject({ objective: 'secure-resource', requiredRoles: { transport: 1 } });
    expect([...prepared.assignments.assignmentsByPlanId[plan!.id]!].sort()).toEqual(['expedition-1', 'ship']);
    const unfilled = prepared.forceDemands.filter(demand =>
      (demand.role === 'resource-expedition' || demand.role === 'transport') && demand.missing > 0);
    expect(unfilled).toEqual([]);
  });

  it('keeps counting the expedition once it is aboard the plan\'s ship, and orders no second one (#1934)', () => {
    // lh-standard-medium: a settler that boarded its expand plan's transport counted as nobody, so the plan asked for a
    // settler, one was bought the next round, and it idled at home for the rest of the campaign.
    const boarded = loadUnitOntoTransport(resourceAcrossWater(), 'expedition-1', 'ship');
    if (!boarded.ok) throw new Error('fixture could not board the expedition');
    const prepared = prepareMajorCivStrategicPlan(boarded.state, AI);
    const plan = prepared.portfolio.primaryPlan;
    expect(plan).toMatchObject({ objective: 'secure-resource', requiredRoles: { transport: 1 } });
    expect([...prepared.assignments.assignmentsByPlanId[plan!.id]!].sort()).toEqual(['expedition-1', 'ship']);
    expect(prepared.forceDemands.filter(demand => demand.role === 'resource-expedition' && demand.missing > 0))
      .toEqual([]);
  });
});

describe('#1866 major-war crossing readiness', () => {
  function peacefulCrossing(hull?: UnitType) {
    const state = makeState({});
    const civ = owned(state.civilizations, AI);
    civ.civType = 'mongolia';
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= 7).map(tech => tech.id);
    civ.knownCivilizations = [HUMAN];
    ownedDiplomacy(civ).relationships[HUMAN] = -50;
    const home = addCity(state, 'ai-home', AI, { q: 0, r: 0 });
    const rival = addCity(state, CITY, HUMAN, { q: 5, r: 0 });
    owned(state, 'map').tiles['0,0']!.regionKey = 'home';
    owned(state, 'map').tiles['5,0']!.regionKey = 'rival';
    for (const [key, tile] of Object.entries(owned(state, 'map').tiles)) {
      tile.regionKey = key === '0,0' ? 'home' : key === '5,0' ? 'rival' : undefined;
      if (['2,0', '3,0'].includes(key)) tile.terrain = 'ocean';
      else if (!['1,0', '4,0'].includes(key)) tile.terrain = 'grassland';
    }
    owned(civ, 'visibility').tiles = Object.fromEntries(
      ['0,0', '1,0', '2,0', '3,0', '4,0', '5,0'].map(key => [key, 'visible' as const]),
    );
    owned(civ, 'visibility').lastSeen = {};
    addUnit(state, 'tank-1', 'tank', AI, home.position);
    addUnit(state, 'tank-2', 'tank', AI, home.position);
    const ship = hull ? addUnit(state, 'ship', hull, AI, { q: 1, r: 0 }) : undefined;
    return { state, civ, rival, ship };
  }

  function unchartedCrossing(hull?: UnitType) {
    const fixture = peacefulCrossing();
    const { state, civ } = fixture;
    owned(civ, 'visibility').tiles = { '0,0': 'visible', '1,0': 'visible', '2,0': 'visible' };
    owned(civ, 'visibility').lastSeen = {};
    const ship = hull ? addUnit(state, 'recon-hull', hull, AI, { q: 1, r: 0 }) : undefined;
    if (ship) civ.visibility = draftOf(updateVisibility(civ.visibility, [ship], state.map).visibility);
    return { ...fixture, ship };
  }

  it('does not mistake a distant contact without a located city for a war target', () => {
    const { state, civ } = unchartedCrossing();
    const perception = buildMajorCivPerception(state, AI);
    expect(perception.knownCivIds).toContain(HUMAN);
    expect(perception.knownCities.some(city => city.owner === HUMAN && city.position)).toBe(false);

    expect(getPersonalityWarTargets(state, AI, perception,
      resolveCivDefinition(state, civ.civType)!.personality, NATIONAL_INTENT_POSTURE.develop).has(HUMAN)).toBe(false);
  });

  it.each([
    { situation: 'before contact', hasMet: false },
    { situation: 'after cordial contact', hasMet: true },
  ])('uses a spare ocean warship to scout $situation without declaring war', ({ hasMet }) => {
    const { state, civ, rival, ship } = unchartedCrossing('frigate');
    civ.knownCivilizations = hasMet ? [HUMAN] : [];
    ownedDiplomacy(civ).relationships = hasMet ? { [HUMAN]: 45 } : {};
    const perception = buildMajorCivPerception(state, AI);
    expect(perception.knownCivIds.includes(HUMAN)).toBe(hasMet);
    expect(perception.knownCities.some(city => city.owner === HUMAN && city.position)).toBe(false);
    expect(civ.visibility.tiles[hexKey(rival.position)]).toBeUndefined();

    const result = processNonHumanMajorRound(state, new EventBus()).state;

    expect(result.units[ship!.id]?.position).not.toEqual(ship!.position);
    expect(result.civilizations[AI]!.diplomacy.atWarWith).not.toContain(HUMAN);
    expect(result.civilizations[AI]!.visibility.tiles[hexKey(rival.position)]).toBe('visible');
    expect(buildMajorCivPerception(result, AI).knownCities).toContainEqual(
      expect.objectContaining({ id: rival.id, position: rival.position }),
    );
  });

  it('requests one ocean scout when it has neither a suitable hull nor one in production', () => {
    const { state } = unchartedCrossing();
    const civ = owned(state.civilizations, AI);
    owned(civ, 'techState').completed = ['frigate-construction'];
    civ.knownCivilizations = [];
    civ.gold = 500;
    const city = owned(state.cities, civ.cities[0]!);
    // #1866: unexplored home land would ask for a cheaper land scout first; owning one isolates the ocean scout.
    addUnit(state, 'land-scout', 'scout', AI, city.position);
    const demand = () => prepareMajorCivStrategicPlan(state, AI).forceDemands.find(entry =>
      demandSourceKeys(entry).includes('naval-reconnaissance'));
    // A reported hostile more than three travel turns inland should not cancel port scouting.
    const distant = { q: 0, r: 10 };
    owned(state, 'map').tiles[hexKey(distant)]!.terrain = 'grassland';
    owned(civ, 'visibility').tiles[hexKey(distant)] = 'visible';
    addUnit(state, 'distant-raider', 'warrior', 'barbarian', distant);
    expect(buildMajorCivPerception(state, AI).units).toContainEqual(
      expect.objectContaining({ id: 'distant-raider', position: distant }),
    );
    expect(demand()).toMatchObject({ role: 'naval-combat', missing: 1 });

    const result = processNonHumanMajorRound(state, new EventBus());
    expect(result.planningErrors).toEqual([]);
    expect(result.state.cities[city.id]?.productionQueue).toContain('frigate');

    city.productionQueue = ['frigate'];
    expect(demand()?.missing ?? 0).toBe(0);
  });

  it('keeps peace when the assigned transport cannot sail the charted ocean lane', () => {
    const { state, rival, ship } = peacefulCrossing('transport');
    expect(ship).toBeDefined();
    expect(findPath(ship!.position, { q: 4, r: 0 }, state.map, 'naval', { unit: ship })).toBeNull();
    const draft = prepareMajorCivStrategicPlan(state, AI);
    expect(draft.portfolio.primaryPlan).toMatchObject({
      objective: 'capture', target: { id: rival.id }, requiredRoles: { transport: 1 },
    });

    const bus = new EventBus();
    const declarations: string[] = [];
    bus.on('diplomacy:war-declared', event => declarations.push(event.defenderId));
    const result = processNonHumanMajorRound(state, bus).state;

    expect(declarations).toEqual([]);
    expect(result.civilizations[AI]!.diplomacy.atWarWith).not.toContain(HUMAN);
  });

  it('crosses the same ocean lane and captures with a suitable hull', () => {
    const { state, rival, ship } = peacefulCrossing('galleon');
    expect(ship).toBeDefined();
    expect(findPath(ship!.position, { q: 4, r: 0 }, state.map, 'naval', { unit: ship })).toHaveLength(4);
    let current = state;
    for (let round = 0; round < 10 && current.cities[rival.id]!.owner === HUMAN; round++) {
      current = workingStateOf(nextTurn(processNonHumanMajorRound(current, new EventBus()).state));
    }
    expect(current.cities[rival.id]!.owner).toBe(AI);
  });

  it('rejects an advancing amphibious plan whose transport has been lost', () => {
    const { state, ship } = peacefulCrossing('galleon');
    const draft = prepareMajorCivStrategicPlan(state, AI);
    const plan = draft.portfolio.primaryPlan!;
    expect(plan).toMatchObject({ objective: 'capture', requiredRoles: { transport: 1 } });
    expect(draft.assignments.assignmentsByPlanId[plan.id]).toContain(ship!.id);
    const advancing = { ...draft, portfolio: { ...draft.portfolio, primaryPlan: { ...plan, phase: 'advancing' as const } } };
    expect(canDeclareWarForPreparedPlan(state, advancing, HUMAN)).toBe(true);
    delete state.units[ship!.id];
    expect(canDeclareWarForPreparedPlan(state, advancing, HUMAN)).toBe(false);
  });

  it('uses the longer sea crossing when the nearer landfall cannot reach the target', () => {
    const { state, civ, rival, ship } = peacefulCrossing('galleon');
    const nearLandfall = owned(state, 'map').tiles['2,0']!;
    nearLandfall.terrain = 'grassland';
    nearLandfall.regionKey = 'rival';
    owned(state, 'map').tiles['3,0']!.terrain = 'grassland';
    delete owned(civ, 'visibility').tiles['3,0'];
    for (const key of ['1,1', '2,1', '3,1', '4,1']) {
      owned(state, 'map').tiles[key]!.terrain = 'coast';
      owned(civ, 'visibility').tiles[key] = 'visible';
    }
    const knownMap = buildKnownPathMap(state, AI);
    expect(findPath(nearLandfall.coord, rival.position, knownMap, 'land')).toBeNull();
    expect(findPath(ship!.position, { q: 4, r: 1 }, knownMap, 'naval', { unit: ship })).not.toBeNull();

    const draft = prepareMajorCivStrategicPlan(state, AI);

    expect(draft.portfolio.primaryPlan).toMatchObject({
      objective: 'capture', target: { id: rival.id }, requiredRoles: { transport: 1 },
    });
  });

  it('keeps a previously charted crossing to a rival city after it leaves sight', () => {
    const { state, rival } = peacefulCrossing('galleon');
    const observed = refreshLastSeenPresentationsForCiv(state, AI);
    const civ = owned(observed.civilizations, AI);
    for (const q of [2, 3, 4, 5]) owned(civ, 'visibility').tiles[q + ',0'] = 'fog';
    const draft = prepareMajorCivStrategicPlan(observed, AI);
    expect(draft.perception.knownCities.find(city => city.id === rival.id))
      .toMatchObject({ position: rival.position, confidence: 'remembered' });
    expect(draft.portfolio.primaryPlan).toMatchObject({
      objective: 'capture', target: { id: rival.id }, requiredRoles: { transport: 1 },
    });
  });
});

describe('#1875 an unstaffed crisis response does not take over an invasion', () => {
  // Two islands: the AI home (0,0) with a meadow (0,1) beside it, and the rival city (5,0) with its only landing
  // (4,1). Everything else is water, so a tank that landed cannot be walked home and one at home cannot reach the
  // rival. A rogue-elephant handler stands on the home meadow: a threat to the home city and a `repel` target.
  const HANDLER = 'handler';

  function invasionAtSea(spareTanks: number, threat: 'host' | 'camp' = 'host'): GameState {
    let state = makeState({ landing: true });
    owned(state, 'map').tiles['0,1']!.terrain = 'grassland';
    for (const [key, tile] of Object.entries(owned(state, 'map').tiles)) {
      tile.regionKey = ['0,0', '0,1'].includes(key) ? 'home'
        : ['5,0', '4,1'].includes(key) ? 'rival'
          : undefined;
    }
    const civ = owned(state.civilizations, AI);
    civ.civType = 'mongolia';
    owned(civ, 'techState').completed = TECH_TREE.filter(tech => tech.era <= 7).map(tech => tech.id);
    civ.knownCivilizations = [HUMAN];
    state.settings = { ...state.settings, aiPressure: 'full' };
    addCity(state, 'ai-home', AI, { q: 0, r: 0 });
    addCity(state, CITY, HUMAN, { q: 5, r: 0 });
    addUnit(state, 'home-tank', 'tank', AI, { q: 0, r: 0 });
    for (let index = 1; index <= spareTanks; index++) addUnit(state, `spare-tank-${index}`, 'tank', AI, { q: 0, r: 0 });
    addUnit(state, 'ship', 'galleon', AI, { q: 2, r: 0 }, { cargoUnitIds: ['invader'] });
    addUnit(state, 'invader', 'tank', AI, { q: 2, r: 0 }, { transportId: 'ship' });
    state = workingStateOf(declareMajorWar(state, AI, HUMAN).state);
    state = workingStateOf(refreshLastSeenPresentationsForCiv(state, AI));
    // The capture is already the AI's operation when the crisis appears.
    const before = prepareMajorCivStrategicPlan(state, AI);
    expect(before.portfolio.primaryPlan).toMatchObject({ objective: 'capture', target: { id: CITY } });
    ownedOpponentAI(state).majorCivs[AI] = draftOf({
      ...before.portfolio,
      primaryPlan: { ...before.portfolio.primaryPlan!, phase: 'advancing' as const },
    });
    if (threat === 'camp') {
      state.barbarianCamps = { 'home-camp': { id: 'home-camp', position: { q: 0, r: 1 }, strength: 1, spawnCooldown: 5 } };
      return state;
    }
    const handler = addUnit(state, HANDLER, 'rogue_handler', CRISIS_FORCE_OWNER, { q: 0, r: 1 });
    state.crisisForces = {
      'host-force': { id: 'host-force', targetCivId: AI, unitIds: [handler.id], createdTurn: state.turn, severity: 'standard' },
    };
    state.rogueElephantHosts = {
      [AI]: { targetCivId: AI, forceId: 'host-force', phase: 'active', createdTurn: state.turn },
    };
    return state;
  }

  it('keeps the capture, the home defense and the convoy when nobody is free to answer', () => {
    let state = invasionAtSea(0);
    const first = prepareMajorCivStrategicPlan(state, AI);
    const primary = first.portfolio.primaryPlan!;
    expect(primary).toMatchObject({ objective: 'capture', target: { id: CITY } });
    expect(first.assignments.assignmentsByPlanId[primary.id]).toContain('ship');
    const defense = first.portfolio.defensePlansByCityId['ai-home']!;
    expect(first.assignments.assignmentsByPlanId[defense.id]).toEqual(['home-tank']);
    // The crisis still asks production for the unit it lacks.
    expect(first.forceDemands.find(demand => demand.role === 'frontline')?.missing).toBeGreaterThan(0);

    const shipStart = state.units.ship!.position;
    for (let round = 0; round < 8 && state.cities[CITY]!.owner === HUMAN; round++) {
      const prepared = prepareMajorCivStrategicPlan(state, AI);
      expect(prepared.portfolio.primaryPlan?.objective).not.toBe('repel');
      // The home tank never leaves its post for the invasion, and the invader is never pulled home.
      const homeDefense = prepared.portfolio.defensePlansByCityId['ai-home'];
      if (homeDefense) expect(prepared.assignments.assignmentsByPlanId[homeDefense.id]).toEqual(['home-tank']);
      state = nextTurn(processNonHumanMajorRound(state, new EventBus()).state);
      if (round === 0) {
        // The convoy sails on and its cargo goes ashore beside the target, not back home.
        expect(state.units.ship!.position).not.toEqual(shipStart);
        expect(state.units.invader!.transportId ?? hexKey(state.units.invader!.position)).not.toBe('0,0');
      }
      // The tank stands at home for as long as the invasion is under way.
      if (state.cities[CITY]!.owner === HUMAN) expect(state.units['home-tank']!.position).toEqual({ q: 0, r: 0 });
      assertCargoReciprocity(state);
      assertBilateralWar(state);
    }
    expect(state.cities[CITY]!.owner).toBe(AI);
  });

  it('answers a crisis it can staff while keeping the overseas convoy advancing in a secondary theater (#2254)', () => {
    const state = invasionAtSea(2);
    const prepared = prepareMajorCivStrategicPlan(state, AI);
    const primary = prepared.portfolio.primaryPlan!;
    expect(primary).toMatchObject({ objective: 'repel', target: { kind: 'unit', id: HANDLER } });
    expect(prepared.assignments.assignmentsByPlanId[primary.id]).toHaveLength(1);
    // City defense is filled first and keeps its two tanks.
    const defense = prepared.portfolio.defensePlansByCityId['ai-home']!;
    expect(prepared.assignments.assignmentsByPlanId[defense.id]).toHaveLength(2);
    // Multi-theater portfolio retains the overseas amphibious capture plan in secondaryPlans.
    expect(prepared.portfolio.secondaryPlans).toEqual(
      expect.arrayContaining([expect.objectContaining({ objective: 'capture', target: expect.objectContaining({ id: CITY }) })]),
    );

    const after = processNonHumanMajorRound(state, new EventBus()).state;
    // The overseas convoy keeps sailing toward its target and disembarks on the target shore while home forces handle the crisis.
    expect(after.units.ship!.position.q).toBeGreaterThan(state.units.ship!.position.q);
    expect(after.units.invader!.position.q).toBeGreaterThan(state.units.ship!.position.q);
    assertCargoReciprocity(after);
  });

  it('does not hold a camp clearing as its plan when the only clearer is recovering', () => {
    const state = makeState({});
    owned(state, 'map').tiles['0,1']!.terrain = 'grassland';
    addCity(state, 'ai-home', AI, { q: 0, r: 0 });
    addCity(state, 'human-home', HUMAN, { q: 5, r: 0 });
    addUnit(state, 'home-warrior', 'warrior', AI, { q: 0, r: 0 });
    state.barbarianCamps = { 'home-camp': { id: 'home-camp', position: { q: 0, r: 1 }, strength: 1, spawnCooldown: 5 } };
    const healthy = prepareMajorCivStrategicPlan(state, AI);
    expect(healthy.portfolio.primaryPlan).toMatchObject({ objective: 'repel', target: { kind: 'camp', id: 'home-camp' } });
    expect(healthy.assignments.assignmentsByPlanId[healthy.portfolio.primaryPlan!.id]).toEqual(['home-warrior']);

    state.units['home-warrior'] = { ...state.units['home-warrior']!, health: 10 };
    const wounded = prepareMajorCivStrategicPlan(state, AI);
    expect(wounded.assignments.recoveryUnitIds).toContain('home-warrior');
    expect(wounded.portfolio.primaryPlan?.objective).not.toBe('repel');
    expect(wounded.forceDemands.find(demand => demand.role === 'frontline')?.missing).toBe(1);
  });

  it('hasReadyAmphibiousCapture handles extra troops, partially-loaded transports, and multi-ship capacity (#1902)', () => {
    const { state } = fixture({ landing: true });
    // Add 3 land units while transport capacity is 2; plan only needs 2 capture/frontline units.
    addUnit(state, 'extra-1', 'warrior', AI, { q: 0, r: 0 });
    addUnit(state, 'extra-2', 'warrior', AI, { q: 0, r: 0 });
    const crossing = {
      targetRegionKey: 'rival',
      embarkTile: { q: 0, r: 0 },
      disembarkTile: { q: 4, r: 1 },
      navalDistance: 3,
    };
    const basePlan: AIStrategicPlan = {
      id: 'amphib-ready-subset',
      actorId: AI,
      objective: 'capture',
      target: { kind: 'city', id: CITY, lastKnownPosition: { q: 5, r: 0 } },
      theaterId: 'sea',
      phase: 'advancing',
      reasonCodes: ['continue-active-war'],
      commitment: 1,
      createdTurn: 1,
      reconsiderAfterTurn: 5,
      expiresAfterTurn: 20,
      lastProgressTurn: 1,
      requiredRoles: { capture: 2, transport: 1 },
      assignedUnitIds: ['captor', 'extra-1', 'extra-2', 'ship'],
    };

    // 3 eligible troops > 2-slot capacity must still return true because 2 of them fit and satisfy requiredRoles.
    expect(hasReadyAmphibiousCapture(state, buildKnownPathMap(state, AI), basePlan, HUMAN, crossing)).toBe(true);

    // Partially-loaded transport (1 aboard, 1 slot free) must still accept the waiting shore troop.
    const loaded = loadUnitOntoTransport(state, 'captor', 'ship');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(hasReadyAmphibiousCapture(loaded.state, buildKnownPathMap(loaded.state, AI), basePlan, HUMAN, crossing)).toBe(true);

    // Multi-transport convoy: 3 required capture units across two 2-slot transports.
    addUnit(state, 'ship-2', 'transport', AI, { q: 1, r: 1 });
    const convoyPlan: AIStrategicPlan = {
      ...basePlan,
      requiredRoles: { capture: 3, transport: 2 },
      assignedUnitIds: ['captor', 'extra-1', 'extra-2', 'ship', 'ship-2'],
    };
    expect(hasReadyAmphibiousCapture(state, buildKnownPathMap(state, AI), convoyPlan, HUMAN, crossing)).toBe(true);
  });

  it('getRendezvousGoal keeps a partially-loaded transport collecting remaining passengers when roles are not yet met (#1902)', () => {
    const { state } = fixture({ landing: true });
    addUnit(state, 'second-captor', 'warrior', AI, { q: 0, r: 0 });
    const loaded = loadUnitOntoTransport(state, 'captor', 'ship');
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const plan: AIStrategicPlan = {
      id: 'amphib-partial-pickup',
      actorId: AI,
      objective: 'capture',
      target: { kind: 'city', id: CITY, lastKnownPosition: { q: 5, r: 0 } },
      theaterId: 'sea',
      phase: 'advancing',
      reasonCodes: ['continue-active-war'],
      commitment: 1,
      createdTurn: 1,
      reconsiderAfterTurn: 5,
      expiresAfterTurn: 20,
      lastProgressTurn: 1,
      requiredRoles: { capture: 2, transport: 1 },
      assignedUnitIds: ['captor', 'second-captor', 'ship'],
    };

    const goal = getRendezvousGoal(
      { state: loaded.state, actorId: AI, plan, assignedUnitIds: plan.assignedUnitIds },
      loaded.state.units.ship!,
    );
    expect(goal).toEqual({ q: 0, r: 0 });
  });
});

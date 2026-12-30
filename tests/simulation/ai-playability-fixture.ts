import { published } from '@/kernel/event-bus';
import { workingStateOf, type WorkingState } from '@/core/working-state';
import { processNonHumanMajorRound, type ProcessNonHumanRoundOptions } from '@/engine/ai/ai-round-scheduler';
import type { AIDecisionTrace } from '@/engine/ai/ai-decision-trace';
import { keepFailedRound, type RoundInPlay } from './failed-round-dump';
import { getAIStrategicRoles } from '@/domain/units/strategic-roles.queries';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { EventBus, type EventMap } from '@/kernel/event-bus';
import { resolveHotSeatPostSimulation } from '@/engine/turn/hotseat-outcome';
import { createHotSeatGame, createNewGame } from '@/engine/setup/game-state';
import { OPPONENT_CHALLENGE_PROFILES } from '@/domain/civs/opponent-challenge.catalog';
import type {
  AIStrategicPlan,
  GameEvents,
  GameState,
  OpponentChallenge,
  UnitType,
} from '@/core/types';
import { getTrainableUnitsForCity, isUnitObsolete } from '@/domain/cities/availability.queries';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import { foundCityInState } from '@/systems/city-founding-system';
import { getVisibility } from '@/domain/visibility/visibility-map.queries';
import { hexKey } from '@/kernel/hex-utils';
import { processImprovementTurns } from '@/domain/units/improvements.turn';
import { isTrustedObservedLastSeenTile } from '@/domain/visibility/last-seen.queries';
import { getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { applyStrategicWarningTransitions } from '@/systems/strategic-warning-system';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { getAvailableTechs } from '@/domain/research/tech.queries';
import { processTurn } from '@/engine/turn/turn-manager';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { baseNewAirUnit } from '@/systems/air-operations-system';
import { CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import { serializeSaveFile, parseSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { assertAirBaseIntegrity, assertBeastLairIntegrity, assertBilateralWar, assertCargoReciprocity, assertCityRosters, assertEliminatedCivHasNoLiveEntities, assertNoIllegalBlockingOccupancy, assertUnitRosters } from '../helpers/save-state-invariants';
import {
  buildCampaignRoundSample,
  emptyCivCounters,
  emptyProductionAccounting,
  type CampaignProductionAccounting,
  type CampaignCivCounters,
  type CampaignRoundSample,
} from './campaign-sample';
import { owned, ownedAll } from '../helpers/owned-state';

export type AIPersonality =
  | 'aggressive'
  | 'diplomatic'
  | 'expansionist'
  | 'trader';

export interface AISimulationOptions {
  seed: string;
  challenge: OpponentChallenge;
  turns: number;
  mapSize: 'small' | 'medium' | 'large';
  humanCount: number;
  aiCount: number;
  personalitySet: AIPersonality[];
}

export interface AISimulationMetrics {
  turns: number;
  cityCaptures: number;
  campsResolved: number;
  pirateRaids: number;
  plansCreated: number;
  plansCompleted: number;
  plansAbandoned: number;
  planProgressTransitions: number;
  maxNoProgressRounds: number;
  modernUnitShareByCiv: Record<string, number>;
  eraByCiv: Record<string, number>;
  maxObjectiveCandidatesPerActor: number;
  maxPathQueriesPerActor: number;
  maxIndependentThreatsByHuman: Record<string, number>;
  visibleWarningLeadRounds: number[];
  /**
   * #1934: journeys refused at the same tile in consecutive rounds. A refused journey is ended and reported
   * (`unit:journey-blocked`); one refused again where it stood the round before is an order the executor refuses being
   * issued again: an AI settler's walk to a site only a ship reached was re-ordered for 30 rounds.
   */
  repeatedJourneyRefusals: string[];
  /** Whole fixture round before observer/save-reload (`gameRound + fixtureChecks`). */
  roundDurationsMs: number[];
  /** #1934: the game round alone (`runCompletedRound`), without the harness's own per-round checks. */
  gameRoundDurationsMs: number[];
  /** #1934: the major civilizations' AI inside that round (`processNonHumanMajorRound`). */
  majorAIDurationsMs: number[];
  /** #1934: the world turn inside that round (`processTurn`: city-states, barbarians, pirates, economy). */
  worldDurationsMs: number[];
  /** #2444: game-round time outside majorAI and world (improvements, postprocess, orchestrator). */
  otherGameDurationsMs: number[];
  /** #2444: per-round pre/post fixture invariant checks, disjoint from gameRound, observer and saveReload. */
  fixtureChecksDurationsMs: number[];
  /** #2444: per-round observer sampling (`stateBytesBeforeRound` serialization + `buildCampaignRoundSample` + `observe`). */
  observerDurationsMs: number[];
  /** #2444: per-round `playOnAfterVictory` / `saveReloadAfterRounds` checkpoint time. */
  saveReloadDurationsMs: number[];
  /** #2444: time in `initializeScenario` (world generation and founding). */
  worldgenMs: number;
  /** #2444: caller-reported snapshot restore time when resuming from a snapshot (0 for fresh worldgen). */
  snapshotRestoreMs: number;
  /** #2444: setup after worldgen/restore before round 0 (`lateEra`, `aiPlaysHumanSeats`, `prepareState`). */
  fixtureSetupMs: number;
  /** #2444: post-loop checks (`assertPlainSaveData`, `modernForceMetrics`, `assertLateEraForce`). */
  postLoopChecksMs: number;
  /** #2444: full campaign wall time from start of setup through post-loop checks (plus `snapshotRestoreMs`). */
  totalCampaignWallMs: number;
  /** #2444: per-round workload dimension — total live unit count at round end. */
  roundUnitCounts: number[];
  /** #2444: per-round workload dimension — total live city count at round end. */
  roundCityCounts: number[];
  /** #2444: 1-based inclusive round range executed (`{ start: 0, end: 0 }` when 0 rounds ran). */
  roundRange: { start: number; end: number };
  /** #2444: true when external in-game spies (such as `captureAIUsage`) ran inside the game round timers. */
  inGameInstrumentationActive: boolean;
  elapsedMs: number;
}

const PERSONALITY_CIV: Record<AIPersonality, string> = {
  aggressive: 'mongolia',
  diplomatic: 'babylon',
  expansionist: 'egypt',
  trader: 'persia',
};

const WORLD_OWNERS = new Set(['barbarian', 'pirate', 'rebels', 'beasts', CRISIS_FORCE_OWNER]);

function plansForState(state: GameState): Map<string, AIStrategicPlan> {
  const plans = new Map<string, AIStrategicPlan>();
  for (const portfolio of Object.values(state.opponentAI?.majorCivs ?? {})) {
    if (portfolio.primaryPlan) plans.set(portfolio.primaryPlan.id, portfolio.primaryPlan);
    for (const plan of portfolio.secondaryPlans ?? []) {
      plans.set(plan.id, plan);
    }
    for (const plan of Object.values(portfolio.defensePlansByCityId)) {
      plans.set(plan.id, plan);
    }
  }
  return plans;
}

// Exported for tests that need a real founded-city, multi-round-capable scenario but want their own lightweight round
// loop rather than the full `simulate()` invariant suite below.
export function initializeScenario(options: AISimulationOptions): WorkingState {
  if (options.personalitySet.length < options.aiCount) {
    throw new Error(`${options.seed}: personalitySet must cover every AI`);
  }
  const totalPlayers = options.humanCount + options.aiCount;
  const state = options.humanCount === 1
    ? createNewGame({
        civType: 'rome',
        seed: options.seed,
        mapSize: options.mapSize,
        opponentCount: options.aiCount,
        gameTitle: options.seed,
        opponentChallenge: options.challenge,
        settingsOverrides: { tutorialEnabled: false },
        mapScript: 'balanced',
      })
    : createHotSeatGame({
        playerCount: totalPlayers,
        mapSize: options.mapSize,
        mapScript: 'balanced',
        players: [
          ...Array.from({ length: options.humanCount }, (_, index) => ({
            name: `Human ${index + 1}`,
            slotId: `player-${index + 1}`,
            civType: ['rome', 'greece', 'china'][index % 3]!,
            isHuman: true,
          })),
          ...Array.from({ length: options.aiCount }, (_, index) => ({
            name: `AI ${index + 1}`,
            slotId: `ai-${index + 1}`,
            civType: PERSONALITY_CIV[options.personalitySet[index]!],
            isHuman: false,
          })),
        ],
      }, options.seed, options.seed, options.challenge);

  const aiIds = Object.values(state.civilizations)
    .filter(civ => !civ.isHuman)
    .map(civ => civ.id)
    .sort();
  for (let index = 0; index < aiIds.length; index++) {
    owned(state.civilizations, aiIds[index]!).civType =
      PERSONALITY_CIV[options.personalitySet[index]!]!;
  }
  state.gameId = `simulation:${options.seed}`;

  let founded = workingStateOf(state);
  const setupBus = new EventBus();
  for (const civId of Object.keys(founded.civilizations).sort()) {
    const settlerId = founded.civilizations[civId]!.units.find(
      unitId => founded.units[unitId]?.type === 'settler',
    );
    if (!settlerId) throw new Error(`${options.seed}: ${civId} has no starting settler`);
    founded = workingStateOf(foundCityInState(founded, settlerId, setupBus).state);
  }
  return founded;
}

/** A write to a frozen object (strict mode) throws one of these `TypeError`s. */
export function isWriteToFrozenState(error: unknown): boolean {
  return error instanceof TypeError
    && /read only property|not extensible|Cannot delete property|Cannot redefine property|Cannot define property/.test(error.message);
}

/**
 * In hot seat the turn flow hands a conquered human seat's turn to the next living one, and ends the game when none is
 * left (`resolveHotSeatPostSimulation`, run by the turn-flow controller after each round, which the campaign does not
 * drive). Apply it when the civ in the chair has been eliminated; any other state is returned unchanged.
 */
export function withLivingHotSeat(state: GameState): GameState {
  if (!state.hotSeat || !state.civilizations[state.currentPlayer]?.isEliminated) return state;
  return resolveHotSeatPostSimulation(state, state.currentPlayer).state;
}

/**
 * With `aiPlaysHumanSeats` no seat is human, so `currentPlayer` is only an observer's chair. A real game never reaches
 * an eliminated `currentPlayer` (a solo human's fall ends it, hot seat skips a dead seat), but here the civ in that
 * chair can be conquered while the game goes on, which the eliminated-civ invariant rejects. Move the chair to the
 * first living civilization; a state whose chair is still alive, or that has a human seat, is returned unchanged.
 */
export function withLivingObserverSeat(state: GameState): GameState {
  if (!state.civilizations[state.currentPlayer]?.isEliminated) return state;
  if (Object.values(state.civilizations).some(civ => civ.isHuman)) return state;
  const living = Object.keys(state.civilizations).sort().find(id => !state.civilizations[id]!.isEliminated);
  return living ? { ...state, currentPlayer: living } : state;
}

/**
 * One walk over the whole state: it must be plain save data (finite numbers, strings, booleans, plain objects and
 * arrays, no cycle). With `freeze`, every object in it is also frozen, so a later write to it throws (#1934: this
 * replaced a `JSON.stringify` of the state before and after each round, which cost three whole-state strings a
 * round and could not see a write that put the old value back).
 */
export function assertPlainSaveData(state: GameState, seed: string, freeze: boolean): void {
  const keys: string[] = [];
  const onPath = new Set<object>();
  const where = (): string => ['state', ...keys].join('.');
  const visit = (value: unknown): void => {
    switch (typeof value) {
      case 'number':
        if (!Number.isFinite(value)) throw new Error(`${seed}: non-finite number at ${where()}`);
        return;
      case 'string':
      case 'boolean':
      case 'undefined':
        return;
      case 'object':
        break;
      default:
        throw new Error(`${seed}: ${typeof value} at ${where()} is not save data`);
    }
    if (value === null) return;
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) {
      throw new Error(`${seed}: ${where()} is not a plain object or array`);
    }
    if (onPath.has(value)) throw new Error(`${seed}: cycle at ${where()}`);
    onPath.add(value);
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      keys.push(key);
      visit(record[key]);
      keys.pop();
    }
    onPath.delete(value);
    if (freeze) Object.freeze(value);
  };
  visit(state);
}

function assertOwnersAndReferences(state: GameState, seed: string): void {
  for (const unit of Object.values(state.units)) {
    if (
      !state.civilizations[unit.owner]
      && !state.minorCivs[unit.owner]
      && !state.pirates?.factions[unit.owner]
      && !WORLD_OWNERS.has(unit.owner)
    ) {
      throw new Error(`${seed}: unit ${unit.id} has invalid owner ${unit.owner}`);
    }
  }
  for (const city of Object.values(state.cities)) {
    if (!state.civilizations[city.owner] && !state.minorCivs[city.owner]) {
      throw new Error(`${seed}: city ${city.id} has invalid owner ${city.owner}`);
    }
  }
  for (const civ of Object.values(state.civilizations)) {
    for (const unitId of civ.units) {
      const unit = state.units[unitId];
      if (unit && unit.owner !== civ.id) {
        throw new Error(`${seed}: ${civ.id} references wrong-owner unit ${unitId}`);
      }
    }
    for (const cityId of civ.cities) {
      const city = state.cities[cityId];
      if (city && city.owner !== civ.id) {
        throw new Error(`${seed}: ${civ.id} references wrong-owner city ${cityId}`);
      }
    }
  }
}

function targetWasPerceived(
  state: GameState,
  actorId: string,
  plan: AIStrategicPlan,
): boolean {
  if (plan.target.kind === 'region') return true;
  const actor = state.civilizations[actorId];
  if (!actor) return false;
  const position = plan.target.kind === 'resource'
    ? plan.target.position
    : plan.target.lastKnownPosition;
  if (plan.target.kind === 'city' && state.cities[plan.target.id]?.owner === actorId) {
    return true;
  }
  if (plan.target.kind === 'unit') {
    // #2308: a dead target proves nothing: the actor may have killed it in plain view this very round, and lost sight of
    // the tile since. Its plan is looked at again when the actor's next turn begins.
    const target = state.units[plan.target.id];
    if (!target || target.owner === actorId) return true;
  }
  if (getVisibility(actor.visibility, position) === 'visible') return true;
  const remembered = actor.visibility.lastSeen?.[hexKey(position)];
  if (!isTrustedObservedLastSeenTile(remembered)) return false;
  if (plan.target.kind === 'city') return remembered.city?.id === plan.target.id;
  if (plan.target.kind === 'unit') {
    const targetUnitId = plan.target.id;
    return remembered.units?.some(unit => unit.id === targetUnitId) ?? false;
  }
  if (plan.target.kind === 'resource') return remembered.resource === plan.target.resource;
  return plan.target.kind === 'camp';
}

function assertPlanInvariants(state: GameState, seed: string): void {
  for (const [actorId, portfolio] of Object.entries(state.opponentAI?.majorCivs ?? {})) {
    const plans = [
      ...(portfolio.primaryPlan ? [portfolio.primaryPlan] : []),
      ...(portfolio.secondaryPlans ?? []),
      ...Object.values(portfolio.defensePlansByCityId),
    ];
    if (Object.keys(portfolio.defensePlansByCityId).length > 4) {
      throw new Error(`${seed}: ${actorId} exceeded four retained defense plans`);
    }
    for (const plan of plans) {
      // The majors phase runs BEFORE the world phase advances state.turn each round
      // (see runCompletedRound below), so a plan refreshed this round at context.turn = T
      // legitimately survives one tick to state.turn = T + 1 before its next refresh
      // opportunity at the following round's majors phase. Only turn = T + 2 or later
      // means a plan genuinely survived a full round without being reconsidered.
      if (state.turn > plan.expiresAfterTurn + 1) {
        throw new Error(`${seed}: ${plan.id} remained active after expiry`);
      }
      if (!targetWasPerceived(state, actorId, plan)) {
        throw new Error(`${seed}: ${plan.id} has an unearned exact target`);
      }
      for (const unitId of plan.assignedUnitIds) {
        if (state.units[unitId]?.owner !== actorId) {
          throw new Error(`${seed}: ${plan.id} assigned dead or wrong-owner ${unitId}`);
        }
      }
    }
  }
}

/**
 * #1934: production and upgrades base every mission aircraft (`baseNewAirUnit`) and losing a base removes, evacuates
 * or captures it, so a loose one is setup the game never makes. It can neither strike nor rebase, so the late-era
 * fixture's loose fighters sat out every war while idle-unit exploration walked them to the map's edge. The game's own
 * invariant oracle does not refuse one, because the sprite showcases draw loose aircraft on purpose; a simulated
 * campaign does, so its AI is measured with an air arm it can use.
 */
export function assertMissionAircraftBased(state: GameState, seed: string): void {
  const loose = Object.values(state.units)
    .filter(unit => UNIT_DEFINITIONS[unit.type]?.airOperation && !unit.airBase)
    .map(unit => `${unit.id} (${unit.type})`)
    .sort();
  if (loose.length > 0) throw new Error(`${seed}: aircraft ${loose.join(', ')} has no air base`);
}

function assertLegalChoices(
  state: GameState,
  traces: readonly AIDecisionTrace[],
  seed: string,
  lateEra: boolean,
): void {
  for (const trace of traces) {
    if (trace.candidates.length > 12) {
      throw new Error(`${seed}: ${trace.actorId} trace exceeded 12 candidates`);
    }
    if (trace.selectedId) {
      const selected = trace.candidates.find(candidate => candidate.id === trace.selectedId);
      if (!selected?.eligible) {
        throw new Error(`${seed}: ${trace.actorId} selected ineligible ${trace.decision}`);
      }
    }
  }
  for (const civ of Object.values(state.civilizations).filter(civ => !civ.isHuman && !civ.isEliminated)) {
    const hasCity = civ.cities.some(cityId => state.cities[cityId]?.owner === civ.id);
    if (!hasCity) continue;
    if (!civ.techState.currentResearch && getAvailableTechs(civ.techState).length === 0
      && civ.techState.completed.length < TECH_TREE.length) {
      throw new Error(`${seed}: ${civ.id} has no legal research choice`);
    }
    if (!lateEra) continue;
    const resources = getCivAvailableResources(state, civ.id);
    for (const cityId of civ.cities) {
      const city = state.cities[cityId];
      if (!city) continue;
      const queuedUnit = TRAINABLE_UNITS.find(entry => entry.type === city.productionQueue[0]);
      // A unit made obsolete by research that completed this round is dropped by `processCity` at the start of the
      // civ's next turn (typed `obsoleted` drop, city.turn.ts), so it is legitimately still at the queue head when the
      // round ends. Which round a tech finishes in depends on AI research order, so a scenario can land on this
      // transient state (#1306: rocketry obsoleting a queued artillery). Every other blocker still fails here.
      if (queuedUnit && isUnitObsolete(queuedUnit, civ.techState.completed, resources)) continue;
      if (
        queuedUnit
        && !getTrainableUnitsForCity(
          city,
          civ.techState.completed,
          state.map,
          civ.civType,
          resources,
        ).some(entry => entry.type === queuedUnit.type)
      ) {
        throw new Error(`${seed}: ${civ.id} queued blocked unit ${queuedUnit.type}`);
      }
    }
  }
}

function modernForceMetrics(state: GameState): {
  modernUnitShareByCiv: Record<string, number>;
  eraByCiv: Record<string, number>;
} {
  const modernUnitShareByCiv: Record<string, number> = {};
  const eraByCiv: Record<string, number> = {};
  for (const civ of Object.values(state.civilizations).filter(civ => !civ.isHuman && !civ.isEliminated)) {
    const completed = new Set(civ.techState.completed);
    const routed = new Set(
      Object.keys(state.opponentAI?.majorCivs[civ.id]?.upgradeRoutesByUnitId ?? {}),
    );
    const combat = civ.units
      .map(unitId => state.units[unitId])
      .filter(unit => unit && UNIT_DEFINITIONS[unit.type].strength > 0 && !routed.has(unit.id));
    const modern = combat.filter(unit => {
      const entry = TRAINABLE_UNITS.find(candidate => candidate.type === unit!.type);
      return entry && (!entry.obsoletedByTech || !completed.has(entry.obsoletedByTech));
    });
    modernUnitShareByCiv[civ.id] = combat.length === 0 ? 0 : modern.length / combat.length;
    eraByCiv[civ.id] = resolveCivilizationEra(civ.techState.completed);
  }
  return { modernUnitShareByCiv, eraByCiv };
}

function assertLateEraForce(state: GameState, seed: string): void {
  for (const civ of Object.values(state.civilizations).filter(civ => !civ.isHuman && !civ.isEliminated)) {
    const unitTypes = civ.units
      .map(unitId => state.units[unitId]?.type)
      .filter((type): type is UnitType => Boolean(type));
    if (!unitTypes.some(type => getAIStrategicRoles(type).some(
      role => role === 'capture' || role === 'frontline',
    ))) {
      throw new Error(`${seed}: ${civ.id} has no capture/frontline unit`);
    }
    const trainable = TRAINABLE_UNITS.filter(entry =>
      (!entry.techRequired || civ.techState.completed.includes(entry.techRequired))
      && (!entry.obsoletedByTech || !civ.techState.completed.includes(entry.obsoletedByTech)));
    const supportTrainable = trainable.some(entry =>
      getAIStrategicRoles(entry.type).some(role => role === 'ranged' || role === 'siege'));
    if (
      supportTrainable
      && !unitTypes.some(type =>
        getAIStrategicRoles(type).some(role => role === 'ranged' || role === 'siege'))
    ) {
      throw new Error(`${seed}: ${civ.id} has no ranged/siege support`);
    }
  }
}

export type CampaignTerminationReason = 'victory' | 'turn-cap';

export interface PlayedOnVictory {
  round: number;
  winner: string | null;
  gameOverReason: string;
}

/** Victories that end play for good: nobody but the winner is left, or no human is (solo defeat). */
const FINAL_GAME_OVER_REASONS: ReadonlySet<string> = new Set(['domination', 'all-humans-eliminated']);

/**
 * For `playOnAfterVictory`: a state whose game ended in a victory that leaves rivals standing comes back with the
 * game-over fields cleared, plus that victory; any other state comes back unchanged with `null`.
 */
export function clearPlayOnVictory(state: GameState, round: number): { state: GameState; victory: PlayedOnVictory | null } {
  if (!state.gameOver || !state.gameOverReason || FINAL_GAME_OVER_REASONS.has(state.gameOverReason)) {
    return { state, victory: null };
  }
  const victory = { round, winner: state.winner ?? null, gameOverReason: state.gameOverReason };
  const { winners: _winners, gameOverReason: _reason, ...rest } = state;
  return { state: { ...rest, gameOver: false, winner: null }, victory };
}

export interface AICampaignOptions extends AISimulationOptions {
  /** Start every civ in a deterministic Era-9 posture (the Era 9 fixture). */
  lateEra?: boolean;
  /**
   * Run the Era-9 terminal force-composition assertions (`assertLateEraForce` +
   * the modern-combat-share floor). Defaults to `lateEra`, for the twenty-round
   * Era 9 fixture. The long-horizon `lh-late-era-hotseat`
   * scenario sets this `false`: those assertions were calibrated for a 20-turn
   * probe, and over 250 turns an F1-stalled Era-9 AI can legitimately lose its
   * force — a hard throw there would masquerade as an unrelated regression. The
   * campaign's analysis detectors watch the long Era-9 run instead.
   */
  lateEraForceAssertions?: boolean;
  /** Where a failed round is kept when `CONQUESTORIA_DUMP_FAILED_ROUND=1` (tests only; see `failed-round-dump.ts`). */
  failedRoundsDir?: string;
  /** Stop the campaign the round `state.gameOver` turns true, instead of running the full turn cap. */
  stopOnGameOver?: boolean;
  /**
   * Keep playing after a victory that leaves rivals standing (a Legacy path, Science): the first win is recorded in
   * `termination.playedOnAfterVictory`, the game-over fields are cleared, and the campaign runs on to its turn cap, so
   * a long-horizon scenario keeps covering its whole span (#1934). Rounds after the win are a state real players never
   * reach (the game has no play-on mode), like the observer seat of `aiPlaysHumanSeats`. Domination and solo defeat
   * still end the campaign: nothing is left to play.
   */
  playOnAfterVictory?: boolean;
  /**
   * Hand every human seat to the AI before the first round, so nothing in the campaign is idle.
   * A solo campaign with an idle human now ends in solo defeat once the AIs take the human's
   * capital (`finalizeSoloDefeat`, `all-humans-eliminated`), which cut three scenarios to 47-259
   * rounds; with no human seat that rule never fires and the AIs play to the turn cap.
   */
  aiPlaysHumanSeats?: boolean;
  /**
   * After the listed COUNTS of completed rounds, round-trip the live state
   * through `serializeSaveFile` → `parseSaveFile` → `normalizeLoadedState` and
   * continue from the reloaded state. Changes the simulation, so it is used only
   * by the dedicated save/reload continuity test — never the scenario matrix.
   */
  saveReloadAfterRounds?: readonly number[];
  /**
   * Test-only injection point for focused campaign-instrumentation coverage (#1693).
   * Runs once, after scenario setup and before the first round, so a test can hand the
   * campaign an AI spy in a mission-ready position and observe the real counters. The
   * scenario matrix never sets it, so it cannot move a checked-in campaign artifact.
   */
  prepareState?: (state: WorkingState) => GameState;
  /**
   * #1934 arena only: the planner and turn executor the round scheduler uses for each civ. The arena passes a
   * dispatcher that plays some civs with a frozen earlier AI. Absent everywhere else, so no checked-in campaign
   * artifact can move.
   */
  majorRoundOptions?: ProcessNonHumanRoundOptions;
  /**
   * Called once per completed round with a PLAIN-DATA reduction of the state —
   * never `GameState` itself. This is what keeps the campaign report
   * deterministic and keeps the analysis layer structurally unable to perturb
   * the simulation.
   */
  observe?: (sample: CampaignRoundSample) => void;
  /**
   * #2444: optional read-only trace callback receiving each completed round's AI decision traces
   * (used to verify timing non-perturbation and deterministic trace parity without touching `GameState`).
   */
  onRoundTraces?: (round: number, traces: readonly AIDecisionTrace[]) => void;
  /**
   * #2445: optional read-only callback receiving every committed round event in exact emission order.
   * When set, each round commits onto a recording EventBus subclass; zero overhead when absent.
   */
  onRoundEvents?: (round: number, events: readonly OrderedCampaignEvent[]) => void;
  /**
   * #2445: optional read-only callback receiving each completed round's post-check `GameState`.
   */
  onRoundState?: (round: number, state: Readonly<GameState>) => void;
  /**
   * #2445: capture isolated boundary snapshots (`GameState` + observer context) right after completing
   * each listed 1-based round (or every round when `captureAfterRounds` is omitted and `onRoundBoundary` is set).
   */
  captureAfterRounds?: readonly number[];
  onRoundBoundary?: (boundary: CampaignBoundaryCapture) => void;
  /**
   * #2445: resume a campaign window from a pre-captured boundary state (deep-cloned internally so the caller's
   * input stays isolated). Skips fresh worldgen/lateEra/aiPlaysHumanSeats/prepareState; `worldgenMs` is 0.
   */
  initialState?: GameState;
  /**
   * #2445: 0-based round index of the first round to execute when resuming from `initialState` (default 0).
   */
  startRound?: number;
  /**
   * #2445: observer/fixture context captured at `startRound` so resumed windows preserve exact warning-lead,
   * repeated-journey-refusal, play-on-after-victory, and cumulative observer counters.
   */
  initialContext?: CampaignReplayContext;
  /**
   * #2444: collect wall-clock spans via `performance.now()`. Defaults to `true`. Setting `false` skips all
   * timing calls and leaves timing spans empty/zero so determinism checks can prove timing is non-perturbing.
   */
  collectTimings?: boolean;
  /**
   * #2444: caller-measured snapshot restore time in milliseconds when resuming from a snapshot (0 for fresh worldgen).
   */
  snapshotRestoreMs?: number;
  /**
   * #2444: records whether external in-game spies (such as `captureAIUsage`) ran inside the game round timers.
   */
  inGameInstrumentationActive?: boolean;
}

export interface OrderedCampaignEvent {
  readonly type: string;
  readonly data: unknown;
}

export interface CampaignReplayContext {
  readonly humanIds: readonly string[];
  readonly warningRoundByViewerActor: Readonly<Record<string, number>>;
  readonly countersByCiv: Readonly<Record<string, CampaignCivCounters>>;
  readonly journeyRefusedRound: Readonly<Record<string, number>>;
  readonly planProgressTransitions: number;
  readonly playedOnAfterVictory: PlayedOnVictory | null;
}

export interface CampaignBoundaryCapture {
  /** 1-based completed round count immediately preceding this boundary state (e.g. 45 => next round is 46). */
  readonly afterRound: number;
  readonly state: GameState;
  readonly context: CampaignReplayContext;
}

class RecordingEventBus extends EventBus {
  readonly recorded: OrderedCampaignEvent[] = [];

  override emit<K extends keyof EventMap>(event: K, data: EventMap[K]): void {
    this.recorded.push({ type: String(event), data: structuredClone(data) });
    super.emit(event, data);
  }
}

export interface AICampaignResult {
  metrics: AISimulationMetrics;
  termination: {
    reason: CampaignTerminationReason;
    roundsCompleted: number;
    winner: string | null;
    gameOverReason: string | null;
    /** The first victory a `playOnAfterVictory` campaign played past; `null` when none happened. */
    playedOnAfterVictory: PlayedOnVictory | null;
  };
  /** Echo of the reload points that actually fired (for the report artifact). */
  saveReloadRounds: readonly number[];
  /**
   * The campaign's final `GameState`. For the determinism / save-reload
   * continuity tests only — the `observe` callback never receives this, so the
   * plain-data contract for the report artifact is unaffected.
   */
  finalState: GameState;
}

/**
 * #1005 — the campaign entry point. Every campaign-only option defaults off.
 */
export function runAICampaign(options: AICampaignOptions): AICampaignResult {
  const watch: { inPlay: RoundInPlay | null } = { inPlay: null };
  try {
    return playCampaign(options, watch);
  } catch (error) {
    throw keepFailedRound(options.seed, error, watch.inPlay, { dir: options.failedRoundsDir });
  }
}

function playCampaign(options: AICampaignOptions, watch: { inPlay: RoundInPlay | null }): AICampaignResult {
  const timing = options.collectTimings ?? true;
  const now = (): number => (timing ? performance.now() : 0);
  const campaignStart = now();
  const lateEra = options.lateEra ?? false;
  const startRound = options.startRound ?? 0;
  if (!Number.isInteger(startRound) || startRound < 0) {
    throw new Error(`${options.seed}: startRound must be a non-negative integer, got ${String(startRound)}`);
  }

  let state: WorkingState;
  let worldgenMs = 0;
  let fixtureSetupStart: number;
  if (options.initialState) {
    fixtureSetupStart = now();
    state = workingStateOf(structuredClone(options.initialState));
  } else {
    const worldgenStart = now();
    state = initializeScenario(options);
    worldgenMs = timing ? now() - worldgenStart : 0;
    fixtureSetupStart = now();
    if (lateEra) {
      const eraNineTechs = TECH_TREE.filter(tech => tech.era <= 9).map(tech => tech.id);
      state.era = 9;
      for (const civ of ownedAll(state.civilizations)) {
        owned(civ, 'techState').completed = [...eraNineTechs];
        owned(civ, 'techState').currentResearch = null;
        owned(civ, 'techState').researchQueue = [];
        owned(civ, 'techState').researchProgress = 0;
        civ.gold = 1_000;
        if (civ.isHuman) continue;
        const warriorId = civ.units.find(id => state.units[id]?.type === 'warrior');
        if (warriorId) {
          const warrior = owned(state.units, warriorId);
          warrior.type = 'tank';
          warrior.movementPointsLeft = UNIT_DEFINITIONS.tank.movementPoints;
        }
        const city = civ.cities.map(id => state.cities[id]).find(Boolean);
        if (city) {
          // #1934: the fighter is based at an airfield the way production bases one; a loose fighter can neither strike
          // nor rebase, so it sat out every war while idle-unit exploration walked it to the map's edge.
          if (!city.buildings.includes('airfield')) owned(state.cities, city.id).buildings.push('airfield');
          const support = createUnit('wwii_fighter', civ.id, city.position, state.idCounters);
          civ.units.push(support.id);
          const based = baseNewAirUnit(state, city.id, support);
          if (!based.ok) throw new Error(`late-era fixture: cannot base ${support.id} at ${city.id}: ${based.reason}`);
          state = workingStateOf(based.state);
        }
      }
    }
    if (options.aiPlaysHumanSeats) {
      state = {
        ...state,
        civilizations: Object.fromEntries(Object.entries(state.civilizations)
          .map(([id, civ]) => [id, civ.isHuman ? { ...civ, isHuman: false } : civ])),
      };
    }
    if (options.prepareState) state = workingStateOf(options.prepareState(state));
  }
  assertMissionAircraftBased(state, options.seed);

  const metrics: AISimulationMetrics = {
    turns: 0,
    cityCaptures: 0,
    campsResolved: 0,
    pirateRaids: 0,
    plansCreated: 0,
    plansCompleted: 0,
    plansAbandoned: 0,
    planProgressTransitions: options.initialContext?.planProgressTransitions ?? 0,
    maxNoProgressRounds: 0,
    modernUnitShareByCiv: {},
    eraByCiv: {},
    maxObjectiveCandidatesPerActor: 0,
    maxPathQueriesPerActor: 0,
    maxIndependentThreatsByHuman: {},
    visibleWarningLeadRounds: [],
    repeatedJourneyRefusals: [],
    roundDurationsMs: [],
    gameRoundDurationsMs: [],
    majorAIDurationsMs: [],
    worldDurationsMs: [],
    otherGameDurationsMs: [],
    fixtureChecksDurationsMs: [],
    observerDurationsMs: [],
    saveReloadDurationsMs: [],
    worldgenMs: 0,
    snapshotRestoreMs: timing ? (options.snapshotRestoreMs ?? 0) : 0,
    fixtureSetupMs: 0,
    postLoopChecksMs: 0,
    totalCampaignWallMs: 0,
    roundUnitCounts: [],
    roundCityCounts: [],
    roundRange: { start: 0, end: 0 },
    inGameInstrumentationActive: options.inGameInstrumentationActive ?? false,
    elapsedMs: 0,
  };
  const humanIds = options.initialContext
    ? [...options.initialContext.humanIds]
    : Object.values(state.civilizations)
      .filter(civ => civ.isHuman && !civ.isEliminated)
      .map(civ => civ.id)
      .sort();
  for (const id of humanIds) metrics.maxIndependentThreatsByHuman[id] = 0;

  const warningRoundByViewerActor = new Map<string, number>(
    options.initialContext ? Object.entries(options.initialContext.warningRoundByViewerActor) : [],
  );
  // #1005 — cumulative per-civ counters, accrued only from each round's own bus.
  // Populated for every civ up front so the sample builder never sees a gap.
  const countersByCiv = new Map<string, CampaignCivCounters>();
  for (const civId of Object.keys(state.civilizations)) {
    const restored = options.initialContext?.countersByCiv[civId];
    countersByCiv.set(civId, restored ? structuredClone(restored) : emptyCivCounters());
  }
  const bumpCounter = (
    civId: string,
    key: 'capturesMade' | 'capturesSuffered' | 'peaceEventsInvolvingCiv' | 'warDeclarationsInvolvingCiv',
  ): void => {
    const counters = countersByCiv.get(civId);
    if (counters) counters[key] += 1;
  };
  // #419: optional counters (espionage, and #1934 attacks) are numbers that may be absent, so they get their own bump.
  const bumpOptionalCounter = (
    civId: string,
    key: 'spiesCaptured' | 'spiesTurned' | 'spiesExpelled' | 'spiesExecuted' | 'incidentsTraced' | 'wentPublic' | 'operationsSuffered'
      | 'attacksMade' | 'attacksLost',
  ): void => {
    const counters = countersByCiv.get(civId);
    if (counters) counters[key] = (counters[key] ?? 0) + 1;
  };
  const bumpMissionStarted = (civId: string, missionType: string): void => {
    const counters = countersByCiv.get(civId);
    if (!counters) return;
    counters.spyMissionsStarted = (counters.spyMissionsStarted ?? 0) + 1;
    counters.spyMissionsStartedByType ??= {};
    counters.spyMissionsStartedByType[missionType] = (counters.spyMissionsStartedByType[missionType] ?? 0) + 1;
  };
  const bumpOperationLanded = (civId: string, missionType: string): void => {
    const counters = countersByCiv.get(civId);
    if (!counters) return;
    counters.operationsLanded = (counters.operationsLanded ?? 0) + 1;
    counters.operationsLandedByType ??= {};
    counters.operationsLandedByType[missionType] = (counters.operationsLandedByType[missionType] ?? 0) + 1;
  };
  const saveReloadRounds: number[] = [];
  const journeyRefusedRound = new Map<string, number>(
    options.initialContext ? Object.entries(options.initialContext.journeyRefusedRound) : [],
  );
  let terminationReason: CampaignTerminationReason = 'turn-cap';
  let playedOnAfterVictory: PlayedOnVictory | null = options.initialContext?.playedOnAfterVictory
    ? structuredClone(options.initialContext.playedOnAfterVictory)
    : null;
  const fixtureSetupMs = timing ? now() - fixtureSetupStart : 0;

  const captureRoundsSet = options.captureAfterRounds ? new Set(options.captureAfterRounds) : null;
  const snapshotReplayContext = (): CampaignReplayContext => ({
    humanIds: [...humanIds],
    warningRoundByViewerActor: Object.fromEntries(warningRoundByViewerActor.entries()),
    countersByCiv: Object.fromEntries(
      [...countersByCiv.entries()].map(([civId, counters]) => [civId, structuredClone(counters)]),
    ),
    journeyRefusedRound: Object.fromEntries(journeyRefusedRound.entries()),
    planProgressTransitions: metrics.planProgressTransitions,
    playedOnAfterVictory: playedOnAfterVictory ? structuredClone(playedOnAfterVictory) : null,
  });

  const startedAt = now();
  for (let step = 0; step < options.turns; step++) {
    const round = startRound + step;
    const preCheckStart = now();
    const inPlay: RoundInPlay = { round: round + 1, before: state, after: null, traces: [] };
    watch.inPlay = inPlay;
    const beforePlans = plansForState(state);
    // The round must not write to its input: freezing it makes any write throw (checked below). The size is only
    // for an observer's sample, so it is measured only when there is one, and attributed to observer time.
    const stateBytesStart = now();
    const stateBytesBeforeRound = options.observe ? JSON.stringify(state).length : 0;
    let observerMs = timing ? now() - stateBytesStart : 0;
    const preCheckResumeStart = now();
    assertPlainSaveData(state, options.seed, true);
    let traces: AIDecisionTrace[] = [];
    let planningErrors: string[] = [];
    const recordingBus = options.onRoundEvents ? new RecordingEventBus() : null;
    const bus: EventBus = recordingBus ?? new EventBus();
    const captures: GameEvents['city:captured'][] = [];
    // #1407 -- exact production accounting for this round only, reset every round.
    const productionByCiv = new Map<string, CampaignProductionAccounting>();
    for (const civId of Object.keys(state.civilizations)) productionByCiv.set(civId, emptyProductionAccounting());
    // #419 -- espionage event volume and per-civ mission/operation mix for this round.
    const espionageEventCounts: Record<string, number> = {};
    const bumpEspionageEvent = (type: string): void => {
      espionageEventCounts[type] = (espionageEventCounts[type] ?? 0) + 1;
    };
    bus.on('city:production-disposition', event => {
      const sunk = event.appliedToBuild + event.carriedOver + event.convertedGold + event.convertedScience + event.discarded;
      if (Math.abs(event.produced - sunk) > 1e-9) {
        throw new Error(`${options.seed}: round ${round} city ${event.cityId} production not conserved: produced ${event.produced}, accounted ${sunk}`);
      }
      const acc = productionByCiv.get(event.civId);
      if (!acc) return;
      acc.produced += event.produced;
      acc.appliedToBuild += event.appliedToBuild;
      acc.carriedOver += event.carriedOver;
      acc.convertedGold += event.convertedGold;
      acc.convertedScience += event.convertedScience;
      acc.discarded += event.discarded;
      acc.suppressedByLock += event.suppressedByLock;
      if (event.withheldByMaterials) acc.withheldByMaterials = true;
    });
    bus.on('city:captured', event => {
      metrics.cityCaptures += 1;
      captures.push(event);
      bumpCounter(event.newOwner, 'capturesMade');
      bumpCounter(event.previousOwner, 'capturesSuffered');
    });
    // #1934: AI Quality Scorecard -- an attack whose attacker died while the defender survived is a losing attack.
    bus.on('combat:resolved', event => {
      bumpOptionalCounter(event.attackerOwnerId, 'attacksMade');
      if (!event.result.attackerSurvived && event.result.defenderSurvived) {
        bumpOptionalCounter(event.attackerOwnerId, 'attacksLost');
      }
    });
    bus.on('diplomacy:peace-requested', event => {
      bumpCounter(event.fromCivId, 'peaceEventsInvolvingCiv');
      bumpCounter(event.toCivId, 'peaceEventsInvolvingCiv');
    });
    bus.on('diplomacy:peace-made', event => {
      bumpCounter(event.civA, 'peaceEventsInvolvingCiv');
      bumpCounter(event.civB, 'peaceEventsInvolvingCiv');
    });
    bus.on('diplomacy:war-declared', event => {
      bumpCounter(event.attackerId, 'warDeclarationsInvolvingCiv');
      bumpCounter(event.defenderId, 'warDeclarationsInvolvingCiv');
    });
    bus.on('unit:journey-blocked', event => {
      const key = `${event.unitId}@${event.position.q},${event.position.r}`;
      if (journeyRefusedRound.get(key) === round - 1) {
        const unit = state.units[event.unitId];
        const bound = unit?.automation?.mode === 'journey' ? ` -> ${unit.automation.destination.q},${unit.automation.destination.r}` : '';
        metrics.repeatedJourneyRefusals.push(`round ${round} ${unit?.owner ?? '?'} ${unit?.type ?? '?'} ${key}${bound}`);
      }
      journeyRefusedRound.set(key, round);
    });
    bus.on('barbarian:camp-destroyed', () => {
      metrics.campsResolved += 1;
    });
    bus.on('pirate:audio-cue', event => {
      if (event.cue === 'raid') metrics.pirateRaids += 1;
    });
    bus.on('ai:strategic-warning', warning => {
      warningRoundByViewerActor.set(
        `${warning.viewerId}:${warning.actorId}`,
        round,
      );
    });
    // #419 -- espionage outcomes, mission/operation mix, and a notification-volume proxy.
    bus.on('espionage:mission-started', event => {
      bumpEspionageEvent('mission-started');
      bumpMissionStarted(event.civId, event.missionType);
    });
    bus.on('espionage:operation-landed', event => {
      bumpEspionageEvent('operation-landed');
      bumpOperationLanded(event.civId, event.missionType);
      bumpOptionalCounter(event.targetCivId, 'operationsSuffered');
    });
    bus.on('espionage:incident-traced', event => {
      bumpEspionageEvent('incident-traced');
      bumpOptionalCounter(event.civId, 'incidentsTraced');
    });
    bus.on('espionage:went-public', event => {
      bumpEspionageEvent('went-public');
      bumpOptionalCounter(event.civId, 'wentPublic');
    });
    bus.on('espionage:spy-captured', event => {
      bumpEspionageEvent('spy-captured');
      bumpOptionalCounter(event.spyOwner, 'spiesCaptured');
    });
    bus.on('espionage:spy-caught-infiltrating', event => {
      bumpEspionageEvent('spy-caught-infiltrating');
      bumpOptionalCounter(event.spyOwner, 'spiesCaptured');
    });
    bus.on('espionage:spy-executed', event => {
      bumpEspionageEvent('spy-executed');
      bumpOptionalCounter(event.spyOwner, 'spiesExecuted');
    });
    bus.on('espionage:spy-expelled', event => {
      bumpEspionageEvent('spy-expelled');
      bumpOptionalCounter(event.civId, 'spiesExpelled');
    });
    bus.on('espionage:spy-detected', event => {
      bumpEspionageEvent('spy-detected');
      bumpOptionalCounter(event.spyOwner, 'spiesTurned');
    });
    bus.on('espionage:spy-promoted', () => {
      bumpEspionageEvent('spy-promoted');
    });
    bus.on('espionage:intel-report-acquired', () => {
      bumpEspionageEvent('intel-report-acquired');
    });
    // Volume-only events: they still cross the notification surface, so they count
    // toward the campaign's espionage notification volume even when no per-civ
    // counter applies.
    const volumeOnlyEspionageEvents = [
      'espionage:spy-infiltrated',
      'espionage:spy-arrived',
      'espionage:spy-assigned',
      'espionage:spy-recruited',
      'espionage:spy-recalled',
      'espionage:spy-expired',
      'espionage:spy-auto-exfiltrated',
      'espionage:spy-detected-traveling',
      'espionage:mission-succeeded',
      'espionage:mission-failed',
      'espionage:city-flipped',
      'espionage:courier-intercepted',
      'espionage:official-bribed',
      'espionage:scandal-exposed',
      'espionage:sabotage-relief-discovered',
      'espionage:advisor-assassinated',
      'espionage:documents-forged',
      'espionage:intel-extracted',
    ] as const;
    for (const type of volumeOnlyEspionageEvents) {
      bus.on(type, () => bumpEspionageEvent(type.slice('espionage:'.length)));
    }

    const preCheckMs = timing ? (stateBytesStart - preCheckStart) + (now() - preCheckResumeStart) : 0;
    let majorAIMs = 0;
    let worldMs = 0;
    const gameRoundStart = now();
    const completed = runCompletedRound(state, bus, {
      improvements: (current, eventBus) => published(eventBus, processImprovementTurns(current)),
      majors: (current, eventBus) => {
        const majorsStart = now();
        const result = processNonHumanMajorRound(current, eventBus, options.majorRoundOptions);
        if (timing) majorAIMs = now() - majorsStart;
        traces = result.traces;
        inPlay.traces = traces;
        planningErrors = result.planningErrors.map(error =>
          `${error.actorId}: ${error.message}`);
        return result.state;
      },
      world: (current, eventBus) => {
        const worldStart = now();
        const next = processTurn(current, eventBus);
        if (timing) worldMs = now() - worldStart;
        return next;
      },
      postprocess: (beforeRound, current, eventBus) =>
        published(eventBus, applyStrategicWarningTransitions(beforeRound, current)),
    });
    const gameRoundMs = timing ? now() - gameRoundStart : 0;
    const otherGameMs = timing ? Math.max(0, gameRoundMs - majorAIMs - worldMs) : 0;
    const postCheckStart = now();
    if (!completed.ok) {
      // The round's input is frozen, so a write to it surfaces here as the round's own failure.
      const reason = isWriteToFrozenState(completed.error) ? 'input mutated' : 'failed';
      throw new Error(`${options.seed}: completed round ${round + 1} ${reason}`, {
        cause: completed.error,
      });
    }
    state = workingStateOf(options.aiPlaysHumanSeats ? withLivingObserverSeat(completed.state) : withLivingHotSeat(completed.state));
    inPlay.after = state;
    const commitErrors = completed.events.commitTo(bus);
    if (commitErrors.length > 0) {
      throw new Error(`${options.seed}: event commit failed`, { cause: commitErrors[0] });
    }
    if (planningErrors.length > 0) {
      throw new Error(`${options.seed}: planning failed: ${planningErrors.join('; ')}`);
    }

    const livingAIs = Object.values(state.civilizations)
      .filter(civ => !civ.isHuman && !civ.isEliminated)
      .filter(civ =>
        civ.cities.some(id => state.cities[id]?.owner === civ.id)
        || civ.units.some(id => state.units[id]?.owner === civ.id));
    for (const civ of livingAIs) {
      const portfolio = state.opponentAI?.majorCivs[civ.id];
      if (
        portfolio?.lastPlannedTurn !== state.turn - 1
        || portfolio.lastExecutedTurn !== state.turn - 1
      ) {
        throw new Error(`${options.seed}: ${civ.id} did not prepare and execute exactly once`);
      }
    }

    const afterPlans = plansForState(state);
    for (const [id, plan] of afterPlans) {
      const before = beforePlans.get(id);
      if (!before) {
        metrics.plansCreated += 1;
        metrics.planProgressTransitions += 1;
      } else if (
        before.phase !== plan.phase
        || before.lastProgressTurn !== plan.lastProgressTurn
      ) {
        metrics.planProgressTransitions += 1;
      }
      metrics.maxNoProgressRounds = Math.max(
        metrics.maxNoProgressRounds,
        state.turn - plan.lastProgressTurn,
      );
    }
    for (const [id, before] of beforePlans) {
      if (afterPlans.has(id)) continue;
      const completedTarget =
        before.target.kind === 'city' && state.cities[before.target.id]?.owner === before.actorId
        || before.target.kind === 'unit' && !state.units[before.target.id]
        || before.target.kind === 'camp' && !state.barbarianCamps[before.target.id];
      if (completedTarget) metrics.plansCompleted += 1;
      else metrics.plansAbandoned += 1;
    }

    for (const trace of traces) {
      metrics.maxObjectiveCandidatesPerActor = Math.max(
        metrics.maxObjectiveCandidatesPerActor,
        trace.candidates.length,
      );
      if (trace.decision === 'objective') {
        metrics.maxPathQueriesPerActor = Math.max(
          metrics.maxPathQueriesPerActor,
          Math.min(24, trace.candidates.length),
        );
      }
    }
    // An eliminated human has no pressure ledger by design (elimination tears it down), and a solo game goes on
    // after its only human falls until Domination resolves (#1437); the ledger and cap apply to the living.
    const livingHumanIds = humanIds.filter(humanId => !state.civilizations[humanId]?.isEliminated);
    for (const humanId of livingHumanIds) {
      const ledger = state.opponentAI?.pressureByCiv[humanId];
      if (!ledger) throw new Error(`${options.seed}: missing pressure ledger for ${humanId}`);
      const activeCount = ledger.activeIndependentThreatIds.length;
      metrics.maxIndependentThreatsByHuman[humanId] = Math.max(
        metrics.maxIndependentThreatsByHuman[humanId] ?? 0,
        activeCount,
      );
      const cap = OPPONENT_CHALLENGE_PROFILES[options.challenge].maxIndependentCrisesPerHuman;
      if (activeCount > cap) {
        throw new Error(`${options.seed}: ${humanId} exceeded pressure cap ${cap}`);
      }
    }
    for (const threatId of new Set(livingHumanIds.flatMap(
      humanId => state.opponentAI!.pressureByCiv[humanId]!.activeIndependentThreatIds,
    ))) {
      const materiallyAffected = livingHumanIds.filter(humanId =>
        state.opponentAI!.pressureByCiv[humanId]!.activeIndependentThreatIds.includes(threatId));
      if (materiallyAffected.length > 1 && materiallyAffected.some(humanId =>
        !state.opponentAI!.pressureByCiv[humanId]!.activeIndependentThreatIds.includes(threatId))) {
        throw new Error(`${options.seed}: shared threat ${threatId} has inconsistent ledgers`);
      }
    }

    for (const capture of captures) {
      if (!humanIds.includes(capture.previousOwner)) continue;
      const key = `${capture.previousOwner}:${capture.newOwner}`;
      const warningRound = warningRoundByViewerActor.get(key);
      const priorPlan = [...beforePlans.values()].find(plan =>
        plan.actorId === capture.newOwner
        && plan.target.kind === 'city'
        && plan.target.id === capture.cityId);
      if (priorPlan && warningRound === undefined) {
        throw new Error(`${options.seed}: visible planned capture lacked strategic warning evidence`);
      }
      if (warningRound !== undefined) {
        metrics.visibleWarningLeadRounds.push(round - warningRound);
      }
    }

    assertOwnersAndReferences(state, options.seed);
    assertBilateralWar(state); // #995 — major-war state stays bilateral across every AI diplomacy transition
    assertCityRosters(state); // #997 — city.owner stays consistent with the major/minor city roster across AI founding/capture/breakaway
    assertUnitRosters(state); // #996 — unit.owner stays consistent with the major/minor unit roster across AI production/capture/prize-crew/upgrade/death/elimination
    assertCargoReciprocity(state); // #1000 — transport/cargo dual-reference stays reciprocal across AI load/unload + combat cascades
    assertBeastLairIntegrity(state); // #1014 — a beast killed by ANY executor must have gone through applyCombatOutcomeToState's slay consequence
    assertAirBaseIntegrity(state); // #1000 — carrier/city air basing stays within capacity and owner across AI rebase + carrier loss
    assertEliminatedCivHasNoLiveEntities(state); // #1001 — a civ the AI wipes out mid-run leaves no live entity or obligation anywhere
    assertNoIllegalBlockingOccupancy(state); // #994 — no AI move/spawn/capture leaves a unit on a tile canonical movement legality would refuse
    assertPlanInvariants(state, options.seed);
    assertMissionAircraftBased(state, options.seed);
    assertLegalChoices(state, traces, options.seed, lateEra);
    const postCheckMs = timing ? now() - postCheckStart : 0;
    const fixtureChecksMs = preCheckMs + postCheckMs;
    if (timing) {
      metrics.gameRoundDurationsMs.push(gameRoundMs);
      metrics.majorAIDurationsMs.push(majorAIMs);
      metrics.worldDurationsMs.push(worldMs);
      metrics.otherGameDurationsMs.push(otherGameMs);
      metrics.fixtureChecksDurationsMs.push(fixtureChecksMs);
      metrics.roundDurationsMs.push(gameRoundMs + fixtureChecksMs);
    }
    metrics.roundUnitCounts.push(Object.keys(state.units).length);
    metrics.roundCityCounts.push(Object.keys(state.cities).length);
    metrics.turns += 1;

    // #1005 / #2444 / #2445 — plain-data observation of the completed round. `stateBytesBeforeRound` is the size of
    // the state as it ENTERED this round, already timed into `observerMs`.
    if (options.observe || options.onRoundTraces || options.onRoundEvents || options.onRoundState) {
      const observeStart = now();
      if (options.onRoundTraces) options.onRoundTraces(round, traces);
      if (options.onRoundEvents && recordingBus) options.onRoundEvents(round, recordingBus.recorded);
      if (options.onRoundState) options.onRoundState(round, state);
      if (options.observe) {
        options.observe(buildCampaignRoundSample(
          round,
          state,
          stateBytesBeforeRound,
          metrics.planProgressTransitions,
          countersByCiv,
          productionByCiv,
          espionageEventCounts,
        ));
      }
      if (timing) observerMs += now() - observeStart;
    }

    const saveReloadStart = now();
    if (options.playOnAfterVictory && state.gameOver) {
      // The round's sample above already recorded the win; clear it so the next round plays on.
      const cleared = clearPlayOnVictory(state, round + 1);
      state = workingStateOf(cleared.state);
      playedOnAfterVictory ??= cleared.victory;
    }
    if (options.stopOnGameOver && state.gameOver) {
      if (timing) {
        metrics.observerDurationsMs.push(observerMs);
        metrics.saveReloadDurationsMs.push(now() - saveReloadStart);
      }
      terminationReason = 'victory';
      break;
    }

    // #1005 — optional save/reload continuity checkpoint. Off for the scenario
    // matrix (it changes the simulation); used only by the dedicated test.
    if (options.saveReloadAfterRounds?.includes(round + 1)) {
      const parsed = parseSaveFile(serializeSaveFile(state));
      if (parsed.status !== 'success') {
        throw new Error(`${options.seed}: save/reload at round ${round + 1} failed: ${parsed.message}`);
      }
      state = workingStateOf(normalizeLoadedState(parsed.state));
      saveReloadRounds.push(round + 1);
    }
    if (timing) metrics.saveReloadDurationsMs.push(now() - saveReloadStart);

    // #2445 — capture isolated boundary snapshot AFTER playOnAfterVictory/saveReload so resuming enters round + 1
    // with the exact same state and observer context as uninterrupted play.
    if (options.onRoundBoundary && (!captureRoundsSet || captureRoundsSet.has(round + 1))) {
      const boundaryStart = now();
      options.onRoundBoundary({
        afterRound: round + 1,
        state: structuredClone(state),
        context: snapshotReplayContext(),
      });
      if (timing) observerMs += now() - boundaryStart;
    }
    if (timing) metrics.observerDurationsMs.push(observerMs);
  }
  const loopElapsedMs = timing ? now() - startedAt : 0;
  // Every round's input was checked as it entered its round; the final state has not entered one.
  // A failure from here on is about the campaign, and its last round is the one to look at.
  const postLoopStart = now();
  assertPlainSaveData(state, options.seed, false);
  Object.assign(metrics, modernForceMetrics(state));
  // `lateEraForceAssertions` defaults on with `lateEra`; the long-horizon Era-9 scenario turns it off.
  if (lateEra && (options.lateEraForceAssertions ?? true)) {
    assertLateEraForce(state, options.seed);
    for (const [civId, share] of Object.entries(metrics.modernUnitShareByCiv)) {
      if (share < 0.6) {
        const deployed = state.civilizations[civId]?.units
          .map(unitId => state.units[unitId]?.type)
          .filter(Boolean)
          .join(', ');
        throw new Error(
          `${options.seed}: ${civId} modern combat share ${share} is below 0.6 (${deployed})`,
        );
      }
    }
  }
  const postLoopChecksMs = timing ? now() - postLoopStart : 0;
  metrics.roundRange = metrics.turns > 0
    ? { start: startRound + 1, end: startRound + metrics.turns }
    : { start: 0, end: 0 };
  if (timing) {
    metrics.worldgenMs = worldgenMs;
    metrics.fixtureSetupMs = fixtureSetupMs;
    metrics.postLoopChecksMs = postLoopChecksMs;
    metrics.elapsedMs = loopElapsedMs;
    metrics.totalCampaignWallMs = (now() - campaignStart) + (options.snapshotRestoreMs ?? 0);
  }
  return {
    metrics,
    termination: {
      reason: terminationReason,
      roundsCompleted: metrics.turns,
      winner: state.winner ?? null,
      gameOverReason: state.gameOverReason ?? null,
      playedOnAfterVictory,
    },
    saveReloadRounds,
    finalState: state,
  };
}

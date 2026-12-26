import { draftOf } from '@/kernel/immutability';
import type { AirBaseRef, GameState, HexCoord, Unit, WorkerActionType } from './ai-perception';
import type { KnownMap } from '@/systems/actor-perception';
import type { AIStrategicPlan } from '@/core/types/ai';
import type { AIOperationalRouting } from './ai-operational-routing';
import type { AIThreatMap } from './ai-threat-map';
import { getObservedUnitForViewer } from '@/systems/viewer-intel';
import { estimateCombatEraForViewer } from '@/systems/era-resolution';
import { resolveUnitVsUnitAttack } from '@/systems/attack-targeting';
import { applyCombatOutcomeToState } from '@/systems/combat-reward-system';
import { forecastExpectedCombatResult } from '@/systems/battle-forecast';
import { buildObservedCombatContext } from '@/systems/combat-context';
import { resolveMajorCityCapture } from '@/systems/city-capture-system';
import { collectUsedCityNames } from '@/systems/city-name-system';
import { foundCity } from '@/systems/city-system';
import { canFoundCityAt } from '@/systems/city-territory-system';
import { hexKey } from '@/kernel/hex-utils';
import { performEstablishOutpost } from '@/systems/resource-acquisition-system';
import {
  detachCargoForEmbarkedAssault,
  loadUnitOntoTransport,
  syncTransportCargoPositions,
  getEmbarkedAssaultTarget,
  unloadUnitFromTransport,
} from '@/systems/transport-system';
import { applyWorkerAction } from '@/systems/worker-action-system';
import { executeAirAssault, executeParadrop } from '@/systems/airborne-system';
import { resolveAirStrike, resolveReconMission, resolvePatrolMission, rebaseAircraft, startIntercept } from '@/systems/air-operations-system';
import { resolveUnitCityBombardment } from '@/systems/city-bombardment-system';
import { applyCampDestructionAtTarget } from '@/systems/barbarian-system';
import { removeUnits } from '@/systems/unit-removal-system';

export type AITacticalAction =
  | { kind: 'attack'; unitId: string; targetUnitId: string }
  | { kind: 'bombard-city'; unitId: string; cityId: string }
  | { kind: 'embarked-attack'; unitId: string; targetUnitId: string }
  | { kind: 'air-strike'; unitId: string; target: HexCoord }
  | { kind: 'air-recon'; unitId: string; target: HexCoord }
  | { kind: 'air-intercept'; unitId: string }
  | { kind: 'air-rebase'; unitId: string; base: AirBaseRef }
  | { kind: 'capture-city'; unitId: string; cityId: string }
  | { kind: 'assault-camp'; unitId: string; campId: string }
  | { kind: 'move'; unitId: string; destination: HexCoord }
  | { kind: 'withdraw'; unitId: string; destination: HexCoord }
  | { kind: 'found-city'; unitId: string; destination: HexCoord }
  | { kind: 'establish-outpost'; unitId: string }
  | { kind: 'worker-action'; unitId: string; action: WorkerActionType }
  | { kind: 'load'; unitId: string; transportId: string }
  | { kind: 'unload'; unitId: string; destination: HexCoord }
  | { kind: 'paradrop'; unitId: string; destination: HexCoord }
  | { kind: 'air-assault'; unitId: string; destination: HexCoord }
  | { kind: 'patrol'; unitId: string; center: HexCoord }
  | { kind: 'rest'; unitId: string }
  | { kind: 'hold'; unitId: string };

export interface AITacticalContext {
  state: GameState;
  /** `unitNeedsShipping` answers for this `plan`, per state and unit; only for states not written meanwhile. */
  shippingAnswers?: WeakMap<GameState, WeakMap<Unit, boolean>>;
  actorId: string;
  plan: AIStrategicPlan;
  assignedUnitIds: readonly string[];
  allowOffensiveActions?: boolean;
  routing?: AIOperationalRouting;
  /**
   * #1934: where the shipping question gets the actor's known map for a state. A known map depends only on the
   * state and the actor, so it may be reused only while that state cannot change: within one ranking call, and
   * across a lookahead whose scratch states are never written after they are made (`chooseTacticalSequence`, which
   * reads the routing cache). Never reuse one for a state that is updated in place.
   */
  shippingKnownMap?: KnownMapSource;
  /** #2307: the enemy's reach, worked out once for a ranking call or a whole look-ahead. */
  threats?: AIThreatMap;
}

export type KnownMapSource = (state: GameState) => KnownMap;

export function observedDefender(state: GameState, actorId: string, unitId: string): Unit | undefined {
  const unit = state.units[unitId];
  return unit && getObservedUnitForViewer(state, actorId, unit);
}

/**
 * Constant bookkeeping seed passed to `applyCombatOutcomeToState` during scratch lookahead only (#1956).
 * Never derived from `state.gameId` or `deterministicCombatSeed`, so tactical lookahead cannot peek at
 * or correlate with future combat RNG.
 */
const PREDICTED_COMBAT_REWARD_SEED = 1;

type UnitRecordAction = Extract<AITacticalAction, { kind: 'move' | 'withdraw' | 'rest' | 'hold' }>;

/**
 * #1934: the actions that only replace unit records. They copy the unit table and share everything else with
 * `state` instead of cloning the whole world, which was most of the lookahead's cost. Nothing is written in place:
 * each changed unit gets a new record.
 */
function predictUnitRecordAction(state: GameState, action: UnitRecordAction): GameState {
  const units = { ...state.units };
  const next: GameState = { ...state, units };
  const unit = units[action.unitId];
  if (!unit) return next;
  switch (action.kind) {
    case 'move':
    case 'withdraw':
      units[unit.id] = {
        ...unit,
        position: { ...action.destination },
        hasMoved: true,
        movementPointsLeft: 0,
      };
      return unit.cargoUnitIds?.length
        ? syncTransportCargoPositions(next, unit.id)
        : next;
    case 'rest':
      units[unit.id] = {
        ...unit,
        isResting: true,
        hasActed: true,
        movementPointsLeft: 0,
      };
      return next;
    case 'hold':
      units[unit.id] = { ...unit, hasActed: true };
      return next;
  }
}

/**
 * The predicted unit-vs-unit attack, without a whole-state copy (#1934): legality, the roll and
 * `applyCombatOutcomeToState` all leave their input as it was, so the prediction shares unchanged parts with `state`.
 */
function predictUnitAttack(
  state: GameState,
  context: AITacticalContext,
  action: Extract<AITacticalAction, { kind: 'attack' }>,
): GameState {
  const unit = state.units[action.unitId];
  if (!unit) return state;
  const defender = observedDefender(state, context.actorId, action.targetUnitId);
  if (!defender) return state;
  if (!resolveUnitVsUnitAttack(state, unit, defender, { viewerId: context.actorId, requireVisibility: true }).ok) return state;
  const result = forecastExpectedCombatResult(
    unit,
    defender,
    state.map,
    buildObservedCombatContext(state, context.actorId, unit, defender),
    estimateCombatEraForViewer(state, context.actorId, defender.owner),
    state,
  );
  return applyCombatOutcomeToState(state, result, PREDICTED_COMBAT_REWARD_SEED).state;
}

/**
 * Applies one chosen action to a scratch state for lookahead scoring; it never touches authoritative state.
 * The result may share unchanged parts with `state` (#1934), so treat both as read-only.
 * The attack cases run the SAME legality the real executors run (ai-major-turn), so a prediction can never
 * resolve a fight the real turn would refuse (#1219): an illegal attack leaves the scratch state unchanged,
 * like every `ok:false` executor in this switch.
 */
export function applyPredictedAction(
  state: GameState,
  context: AITacticalContext,
  action: AITacticalAction,
): GameState {
  if (action.kind === 'move' || action.kind === 'withdraw' || action.kind === 'rest' || action.kind === 'hold') {
    return predictUnitRecordAction(state, action);
  }
  if (action.kind === 'attack') return predictUnitAttack(state, context, action);
  const unit = state.units[action.unitId];
  if (!unit) return state;
  switch (action.kind) {
    case 'air-recon': {
      const result = resolveReconMission(state, action.unitId, action.target);
      return result.ok ? result.state : state;
    }
    case 'air-intercept': {
      const result = startIntercept(state, action.unitId);
      return result.ok ? result.state : state;
    }
    case 'air-rebase': {
      const result = rebaseAircraft(state, action.unitId, action.base);
      return result.ok ? result.state : state;
    }
    case 'air-strike': {
      const result = resolveAirStrike(state, action.unitId, action.target, 'predict-unintercepted');
      return result.ok ? result.state : state;
    }
    case 'bombard-city': {
      const result = resolveUnitCityBombardment(state, {
        attackerUnitId: action.unitId,
        cityId: action.cityId,
        source: 'ai',
      });
      return result.ok ? result.state : state;
    }
    case 'embarked-attack': {
      const defender = observedDefender(state, context.actorId, action.targetUnitId);
      if (!defender) return state;
      const embarked = getEmbarkedAssaultTarget(state, unit.id, defender.position, { viewerId: context.actorId, requireVisibility: true });
      if (!embarked.ok || embarked.targetType !== 'unit' || embarked.targetUnitId !== defender.id) return state;
      const detached = detachCargoForEmbarkedAssault(state, action.unitId);
      if (!detached.ok) return state;
      if (!resolveUnitVsUnitAttack(detached.state, detached.attacker, defender, { viewerId: context.actorId, requireVisibility: true }).ok) return state;
      const result = forecastExpectedCombatResult(
        detached.attacker,
        defender,
        detached.state.map,
        buildObservedCombatContext(detached.state, context.actorId, detached.attacker, defender, { amphibiousAssault: true }),
        estimateCombatEraForViewer(detached.state, context.actorId, defender.owner),
        detached.state,
      );
      return applyCombatOutcomeToState(detached.state, result, PREDICTED_COMBAT_REWARD_SEED).state;
    }
    case 'capture-city': {
      const city = state.cities[action.cityId];
      if (!city) return state;
      if (unit.transportId) {
        const detached = detachCargoForEmbarkedAssault(state, unit.id);
        if (!detached.ok) return state;
        return applyPredictedAction(detached.state, context, action);
      }
      const movedState: GameState = {
        ...state,
        units: {
          ...state.units,
          [unit.id]: {
            ...unit,
            position: { ...city.position },
            hasMoved: true,
            hasActed: true,
            movementPointsLeft: 0,
          },
        },
      };
      return resolveMajorCityCapture(
        movedState,
        city.id,
        context.actorId,
        'occupy',
        movedState.turn,
      ).state;
    }
    case 'assault-camp': {
      const camp = state.barbarianCamps[action.campId];
      if (!camp) return state;
      const actedState: GameState = {
        ...state,
        units: {
          ...state.units,
          [unit.id]: { ...unit, hasMoved: true, hasActed: true, movementPointsLeft: 0 },
        },
      };
      return applyCampDestructionAtTarget(actedState, context.actorId, camp.position, actedState.turn).state;
    }
    case 'load': {
      const result = loadUnitOntoTransport(state, action.unitId, action.transportId);
      return result.ok ? result.state : state;
    }
    case 'unload': {
      const result = unloadUnitFromTransport(
        state,
        unit.transportId ?? '',
        action.unitId,
        action.destination,
      );
      return result.ok ? result.state : state;
    }
    case 'paradrop': {
      const result = executeParadrop(state, action.unitId, action.destination);
      return result.ok ? result.state : state;
    }
    case 'air-assault': {
      const result = executeAirAssault(state, action.unitId, action.destination);
      return result.ok ? result.state : state;
    }
    case 'patrol': {
      const result = resolvePatrolMission(state, action.unitId, action.center);
      return result.ok ? result.state : state;
    }
    case 'found-city': {
      const civ = state.civilizations[context.actorId];
      if (!civ || !canFoundCityAt(state, action.destination)) return state;
      const idCounters = draftOf(state.idCounters);
      const city = foundCity(
        context.actorId,
        action.destination,
        state.map,
        idCounters,
        {
          civType: civ.civType,
          civName: civ.name,
          usedNames: collectUsedCityNames(state),
          completedTechs: civ.techState.completed,
        },
      );
      const tiles = { ...state.map.tiles };
      for (const coord of city.ownedTiles) {
        const key = hexKey(coord);
        const tile = tiles[key];
        if (tile) tiles[key] = { ...tile, owner: context.actorId };
      }
      const next: GameState = {
        ...state,
        idCounters,
        map: { ...state.map, tiles },
        cities: { ...state.cities, [city.id]: city },
        civilizations: {
          ...state.civilizations,
          [context.actorId]: {
            ...civ,
            cities: [...civ.cities, city.id],
          },
        },
      };
      return removeUnits(next, [unit.id], { reason: 'consumed' }).state;
    }
    case 'establish-outpost':
      return performEstablishOutpost(state, unit.id);
    case 'worker-action': {
      const result = applyWorkerAction(state, unit.id, action.action);
      return result.ok ? result.state : state;
    }
  }
}

/** `ask`, once per state and unit when the context keeps answers: the shipping question reads no destination. */
export function shippingAnswer(context: AITacticalContext, unit: Unit, ask: () => boolean): boolean {
  let byUnit = context.shippingAnswers?.get(context.state);
  if (!byUnit) context.shippingAnswers?.set(context.state, byUnit = new WeakMap());
  let answer = byUnit?.get(unit);
  if (answer === undefined) {
    answer = ask();
    byUnit?.set(unit, answer);
  }
  return answer;
}

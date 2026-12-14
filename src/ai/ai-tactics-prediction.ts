import type { AirBaseRef, GameMap, GameState, HexCoord, Unit, WorkerActionType } from './ai-perception';
import type { AIStrategicPlan } from '@/core/types/ai';
import type { AIOperationalRouting } from './ai-operational-routing';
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
import { hexKey } from '@/systems/hex-utils';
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
}

export type KnownMapSource = (state: GameState) => GameMap;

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
  const next = structuredClone(state);
  const unit = next.units[action.unitId];
  if (!unit) return next;
  switch (action.kind) {
    case 'air-recon': {
      const result = resolveReconMission(next, action.unitId, action.target);
      return result.ok ? result.state : next;
    }
    case 'air-intercept': {
      const result = startIntercept(next, action.unitId);
      return result.ok ? result.state : next;
    }
    case 'air-rebase': {
      const result = rebaseAircraft(next, action.unitId, action.base);
      return result.ok ? result.state : next;
    }
    case 'air-strike': {
      const result = resolveAirStrike(next, action.unitId, action.target, 'predict-unintercepted');
      return result.ok ? result.state : next;
    }
    case 'bombard-city': {
      const result = resolveUnitCityBombardment(next, {
        attackerUnitId: action.unitId,
        cityId: action.cityId,
        source: 'ai',
      });
      return result.ok ? result.state : next;
    }
    case 'embarked-attack': {
      const defender = observedDefender(next, context.actorId, action.targetUnitId);
      if (!defender) return next;
      const embarked = getEmbarkedAssaultTarget(next, unit.id, defender.position, { viewerId: context.actorId, requireVisibility: true });
      if (!embarked.ok || embarked.targetType !== 'unit' || embarked.targetUnitId !== defender.id) return next;
      const detached = detachCargoForEmbarkedAssault(next, action.unitId);
      if (!detached.ok) return next;
      if (!resolveUnitVsUnitAttack(detached.state, detached.attacker, defender, { viewerId: context.actorId, requireVisibility: true }).ok) return next;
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
      const city = next.cities[action.cityId];
      if (!city) return next;
      if (unit.transportId) {
        const detached = detachCargoForEmbarkedAssault(next, unit.id);
        if (!detached.ok) return next;
        return applyPredictedAction(detached.state, context, action);
      }
      next.units[unit.id] = {
        ...unit,
        position: { ...city.position },
        hasMoved: true,
        hasActed: true,
        movementPointsLeft: 0,
      };
      return resolveMajorCityCapture(
        next,
        city.id,
        context.actorId,
        'occupy',
        next.turn,
      ).state;
    }
    case 'assault-camp': {
      const camp = next.barbarianCamps[action.campId];
      if (!camp) return next;
      next.units[unit.id] = { ...unit, hasMoved: true, hasActed: true, movementPointsLeft: 0 };
      return applyCampDestructionAtTarget(next, context.actorId, camp.position, next.turn).state;
    }
    case 'load': {
      const result = loadUnitOntoTransport(next, action.unitId, action.transportId);
      return result.ok ? result.state : next;
    }
    case 'unload': {
      const result = unloadUnitFromTransport(
        next,
        unit.transportId ?? '',
        action.unitId,
        action.destination,
      );
      return result.ok ? result.state : next;
    }
    case 'paradrop': {
      const result = executeParadrop(next, action.unitId, action.destination);
      return result.ok ? result.state : next;
    }
    case 'air-assault': {
      const result = executeAirAssault(next, action.unitId, action.destination);
      return result.ok ? result.state : next;
    }
    case 'patrol': {
      const result = resolvePatrolMission(next, action.unitId, action.center);
      return result.ok ? result.state : next;
    }
    case 'found-city': {
      const civ = next.civilizations[context.actorId];
      if (!civ || !canFoundCityAt(next, action.destination)) return next;
      const city = foundCity(
        context.actorId,
        action.destination,
        next.map,
        next.idCounters,
        {
          civType: civ.civType,
          civName: civ.name,
          usedNames: collectUsedCityNames(next),
          completedTechs: civ.techState.completed,
        },
      );
      next.cities[city.id] = city;
      next.civilizations[context.actorId] = {
        ...civ,
        cities: [...civ.cities, city.id],
      };
      for (const coord of city.ownedTiles) {
        const key = hexKey(coord);
        const tile = next.map.tiles[key];
        if (tile) next.map.tiles[key] = { ...tile, owner: context.actorId };
      }
      return removeUnits(next, [unit.id], { reason: 'consumed' }).state;
    }
    case 'establish-outpost':
      return performEstablishOutpost(next, unit.id);
    case 'worker-action': {
      const result = applyWorkerAction(next, unit.id, action.action);
      return result.ok ? result.state : next;
    }
  }
}


import type { EventBus } from '@/kernel/event-bus';
import {
  executeBeastUnitAttack,
  executeMinorCivScuffleAttack,
  executeStampedeTrampleAttack,
  executeStandardUnitAttack,
  type UnitAttackExecutionResult,
} from './unit-attack-execution';

type PortGameState = Parameters<typeof executeStandardUnitAttack>[0];

export type CombatPortActor =
  | Readonly<{ kind: 'human'; civId: string }>
  | Readonly<{ kind: 'ai'; civId: string }>
  | Readonly<{ kind: 'automation'; civId: string }>
  | Readonly<{ kind: 'world' }>;

export type WorldCombatRule = 'beast' | 'stampede-trample' | 'minor-civ-scuffle';

export interface CombatPortAttackRequest {
  readonly actor: CombatPortActor;
  readonly attackerId: string;
  readonly targetUnitId: string;
  readonly embarkedAssault?: boolean;
  readonly worldRule?: WorldCombatRule;
  readonly stampedeTargetCivId?: string;
  readonly bus?: EventBus;
  /** Defaults to true; pirates defer `combat:resolved` to the end of their round phase. */
  readonly emitCombatResolved?: boolean;
}

/**
 * Typed dispatch port injected from engine/application layers into Layer-1 domain/systems
 * orchestrators (#2462 M2.3) so barbarians, rebels, minor civs, pirates, and crises route every
 * unit-target attack through `dispatchCommand` without violating `architecture/layers.mjs`.
 */
export interface CombatCommandPort {
  dispatchAttackTarget(state: PortGameState, request: CombatPortAttackRequest): UnitAttackExecutionResult;
}

export const fallbackCombatCommandPort: CombatCommandPort = {
  dispatchAttackTarget(state, request) {
    if (request.actor.kind === 'world') {
      if (request.worldRule === 'beast') {
        return executeBeastUnitAttack(state, {
          attackerId: request.attackerId,
          targetUnitId: request.targetUnitId,
          bus: request.bus,
          emitCombatResolved: request.emitCombatResolved,
        });
      }
      if (request.worldRule === 'stampede-trample') {
        if (!request.stampedeTargetCivId) {
          return { ok: false, reason: 'invalid-world-rule', message: 'stampedeTargetCivId is required.' };
        }
        return executeStampedeTrampleAttack(state, {
          attackerId: request.attackerId,
          targetUnitId: request.targetUnitId,
          targetCivId: request.stampedeTargetCivId,
        });
      }
      if (request.worldRule === 'minor-civ-scuffle') {
        return executeMinorCivScuffleAttack(state, {
          attackerId: request.attackerId,
          targetUnitId: request.targetUnitId,
          bus: request.bus,
        });
      }
      return executeStandardUnitAttack(state, {
        attackerId: request.attackerId,
        targetUnitId: request.targetUnitId,
        requireVisibility: false,
        bus: request.bus,
        emitCombatResolved: request.emitCombatResolved,
      });
    }
    return executeStandardUnitAttack(state, {
      attackerId: request.attackerId,
      targetUnitId: request.targetUnitId,
      viewerId: request.actor.civId,
      requireVisibility: true,
      embarkedAssault: request.embarkedAssault,
      bus: request.bus,
      emitCombatResolved: request.emitCombatResolved,
    });
  },
};

import { applyCitySiegeOutcome } from './city-siege-outcome';
import type { CombatCommandPort } from './combat-command-port';
import {
  executeBeastUnitAttack,
  executeMinorCivScuffleAttack,
  executeStampedeTrampleAttack,
  executeStandardUnitAttack,
} from './unit-attack-execution';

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
  applyCitySiegeOutcome(state, cityId, result) {
    return applyCitySiegeOutcome(state, cityId, result);
  },
};

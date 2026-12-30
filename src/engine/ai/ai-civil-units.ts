import { hexKey } from '@/kernel/hex-utils';
import { isAtWar } from '@/domain/civs';
import { canPillageTile } from '@/systems/pillage-system';
import { chooseAiBoon } from '@/systems/religion-system';
import { UNIT_DEFINITIONS } from '@/domain/roster';
import { dispatchEngineCrisisChoice, dispatchEngineMove, dispatchEngineUnitAction } from '@/engine/commands';
import { isWorkerBusy } from '@/domain/units';
import { getCrisisRestoreAssignments } from './ai-crisis-response';
import { chooseMissionaryStep } from './ai-missionaries';
import { ownCiv, type AITurn, type AITurnStep, type GameState, type Unit, type UnitHolder } from './ai-turn-agenda';
import { processWorkerDevelopment } from './ai-worker-development';

/** Boon choice (#591 MR4) is administrative: a religion founded but boonless decides at once. */
export function chooseReligionBoon(state: GameState, { civId }: AITurn): GameState {
  let next = state;
  const ownReligion = Object.values(next.religions ?? {}).find(r => r.ownerCivId === civId);
  if (ownReligion && ownReligion.boon === undefined) {
    const chosen = dispatchEngineCrisisChoice(next, {
      actor: { kind: 'ai', civId },
      choice: { kind: 'choose-religion-boon', religionId: ownReligion.id, boon: chooseAiBoon(next, civId) },
    });
    if (chosen.ok) next = chosen.state;
  }
  return next;
}

// Catastrophe restoration (#526 MR4) is likewise administrative rather than
// plan-driven — no AIStrategicPlan ever declares a 'worker' required role
// (frontline/ranged/capture/resource-expedition/naval-combat only), so a
// worker is never pulled into assignedUnitIds and never reaches
// processMajorCivStrategicTurn's tactical dispatch. Idle workers assigned by
// getCrisisRestoreAssignments move toward their tile (via the canonical
// executeUnitMove helper) and, once there, restore it via applyWorkerAction
// — the same mutation the human restore_land UI flow calls.
export function directWorkers(state: GameState, { civId, bus, units }: AITurn): GameState {
  let next = state;
  const crisisRestoreAssignments = getCrisisRestoreAssignments(next, civId)
    .filter(({ workerUnitId }) => units.holderOf(workerUnitId) === 'worker');
  const crisisRestoreWorkerIds = new Set(crisisRestoreAssignments.map(assignment => assignment.workerUnitId));
  for (const assignment of crisisRestoreAssignments) {
    const worker = next.units[assignment.workerUnitId];
    if (!worker || worker.hasActed || worker.transportId || isWorkerBusy(next, worker.id)) continue;
    const tile = next.map.tiles[assignment.tileKey];
    if (!tile) continue;
    if (hexKey(worker.position) === assignment.tileKey) {
      const result = dispatchEngineUnitAction(next, {
        actor: { kind: 'ai', civId },
        action: { kind: 'worker-action', unitId: worker.id, action: 'restore_land' },
        bus,
      });
      if (result.ok) next = result.state;
    } else if (worker.movementPointsLeft > 0 && assignment.nextStep) {
      const movement = dispatchEngineMove(next, { actor: { kind: 'ai', civId }, unitId: worker.id, to: assignment.nextStep, bus });
      if (movement.ok) next = movement.state;
    }
  }

  // Workers are administrative: strategic military plans have no worker role.
  // Crisis dispatch keeps first access; ordinary development plans worthwhile
  // destinations and reserves each site once, while preserving busy construction.
  return processWorkerDevelopment(next, civId, bus, new Set([
    ...crisisRestoreWorkerIds, ...ownCiv(next, civId).units.filter(id => units.holderOf(id) !== 'worker'),
  ]));
}

// #592 MR5: missionary dispatch is administrative, same rationale as worker dispatch
// above — 'missionary' has no AIStrategicPlan required role and no COMPATIBLE_ROLES
// fallback in ai-unit-assignment.ts, so it never reaches processMajorCivStrategicTurn's
// tactical dispatch. Idle missionaries move toward the highest-priority eligible target
// (own cities not yet following the civ's own faith first, then friendly minor-civ
// cities) and preach once in range — mirroring the worker move-then-act pattern above.
export function sendMissionaries(state: GameState, { civId, bus, units }: AITurn): GameState {
  let next = state;
  const civ = ownCiv(next, civId);
  if (!Object.values(next.religions ?? {}).some(r => r.ownerCivId === civId)) return next;
  const idleMissionaries = civ.units
    .map(id => next.units[id])
    .filter((unit): unit is Unit =>
      !!unit
      && units.holderOf(unit.id) === 'missionary'
      && !unit.hasActed);

  for (const missionary of idleMissionaries) {
    const current = next.units[missionary.id];
    if (!current || current.hasActed) continue;

    const step = chooseMissionaryStep(next, civId, current.id);
    if (step?.kind === 'preach') {
      const result = dispatchEngineUnitAction(next, {
        actor: { kind: 'ai', civId },
        action: { kind: 'preach', unitId: current.id, cityId: step.cityId },
        bus,
      });
      if (result.ok) next = result.state;
    } else if (step) {
      const movement = dispatchEngineMove(next, { actor: { kind: 'ai', civId }, unitId: current.id, to: step.to, bus });
      if (movement.ok) next = movement.state;
    }
  }
  return next;
}

/** #541 / #1901: raiders nobody has a use for pillage before exploration moves them off the tile. */
export const pillageWithIdleUnits: AITurnStep = (state, turn) => pillageUnderfoot(state, turn, ['raider']);

/** Whoever has fought or marched and can still act pillages where it ended up. */
export const pillageAfterFighting: AITurnStep = (state, turn) =>
  pillageUnderfoot(state, turn, ['raider', 'plan', 'army', 'escort', 'home-guard']);

function pillageUnderfoot(
  state: GameState, { civId, bus, units }: AITurn, holders: readonly UnitHolder[],
): GameState {
  let next = state;
  const currentCiv = next.civilizations[civId];
  if (!currentCiv) return next;
  const candidates = currentCiv.units
    .map(id => next.units[id])
    .filter((unit): unit is Unit =>
      !!unit
      && !unit.hasActed
      && !unit.transportId
      && UNIT_DEFINITIONS[unit.type].strength > 0
    );
  for (const unit of candidates) {
    const current = next.units[unit.id];
    if (!current || current.hasActed || current.transportId) continue;
    const tile = next.map.tiles[hexKey(current.position)];
    if (!tile) continue;
    if (tile.owner && !isAtWar(currentCiv.diplomacy, tile.owner)) continue;
    if (!canPillageTile(tile, civId)) continue;
    if (units.claim([current.id], 'raider').length === 0 && !holders.includes(units.holderOf(current.id) ?? 'raider')) continue;
    const result = dispatchEngineUnitAction(next, {
      actor: { kind: 'ai', civId },
      action: { kind: 'pillage', unitId: current.id },
      bus,
    });
    if (result.ok) next = result.state;
  }
  return next;
}

import { EventBus } from '@/kernel/event-bus';
import type { GameState, Unit } from '@/core/types';
import { applyAutoExploreOrder } from '@/domain/units/auto-explore.commands';
import { chooseAutoExploreMove } from '@/domain/units/auto-explore.queries';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { advanceJourney } from '@/domain/units/journey.commands';
import { planJourneyPath } from '@/domain/units/journey.queries';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import type { CorpusActionFamily } from './corpus-action-families';

// Walk the seat's roster. The runner independently checks coverage against the unit table.
function walkers(state: GameState, actor: string): Unit[] {
  return (state.civilizations[actor]?.units ?? []).flatMap(id => {
    const unit = state.units[id];
    return unit && !unit.transportId && !unit.airBase ? [unit] : [];
  });
}

function armed(state: GameState, unit: Unit, automation: Unit['automation']): GameState {
  return deepFreeze({ ...state, units: { ...state.units, [unit.id]: { ...unit, automation } } });
}

export const autoExplore: CorpusActionFamily = {
  family: 'Auto-explore',
  probes: (state, actor) => walkers(state, actor).map(unit => {
    const input = armed(state, unit, { mode: 'auto-explore', startedTurn: state.turn, lastTargets: [] });
    const order = chooseAutoExploreMove(input, unit.id);
    return {
      walkerId: unit.id,
      label: actor + ' explores with ' + unit.id,
      offered: order !== null,
      execute: () => {
        const result = applyAutoExploreOrder(input, unit.id, { bus: new EventBus() });
        if (!result) throw new Error('active exploration order ignored');
        const after = result.state.units[unit.id];
        if (!order && (!after || after.automation || hexKey(after.position) !== hexKey(unit.position))) {
          throw new Error('trapped explorer must stop in place');
        }
        if (result.ok && order && (!after || hexKey(after.position) !== hexKey(order.to))) {
          throw new Error('explorer missed preview');
        }
        return result;
      },
    };
  }),
};

export const journeys: CorpusActionFamily = {
  family: 'Journey / automation orders',
  // Adjacent destinations isolate a single step. Longer detours can legitimately stop en route.
  probes: (state, actor) => walkers(state, actor).flatMap(unit =>
    mapNeighbors(state.map, unit.position).flatMap(destination => {
      const path = planJourneyPath(state, unit, destination, new Set());
      if (path && path.length !== 2) return [];
      const input = armed(state, unit, { mode: 'journey', destination });
      const preview = resolveUnitMoveIntent(input, unit.id, destination, { actor: 'automation', civId: actor });
      return [{
        walkerId: unit.id,
        label: actor + ' sends ' + unit.id + ' to ' + hexKey(destination),
        offered: !!path && preview.ok,
        execute: () => {
          const next = advanceJourney(input, unit.id, destination, actor, state.civilizations[actor]?.techState.completed ?? [], new EventBus());
          const walker = next.units[unit.id];
          if (!walker) throw new Error('journey lost its walker');
          const arrived = hexKey(walker.position) === hexKey(destination);
          if (arrived && walker.automation) throw new Error('arrival left an active journey');
          if (!path && walker.automation) throw new Error('unreachable journey stayed active');
          if (!arrived && hexKey(walker.position) !== hexKey(unit.position)) throw new Error('unexpected detour');
          if (path && unit.movementPointsLeft <= 0 && !walker.automation) throw new Error('spent walker lost its order');
          return { ok: arrived, state: next };
        },
      }];
    })),
};

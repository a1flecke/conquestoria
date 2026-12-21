import { EventBus } from '@/core/event-bus';
import type { GameState, Unit } from '@/core/types';
import { applyAutoExploreOrder, chooseAutoExploreMove } from '@/systems/auto-explore-system';
import { hexKey, mapNeighbors } from '@/systems/hex-utils';
import { deepFreeze } from '@/systems/published-state-freeze';
import { advanceJourney, planJourneyPath } from '@/systems/unit-journey';
import { resolveUnitMoveIntent } from '@/systems/unit-movement-system';
import type { CorpusActionFamily } from './corpus-action-families';

// Sample a ready and a spent unit per seat. Each probe starts with its own frozen standing order.
function walkers(state: GameState, actor: string): Unit[] {
  const units = Object.values(state.units).filter(u => u.owner === actor && !u.transportId && !u.airBase);
  return [true, false].flatMap(ready => units.filter(u => (u.movementPointsLeft > 0 && !u.hasActed) === ready).slice(0, 1));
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

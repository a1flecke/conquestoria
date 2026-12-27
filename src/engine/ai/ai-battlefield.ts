/**
 * #2308: what a civilization knows of the fight while its turn goes on: the enemies in view, those it remembers, and how
 * dangerous each tile is. Everything is worked out once for a board, and again only when an order has changed it.
 */
import type { GameState, Unit } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import type { MajorCivPerception } from '@/systems/actor-perception';
import { UNIT_DEFINITIONS } from '@/systems/unit-definitions';
import type { BattleContext } from './ai-assault';
import { createKillMatrix, type KillMatrix } from './ai-kill-matrix';
import { rememberedFoes, seenFoes } from './ai-known-foes';
import type { AIOperationalRouting } from './ai-operational-routing';
import { createThreatMap, type AIThreatMap } from './ai-threat-map';

export interface Battlefield {
  /** Every blow forecast this turn. */
  readonly matrix: KillMatrix;
  contextFor(state: GameState): BattleContext;
  /** Hostile units in view. */
  foesIn(state: GameState): readonly Unit[];
  /** The enemies that can fight: all in view, and those on land that have gone out of it. */
  fightersIn(state: GameState): readonly Unit[];
}

export function createBattlefield(actorId: string, perception: MajorCivPerception, routing: AIOperationalRouting): Battlefield {
  const inView = new WeakMap<GameState, readonly Unit[]>();
  const foesIn = (state: GameState): readonly Unit[] => {
    let foes = inView.get(state);
    if (!foes) inView.set(state, foes = seenFoes(state, actorId));
    return foes;
  };
  const outOfView = (state: GameState): Unit[] => rememberedFoes(state, actorId, perception.units, foesIn(state));

  // The threat map follows losses by itself. An enemy that comes into view, or is somewhere else, needs a new one.
  let threats: AIThreatMap | undefined;
  let mapped = new Set<string>();
  const place = (foe: Unit): string => `${foe.id}@${hexKey(foe.position)}`;
  const contextFor = (state: GameState): BattleContext => {
    const places = foesIn(state).map(place);
    if (!threats || places.some(key => !mapped.has(key))) {
      mapped = new Set(places);
      threats = createThreatMap(state, actorId, routing, outOfView(state));
    }
    return { state, actorId, routing, threats };
  };
  return {
    matrix: createKillMatrix(actorId),
    foesIn,
    fightersIn: state => [
      ...foesIn(state).filter(foe => UNIT_DEFINITIONS[foe.type].strength > 0),
      ...outOfView(state).filter(foe => (UNIT_DEFINITIONS[foe.type].domain ?? 'land') === 'land'),
    ],
    contextFor,
  };
}

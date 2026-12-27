import type { AIStrategicPlan } from '@/core/types/ai';
import type { GameState } from './ai-perception';
import { isAtWar } from '@/systems/diplomacy-queries';
import { entryOf } from '@/systems/record-entry';
import { withMajorCiv } from '@/systems/civilization-liveness';

/** The declarer's own diplomatic history, beside the `war_declared` it explains. */
const OVERMATCHED_WAR_EVENT = 'overmatched_war_begun';

/**
 * #2210: notes in a civ's own history that the war it has just declared is the long-reach war on an overmatched rival
 * (`overmatched-rival`). The reach used to hang on the plan of the moment, so once a nearer war or a crisis took that
 * plan's place the war stayed declared and was never fought: ai-2's attack on the human in lh-standard-large fell from
 * 52 to -501. Unchanged when `plan`, the one the war was declared for, had another reason.
 */
export function rememberOvermatchedWar(
  state: GameState,
  civId: string,
  rivalId: string,
  plan: AIStrategicPlan | null | undefined,
): GameState {
  const civ = entryOf(state.civilizations, civId);
  if (!civ || !plan?.reasonCodes.includes('overmatched-rival')) return state;
  const event = { type: OVERMATCHED_WAR_EVENT, turn: state.turn, otherCiv: rivalId, weight: 1 };
  return withMajorCiv(state, civId, current => ({ ...current, diplomacy: { ...current.diplomacy, events: [...current.diplomacy.events, event] } }));
}

/** Whether `civId` is still in the war it began on an overmatched `rivalId`. Peace ends it; a later war is a new one. */
export function isOvermatchedWar(state: GameState, civId: string, rivalId: string): boolean {
  const diplomacy = entryOf(state.civilizations, civId)?.diplomacy;
  if (!diplomacy || !isAtWar(diplomacy, rivalId)) return false;
  const last = diplomacy.events
    .filter(event => event.otherCiv === rivalId && (event.type === OVERMATCHED_WAR_EVENT || event.type === 'peace_made'))
    .at(-1);
  return last?.type === OVERMATCHED_WAR_EVENT;
}

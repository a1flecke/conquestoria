import { workingStateOf, type WorkingState } from '@/core/working-state';
import type { GameSession } from '@/application/ports';
import type { GameState } from '@/core/types';

/**
 * Test setup that changes a session's state after the session exists. The published state is
 * deep-frozen in tests (#1996), so a fixture edits a clone and commits it, as production code must.
 * Returns the committed state.
 */
export function editSessionState(
  session: Pick<GameSession, 'getState' | 'commit'>,
  edit: (draft: WorkingState) => void,
): GameState {
  const draft = workingStateOf(session.getState());
  edit(draft);
  session.commit(draft);
  return session.getState();
}

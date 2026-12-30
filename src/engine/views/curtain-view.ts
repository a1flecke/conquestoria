import type { getObservedUnitForViewer } from '@/domain/visibility';
import { fnv1a32, streamSource } from '@/kernel/deterministic-hash';
import { freezePublishedState } from '@/kernel/published-state-freeze';
import type { CurtainView } from './player-view.types';

type GameState = Parameters<typeof getObservedUnitForViewer>[0];

const EMPTY_RECORD: Readonly<Record<string, never>> = Object.freeze({});
const EMPTY_ARRAY: readonly never[] = Object.freeze([]);

/**
 * Builds an immutable, serializable empty `CurtainView` for hot-seat transitions (#2468).
 * Contains only non-sensitive turn/handoff labels and zero map, actor, or outgoing-seat facts.
 */
export function buildCurtainView(state: GameState, incomingSeatId?: string | null): CurtainView {
  const playthroughId = state.playthroughId ?? null;
  const seatId = incomingSeatId ?? null;
  const incomingCiv = seatId !== null ? state.civilizations[seatId] : undefined;
  const incomingSeatName = incomingCiv ? incomingCiv.name : null;
  const scope = playthroughId ?? state.gameId ?? 'anonymous';
  const digest = fnv1a32(
    streamSource(['curtain', scope, state.turn, seatId ?? '', incomingSeatName ?? '']),
  ).toString(16).padStart(8, '0');

  return freezePublishedState<CurtainView>({
    kind: 'curtain',
    playthroughId,
    turn: state.turn,
    incomingSeatId: seatId,
    incomingSeatName,
    revisionKey: `curtain:${scope}:${digest}`,
    tiles: EMPTY_RECORD,
    knownCivs: EMPTY_RECORD,
    cities: EMPTY_RECORD,
    units: EMPTY_RECORD,
    knownResources: EMPTY_ARRAY,
  });
}

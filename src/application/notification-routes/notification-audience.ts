// src/application/notification-routes/notification-audience.ts
// #1250: THE audience authority for events whose recipients are derived from state rather than carried on
// the event (today: territory tile flips). Domain routers ask this module who may be told; none of them
// re-derives an audience. A leaf below every router.
import type { GameEvents, GameState } from '@/core/types';
import { getVisibility } from '@/domain/visibility';

export type TerritoryTileFlippedRoutingEvent =
  GameEvents['territory:tile-flipped'] & { type: 'territory:tile-flipped' };

type NotificationRoutingEvent = TerritoryTileFlippedRoutingEvent;

export function getNotificationTargetsForEvent(
  state: GameState,
  event: NotificationRoutingEvent,
): string[] {
  const targets = new Set<string>();
  const previousCiv = state.civilizations[event.previousOwner];
  if (previousCiv && !previousCiv.isEliminated) targets.add(event.previousOwner);
  const newCiv = state.civilizations[event.newOwner];
  if (newCiv && !newCiv.isEliminated) targets.add(event.newOwner);
  for (const [civId, civ] of Object.entries(state.civilizations)) {
    if (civ.isEliminated) continue;
    const visibility = getVisibility(civ.visibility, event.coord);
    if (visibility === 'visible' || visibility === 'fog') {
      targets.add(civId);
    }
  }
  return [...targets];
}

import type { GameState, HotSeatConfig, HotSeatPlayer } from '../../core/types';
import { getCivilizationLiveness } from '@/systems/civilization-liveness';

export function getHumanPlayers(config: HotSeatConfig): HotSeatPlayer[] {
  return config.players.filter(p => p.isHuman);
}

export function getAIPlayers(config: HotSeatConfig): HotSeatPlayer[] {
  return config.players.filter(p => !p.isHuman);
}

export function getNextPlayer(config: HotSeatConfig, currentSlotId: string): string {
  const humans = getHumanPlayers(config);
  const idx = humans.findIndex(p => p.slotId === currentSlotId);
  const next = idx === -1 ? humans[0] : humans[idx + 1] ?? humans[0];
  return next?.slotId ?? currentSlotId;
}

export function isRoundComplete(config: HotSeatConfig, currentSlotId: string): boolean {
  const humans = getHumanPlayers(config);
  return humans.at(-1)?.slotId === currentSlotId;
}

export function getActiveHumanPlayers(state: GameState): HotSeatPlayer[] {
  return (state.hotSeat?.players ?? []).filter(player => {
    if (!player.isHuman) return false;
    return getCivilizationLiveness(state, player.slotId).living;
  });
}

export function getNextActiveHumanPlayerId(
  state: GameState,
  currentSlotId: string,
): string | null {
  const configured = state.hotSeat?.players ?? [];
  const active = getActiveHumanPlayers(state);
  const first = active[0];
  if (!first) return null;
  const currentIndex = configured.findIndex(player => player.slotId === currentSlotId);
  const later = active.find(player =>
    configured.findIndex(candidate => candidate.slotId === player.slotId) > currentIndex,
  );
  return (later ?? first).slotId;
}

export function isActiveHumanRoundComplete(
  state: GameState,
  currentSlotId: string,
): boolean {
  const configured = state.hotSeat?.players ?? [];
  const currentIndex = configured.findIndex(player => player.slotId === currentSlotId);
  return !getActiveHumanPlayers(state).some(player =>
    configured.findIndex(candidate => candidate.slotId === player.slotId) > currentIndex,
  );
}

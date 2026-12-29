import type { GameState, HexCoord } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';

export type FriendlyUnitStackTap =
  | { kind: 'none' }
  | { kind: 'select-unit'; unitId: string }
  | { kind: 'open-stack-picker'; unitIds: string[] };

export interface FriendlyUnitStackTapCallbacks {
  onSelectUnit: (unitId: string) => void;
  onOpenStackPicker: (coord: HexCoord, unitIds: string[]) => void;
}

function getFriendlyUnitIdsAtHex(
  state: GameState,
  coord: HexCoord,
): string[] {
  const key = hexKey(coord);
  return Object.values(state.units)
    .filter(unit => unit.owner === state.currentPlayer
      && !unit.transportId
      && Number.isFinite(unit.health)
      && unit.health > 0
      && hexKey(unit.position) === key)
    .map(unit => unit.id)
    .sort((a, b) => a.localeCompare(b));
}

export function resolveFriendlyUnitStackTap(
  state: GameState,
  coord: HexCoord,
  // A lone friendly unit is selected whether or not it is already the selection; the stack picker ignores it too.
  _selectedUnitId: string | null,
): FriendlyUnitStackTap {
  const unitIds = getFriendlyUnitIdsAtHex(state, coord);
  const onlyUnitId = unitIds.at(0);
  if (onlyUnitId === undefined) return { kind: 'none' };
  if (unitIds.length > 1) return { kind: 'open-stack-picker', unitIds };
  return { kind: 'select-unit', unitId: onlyUnitId };
}

export function handleFriendlyUnitStackTap(
  state: GameState,
  coord: HexCoord,
  selectedUnitId: string | null,
  callbacks: FriendlyUnitStackTapCallbacks,
): boolean {
  const friendlyTap = resolveFriendlyUnitStackTap(state, coord, selectedUnitId);
  if (friendlyTap.kind === 'open-stack-picker') {
    callbacks.onOpenStackPicker(coord, friendlyTap.unitIds);
    return true;
  }
  if (friendlyTap.kind === 'select-unit') {
    callbacks.onSelectUnit(friendlyTap.unitId);
    return true;
  }
  return false;
}

import type { LandUnitWaterRecovery } from './water-recovery.queries';

export function getLandUnitWaterRecoveryPanelMessage(
  recovery: LandUnitWaterRecovery,
): string | null {
  if (recovery.kind === 'recoverable') {
    return 'This land unit is on water. Move to an amber land tile to return ashore.';
  }
  if (recovery.kind === 'blocked') {
    return 'This land unit is stranded on water. No land escape is currently reachable this turn.';
  }
  return null;
}

export function getLandUnitWaterRecoveryTapMessage(
  recovery: LandUnitWaterRecovery,
): string | null {
  if (recovery.kind === 'recoverable') {
    return 'Move this land unit to an amber land tile to return ashore; it cannot move to another water tile.';
  }
  if (recovery.kind === 'blocked') {
    return 'This land unit is stranded on water with no reachable land escape this turn.';
  }
  return null;
}

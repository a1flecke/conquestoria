import type { CombatResult, GameState, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import type { CombatSpyIdentifications } from '@/core/types/combat';
import { getCivilizationLiveness } from '@/domain/civs';
import { isSpyUnitType } from '@/domain/roster';
import { projectUnitForPlayer } from './apparent-units.queries';
import { isUnitConcealedFrom } from './concealment.queries';
import { getVisibility } from './visibility-map.queries';

function identifiedSpyDisguiseOwner(
  before: GameState, after: GameState, unit: Unit, opponentId: string,
): string | undefined {
  if (!before.civilizations[opponentId]?.isHuman || !isSpyUnitType(unit.type)) return;
  const survivor = after.units[unit.id];
  if (!survivor || survivor.owner !== unit.owner || survivor.health <= 0) return;
  const apparent = projectUnitForPlayer(unit, before, opponentId);
  if (apparent && (apparent.type !== unit.type || apparent.owner !== unit.owner)) return apparent.owner;
}

/** Actual exchanges identify surviving disguised spies to their direct opponents. */
export function buildCombatSpyIdentifications(
  before: GameState, after: GameState, attacker: Unit, defender: Unit,
): CombatSpyIdentifications | undefined {
  const attackerApparentOwnerId = identifiedSpyDisguiseOwner(before, after, attacker, defender.owner);
  const defenderIdentified = identifiedSpyDisguiseOwner(before, after, defender, attacker.owner);
  if (attackerApparentOwnerId || defenderIdentified) {
    return { attackerApparentOwnerId, defenderIdentified: defenderIdentified ? true : undefined };
  }
}

export interface ViewerMovePresentation {
  readonly unit: Unit;
  readonly visibleSegments: HexCoord[][];
  readonly originVisible: boolean;
  readonly endpointVisible: boolean;
}

export interface ViewerCombatParticipantSnapshot {
  readonly visible: boolean;
  readonly unit: Unit | null;
  readonly type: Unit['type'] | null;
  readonly ownerId: string | null;
  readonly position: HexCoord | null;
}

export interface ViewerCombatPresentation {
  readonly viewerId: string;
  readonly attackerVisible: boolean;
  readonly defenderVisible: boolean;
  readonly attacker: ViewerCombatParticipantSnapshot;
  readonly defender: ViewerCombatParticipantSnapshot;
}

function getLivingHumanViewerIds(state: GameState): string[] {
  const configured = state.hotSeat?.players
    .filter(player => player.isHuman)
    .map(player => player.slotId);
  const candidates = configured?.length
    ? configured
    : Object.values(state.civilizations).filter(civ => civ.isHuman).map(civ => civ.id);
  return [...new Set(candidates)]
    .filter(civId => getCivilizationLiveness(state, civId).living)
    .sort();
}

function isUnitVisibleAt(
  state: GameState,
  viewerId: string,
  unit: Unit,
  position: HexCoord,
): boolean {
  if (unit.owner === viewerId) return true;
  const visibility = state.civilizations[viewerId]?.visibility;
  if (!visibility || getVisibility(visibility, position) !== 'visible') return false;
  const snapshot = { ...unit, position: { ...position } };
  return !isUnitConcealedFrom(state, snapshot, viewerId);
}

/** Immutable event-time list of living human viewers who can observe `unit` at `position` (#2470 / M3.3). */
export function getEventVisibleViewerIds(
  state: GameState,
  unit: Unit,
  position: HexCoord,
): string[] {
  return getLivingHumanViewerIds(state).filter(viewerId => isUnitVisibleAt(state, viewerId, unit, position));
}

function projectObservedUnitSnapshot(
  state: GameState,
  viewerId: string,
  unit: Unit,
  position: HexCoord,
): Unit | null {
  const positioned: Unit = { ...unit, position: { q: position.q, r: position.r } };
  if (unit.owner === viewerId) return structuredClone(positioned);
  const projected = projectUnitForPlayer(positioned, state, viewerId);
  return projected ? structuredClone(projected) : null;
}

export function buildMovePresentationByViewer(
  state: GameState,
  unit: Unit,
  path: HexCoord[],
): Record<string, ViewerMovePresentation> {
  const result: Record<string, ViewerMovePresentation> = {};
  for (const viewerId of getLivingHumanViewerIds(state)) {
    const segments: HexCoord[][] = [];
    let current: HexCoord[] = [];
    for (const coord of path) {
      if (isUnitVisibleAt(state, viewerId, unit, coord)) {
        current.push({ q: coord.q, r: coord.r });
      } else if (current.length > 0) {
        segments.push(current);
        current = [];
      }
    }
    if (current.length > 0) segments.push(current);
    if (segments.length === 0) continue;
    const firstCoord = segments[0]?.[0];
    if (!firstCoord) continue;
    const projectedUnit = projectObservedUnitSnapshot(state, viewerId, unit, firstCoord);
    if (!projectedUnit) continue;
    const origin = path[0];
    const endpoint = path[path.length - 1];
    result[viewerId] = {
      unit: projectedUnit,
      visibleSegments: segments,
      originVisible: origin !== undefined && isUnitVisibleAt(state, viewerId, unit, origin),
      endpointVisible: endpoint !== undefined && isUnitVisibleAt(state, viewerId, unit, endpoint),
    };
  }
  return result;
}

function buildParticipantSnapshot(
  state: GameState,
  viewerId: string,
  unit: Unit,
  position: HexCoord,
  visible: boolean,
): ViewerCombatParticipantSnapshot {
  if (!visible) {
    return { visible: false, unit: null, type: null, ownerId: null, position: null };
  }
  const projected = projectObservedUnitSnapshot(state, viewerId, unit, position);
  if (!projected) {
    return { visible: false, unit: null, type: null, ownerId: null, position: null };
  }
  return {
    visible: true,
    unit: projected,
    type: projected.type,
    ownerId: projected.owner,
    position: { q: position.q, r: position.r },
  };
}

export function buildCombatPresentation(
  state: GameState,
  result: CombatResult,
  attacker: Unit,
  defender: Unit,
): {
  visibleToViewerIds: string[];
  attackerType: Unit['type'];
  defenderType: Unit['type'];
  attackerOwnerId: string;
  defenderOwnerId: string;
  presentationByViewer: Record<string, ViewerCombatPresentation>;
} {
  const visibleToViewerIds: string[] = [];
  const presentationByViewer: Record<string, ViewerCombatPresentation> = {};
  for (const viewerId of getLivingHumanViewerIds(state)) {
    const attackerVisible = isUnitVisibleAt(state, viewerId, attacker, result.attackerPosition);
    const defenderVisible = isUnitVisibleAt(state, viewerId, defender, result.defenderPosition);
    if (!attackerVisible && !defenderVisible) continue;
    const attackerSnapshot = buildParticipantSnapshot(state, viewerId, attacker, result.attackerPosition, attackerVisible);
    const defenderSnapshot = buildParticipantSnapshot(state, viewerId, defender, result.defenderPosition, defenderVisible);
    if (!attackerSnapshot.visible && !defenderSnapshot.visible) continue;
    visibleToViewerIds.push(viewerId);
    presentationByViewer[viewerId] = {
      viewerId,
      attackerVisible: attackerSnapshot.visible,
      defenderVisible: defenderSnapshot.visible,
      attacker: attackerSnapshot,
      defender: defenderSnapshot,
    };
  }
  return {
    visibleToViewerIds,
    attackerType: attacker.type,
    defenderType: defender.type,
    attackerOwnerId: attacker.owner,
    defenderOwnerId: defender.owner,
    presentationByViewer,
  };
}

/** Returns the immutable event-time combat presentation authorized for `viewerId`, or null when unauthorized (#2470). */
export function getCombatPresentationForViewer(
  event: { readonly presentationByViewer?: Readonly<Record<string, ViewerCombatPresentation>> },
  viewerId: string,
): ViewerCombatPresentation | null {
  if (!viewerId || !event.presentationByViewer) return null;
  return Object.prototype.hasOwnProperty.call(event.presentationByViewer, viewerId)
    ? (event.presentationByViewer[viewerId] ?? null)
    : null;
}

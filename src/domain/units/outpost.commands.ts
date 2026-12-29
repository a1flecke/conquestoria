import type { GameState } from '@/core/types';
import {
  type OutpostFoundingDenial,
  type OutpostFoundingIntent,
  resolveOutpostFounding,
  RESOURCE_OUTPOST_BUILD_TURNS,
} from '@/domain/resources';
import type { Result } from '@/kernel/result';
import { removeUnits } from './unit-removal.commands';

/** Found on the live tile and spend the Expedition together. A refusal leaves both untouched. */
export function performEstablishOutpost(
  state: GameState,
  intent: OutpostFoundingIntent,
): Result<{ state: GameState }, OutpostFoundingDenial, { state: GameState }> {
  const eligibility = resolveOutpostFounding(state, intent);
  if (!eligibility.ok) return { ...eligibility, state };
  const { tile: existingTile, tileKey } = eligibility;
  const { civId, unitId } = intent;

  const updatedTile = {
    ...existingTile,
    improvement: 'resource_outpost' as const,
    improvementTurnsLeft: RESOURCE_OUTPOST_BUILD_TURNS,
    owner: civId,
    // improvementOwner lets processImprovements() log "Resource Outpost completed!" to the civ
    improvementOwner: civId,
  };

  // The worker is spent building the outpost.
  const next: GameState = {
    ...removeUnits(state, [unitId], { reason: 'consumed' }).state,
    map: {
      ...state.map,
      tiles: {
        ...state.map.tiles,
        [tileKey]: updatedTile,
      },
    },
  };
  return { ok: true, state: next };
}

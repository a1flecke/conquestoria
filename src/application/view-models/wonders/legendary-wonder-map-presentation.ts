import type { GameState, HexCoord } from '@/core/types';
import { getVisibility } from '@/domain/visibility';
import { hexKey } from '@/kernel/hex-utils';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getLegendaryWonderIntelForViewer } from '@/systems/legendary-wonder-intel';
import { getLegendaryWonderHostLocationIntelForViewer } from '@/systems/legendary-wonder-intel-presentation';
import { getLegendaryWonderLandmarkMetadata } from '@/application/view-models/wonders/legendary-wonder-landmark-catalog';
import {
  getActiveLegendaryConstructionGhostForCity,
  getCompletedLegendaryLandmarksForCity,
} from '@/application/view-models/wonders/legendary-wonder-landmark-presentation';
import type { LegendaryWonderLandmarkMetadata, LegendaryWonderLandmarkState } from '@/application/view-models/wonders/legendary-wonder-landmark-types';
import { getWonderVisualDefinition, type WonderVisualDefinition } from '@/application/view-models/wonders/wonder-visual-catalog';

export interface LegendaryWonderMapEntry {
  wonderId: string;
  cityId?: string;
  cityName?: string;
  coord: HexCoord;
  ownerId: string;
  relationship: 'owned' | 'known-rival';
  state: LegendaryWonderLandmarkState;
  turnCompleted: number;
  label: string;
  visual: WonderVisualDefinition;
  metadata: LegendaryWonderLandmarkMetadata;
  progressRatio?: number;
}

export function getLegendaryWonderMapEntries(state: GameState, viewerId: string): LegendaryWonderMapEntry[] {
  const viewer = state.civilizations[viewerId];
  const visibility = viewer && !viewer.isEliminated ? viewer.visibility : undefined;
  if (!visibility) return [];

  const entries: LegendaryWonderMapEntry[] = [];
  for (const city of Object.values(state.cities)) {
    if (city.owner !== viewerId) continue;
    if (getVisibility(visibility, city.position) !== 'visible') continue;
    for (const landmark of getCompletedLegendaryLandmarksForCity(state, viewerId, city.id)) {
      entries.push({
        wonderId: landmark.wonderId,
        cityId: city.id,
        coord: { ...city.position },
        ownerId: viewerId,
        relationship: 'owned',
        state: 'completed',
        turnCompleted: landmark.turnCompleted !== undefined && Number.isFinite(landmark.turnCompleted) ? landmark.turnCompleted : 0,
        label: landmark.label,
        visual: getWonderVisualDefinition(landmark.wonderId),
        metadata: landmark.metadata,
      });
    }
    const ghost = getActiveLegendaryConstructionGhostForCity(state, viewerId, city, { mapOnly: true });
    if (ghost) {
      entries.push({
        wonderId: ghost.wonderId,
        cityId: city.id,
        coord: { ...city.position },
        ownerId: viewerId,
        relationship: 'owned',
        state: 'under-construction',
        turnCompleted: Number.MAX_SAFE_INTEGER,
        label: ghost.label,
        visual: getWonderVisualDefinition(ghost.wonderId),
        metadata: ghost.metadata,
        progressRatio: ghost.progressRatio,
      });
    }
  }

  const completedRivalKeys = new Set(
    getLegendaryWonderIntelForViewer(state, viewerId)
      .filter(entry => entry.kind === 'completed')
      .map(entry => `${entry.wonderId}:${entry.civId}`),
  );
  const seenKnownRival = new Set<string>();
  for (const location of getLegendaryWonderHostLocationIntelForViewer(state, viewerId)) {
    if (!completedRivalKeys.has(`${location.wonderId}:${location.civId}`)) continue;
    const tileVisibility = getVisibility(visibility, location.coord);
    if (tileVisibility === 'unexplored') continue;
    const key = `${location.wonderId}:${location.civId}:${hexKey(location.coord)}`;
    if (seenKnownRival.has(key)) continue;
    seenKnownRival.add(key);
    entries.push({
      wonderId: location.wonderId,
      cityName: location.cityName,
      coord: { ...location.coord },
      ownerId: location.civId,
      relationship: 'known-rival',
      state: 'completed',
      turnCompleted: location.learnedTurn,
      label: getLegendaryWonderDefinition(location.wonderId)?.name ?? 'Legendary wonder',
      visual: getWonderVisualDefinition(location.wonderId),
      metadata: getLegendaryWonderLandmarkMetadata(location.wonderId),
      progressRatio: undefined,
    });
  }
  return entries;
}

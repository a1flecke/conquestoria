import type { GameState } from '@/core/types';
import type { LegendaryWonderCompletedIntelEntry, LegendaryWonderHostLocationIntelEntry, LegendaryWonderStartedIntelEntry, NormalizedLegendaryWonderIntelEntry } from './wonder.types';
import type { HexCoord } from '@/kernel/hex';
import { shouldListMajorCivForViewer } from '@/domain/visibility';
import {
  normalizeLegendaryWonderIntelEntry,
  sanitizeLegendaryWonderIntel,
  startedEventId,
} from './wonder-intel.queries';

function completedEventId(wonderId: string, civId: string, completionTurn: number): string {
  return `completed:${wonderId}:${civId}:${completionTurn}`;
}

function hostLocationEventId(projectKey: string, learnedTurn: number): string {
  return `location:${projectKey}:${learnedTurn}`;
}

export function recordLegendaryWonderIntel(
  state: GameState,
  viewerId: string,
  entry: NormalizedLegendaryWonderIntelEntry,
): Record<string, NormalizedLegendaryWonderIntelEntry[]> {
  const normalized = normalizeLegendaryWonderIntelEntry(entry);
  if (!normalized) {
    return sanitizeLegendaryWonderIntel(state);
  }

  const sanitized = sanitizeLegendaryWonderIntel(state);
  const existing = sanitized[viewerId] ?? [];
  return {
    ...sanitized,
    [viewerId]: [
      ...existing.filter(candidate => candidate.eventId !== normalized.eventId),
      normalized,
    ],
  };
}

export function createStartedLegendaryWonderIntelEntry(input: {
  projectKey: string;
  wonderId: string;
  civId: string;
  civName: string;
  cityId: string;
  cityName: string;
  revealedTurn: number;
}): LegendaryWonderStartedIntelEntry {
  return {
    kind: 'started',
    eventId: startedEventId(input.projectKey, input.revealedTurn),
    ...input,
    intelLevel: 'started',
  };
}

function createCompletedLegendaryWonderIntelEntry(input: {
  wonderId: string;
  civId: string;
  civName: string;
  completionTurn: number;
  learnedTurn: number;
}): LegendaryWonderCompletedIntelEntry {
  return {
    kind: 'completed',
    eventId: completedEventId(input.wonderId, input.civId, input.completionTurn),
    ...input,
  };
}

export function createHostLocationLegendaryWonderIntelEntry(input: {
  projectKey: string;
  wonderId: string;
  civId: string;
  civName: string;
  cityId: string;
  cityName: string;
  coord: HexCoord;
  learnedTurn: number;
  source: LegendaryWonderHostLocationIntelEntry['source'];
}): LegendaryWonderHostLocationIntelEntry {
  return {
    kind: 'host-location-known',
    eventId: hostLocationEventId(input.projectKey, input.learnedTurn),
    wonderId: input.wonderId,
    civId: input.civId,
    civName: input.civName,
    cityId: input.cityId,
    cityName: input.cityName,
    coord: { ...input.coord },
    learnedTurn: input.learnedTurn,
    source: input.source,
  };
}

export function recordKnownHumanLegendaryWonderCompletionIntel(
  state: GameState,
  completed: { wonderId: string; civId: string; completionTurn: number; learnedTurn: number },
): Record<string, NormalizedLegendaryWonderIntelEntry[]> {
  let legendaryWonderIntel = sanitizeLegendaryWonderIntel(state);
  if (!Number.isFinite(completed.completionTurn) || !Number.isFinite(completed.learnedTurn)) return legendaryWonderIntel;
  const completingCiv = state.civilizations[completed.civId];
  if (!completingCiv) return legendaryWonderIntel;

  for (const viewer of Object.values(state.civilizations)) {
    // An eliminated seat keeps its contact memory (history), so contact alone would give it a fresh ledger.
    if (!viewer.isHuman || viewer.isEliminated || viewer.id === completed.civId) continue;
    if (!shouldListMajorCivForViewer(state, viewer.id, completed.civId)) continue;
    legendaryWonderIntel = recordLegendaryWonderIntel(
      { ...state, legendaryWonderIntel },
      viewer.id,
      createCompletedLegendaryWonderIntelEntry({
        wonderId: completed.wonderId,
        civId: completed.civId,
        civName: completingCiv.name,
        completionTurn: completed.completionTurn,
        learnedTurn: completed.learnedTurn,
      }),
    );
  }

  return legendaryWonderIntel;
}

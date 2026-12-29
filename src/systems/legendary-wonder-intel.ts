import type {
  GameState,
  HexCoord,
  LegendaryWonderCompletedIntelEntry,
  LegendaryWonderHostLocationIntelEntry,
  LegendaryWonderIntelEntry,
  LegendaryWonderStartedIntelEntry,
  NormalizedLegendaryWonderIntelEntry,
} from '@/core/types';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { shouldListMajorCivForViewer } from '@/domain/visibility';

function startedEventId(projectKey: string, revealedTurn: number): string {
  return `started:${projectKey}:${revealedTurn}`;
}

function completedEventId(wonderId: string, civId: string, completionTurn: number): string {
  return `completed:${wonderId}:${civId}:${completionTurn}`;
}

function hostLocationEventId(projectKey: string, learnedTurn: number): string {
  return `location:${projectKey}:${learnedTurn}`;
}

function isValidCoord(coord: HexCoord | undefined): coord is HexCoord {
  return !!coord && Number.isFinite(coord.q) && Number.isFinite(coord.r);
}

function normalizeLegendaryWonderIntelEntry(
  entry: LegendaryWonderIntelEntry,
): NormalizedLegendaryWonderIntelEntry | null {
  if (entry.kind === 'completed') {
    if (!getLegendaryWonderDefinition(entry.wonderId)) return null;
    if (!entry.eventId || !entry.civId || !entry.civName) return null;
    if (!Number.isFinite(entry.completionTurn) || !Number.isFinite(entry.learnedTurn)) return null;
    return { ...entry };
  }

  if (entry.kind === 'started') {
    if (!getLegendaryWonderDefinition(entry.wonderId)) return null;
    if (!entry.projectKey || !entry.cityId || !entry.cityName) return null;
    if (!Number.isFinite(entry.revealedTurn)) return null;
    return {
      ...entry,
      eventId: entry.eventId || startedEventId(entry.projectKey, entry.revealedTurn),
      intelLevel: entry.intelLevel,
    };
  }

  if (entry.kind === 'host-location-known') {
    if (!getLegendaryWonderDefinition(entry.wonderId)) return null;
    if (!entry.eventId || !entry.civId || !entry.civName || !entry.cityId || !entry.cityName) return null;
    if (!Number.isFinite(entry.learnedTurn)) return null;
    if (!isValidCoord(entry.coord)) return null;
    const source: string = entry.source;
    if (source !== 'spy-location' && source !== 'map-intel' && source !== 'debug-grant') return null;
    return {
      ...entry,
      coord: { ...entry.coord },
    };
  }

  const intelLevel: string = entry.intelLevel;
  if (intelLevel === 'started') {
    if (!getLegendaryWonderDefinition(entry.wonderId)) return null;
    if (!Number.isFinite(entry.revealedTurn)) return null;
    return {
      kind: 'started',
      eventId: startedEventId(entry.projectKey, entry.revealedTurn),
      projectKey: entry.projectKey,
      wonderId: entry.wonderId,
      civId: entry.civId,
      civName: entry.civName,
      cityId: entry.cityId,
      cityName: entry.cityName,
      revealedTurn: entry.revealedTurn,
      intelLevel: 'started',
    };
  }

  return null;
}

export function sanitizeLegendaryWonderIntel(
  state: GameState,
): Record<string, NormalizedLegendaryWonderIntelEntry[]> {
  return Object.fromEntries(
    Object.entries(state.legendaryWonderIntel ?? {})
      .map(([viewerId, entries]) => {
        const normalized: NormalizedLegendaryWonderIntelEntry[] = [];
        const seen = new Set<string>();
        for (const entry of entries) {
          const safeEntry = normalizeLegendaryWonderIntelEntry(entry);
          if (!safeEntry || safeEntry.civId === viewerId || seen.has(safeEntry.eventId)) continue;
          seen.add(safeEntry.eventId);
          normalized.push(safeEntry);
        }
        return [viewerId, normalized] as const;
      })
      .filter(([, entries]) => entries.length > 0),
  );
}

export function getLegendaryWonderIntelForViewer(
  state: GameState,
  viewerId: string,
): NormalizedLegendaryWonderIntelEntry[] {
  if (state.civilizations[viewerId]?.isEliminated) return [];
  return (state.legendaryWonderIntel?.[viewerId] ?? [])
    .map(entry => normalizeLegendaryWonderIntelEntry(entry))
    .filter((entry): entry is NormalizedLegendaryWonderIntelEntry => entry !== null);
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

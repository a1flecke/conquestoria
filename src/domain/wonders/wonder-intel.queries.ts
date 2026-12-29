import type { GameState } from '@/core/types';
import type { LegendaryWonderIntelEntry, NormalizedLegendaryWonderIntelEntry } from './wonder.types';
import type { HexCoord } from '@/kernel/hex';
import { getLegendaryWonderDefinition } from '@/domain/production';

export function startedEventId(projectKey: string, revealedTurn: number): string {
  return `started:${projectKey}:${revealedTurn}`;
}

function isValidCoord(coord: HexCoord | undefined): coord is HexCoord {
  return !!coord && Number.isFinite(coord.q) && Number.isFinite(coord.r);
}

export function normalizeLegendaryWonderIntelEntry(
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

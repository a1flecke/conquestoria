import type { GameState } from '@/core/types';
import type { LegendaryWonderProject, NormalizedLegendaryWonderIntelEntry } from './wonder.types';
import type { HexCoord } from '@/kernel/hex';
import { getLegendaryWonderDefinition } from '@/domain/production';
import { getLegendaryWonderIntelForViewer } from './wonder-intel.queries';

export type LegendaryWonderRivalIntelStateLabel =
  | 'Known rival completed'
  | 'Spotted rival project'
  | 'Known rival host';

export interface LegendaryWonderRivalIntelEventView {
  id: string;
  kind: 'started' | 'completed' | 'host-location-known';
  civId: string;
  civName: string;
  turn: number;
  title: string;
  text: string;
}

export interface LegendaryWonderRivalIntelSummary {
  wonderId: string;
  activityCount: number;
  badgeLabel: string;
  stateLabel: LegendaryWonderRivalIntelStateLabel;
  summaryLine: string;
  events: LegendaryWonderRivalIntelEventView[];
}

export interface LegendaryWonderRivalHostLocationView {
  id: string;
  wonderId: string;
  civId: string;
  civName: string;
  cityName: string;
  coord: HexCoord;
  learnedTurn: number;
}

function wonderName(wonderId: string): string {
  return getLegendaryWonderDefinition(wonderId)?.name ?? wonderId;
}

function eventView(entry: NormalizedLegendaryWonderIntelEntry): LegendaryWonderRivalIntelEventView {
  const name = wonderName(entry.wonderId);
  if (entry.kind === 'completed') {
    return {
      id: entry.eventId,
      kind: 'completed',
      civId: entry.civId,
      civName: entry.civName,
      turn: entry.learnedTurn,
      title: 'Known rival completed',
      text: `${entry.civName} completed ${name} on turn ${entry.completionTurn}.`,
    };
  }

  if (entry.kind === 'host-location-known') {
    return {
      id: entry.eventId,
      kind: 'host-location-known',
      civId: entry.civId,
      civName: entry.civName,
      turn: entry.learnedTurn,
      title: 'Known rival host',
      text: `${entry.cityName} for ${name}. Location learned on turn ${entry.learnedTurn}.`,
    };
  }

  return {
    id: entry.eventId,
    kind: 'started',
    civId: entry.civId,
    civName: entry.civName,
    turn: entry.revealedTurn,
    title: 'Spotted rival project',
    text: `${entry.civName} began ${name} in ${entry.cityName} on turn ${entry.revealedTurn}.`,
  };
}

function bestState(events: LegendaryWonderRivalIntelEventView[]): LegendaryWonderRivalIntelStateLabel {
  if (events.some(event => event.kind === 'completed')) return 'Known rival completed';
  if (events.some(event => event.kind === 'started')) return 'Spotted rival project';
  if (events.some(event => event.kind === 'host-location-known')) return 'Known rival host';
  return 'Spotted rival project';
}

function summaryLine(wonderId: string, events: LegendaryWonderRivalIntelEventView[]): string {
  const completed = [...events].reverse().find(event => event.kind === 'completed');
  const location = [...events].reverse().find(event => event.kind === 'host-location-known');
  if (completed) {
    return location
      ? `Known rival completed: ${completed.text} Known host: ${location.text}`
      : `Known rival completed: ${completed.text}`;
  }

  const started = [...events].reverse().find(event => event.kind === 'started');
  if (started) {
    return location
      ? `Last known: under construction. ${started.text} Known host: ${location.text}`
      : `Last known: under construction. ${started.text}`;
  }

  if (location) {
    return `Known host: ${location.text}`;
  }

  return `No known rival activity for ${wonderName(wonderId)}.`;
}

export function getLegendaryWonderRivalIntelSummariesForViewer(
  state: GameState,
  viewerId: string,
): Map<string, LegendaryWonderRivalIntelSummary> {
  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) return new Map();
  const grouped = new Map<string, NormalizedLegendaryWonderIntelEntry[]>();

  for (const entry of getLegendaryWonderIntelForViewer(state, viewerId)) {
    const entries = grouped.get(entry.wonderId) ?? [];
    entries.push(entry);
    grouped.set(entry.wonderId, entries);
  }

  const summaries = new Map<string, LegendaryWonderRivalIntelSummary>();
  for (const [wonderId, entries] of grouped.entries()) {
    const events = entries
      .map(eventView)
      .sort((a, b) => {
        const turnA = Number.isFinite(a.turn) ? a.turn : 0;
        const turnB = Number.isFinite(b.turn) ? b.turn : 0;
        return (turnA - turnB) || a.civName.localeCompare(b.civName) || a.id.localeCompare(b.id);
      });
    summaries.set(wonderId, {
      wonderId,
      activityCount: events.length,
      badgeLabel: events.length === 1 ? 'Known rival activity' : `${events.length} rival records`,
      stateLabel: bestState(events),
      summaryLine: summaryLine(wonderId, events),
      events,
    });
  }

  return summaries;
}

export function isLegendaryWonderVisibleToPlayer(
  state: GameState,
  viewerId: string,
  wonderId: string,
  precomputedRivalIntel?: Map<string, LegendaryWonderRivalIntelSummary>,
): boolean {
  const viewer = state.civilizations[viewerId];
  if (!viewer || viewer.isEliminated) return false;
  if (state.completedLegendaryWonders?.[wonderId]?.ownerId === viewerId) return true;
  const owned = Object.values(state.legendaryWonderProjects ?? {})
    .find(p => p.ownerId === viewerId && p.wonderId === wonderId);
  if (owned && owned.phase !== 'locked') return true;
  const summaries = precomputedRivalIntel ?? getLegendaryWonderRivalIntelSummariesForViewer(state, viewerId);
  return summaries.has(wonderId);
}

export interface SocialMediaRivalProjectDetail {
  civId: string;
  civName: string;
  cityName: string;
  phase: LegendaryWonderProject['phase'];
  investedProduction: number;
}

/**
 * social-media: while the viewer is racing a wonder (has an active, non-locked/lost project for
 * it), reveal every other civ's project phase + invested production for that same wonder. Gated
 * on the viewer actually being in the race — must not leak intel for wonders they aren't building.
 */
export function getSocialMediaRivalProjectDetails(
  state: GameState,
  viewerId: string,
  wonderId: string,
): SocialMediaRivalProjectDetail[] {
  const viewer = state.civilizations[viewerId];
  if (!viewer?.techState.completed.includes('social-media')) return [];

  const viewerProject = Object.values(state.legendaryWonderProjects ?? {}).find(
    project => project.ownerId === viewerId && project.wonderId === wonderId,
  );
  if (!viewerProject || viewerProject.phase === 'locked' || viewerProject.phase === 'lost_race') {
    return [];
  }

  return Object.values(state.legendaryWonderProjects ?? {})
    .filter(project => project.wonderId === wonderId && project.ownerId !== viewerId && project.phase !== 'locked')
    .map(project => ({
      civId: project.ownerId,
      civName: state.civilizations[project.ownerId]?.name ?? project.ownerId,
      cityName: state.cities[project.cityId]?.name ?? project.cityId,
      phase: project.phase,
      investedProduction: project.investedProduction,
    }))
    .sort((a, b) => a.civId.localeCompare(b.civId));
}

export function getLegendaryWonderHostLocationIntelForViewer(
  state: GameState,
  viewerId: string,
  wonderId?: string,
): LegendaryWonderRivalHostLocationView[] {
  return getLegendaryWonderIntelForViewer(state, viewerId)
    .filter((entry): entry is Extract<NormalizedLegendaryWonderIntelEntry, { kind: 'host-location-known' }> =>
      entry.kind === 'host-location-known' && (!wonderId || entry.wonderId === wonderId),
    )
    .map(entry => ({
      id: entry.eventId,
      wonderId: entry.wonderId,
      civId: entry.civId,
      civName: entry.civName,
      cityName: entry.cityName,
      coord: { ...entry.coord },
      learnedTurn: entry.learnedTurn,
    }))
    .sort((a, b) => b.learnedTurn - a.learnedTurn || a.civName.localeCompare(b.civName) || a.id.localeCompare(b.id));
}

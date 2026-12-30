/**
 * Viewer-scoped score and history projection (#2470 / M3.3).
 *
 * Consumes M3.1 `PlayerView` so undiscovered powers are rendered strictly as
 * "Unknown Civilization" without identifying graph lines, colors, portraits,
 * links, IDs, totals, or accessible text, while preserving legitimate public
 * and participant records and never leaking hidden counts through order,
 * aggregates, or filters.
 */
import { buildPlayerView, type PlayerView } from '@/engine/views';
import { compareIds } from '@/kernel/compare';
import { sanitizeHexColor } from '@/kernel/html-safety';
import { isMajorCivOwner } from '@/kernel/owner-kind';

export const UNKNOWN_CIVILIZATION_LABEL = 'Unknown Civilization';

export interface ScoreHistoryPoint {
  readonly turn: number;
  readonly score: number;
}

export interface ScorePublicRecordInput {
  readonly id: string;
  readonly turn: number;
  readonly scope: 'public' | 'participant';
  readonly participantCivIds: readonly string[];
  readonly subjectCivId: string | null;
  readonly summaryTemplate: (subjectLabel: string) => string;
}

export interface ScorePublicRecordView {
  readonly id: string;
  readonly turn: number;
  readonly scope: 'public' | 'participant';
  readonly subjectCivId: string | null;
  readonly subjectLabel: string;
  readonly text: string;
}

export interface KnownScorePowerEntry {
  readonly discovered: true;
  readonly civId: string;
  readonly name: string;
  readonly color: string | null;
  readonly portrait: string;
  readonly link: string;
  readonly total: number;
  readonly series: readonly ScoreHistoryPoint[];
  readonly accessibleLabel: string;
  readonly isSelf: boolean;
  readonly isEliminated: boolean;
}

export interface UnknownScorePowerEntry {
  readonly discovered: false;
  readonly civId: null;
  readonly name: typeof UNKNOWN_CIVILIZATION_LABEL;
  readonly color: null;
  readonly portrait: null;
  readonly link: null;
  readonly total: null;
  readonly series: null;
  readonly accessibleLabel: typeof UNKNOWN_CIVILIZATION_LABEL;
  readonly isSelf: false;
  readonly isEliminated: null;
}

export type ScorePowerEntry = KnownScorePowerEntry | UnknownScorePowerEntry;

export interface ScoreGraphSeries {
  readonly civId: string;
  readonly label: string;
  readonly color: string | null;
  readonly points: readonly ScoreHistoryPoint[];
  readonly accessibleLabel: string;
}

export interface ScoreStandingsAggregates {
  /** Counts ONLY powers authorized for this viewer — never includes hidden/undiscovered civs. */
  readonly knownPowerCount: number;
  /** Sums ONLY authorized scores of discovered powers — never leaks hidden totals. */
  readonly knownTotalScore: number;
}

export interface ScoreStandingsView {
  readonly viewerId: string;
  readonly viewerAuthorized: boolean;
  readonly turn: number;
  readonly entries: readonly ScorePowerEntry[];
  readonly graphSeries: readonly ScoreGraphSeries[];
  readonly aggregates: ScoreStandingsAggregates;
  readonly publicRecords: readonly ScorePublicRecordView[];
}

export type ScoreHistoryProjectionState = Parameters<typeof buildPlayerView>[0] & {
  readonly scoreSeriesByCiv?: Readonly<Record<string, readonly ScoreHistoryPoint[]>>;
  readonly publicHistoryRecords?: readonly ScorePublicRecordInput[];
};

export interface ScoreStandingsProjectionOptions {
  /**
   * When true, appends strictly anonymized `"Unknown Civilization"` slots for undiscovered
   * major powers after all known entries, with null IDs/colors/portraits/links/totals/series
   * and zero graph lines. Defaults to false so callers never leak undiscovered counts unless
   * explicitly rendering fixed-slot unknown placeholders.
   */
  readonly includeUndiscoveredSlots?: boolean;
  readonly filter?: 'all' | 'known-only' | 'self-only';
  readonly view?: PlayerView;
}

function deriveObservedScoreFromView(view: PlayerView, civId: string): number {
  let cityCount = 0;
  let population = 0;
  for (const city of Object.values(view.cities)) {
    if (city.owner !== civId) continue;
    cityCount += 1;
    population += Number.isFinite(city.population) ? Math.max(0, city.population) : 0;
  }
  let unitCount = 0;
  for (const unit of Object.values(view.units)) {
    if (unit.owner !== civId) continue;
    unitCount += 1;
  }
  const techBonus = view.viewer && view.viewer.id === civId
    ? view.viewer.completedTechs.length * 4
    : 0;
  return cityCount * 10 + population * 2 + unitCount + techBonus;
}

function normalizeSeries(
  rawSeries: readonly ScoreHistoryPoint[] | undefined,
  fallbackTurn: number,
  fallbackScore: number,
): readonly ScoreHistoryPoint[] {
  if (!rawSeries || rawSeries.length === 0) {
    return [{ turn: fallbackTurn, score: fallbackScore }];
  }
  return rawSeries
    .filter(point => Number.isFinite(point.turn) && Number.isFinite(point.score))
    .map(point => ({ turn: point.turn, score: point.score }))
    .sort((a, b) => a.turn - b.turn);
}

function projectPublicRecords(
  records: readonly ScorePublicRecordInput[] | undefined,
  view: PlayerView,
): readonly ScorePublicRecordView[] {
  if (!records || records.length === 0) return [];
  const result: ScorePublicRecordView[] = [];
  for (const record of records) {
    const isAuthorized = record.scope === 'public'
      || record.participantCivIds.includes(view.viewerId);
    if (!isAuthorized) continue;
    const knownSubject = record.subjectCivId ? view.knownCivs[record.subjectCivId] : undefined;
    const subjectCivId = knownSubject ? knownSubject.id : null;
    const subjectLabel = knownSubject ? knownSubject.name : UNKNOWN_CIVILIZATION_LABEL;
    result.push({
      id: record.id,
      turn: record.turn,
      scope: record.scope,
      subjectCivId,
      subjectLabel,
      text: record.summaryTemplate(subjectLabel),
    });
  }
  return result.sort((a, b) => b.turn - a.turn || compareIds(a.id, b.id));
}

export function projectScoreStandingsForViewer(
  state: ScoreHistoryProjectionState,
  viewerId: string,
  options: ScoreStandingsProjectionOptions = {},
): ScoreStandingsView {
  const view = options.view ?? buildPlayerView(state, viewerId);
  if (!view.viewerExists || !view.viewer || view.viewer.isEliminated) {
    return {
      viewerId,
      viewerAuthorized: false,
      turn: view.turn,
      entries: [],
      graphSeries: [],
      aggregates: { knownPowerCount: 0, knownTotalScore: 0 },
      publicRecords: [],
    };
  }

  const filter = options.filter ?? 'all';
  const knownEntries: KnownScorePowerEntry[] = [];
  for (const civId of view.knownCivIds) {
    if (filter === 'self-only' && civId !== view.viewerId) continue;
    const known = view.knownCivs[civId];
    if (!known) continue;
    const derivedScore = deriveObservedScoreFromView(view, civId);
    const series = normalizeSeries(state.scoreSeriesByCiv?.[civId], view.turn, derivedScore);
    const latestPoint = series[series.length - 1];
    const total = latestPoint ? latestPoint.score : derivedScore;
    knownEntries.push({
      discovered: true,
      civId: known.id,
      name: known.name,
      color: sanitizeHexColor(known.color),
      portrait: known.civType,
      link: `diplomacy:${known.id}`,
      total,
      series,
      accessibleLabel: `${known.name}: ${total} points`,
      isSelf: known.isSelf,
      isEliminated: known.isEliminated,
    });
  }

  knownEntries.sort((a, b) => b.total - a.total || compareIds(a.civId, b.civId));

  const unknownEntries: UnknownScorePowerEntry[] = [];
  if (options.includeUndiscoveredSlots && filter === 'all') {
    const undiscoveredCount = Object.keys(state.civilizations).filter(
      civId => isMajorCivOwner(civId) && !Object.prototype.hasOwnProperty.call(view.knownCivs, civId),
    ).length;
    for (let index = 0; index < undiscoveredCount; index += 1) {
      unknownEntries.push({
        discovered: false,
        civId: null,
        name: UNKNOWN_CIVILIZATION_LABEL,
        color: null,
        portrait: null,
        link: null,
        total: null,
        series: null,
        accessibleLabel: UNKNOWN_CIVILIZATION_LABEL,
        isSelf: false,
        isEliminated: null,
      });
    }
  }

  const graphSeries: ScoreGraphSeries[] = knownEntries.map(entry => ({
    civId: entry.civId,
    label: entry.name,
    color: entry.color,
    points: entry.series,
    accessibleLabel: entry.accessibleLabel,
  }));

  const knownTotalScore = knownEntries.reduce((sum, entry) => sum + entry.total, 0);

  return {
    viewerId: view.viewerId,
    viewerAuthorized: true,
    turn: view.turn,
    entries: [...knownEntries, ...unknownEntries],
    graphSeries,
    aggregates: {
      knownPowerCount: knownEntries.length,
      knownTotalScore,
    },
    publicRecords: projectPublicRecords(state.publicHistoryRecords, view),
  };
}

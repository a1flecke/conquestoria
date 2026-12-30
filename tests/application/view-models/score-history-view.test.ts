import { describe, expect, it } from 'vitest';
import {
  UNKNOWN_CIVILIZATION_LABEL,
  projectScoreStandingsForViewer,
  type ScorePublicRecordInput,
} from '@/application/view-models/score-history-view';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { serializeSaveFile, parseSaveFile } from '@/adapters/storage/save-file-transfer';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { owned } from '../../helpers/owned-state';

function createThreeMajorSeatState(seed: string) {
  const state = createHotSeatGame({
    playerCount: 2,
    mapSize: 'small',
    players: [
      { slotId: 'p1', name: 'Alice', civType: 'egypt', isHuman: true },
      { slotId: 'p2', name: 'Bob', civType: 'rome', isHuman: true },
    ],
  }, seed);
  // Add an undiscovered third major civ ('ai-hidden') with high hidden score
  state.civilizations['ai-hidden'] = {
    ...structuredClone(state.civilizations.p2!),
    id: 'ai-hidden',
    name: 'Secret Empire',
    civType: 'babylon',
    color: '#9933ff',
    isHuman: false,
    knownCivilizations: [],
    units: [],
    cities: [],
  };
  // p1 knows p2, but neither p1 nor p2 knows ai-hidden
  owned(state.civilizations, 'p1').knownCivilizations = ['p2'];
  owned(state.civilizations, 'p2').knownCivilizations = ['p1'];
  return state;
}

describe('score-history-view (#2470 / M3.3)', () => {
  it('renders undiscovered powers strictly as "Unknown Civilization" without identifying metadata, graph lines, or hidden-count leaks', () => {
    const state = createThreeMajorSeatState('m33-score-unknown');
    const scoreSeriesByCiv = {
      p1: [{ turn: 1, score: 20 }, { turn: 2, score: 25 }],
      p2: [{ turn: 1, score: 15 }, { turn: 2, score: 30 }],
      'ai-hidden': [{ turn: 1, score: 500 }, { turn: 2, score: 999 }],
    };

    const withSlots = projectScoreStandingsForViewer(
      { ...state, scoreSeriesByCiv },
      'p1',
      { includeUndiscoveredSlots: true },
    );

    expect(withSlots.viewerAuthorized).toBe(true);
    // Known entries come first in known score order (p2: 30, p1: 25); hidden civ with score 999 MUST NOT sort ahead!
    expect(withSlots.entries).toHaveLength(3);
    expect(withSlots.entries[0]).toMatchObject({
      discovered: true,
      civId: 'p2',
      name: state.civilizations.p2!.name,
      total: 30,
    });
    expect(withSlots.entries[1]).toMatchObject({
      discovered: true,
      civId: 'p1',
      name: state.civilizations.p1!.name,
      total: 25,
    });

    const unknown = withSlots.entries[2]!;
    expect(unknown).toEqual({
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

    // Graph lines contain ONLY discovered powers (no hidden line, color, or score)
    expect(withSlots.graphSeries.map(s => s.civId)).toEqual(['p2', 'p1']);
    expect(JSON.stringify(withSlots.graphSeries)).not.toContain('Secret Empire');
    expect(JSON.stringify(withSlots.graphSeries)).not.toContain('ai-hidden');
    expect(JSON.stringify(withSlots.graphSeries)).not.toContain('999');
    expect(JSON.stringify(withSlots.graphSeries)).not.toContain('#9933ff');

    // Aggregates count ONLY discovered powers — never leak hidden totals or hidden counts
    expect(withSlots.aggregates).toEqual({
      knownPowerCount: 2,
      knownTotalScore: 55,
    });

    // Default (includeUndiscoveredSlots: false) and known-only/self-only filters never expose undiscovered slot count
    const defaultView = projectScoreStandingsForViewer({ ...state, scoreSeriesByCiv }, 'p1');
    expect(defaultView.entries.every(e => e.discovered)).toBe(true);
    expect(defaultView.entries).toHaveLength(2);

    const selfOnly = projectScoreStandingsForViewer({ ...state, scoreSeriesByCiv }, 'p1', {
      includeUndiscoveredSlots: true,
      filter: 'self-only',
    });
    expect(selfOnly.entries).toHaveLength(1);
    expect(selfOnly.entries[0]!.civId).toBe('p1');
  });

  it('keeps legitimate public and participant records available while redacting unmet subjects and omitting third-party private records', () => {
    const state = createThreeMajorSeatState('m33-public-records');
    const publicHistoryRecords: ScorePublicRecordInput[] = [
      {
        id: 'wonder-1',
        turn: 5,
        scope: 'public',
        participantCivIds: ['ai-hidden'],
        subjectCivId: 'ai-hidden',
        summaryTemplate: label => `${label} completed the Great Library.`,
      },
      {
        id: 'treaty-1',
        turn: 4,
        scope: 'participant',
        participantCivIds: ['p1', 'p2'],
        subjectCivId: 'p2',
        summaryTemplate: label => `Signed trade pact with ${label}.`,
      },
      {
        id: 'secret-deal',
        turn: 6,
        scope: 'participant',
        participantCivIds: ['p2', 'ai-hidden'],
        subjectCivId: 'ai-hidden',
        summaryTemplate: label => `Private pact with ${label}.`,
      },
    ];

    const p1View = projectScoreStandingsForViewer({ ...state, publicHistoryRecords }, 'p1');
    expect(p1View.publicRecords).toEqual([
      {
        id: 'wonder-1',
        turn: 5,
        scope: 'public',
        subjectCivId: null,
        subjectLabel: UNKNOWN_CIVILIZATION_LABEL,
        text: `${UNKNOWN_CIVILIZATION_LABEL} completed the Great Library.`,
      },
      {
        id: 'treaty-1',
        turn: 4,
        scope: 'participant',
        subjectCivId: 'p2',
        subjectLabel: state.civilizations.p2!.name,
        text: `Signed trade pact with ${state.civilizations.p2!.name}.`,
      },
    ]);
    expect(JSON.stringify(p1View.publicRecords)).not.toContain('Secret Empire');
    expect(JSON.stringify(p1View.publicRecords)).not.toContain('secret-deal');
  });

  it('rejects observer, unknown, and eliminated viewers cleanly and survives save/reload round-trip', () => {
    const state = createThreeMajorSeatState('m33-observer-and-reload');
    const observerView = projectScoreStandingsForViewer(state, 'observer', { includeUndiscoveredSlots: true });
    expect(observerView).toEqual({
      viewerId: 'observer',
      viewerAuthorized: false,
      turn: state.turn,
      entries: [],
      graphSeries: [],
      aggregates: { knownPowerCount: 0, knownTotalScore: 0 },
      publicRecords: [],
    });

    const eliminatedState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        p1: { ...state.civilizations.p1!, isEliminated: true },
      },
    };
    expect(projectScoreStandingsForViewer(eliminatedState, 'p1').viewerAuthorized).toBe(false);

    // Reload round-trip preserves identical seat isolation
    const parsed = parseSaveFile(serializeSaveFile(state));
    expect(parsed.status).toBe('success');
    if (parsed.status !== 'success') return;
    const reloaded = normalizeLoadedState(parsed.state);
    const beforeReload = projectScoreStandingsForViewer(state, 'p1', { includeUndiscoveredSlots: true });
    const afterReload = projectScoreStandingsForViewer(reloaded, 'p1', { includeUndiscoveredSlots: true });
    expect(afterReload).toEqual(beforeReload);
  });
});

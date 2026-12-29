import type { WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { getLegendaryWonderRivalIntelSummariesForViewer } from '@/domain/wonders/rival-intel.view';
import { expectViewerSafety, type ViewerSurface } from '../../helpers/viewer-safety';
import {
  createHostLocationLegendaryWonderIntelEntry,
  createStartedLegendaryWonderIntelEntry,
  recordKnownHumanLegendaryWonderCompletionIntel,
  recordLegendaryWonderIntel,
} from '@/domain/wonders/wonder-intel.commands';
import { getLegendaryWonderIntelForViewer, sanitizeLegendaryWonderIntel } from '@/domain/wonders/wonder-intel.queries';
import { makeLegendaryWonderFixture } from '../../systems/helpers/legendary-wonder-fixture';

describe('legendary-wonder-intel host-location records', () => {
  it('normalizes host-location records with stored coordinate snapshots', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = {
      player: [{
        kind: 'host-location-known',
        eventId: 'location:oracle-of-delphi:rival:city-rival:41',
        wonderId: 'oracle-of-delphi',
        civId: 'rival',
        civName: 'Rival',
        cityId: 'city-rival',
        cityName: 'Rival Harbor',
        coord: { q: 4, r: 2 },
        learnedTurn: 41,
        source: 'spy-location',
      }],
    };

    expect(getLegendaryWonderIntelForViewer(state, 'player')).toEqual([
      expect.objectContaining({
        kind: 'host-location-known',
        eventId: 'location:oracle-of-delphi:rival:city-rival:41',
        cityName: 'Rival Harbor',
        coord: { q: 4, r: 2 },
      }),
    ]);
  });

  it('sanitizes malformed host-location records and self-rival records', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = {
      player: [
        {
          kind: 'host-location-known',
          eventId: 'location:unknown:rival:city-rival:41',
          wonderId: 'unknown',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'city-rival',
          cityName: 'Rival Harbor',
          coord: { q: 4, r: 2 },
          learnedTurn: 41,
          source: 'spy-location',
        },
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:player:city-river:41',
          wonderId: 'oracle-of-delphi',
          civId: 'player',
          civName: 'Player',
          cityId: 'city-river',
          cityName: 'River City',
          coord: { q: 2, r: 2 },
          learnedTurn: 41,
          source: 'spy-location',
        },
        {
          kind: 'host-location-known',
          eventId: 'location:oracle-of-delphi:rival:bad-city:41',
          wonderId: 'oracle-of-delphi',
          civId: 'rival',
          civName: 'Rival',
          cityId: 'bad-city',
          cityName: '',
          coord: { q: Number.NaN, r: 2 },
          learnedTurn: 41,
          source: 'spy-location',
        },
      ],
    };

    expect(sanitizeLegendaryWonderIntel(state)).toEqual({});
  });

  it('dedupes exact host-location event IDs while preserving distinct intel tiers', () => {
    const state = makeLegendaryWonderFixture();
    const started = {
      kind: 'started' as const,
      eventId: 'started:oracle-of-delphi:rival:city-rival:41',
      projectKey: 'oracle-of-delphi:rival:city-rival',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'city-rival',
      cityName: 'Rival Harbor',
      revealedTurn: 41,
    };
    const location = createHostLocationLegendaryWonderIntelEntry({
      projectKey: 'oracle-of-delphi:rival:city-rival',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'city-rival',
      cityName: 'Rival Harbor',
      coord: { q: 4, r: 2 },
      learnedTurn: 41,
      source: 'spy-location',
    });
    const first = recordLegendaryWonderIntel(state, 'player', started);
    const second = recordLegendaryWonderIntel({ ...state, legendaryWonderIntel: first }, 'player', location);
    const third = recordLegendaryWonderIntel({ ...state, legendaryWonderIntel: second }, 'player', location);

    expect(fixtureValue(third.player).map(entry => entry.kind)).toEqual(['started', 'host-location-known']);
  });

  it('keeps legacy started records text-only and distinct from host-location records', () => {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = {
      player: [{
        projectKey: 'oracle-of-delphi:rival:city-rival',
        wonderId: 'oracle-of-delphi',
        civId: 'rival',
        civName: 'Rival',
        cityId: 'city-rival',
        cityName: 'Rival Harbor',
        revealedTurn: 41,
        intelLevel: 'started',
      }],
    };

    expect(getLegendaryWonderIntelForViewer(state, 'player')[0]).toMatchObject({
      kind: 'started',
      cityName: 'Rival Harbor',
    });
  });
});

// #1002 — REMEMBERED intel through the shared harness. Viewer safety is not "currently visible
// only": a stored intel record is earned knowledge and must survive live changes (the rival city
// renamed, lost from view, or its project racing ahead) — and those live changes must not leak
// into the summary either. Only recording new intel for THIS viewer may change it.
describe('#1002 legendary-wonder rival intel through the shared viewer-safety harness', () => {
  const rivalIntelSummaries: ViewerSurface<WorkingState, unknown> = {
    name: 'legendary-wonder rival intel summaries',
    project: (state, viewerId) => [...getLegendaryWonderRivalIntelSummariesForViewer(state, viewerId).entries()],
  };

  function started(revealedTurn: number) {
    return createStartedLegendaryWonderIntelEntry({
      projectKey: 'oracle-of-delphi:rival:city-rival',
      wonderId: 'oracle-of-delphi',
      civId: 'rival',
      civName: 'Rival',
      cityId: 'city-rival',
      cityName: 'Rival Harbor',
      revealedTurn,
    });
  }

  function world(): WorkingState {
    const state = makeLegendaryWonderFixture();
    state.legendaryWonderIntel = recordLegendaryWonderIntel(state, 'player', started(41));
    return state;
  }

  it('keeps remembered intel stable against live changes and other viewers\' intel', () => {
    const base = world();
    expect(getLegendaryWonderRivalIntelSummariesForViewer(base, 'player').has('oracle-of-delphi')).toBe(true);
    expectViewerSafety(rivalIntelSummaries, {
      world: base,
      viewerId: 'player',
      hidden: [
        { label: 'the rival renames the host city after the intel was learned', apply: s => { owned(s.cities, 'city-rival').name = 'New Name'; } },
        { label: 'the rival city is lost from view (all tiles unexplored)', apply: s => {
          owned(owned(s.civilizations, 'player'), 'visibility').tiles = { ...fixtureValue(s.civilizations.player).visibility.tiles, '5,5': 'unexplored' };
        } },
        { label: 'the rival\'s live project races ahead unseen', apply: s => {
          s.legendaryWonderProjects = {
            ...(s.legendaryWonderProjects ?? {}),
            'oracle-of-delphi:rival:city-rival': {
              wonderId: 'oracle-of-delphi', ownerId: 'rival', cityId: 'city-rival', phase: 'building',
              investedProduction: 999, questSteps: [], transferableProduction: 0,
            } as never,
          };
        } },
        { label: 'another viewer records its own intel', apply: s => {
          s.legendaryWonderIntel = { ...(s.legendaryWonderIntel ?? {}), rival: [started(50) as never] };
        } },
      ],
      earned: [{
        label: 'the viewer learns of a later construction start',
        apply: s => { s.legendaryWonderIntel = recordLegendaryWonderIntel(s, 'player', started(60)); },
      }],
    });
  });
});

describe('completion intel skips eliminated humans (#1934)', () => {
  const completion = { wonderId: 'oracle-of-delphi', civId: 'rival', completionTurn: 80, learnedTurn: 80 };

  function knownToRival(eliminated: boolean): WorkingState {
    const state = makeLegendaryWonderFixture();
    owned(state.civilizations, 'rival').knownCivilizations = ['player'];
    owned(state.civilizations, 'player').isEliminated = eliminated;
    return state;
  }

  it('records a rival completion for a living human the rival knows', () => {
    const intel = recordKnownHumanLegendaryWonderCompletionIntel(knownToRival(false), completion);
    expect(intel.player).toEqual([expect.objectContaining({ wonderId: 'oracle-of-delphi', civId: 'rival' })]);
  });

  it('gives an eliminated human no ledger, even though rivals still remember meeting them', () => {
    // Elimination keeps contact memory (it is history), so contact alone used to qualify a dead seat.
    const intel = recordKnownHumanLegendaryWonderCompletionIntel(knownToRival(true), completion);
    expect(intel).not.toHaveProperty('player');
  });

  it('ignores completion intel with non-finite completionTurn or learnedTurn', () => {
    const intel = recordKnownHumanLegendaryWonderCompletionIntel(knownToRival(false), {
      ...completion,
      completionTurn: Number.NaN,
    });
    expect(intel).not.toHaveProperty('player');

    const elimState = knownToRival(true);
    elimState.legendaryWonderIntel = {
      player: [createStartedLegendaryWonderIntelEntry({
        projectKey: 'oracle-of-delphi:rival:city-rival',
        wonderId: 'oracle-of-delphi',
        civId: 'rival',
        civName: 'Rival',
        cityId: 'city-rival',
        cityName: 'Rival Harbor',
        revealedTurn: 10,
      })],
    };
    expect(getLegendaryWonderRivalIntelSummariesForViewer(elimState, 'player').size).toBe(0);

    const nanStartedState = knownToRival(false);
    nanStartedState.legendaryWonderIntel = {
      player: [createStartedLegendaryWonderIntelEntry({
        projectKey: 'oracle-of-delphi:rival:city-rival',
        wonderId: 'oracle-of-delphi',
        civId: 'rival',
        civName: 'Rival',
        cityId: 'city-rival',
        cityName: 'Rival Harbor',
        revealedTurn: Number.NaN,
      })],
    };
    expect(getLegendaryWonderRivalIntelSummariesForViewer(nanStartedState, 'player').size).toBe(0);
  });
});

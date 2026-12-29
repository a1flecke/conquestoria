import type { WorkingState } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import type { GrandContestEffect } from '@/core/types/grand-contests';
import { GRAND_CONTEST_DEFINITIONS } from '@/domain/cities/grand-contests.catalog';
import {
  GRAND_CONTEST_TROPHY_FAMILIES,
  buildGrandContestMedalCase, buildGrandContestMedalMomentItem, buildGrandContestPanelView, describeActiveGrandContestPrizes,
  describeGrandContestEffect,
  formatEditionLabel, getGrandContestTrophyMapEntries,
} from '@/systems/grand-contest-presentation';
import { getGoldToReachShare } from '@/systems/grand-contest-scoring';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { hexKey } from '@/kernel/hex-utils';
import type { GrandContestAward } from '@/core/types/grand-contests';
import {
  ERA_8_TECHS, EXHIBITION_ONLY_TECHS, createContestGame, entrant, giveCapital, majorIds, setActiveContest, setGold, setTechs,
} from '../helpers/grand-contest-fixture';
import { ownedContest, ownedGrandContests } from '../helpers/owned-state';

const WEALTH = 1000;

/** Everyone at era 8, all three in an open Grand Exhibition, and every pair of civilizations has met. */
function openExhibition(): { state: WorkingState; viewer: string; rivals: string[] } {
  const state = createContestGame('grand-contest-presentation');
  const ids = majorIds(state);
  for (const id of ids) setTechs(state, id, ERA_8_TECHS);
  for (const a of ids) for (const b of ids) if (a !== b) meet(state, a, b);
  setActiveContest(state, 'grand-exhibition', {
    edition: 3, closesAfterTurn: state.turn + 7,
    entrants: ids.map(id => entrant(id, WEALTH, 0, state.turn)),
  });
  const viewer = state.currentPlayer;
  return { state, viewer, rivals: ids.filter(id => id !== viewer) };
}

function meet(state: WorkingState, a: string, b: string): void {
  const civ = state.civilizations[a]!;
  state.civilizations[a] = { ...civ, knownCivilizations: [...new Set([...(civ.knownCivilizations ?? []), b])] };
}

function unmeet(state: WorkingState, a: string, b: string): void {
  for (const [x, y] of [[a, b], [b, a]] as const) {
    const civ = state.civilizations[x]!;
    state.civilizations[x] = { ...civ, knownCivilizations: (civ.knownCivilizations ?? []).filter(id => id !== y) };
  }
}

describe('Grand Contest panel view (#1693)', () => {
  it('viewer row is live, rival rows come from published', () => {
    const { state, viewer, rivals } = openExhibition();
    const contest = ownedContest(state);
    contest.entrants[viewer] = { ...contest.entrants[viewer]!, donated: 120 };
    contest.entrants[rivals[0]!] = { ...contest.entrants[rivals[0]!]!, donated: 600 };
    contest.published = { [rivals[0]!]: { share: 0.3, medal: 'silver' }, [viewer]: { share: 0, medal: null }, [rivals[1]!]: { share: 0, medal: null } };

    const view = buildGrandContestPanelView(state, viewer)!;
    expect(view.rows[0]).toMatchObject({ civId: viewer, isViewer: true, share: 0.12, medal: 'bronze', donated: 120 });
    expect(view.rows[1]).toMatchObject({ civId: rivals[0], isViewer: false, share: 0.3, medal: 'silver', donated: null });
    expect(view.rows.map(r => r.civId)).toEqual([viewer, rivals[0], rivals[1]]);
    expect(view).toMatchObject({ contestName: 'Grand Exhibition', editionLabel: '3rd edition', turnsLeft: 7 });
  });

  it("a second hot-seat human does not see the first's same-round donation on the rival row", () => {
    const { state, viewer, rivals } = openExhibition();
    const second = rivals[0]!;
    const before = buildGrandContestPanelView(state, second)!;
    const contest = ownedContest(state);
    contest.entrants[viewer] = { ...contest.entrants[viewer]!, donated: 500, lastDonationTurn: state.turn };

    const after = buildGrandContestPanelView(state, second)!;
    expect(after.rows.find(r => r.civId === viewer)).toEqual(before.rows.find(r => r.civId === viewer));
  });

  it('an unmet rival has no row at all: an anonymous line would still reveal it (viewer-safety contract)', () => {
    const { state, viewer, rivals } = openExhibition();
    unmeet(state, viewer, rivals[1]!);
    ownedContest(state).published = { [rivals[0]!]: { share: 0.1, medal: 'bronze' }, [rivals[1]!]: { share: 0.2, medal: 'bronze' } };
    const rows = buildGrandContestPanelView(state, viewer)!.rows.filter(r => !r.isViewer);
    expect(rows.map(r => r.civId)).toEqual([rivals[0]]);
  });

  it('a met rival shows its name and a sanitized colour', () => {
    const { state, viewer, rivals } = openExhibition();
    state.civilizations[rivals[0]!] = { ...state.civilizations[rivals[0]!]!, color: 'red;background:url(x)' };
    ownedContest(state).published = { [rivals[0]!]: { share: 0.2, medal: 'bronze' } };
    const row = buildGrandContestPanelView(state, viewer)!.rows.find(r => r.civId === rivals[0])!;
    expect(row.name).toBe(state.civilizations[rivals[0]!]!.name);
    expect(row.color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('locked viewer sees "Unlocks with <tech name>", and the era text when only the era is missing', () => {
    const { state, viewer } = openExhibition();
    delete ownedContest(state).entrants[viewer];
    setTechs(state, viewer, ERA_8_TECHS.filter(id => id !== 'engineering-exhibition'));
    const techName = TECH_TREE.find(t => t.id === 'engineering-exhibition')!.name;
    expect(buildGrandContestPanelView(state, viewer)!.viewerStatus).toEqual({ kind: 'locked', reasonText: `Unlocks with ${techName}` });

    setTechs(state, viewer, ['engineering-exhibition']);
    expect(buildGrandContestPanelView(state, viewer)!.viewerStatus).toEqual({ kind: 'locked', reasonText: 'Unlocks in Era 8' });
  });

  it('an eligible viewer with no entrant record joins at the end of the turn', () => {
    const { state, viewer } = openExhibition();
    delete ownedContest(state).entrants[viewer];
    setTechs(state, viewer, EXHIBITION_ONLY_TECHS);
    expect(buildGrandContestPanelView(state, viewer)!.viewerStatus).toEqual({ kind: 'joins-at-turn-end' });
  });

  it('quick options reach the medal exactly and omit unaffordable tiers', () => {
    const { state, viewer } = openExhibition();
    const contest = ownedContest(state);
    contest.entrants[viewer] = { ...contest.entrants[viewer]!, donated: 150 };
    const live = contest.entrants[viewer]!;
    setGold(state, viewer, getGoldToReachShare(live, 0.25));

    const status = buildGrandContestPanelView(state, viewer)!.viewerStatus;
    expect(status.kind).toBe('entrant');
    if (status.kind !== 'entrant') return;
    expect(status.options).toEqual([
      { label: `Reach Silver: ${getGoldToReachShare(live, 0.25)} gold`, amount: getGoldToReachShare(live, 0.25), warnings: [] },
    ]);
    for (const option of status.options) {
      expect((live.donated + option.amount) / live.wealth).toBeGreaterThanOrEqual(0.25);
      expect((live.donated + option.amount - 1) / live.wealth).toBeLessThan(0.25);
    }

    setGold(state, viewer, 10_000);
    const rich = buildGrandContestPanelView(state, viewer)!.viewerStatus;
    expect(rich.kind === 'entrant' && rich.options.map(o => o.label.split(':')[0])).toEqual(['Reach Silver', 'Reach Gold']);
  });

  it('prize text matches effect data for every roster entry', () => {
    const expected = (effect: GrandContestEffect): string => {
      switch (effect.kind) {
        case 'food': return `+${effect.amount} food in every city`;
        case 'production': return `+${effect.amount} production in every city`;
        case 'happiness': return `+${effect.amount} happiness`;
        case 'unit-xp': return `New combat units start with +${effect.amount} experience`;
      }
    };
    for (const def of Object.values(GRAND_CONTEST_DEFINITIONS)) {
      const { state, viewer } = openExhibition();
      ownedContest(state).contestId = def.id;
      const prizes = buildGrandContestPanelView(state, viewer)!.prizes;
      expect(prizes).toEqual({
        bronze: expected({ kind: def.medalEffectKind, amount: def.medalAmounts[0] }),
        silver: expected({ kind: def.medalEffectKind, amount: def.medalAmounts[1] }),
        gold: expected({ kind: def.medalEffectKind, amount: def.medalAmounts[2] }),
        champion: expected(def.championEffect),
      });
      expect(describeGrandContestEffect(def.championEffect)).toBe(expected(def.championEffect));
    }
  });

  it('formats ordinal edition labels', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map(formatEditionLabel)).toEqual([
      '1st edition', '2nd edition', '3rd edition', '4th edition', '11th edition', '12th edition', '13th edition',
      '21st edition', '22nd edition', '23rd edition', '101st edition',
    ]);
  });

  it('returns null with no open contest or with the flag off', () => {
    const { state, viewer } = openExhibition();
    expect(buildGrandContestPanelView({ ...state, settings: { ...state.settings, grandContests: 'off' } }, viewer)).toBeNull();
    expect(buildGrandContestPanelView({ ...state, grandContests: { ...state.grandContests!, active: {} } }, viewer)).toBeNull();
  });

  it("the medal case lists only the viewer's own awards, newest first", () => {
    const { state, viewer, rivals } = openExhibition();
    ownedGrandContests(state).awards = [
      { contestId: 'harvest-fair', edition: 1, civId: viewer, medal: 'silver', champion: false, awardedTurn: 5, halfwayTurn: 20 },
      { contestId: 'grand-exhibition', edition: 2, civId: rivals[0]!, medal: 'gold', champion: true, awardedTurn: 9, halfwayTurn: 25 },
      { contestId: 'grand-exhibition', edition: 2, civId: viewer, medal: 'gold', champion: true, awardedTurn: 9, halfwayTurn: 25 },
    ];
    expect(buildGrandContestMedalCase(state, viewer)).toEqual([
      { contestName: 'Grand Exhibition', editionLabel: '2nd edition', medal: 'gold', champion: true, turn: 9 },
      { contestName: 'World Harvest Fair', editionLabel: '1st edition', medal: 'silver', champion: false, turn: 5 },
    ]);
  });

describe('buildGrandContestMedalMomentItem (#1693)', () => {
  function closedFor(state: WorkingState) {
    const [p1, p2, p3] = majorIds(state);
    const capitalId = giveCapital(state, p1!);
    return {
      ids: [p1!, p2!, p3!] as const, capitalId,
      event: {
        contestId: 'grand-exhibition' as const, edition: 2,
        results: [
          { civId: p1!, medal: 'gold' as const, champion: true, landmarkCityId: capitalId },
          { civId: p2!, medal: 'silver' as const, champion: false },
          { civId: p3!, medal: null, champion: false },
        ],
      },
    };
  }

  it('queues only for a human medallist: the champion gets its title, trophy city and both prizes', () => {
    const state = createContestGame('medal-moment');
    const { ids: [p1], capitalId, event } = closedFor(state);
    state.currentPlayer = p1;
    state.civilizations[p1] = { ...state.civilizations[p1]!, isHuman: true };
    expect(buildGrandContestMedalMomentItem(state, event)).toEqual({
      civId: p1, contestId: 'grand-exhibition', edition: 2, contestName: 'Grand Exhibition', icon: '🎡', champion: true,
      headline: `You won the Grand Exhibition! A trophy now stands in ${state.cities[capitalId]!.name}.`,
      prizeLines: [
        describeGrandContestEffect({ kind: GRAND_CONTEST_DEFINITIONS['grand-exhibition'].medalEffectKind, amount: GRAND_CONTEST_DEFINITIONS['grand-exhibition'].medalAmounts[2] }),
        describeGrandContestEffect(GRAND_CONTEST_DEFINITIONS['grand-exhibition'].championEffect),
      ],
    });
  });

  it('a medallist gets its medal prize only', () => {
    const state = createContestGame('medal-moment');
    const { ids: [, p2], event } = closedFor(state);
    state.currentPlayer = p2;
    state.civilizations[p2] = { ...state.civilizations[p2]!, isHuman: true };
    const item = buildGrandContestMedalMomentItem(state, event)!;
    expect(item.headline).toBe('You earned Silver in the Grand Exhibition.');
    expect(item.prizeLines).toHaveLength(1);
    expect(item.champion).toBe(false);
  });

  it('nothing for a seat without a medal, and nothing for a non-human seat', () => {
    const state = createContestGame('medal-moment');
    const { ids: [p1, , p3], event } = closedFor(state);
    state.currentPlayer = p3;
    state.civilizations[p3] = { ...state.civilizations[p3]!, isHuman: true };
    expect(buildGrandContestMedalMomentItem(state, event)).toBeNull();
    state.currentPlayer = p1;
    state.civilizations[p1] = { ...state.civilizations[p1]!, isHuman: false };
    expect(buildGrandContestMedalMomentItem(state, event)).toBeNull();
  });
});

describe('getGrandContestTrophyMapEntries (#1693)', () => {
  const award = (over: Partial<GrandContestAward>): GrandContestAward => ({
    contestId: 'grand-exhibition', edition: 1, civId: 'x', medal: 'gold', champion: true, awardedTurn: 10, halfwayTurn: 25, ...over,
  });
  function world() {
    const state = createContestGame('trophy-entries');
    const [p1, p2] = majorIds(state);
    const capitalId = giveCapital(state, p1!);
    const city = state.cities[capitalId]!;
    state.civilizations[p2!] = {
      ...state.civilizations[p2!]!,
      visibility: { ...state.civilizations[p2!]!.visibility, tiles: { ...state.civilizations[p2!]!.visibility.tiles, [hexKey(city.position)]: 'fog' } },
    };
    state.grandContests = {
      ...state.grandContests!,
      awards: [
        award({ civId: p1!, landmarkCityId: capitalId }),
        award({ civId: p1!, contestId: 'harvest-fair', edition: 3, landmarkCityId: capitalId, awardedTurn: 60 }),
        award({ civId: p1!, champion: false, medal: 'silver' }),
        award({ civId: p2!, landmarkCityId: 'city-gone', edition: 2 }),
      ],
    };
    return { state, p1: p1!, p2: p2!, capitalId, city };
  }

  it('one trophy per champion award, labelled with the edition', () => {
    const { state, p2, capitalId, city } = world();
    expect(getGrandContestTrophyMapEntries(state, p2)).toEqual([
      { cityId: capitalId, coord: city.position, family: GRAND_CONTEST_TROPHY_FAMILIES['grand-exhibition'], label: 'Grand Exhibition, 1st edition' },
      { cityId: capitalId, coord: city.position, family: GRAND_CONTEST_TROPHY_FAMILIES['harvest-fair'], label: 'World Harvest Fair, 3rd edition' },
    ]);
  });

  it('a trophy stays on its city after capture', () => {
    const { state, p1, p2, capitalId } = world();
    state.cities[capitalId] = { ...state.cities[capitalId]!, owner: p2 };
    state.civilizations[p1] = { ...state.civilizations[p1]!, cities: [] };
    expect(getGrandContestTrophyMapEntries(state, p2).map(e => e.cityId)).toEqual([capitalId, capitalId]);
  });

  it('undiscovered cities show no trophy', () => {
    const { state, p2, city } = world();
    const tiles = { ...state.civilizations[p2]!.visibility.tiles };
    delete tiles[hexKey(city.position)];
    state.civilizations[p2] = { ...state.civilizations[p2]!, visibility: { ...state.civilizations[p2]!.visibility, tiles } };
    expect(getGrandContestTrophyMapEntries(state, p2)).toEqual([]);
  });
});
});

describe('active Grand Contest prizes, as the city panel lists them (#2045)', () => {
  function withAward(award: Omit<GrandContestAward, 'awardedTurn' | 'halfwayTurn'>, turn: number): { state: WorkingState; civId: string } {
    const state = createContestGame('grand-contest-prize-lines');
    state.grandContests = {
      ...state.grandContests!,
      history: { [award.contestId]: { lastEdition: award.edition, lastClosedTurn: 20 } },
      awards: [{ ...award, awardedTurn: 20, halfwayTurn: 35 }],
    };
    state.turn = turn;
    return { state, civId: award.civId };
  }

  it('a medal at full strength says when it drops to half', () => {
    const civId = 'player';
    const { state } = withAward({ contestId: 'grand-exhibition', edition: 2, civId, medal: 'gold', champion: false }, 30);
    expect(describeActiveGrandContestPrizes(state, civId)).toEqual([
      '🎡 Grand Exhibition, Gold medal: +3 production in every city. Full strength until turn 35, then half.',
    ]);
  });

  it('after the halfway turn it says half strength, until the next edition opens', () => {
    const civId = 'player';
    const { state } = withAward({ contestId: 'grand-exhibition', edition: 2, civId, medal: 'silver', champion: true }, 35);
    expect(describeActiveGrandContestPrizes(state, civId)).toEqual([
      '🎡 Grand Exhibition, Silver medal: +2 production in every city. Half strength until the next Grand Exhibition opens.',
      `🎡 Grand Exhibition, Champion: ${describeGrandContestEffect(GRAND_CONTEST_DEFINITIONS['grand-exhibition'].championEffect)}. Half strength until the next Grand Exhibition opens.`,
    ]);
  });

  it('nothing once the next edition has opened, and nothing for another civ', () => {
    const civId = 'player';
    const { state } = withAward({ contestId: 'grand-exhibition', edition: 2, civId, medal: 'gold', champion: false }, 30);
    expect(describeActiveGrandContestPrizes(state, 'ai-1')).toEqual([]);
    state.grandContests = { ...state.grandContests!, history: { 'grand-exhibition': { lastEdition: 3, lastClosedTurn: 50 } } };
    expect(describeActiveGrandContestPrizes(state, civId)).toEqual([]);
  });

  it('sanitizes non-finite closesAfterTurn in getGrandContestBadge and buildGrandContestPanelView', async () => {
    const { getGrandContestBadge, buildGrandContestPanelView } = await import('@/systems/grand-contest-presentation');
    const state = createContestGame('grand-contest-nan-turns');
    state.grandContests = {
      ...state.grandContests!,
      active: {
        'grand-exhibition': {
          id: 'grand-exhibition#1',
          contestId: 'grand-exhibition',
          edition: 1,
          openedTurn: 1,
          closesAfterTurn: Number.NaN,
          entrants: {},
          published: {},
        },
      },
    };
    const badge = getGrandContestBadge(state);
    expect(badge?.turnsLeft).toBe(0);
    const view = buildGrandContestPanelView(state, 'player');
    expect(view?.turnsLeft).toBe(0);

    const { state: prizeState } = withAward({ contestId: 'grand-exhibition', edition: 2, civId: 'player', medal: 'gold', champion: false }, 30);
    const elimPrizeState = {
      ...prizeState,
      civilizations: {
        ...prizeState.civilizations,
        player: { ...prizeState.civilizations.player!, isEliminated: true },
      },
    };
    expect(describeActiveGrandContestPrizes(elimPrizeState, 'player')).toEqual([]);

    const medalState = {
      ...prizeState,
      grandContests: {
        ...prizeState.grandContests!,
        awards: [
          { contestId: 'harvest-fair' as const, edition: 1, civId: 'player', medal: 'silver' as const, champion: false, awardedTurn: 20, halfwayTurn: 35 },
          { contestId: 'grand-exhibition' as const, edition: 1, civId: 'player', medal: 'gold' as const, champion: true, awardedTurn: 20, halfwayTurn: 35 },
          { contestId: 'harvest-fair' as const, edition: 2, civId: 'player', medal: 'bronze' as const, champion: false, awardedTurn: Number.NaN, halfwayTurn: 35 },
        ],
      },
    };
    expect(buildGrandContestMedalCase(medalState, 'player').map(entry => `${entry.contestName}:${entry.turn}`)).toEqual([
      'Grand Exhibition:20',
      'World Harvest Fair:20',
      'World Harvest Fair:NaN',
    ]);
  });
});

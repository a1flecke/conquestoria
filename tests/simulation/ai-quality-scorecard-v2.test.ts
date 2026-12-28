/** #2306: Scorecard v2's competence and world-actor scores, the round observer and the arena's statistics. */
import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { createMicroBoard } from '../helpers/micro-board';
import {
  COMPETENCE_CATEGORY_IDS,
  SCORECARD_V2_CONFIG,
  poolRates,
  scoreCompetence,
  scoreNpcHealth,
  type ActorUnitRound,
  type CompetenceRound,
} from './ai-quality-scorecard';
import { holmAdjust, signTestPValue, wilsonInterval } from './arena-statistics';
import { observeCompetenceRound, watchCompetenceEvents } from './competence-observer';

function round(parts: Partial<CompetenceRound> = {}): CompetenceRound {
  return { civs: [], sieges: [], captures: [], attacks: [], actorUnits: [], cityStates: [], camps: [], ...parts };
}

const civ = (parts: Partial<CompetenceRound['civs'][number]> = {}): CompetenceRound['civs'][number] => (
  { civId: 'a', living: true, rivalsLiving: true, rivalInSight: false, cities: 1, completedTechs: 5, ...parts });

const actor = (parts: Partial<ActorUnitRound> & Pick<ActorUnitRound, 'kind'>): ActorUnitRound => ({
  id: 'u', ownerId: parts.kind, healthBefore: 100, healthAfter: 100, moved: false, attacked: false,
  homeDistanceBefore: null, homeDistanceAfter: null, ...parts,
});

describe('Scorecard v2 competence', () => {
  it('counts each besieged city and each attacked unit once', () => {
    const rounds = [
      round({ sieges: [{ civId: 'a', cityId: 'x' }, { civId: 'a', cityId: 'y' }], attacks: [{ civId: 'a', defenderId: 'd', killed: false }] }),
      round({
        sieges: [{ civId: 'a', cityId: 'x' }],
        captures: [{ civId: 'a', cityId: 'x' }],
        attacks: [{ civId: 'a', defenderId: 'd', killed: true }, { civId: 'a', defenderId: 'e', killed: false }],
      }),
    ];
    const scores = scoreCompetence(rounds, ['move'], ['move', 'attack']);
    expect(scores.siegeConversionRate).toEqual({ hits: 1, opportunities: 2, score: 50 });
    expect(scores.focusFireKillEfficiency).toEqual({ hits: 1, opportunities: 2, score: 50 });
    expect(scores.actionFamilyCoverage).toEqual({ hits: 1, opportunities: 2, score: 50 });
  });

  it('scores contact and momentum per civilization, and only the civilizations asked for', () => {
    const rounds = Array.from({ length: 21 }, (_, turn) => round({
      civs: [
        civ({ rivalInSight: turn % 2 === 0, completedTechs: turn < 10 ? 5 : 6 }),
        civ({ civId: 'b', rivalInSight: true }),
      ],
    }));
    const scores = scoreCompetence(rounds, [], [], ['a']);
    expect(scores.reconContactRate).toEqual({ hits: 11, opportunities: 21, score: 52.381 });
    // Two ten-round windows: a tech in the first, nothing in the second.
    expect(scores.victoryMomentum).toEqual({ hits: 1, opportunities: 2, score: 50 });
  });

  it('gives no score, rather than zero, where nothing gave the chance', () => {
    const scores = scoreCompetence([round()], [], []);
    for (const id of COMPETENCE_CATEGORY_IDS) expect(scores[id].score).toBeNull();
  });

  it('pools counts across games before taking a rate', () => {
    const one = scoreCompetence([round({ sieges: [{ civId: 'a', cityId: 'x' }] })], [], []);
    const two = scoreCompetence([round({ captures: [{ civId: 'a', cityId: 'x' }] })], [], []);
    expect(poolRates(COMPETENCE_CATEGORY_IDS, [one, two]).siegeConversionRate).toEqual({ hits: 1, opportunities: 2, score: 50 });
  });

  it('judges weak-civilization pressure by wars that are fought', () => {
    expect(SCORECARD_V2_CONFIG.requireActivePressureForWeakCiv).toBe(true);
  });
});

describe('Scorecard v2 world actors', () => {
  it('asks a wounded beast to heal or head home', () => {
    const health = scoreNpcHealth([round({ actorUnits: [
      actor({ kind: 'beast', healthBefore: 40, healthAfter: 50 }),
      actor({ kind: 'beast', healthBefore: 40, healthAfter: 40, homeDistanceBefore: 3, homeDistanceAfter: 2 }),
      actor({ kind: 'beast', healthBefore: 40, healthAfter: 40, homeDistanceBefore: 2, homeDistanceAfter: 3 }),
      actor({ kind: 'beast' }),
    ] })]);
    expect(health.beastRegenRetreatRate).toEqual({ hits: 2, opportunities: 3, score: 66.667 });
  });

  it('does not judge a beast killed before it did anything, but does one that died attacking (#2311)', () => {
    const health = scoreNpcHealth([round({ actorUnits: [
      actor({ kind: 'beast', healthBefore: 40, healthAfter: 0, homeDistanceBefore: 1, homeDistanceAfter: null }),
      actor({ kind: 'beast', healthBefore: 40, healthAfter: 0, attacked: true, homeDistanceBefore: 1, homeDistanceAfter: null }),
    ] })]);
    expect(health.beastRegenRetreatRate).toEqual({ hits: 0, opportunities: 1, score: 0 });
  });

  it('calls a barbarian far from every camp frozen after five still rounds', () => {
    const still = round({ actorUnits: [actor({ kind: 'barbarian', homeDistanceAfter: 9 })] });
    const health = scoreNpcHealth(Array.from({ length: 8 }, () => still));
    expect(health.barbarianZeroStrayFreezeRate).toEqual({ hits: 4, opportunities: 8, score: 50 });
  });

  it('asks each pirate fleet and rebel band to act, and each city-state to keep a garrison', () => {
    const health = scoreNpcHealth([round({
      actorUnits: [actor({ kind: 'pirate', moved: true }), actor({ kind: 'rebel' }), actor({ kind: 'rebel', attacked: true }),
        actor({ kind: 'rebel' }), actor({ kind: 'rebel', pressing: true })],
      cityStates: [{ id: 'mc-sparta', garrisoned: true }, { id: 'mc-carthage', garrisoned: false }],
    })]);
    expect(health.pirateRaidAndRelocationRate.score).toBe(100);
    expect(health.rebelActiveEngagementRate.score).toBe(50);
    expect(health.minorCivGarrisonIntegrity.score).toBe(50);
  });

  it('measures how differently the camp archetypes behave', () => {
    const camp = (campId: string, archetype: string, objective: string) => ({ campId, archetype, objective });
    const alike = scoreNpcHealth([round({ camps: [camp('1', 'raider', 'defend'), camp('2', 'predator', 'defend')] })]);
    const apart = scoreNpcHealth([round({ camps: [camp('1', 'raider', 'raid'), camp('2', 'predator', 'defend')] })]);
    expect([alike.archetypeDivergence.score, apart.archetypeDivergence.score]).toEqual([0, 100]);
  });
});

describe('competence observer', () => {
  it('sees a siege, a rival in sight and an outsider that did not act', () => {
    const state = createMicroBoard({
      civs: {
        player: { cities: [{ q: 2, r: 2 }], units: [] },
        'ai-1': { cities: [{ q: 7, r: 7 }], atWarWith: ['player'], units: [['warrior', { q: 3, r: 2 }], ['archer', { q: 2, r: 3 }]] },
      },
      units: [{ type: 'warrior', owner: 'rebels', at: { q: 9, r: 0 }, id: 'rebel' }],
    });
    const seen = observeCompetenceRound(state, state, watchCompetenceEvents(new EventBus()).take());
    expect(seen.sieges).toEqual([{ civId: 'ai-1', cityId: Object.values(state.cities)[0]!.id }]);
    expect(seen.civs.find(row => row.civId === 'ai-1')).toMatchObject({ rivalInSight: true, cities: 1 });
    expect(seen.actorUnits).toEqual([expect.objectContaining({ id: 'rebel', kind: 'rebel', moved: false, attacked: false })]);
  });
});

describe('arena statistics', () => {
  it('gives the Wilson interval, the exact sign test and the Holm adjustment', () => {
    const { low, high } = wilsonInterval(30, 60);
    expect([low.toFixed(3), high.toFixed(3)]).toEqual(['0.377', '0.623']);
    expect(signTestPValue(9, 1)).toBeCloseTo(22 / 1024, 10);
    expect(signTestPValue(5, 5)).toBe(1);
    expect(holmAdjust([0.04, 0.01, 0.03])).toEqual([0.06, 0.03, 0.06]);
  });
});

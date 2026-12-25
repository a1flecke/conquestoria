import { workingStateOf } from '@/core/working-state';
import { describe, expect, it } from 'vitest';
import type { CampaignCivSample, CampaignRoundSample } from './campaign-sample';
import {
  DEFAULT_SCORECARD_CONFIG,
  SCORECARD_CATEGORY_IDS,
  scoreAIQuality,
  summarizeScorecards,
} from './ai-quality-scorecard';
import { ownedAll } from '../helpers/owned-state';
import { simTimeout } from '../helpers/sim-timeout';

type CivSpec = Partial<CampaignCivSample> & { civId: string };

function civ(spec: CivSpec): CampaignCivSample {
  return {
    isHuman: false,
    isEliminated: false,
    living: true,
    cities: 1,
    population: 3,
    units: 2,
    settlers: 0,
    workers: 0,
    completedTechs: 0,
    civEra: 1,
    hasCurrentResearch: true,
    availableTechCount: 5,
    gold: 50,
    citiesWithEmptyQueue: 0,
    emptyQueueCityIds: [],
    convertingCityIds: [],
    atWarWith: [],
    activePlanCount: 0,
    maxPlanNoProgressRounds: 0,
    nationalIntent: null,
    capturesMade: 0,
    capturesSuffered: 0,
    peaceEventsInvolvingCiv: 0,
    warDeclarationsInvolvingCiv: 0,
    settlerUnitIds: [],
    undefendedCityIds: [],
    attacksMade: 0,
    attacksLost: 0,
    ...spec,
  };
}

function round(index: number, civs: CampaignCivSample[]): CampaignRoundSample {
  return {
    round: index,
    turn: index + 1,
    era: 1,
    gameOver: false,
    winner: null,
    gameOverReason: null,
    minorCivCount: 0,
    barbarianCampCount: 0,
    totalUnits: 0,
    totalCities: 0,
    stateBytesBeforeRound: 0,
    planProgressTransitions: 0,
    civs,
  };
}

/** `count` rounds of one AI civ built from `spec(roundIndex)`. Tech progress is steady unless the spec overrides it. */
function campaign(count: number, spec: (r: number) => Partial<CampaignCivSample>): CampaignRoundSample[] {
  return Array.from({ length: count }, (_, r) =>
    round(r, [civ({ civId: 'ai-1', completedTechs: r, ...spec(r) })]));
}

describe('AI quality scorecard', () => {
  it('scores a healthy civ zero in every category', () => {
    const card = scoreAIQuality(campaign(50, () => ({})));
    expect(card.mistakeIndex).toBe(0);
    for (const id of SCORECARD_CATEGORY_IDS) expect(card.categories[id].mistakes).toBe(0);
    expect(card.outcomes.aiCivRounds).toBe(50);
  });

  it('counts a settler held past the grace window, one mistake per extra round', () => {
    const grace = DEFAULT_SCORECARD_CONFIG.settlerGraceRounds;
    const card = scoreAIQuality(campaign(grace + 5, () => ({ settlers: 1, settlerUnitIds: ['u-s1'] })));
    expect(card.categories['idle-settler']).toMatchObject({ mistakes: 5, opportunities: grace + 5 });
  });

  it('restarts the settler clock for a new settler id', () => {
    const grace = DEFAULT_SCORECARD_CONFIG.settlerGraceRounds;
    const card = scoreAIQuality(campaign(grace * 2, r => ({
      settlers: 1,
      settlerUnitIds: [r < grace ? 'u-s1' : 'u-s2'],
    })));
    expect(card.categories['idle-settler'].mistakes).toBe(0);
  });

  it('counts an idle city only when it is not converting and output was discarded', () => {
    const card = scoreAIQuality(campaign(10, r => ({
      cities: 2,
      emptyQueueCityIds: ['c1', 'c2'],
      convertingCityIds: ['c2'],
      production: {
        produced: 10, appliedToBuild: 0, carriedOver: 0, convertedGold: 5, convertedScience: 0,
        discarded: r < 5 ? 5 : 0, suppressedByLock: 0, withheldByMaterials: false,
      },
    })));
    expect(card.categories['idle-city']).toMatchObject({ mistakes: 5, opportunities: 20 });
  });

  it('counts undefended cities only while at war with a major civilization', () => {
    const card = scoreAIQuality(campaign(10, r => ({
      cities: 2,
      undefendedCityIds: ['c1'],
      atWarWith: r < 4 ? ['ai-2'] : ['mc-sparta'],
    })));
    expect(card.categories['undefended-city-at-war']).toMatchObject({ mistakes: 4, opportunities: 8 });
  });

  it('flags a treasury above the era- and size-scaled hoard line', () => {
    const { goldHoardFloor } = DEFAULT_SCORECARD_CONFIG;
    const card = scoreAIQuality(campaign(10, r => ({ gold: r < 3 ? goldHoardFloor + 1 : goldHoardFloor })));
    expect(card.categories['gold-hoard']).toMatchObject({ mistakes: 3, opportunities: 10 });
  });

  it('counts missed purchases above the hoard line but excludes proven surplus and actual purchases', () => {
    const card = scoreAIQuality(campaign(10, r => ({
      gold: 100000, rushOptions: { [r < 4 ? 'useful' : 'finishes-this-turn']: 1 },
      rushGoldSpent: r < 2 ? 100 : 0,
    })));
    expect(card.categories['gold-hoard']).toMatchObject({ mistakes: 2, opportunities: 10 });
  });

  it('does not call a large treasury a hoard when the empire is large and advanced', () => {
    const card = scoreAIQuality(campaign(5, () => ({ gold: 5000, cities: 6, civEra: 8 })));
    expect(card.categories['gold-hoard'].mistakes).toBe(0);
  });

  it('counts research stalls: no choice made, and a long gap since the last completion', () => {
    const gap = DEFAULT_SCORECARD_CONFIG.researchGapRounds;
    const card = scoreAIQuality(campaign(gap + 10, () => ({ completedTechs: 4 })));
    expect(card.categories['research-stall'].mistakes).toBe(10);

    const noChoice = scoreAIQuality(campaign(10, r => ({ hasCurrentResearch: r >= 3, completedTechs: 0 })));
    expect(noChoice.categories['research-stall'].mistakes).toBe(3);
  });

  it('does not count a research stall when nothing is left to research', () => {
    const card = scoreAIQuality(campaign(80, () => ({ completedTechs: 90, availableTechCount: 0, hasCurrentResearch: false })));
    expect(card.categories['research-stall']).toMatchObject({ mistakes: 0, opportunities: 0 });
  });

  it('flags an army far larger than the empire supports', () => {
    const { unitsPerCity, unitExcessBase } = DEFAULT_SCORECARD_CONFIG;
    const card = scoreAIQuality(campaign(4, r => ({ cities: 2, units: unitsPerCity * 2 + unitExcessBase + (r < 2 ? 1 : 0) })));
    expect(card.categories['unit-excess'].mistakes).toBe(2);
  });

  it('rates losing attacks against attacks made, from cumulative counters', () => {
    const card = scoreAIQuality(campaign(4, r => ({ attacksMade: r * 2, attacksLost: r })));
    expect(card.categories['losing-attack']).toMatchObject({ mistakes: 3, opportunities: 6, ratePer100: 50 });
  });

  it('counts plan rounds without progress past the stuck threshold', () => {
    const stuck = DEFAULT_SCORECARD_CONFIG.planStuckRounds;
    const card = scoreAIQuality(campaign(6, r => ({
      activePlanCount: r === 0 ? 0 : 1,
      maxPlanNoProgressRounds: r < 3 ? stuck : stuck + 1,
    })));
    expect(card.categories['plan-stuck']).toMatchObject({ mistakes: 3, opportunities: 5 });
  });

  it('counts a weak civilization left alone after the grace period, and not one under attack', () => {
    const grace = DEFAULT_SCORECARD_CONFIG.weakCivGraceRounds;
    const samples = Array.from({ length: grace + 10 }, (_, r) => round(r, [
      civ({ civId: 'ai-1', completedTechs: r, cities: 4, units: 12, atWarWith: r >= grace + 6 ? ['player'] : [] }),
      civ({ civId: 'player', isHuman: true, completedTechs: r, cities: 1, units: 1 }),
    ]));
    const card = scoreAIQuality(samples);
    expect(card.categories['weak-civ-ignored']).toMatchObject({ mistakes: 6, opportunities: 10 });
  });

  it('counts a weak civilization paying tribute to a strong AI as not ignored (#1934)', () => {
    const grace = DEFAULT_SCORECARD_CONFIG.weakCivGraceRounds;
    const samples = Array.from({ length: grace + 10 }, (_, r) => round(r, [
      civ({ civId: 'ai-1', completedTechs: r, cities: 4, units: 12 }),
      civ({ civId: 'ai-2', completedTechs: r, cities: 1, units: 1, paysTributeTo: r >= grace + 4 ? ['ai-1'] : [] }),
      civ({ civId: 'ai-3', completedTechs: r, cities: 1, units: 1, paysTributeTo: ['player'] }),
      civ({ civId: 'player', isHuman: true, completedTechs: r, cities: 4, units: 12 }),
    ]));
    const card = scoreAIQuality(samples);
    // ai-2: 4 ignored rounds, then 6 paying ai-1. ai-3 pays only the human seat, which is no AI's pressure: 10 ignored.
    expect(card.categories['weak-civ-ignored']).toMatchObject({ mistakes: 14, opportunities: 20 });
  });

  it('supports optional active-pressure weak-civ diagnostic without altering DEFAULT_SCORECARD_CONFIG (#2254)', () => {
    const grace = DEFAULT_SCORECARD_CONFIG.weakCivGraceRounds;
    // Paper war: ai-1 declares war on ai-2 at round `grace` and stalls for 25 rounds with zero attacks or captures.
    const samples = Array.from({ length: grace + 25 }, (_, r) => round(r, [
      civ({
        civId: 'ai-1', completedTechs: r, cities: 4, units: 12,
        atWarWith: r >= grace ? ['ai-2'] : [], attacksMade: 0, capturesMade: 0,
      }),
      civ({
        civId: 'ai-2', completedTechs: r, cities: 1, units: 1,
        atWarWith: r >= grace ? ['ai-1'] : [],
      }),
    ]));
    // Default config keeps Phase 0 historical comparability (atWarWith counts as pressed).
    expect(scoreAIQuality(samples).categories['weak-civ-ignored'].mistakes).toBe(0);
    // Honest physical-pressure config flags a war once it exceeds 15 stalled rounds (rounds grace+15..grace+24 = 10).
    const honest = scoreAIQuality(samples, { ...DEFAULT_SCORECARD_CONFIG, requireActivePressureForWeakCiv: true });
    expect(honest.categories['weak-civ-ignored'].mistakes).toBe(10);
  });

  it('ignores human seats, eliminated civs and rounds before a civ has a city', () => {
    const samples = Array.from({ length: 20 }, (_, r) => round(r, [
      civ({ civId: 'player', isHuman: true, gold: 99999, completedTechs: 0 }),
      civ({ civId: 'ai-2', isEliminated: true, living: false, cities: 0, gold: 99999 }),
      civ({ civId: 'ai-3', cities: 0, units: 1, settlers: 1, settlerUnitIds: ['u-1'], hasCurrentResearch: false, completedTechs: 0 }),
    ]));
    const card = scoreAIQuality(samples);
    expect(card.categories['gold-hoard'].mistakes).toBe(0);
    expect(card.categories['research-stall'].mistakes).toBe(0);
    // A city-less civ that keeps its settler is an expansion failure, so the settler still counts.
    expect(card.categories['idle-settler'].mistakes).toBe(20 - DEFAULT_SCORECARD_CONFIG.settlerGraceRounds);
  });

  it('sums category rates into the mistake index and reports per-civ counts', () => {
    const samples = Array.from({ length: 10 }, (_, r) => round(r, [
      civ({ civId: 'ai-1', completedTechs: r, gold: DEFAULT_SCORECARD_CONFIG.goldHoardFloor + 1 }),
      civ({ civId: 'ai-2', completedTechs: r }),
    ]));
    const card = scoreAIQuality(samples);
    expect(card.categories['gold-hoard']).toMatchObject({ mistakes: 10, opportunities: 20, ratePer100: 50 });
    expect(card.mistakeIndex).toBe(50);
    expect(card.perCiv.map(c => [c.civId, c.categories['gold-hoard'].mistakes])).toEqual([['ai-1', 10], ['ai-2', 0]]);
  });

  it('reports campaign outcomes beside the mistakes', () => {
    const samples = Array.from({ length: 3 }, (_, r) => round(r, [
      civ({ civId: 'ai-1', completedTechs: 10 + r, cities: 3, capturesMade: r }),
      civ({ civId: 'ai-2', completedTechs: 5, cities: r < 2 ? 1 : 0, living: r < 2, isEliminated: r >= 2, capturesSuffered: r }),
    ]));
    expect(scoreAIQuality(samples).outcomes).toEqual({
      aiCivRounds: 5,
      aiCivsAtEnd: 2,
      aiCivsEliminated: 1,
      meanAiCitiesAtEnd: 1.5,
      meanAiCompletedTechsAtEnd: 8.5,
      aiCapturesMade: 2,
      aiCapturesSuffered: 2,
    });
  });

  it('is deterministic for identical samples', () => {
    const samples = campaign(30, r => ({ gold: r * 40, settlers: 1, settlerUnitIds: ['u-1'] }));
    expect(JSON.stringify(scoreAIQuality(samples))).toBe(JSON.stringify(scoreAIQuality(samples)));
  });
});

describe('AI quality scorecard summary across scenarios', () => {
  const hoarder = (rounds: number) => scoreAIQuality(campaign(rounds, () => ({ gold: DEFAULT_SCORECARD_CONFIG.goldHoardFloor + 1 })));
  const healthy = (rounds: number) => scoreAIQuality(campaign(rounds, () => ({})));

  it('pools raw counts before taking rates, so longer scenarios weigh more', () => {
    const summary = summarizeScorecards([
      { scenario: 'lh-b', challenge: 'standard', scorecard: healthy(30) },
      { scenario: 'lh-a', challenge: 'standard', scorecard: hoarder(10) },
    ]);
    expect(summary.matrix.categories['gold-hoard']).toMatchObject({ mistakes: 10, opportunities: 40, ratePer100: 25 });
    expect(summary.matrix.mistakeIndex).toBe(25);
    expect(summary.byScenario).toEqual([
      { scenario: 'lh-a', challenge: 'standard', mistakeIndex: 100 },
      { scenario: 'lh-b', challenge: 'standard', mistakeIndex: 0 },
    ]);
  });

  it('pools each challenge tier separately', () => {
    const summary = summarizeScorecards([
      { scenario: 'lh-explorer', challenge: 'explorer', scorecard: hoarder(10) },
      { scenario: 'lh-veteran', challenge: 'veteran', scorecard: healthy(10) },
    ]);
    expect(Object.keys(summary.byChallenge)).toEqual(['explorer', 'veteran']);
    expect(summary.byChallenge.explorer!.mistakeIndex).toBe(100);
    expect(summary.byChallenge.veteran!.mistakeIndex).toBe(0);
  });
});

describe('#2253 shift-left 20-turn Era-Epoch probes & simulation-only corpus fingerprint', () => {
  it('excludes UI, renderer, audio, input, and platform files from state-corpus cache fingerprint', async () => {
    const { computeCorpusFingerprint, listCorpusFingerprintFiles } = await import('../helpers/state-corpus');
    const files = listCorpusFingerprintFiles();

    expect(files.some(file => file.startsWith('src/core/'))).toBe(true);
    expect(files.some(file => file.startsWith('src/systems/'))).toBe(true);
    expect(files.some(file => file.startsWith('src/engine/ai/'))).toBe(true);
    expect(files).toContain('yarn.lock');

    for (const nonSimPrefix of ['src/ui/', 'src/renderer/', 'src/audio/', 'src/input/', 'src/platform/', 'src/app/']) {
      expect(files.some(file => file.startsWith(nonSimPrefix)), `${nonSimPrefix} must not invalidate corpus cache`).toBe(false);
    }

    const fakeContents = new Map<string, string>([
      ['src/engine/ai/ai-tactics.ts', 'v1'],
      ['yarn.lock', 'lock-v1'],
    ]);
    const before = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    fakeContents.set('src/ui/hud.ts', 'edited-ui-button');
    const afterUiEdit = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    expect(afterUiEdit).toBe(before);

    fakeContents.set('src/engine/ai/ai-tactics.ts', 'v2');
    const afterAiEdit = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    expect(afterAiEdit).not.toBe(before);
  }, 15_000);

  it('runs Era 1, Era 5, and Era 9 20-turn Epoch probes through AIQualityScorecard with zero repeated journey refusals', async () => {
    const { runAICampaign } = await import('./ai-playability-fixture');
    const { TECH_TREE } = await import('@/systems/tech-definitions');

    // Era 1 probe: early expansion, founding, research selection, and barbarian pressure (20 rounds).
    const era1Samples: CampaignRoundSample[] = [];
    const era1 = runAICampaign({
      seed: 'epoch-probe-era1-2253',
      challenge: 'standard',
      turns: 20,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['expansionist', 'aggressive'],
      observe: sample => era1Samples.push(sample),
    });
    const era1Card = scoreAIQuality(era1Samples);
    expect(era1.metrics.repeatedJourneyRefusals).toEqual([]);
    expect(era1Card.categories['research-stall'].mistakes).toBe(0);
    expect(era1Card.outcomes.aiCivsAtEnd).toBeGreaterThanOrEqual(1);

    // Era 5 probe: mid-era diplomacy, coastal/pirate contact, and multi-city production (20 rounds).
    const era5TechIds = TECH_TREE.filter(tech => tech.era <= 4).map(tech => tech.id);
    const era5Samples: CampaignRoundSample[] = [];
    const era5 = runAICampaign({
      seed: 'epoch-probe-era5-2253',
      challenge: 'standard',
      turns: 20,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['trader', 'diplomatic'],
      prepareState: initial => {
        const next = workingStateOf(initial);
        next.era = 5;
        for (const civ of ownedAll(next.civilizations)) {
          civ.techState = {
            ...civ.techState,
            completed: [...new Set([...civ.techState.completed, ...era5TechIds])],
          };
          civ.gold = Math.max(civ.gold, 180);
        }
        return next;
      },
      observe: sample => era5Samples.push(sample),
    });
    const era5Card = scoreAIQuality(era5Samples);
    expect(era5.metrics.repeatedJourneyRefusals).toEqual([]);
    expect(era5Card.categories['research-stall'].mistakes).toBe(0);

    // Era 9 probe: late-era combined arms, air/espionage systems, and modern force management (20 rounds).
    const era9Samples: CampaignRoundSample[] = [];
    const era9 = runAICampaign({
      seed: 'epoch-probe-era9-2253',
      challenge: 'veteran',
      turns: 20,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['aggressive', 'expansionist'],
      lateEra: true,
      lateEraForceAssertions: false,
      observe: sample => era9Samples.push(sample),
    });
    const era9Card = scoreAIQuality(era9Samples);
    expect(era9.metrics.repeatedJourneyRefusals).toEqual([]);
    expect(era9Card.categories['research-stall'].mistakes).toBe(0);
    expect(era9Card.outcomes.aiCivRounds).toBeGreaterThan(0);
  }, simTimeout(8925)); // 17.8 s in the default-suite profile on a loaded host
});

import { describe, expect, it } from 'vitest';
import type { CampaignCivSample, CampaignRoundSample } from '../campaign-sample';
import {
  analyzeCampaign,
  classifyProductionIdleState,
  DEFAULT_CAMPAIGN_ANALYSIS_CONFIG,
  type CampaignFindingCode,
} from './campaign-analysis';

/**
 * #1005 — the analyzer is pure, so every detector is proven here against a
 * hand-built synthetic series. This is the "an injected stall IS detected"
 * regression: no test-only production hook, just data in and findings out.
 * Each `detects …` test would go green→red if its detector were deleted or its
 * threshold quietly widened past the injected fault.
 */

const CONFIG = DEFAULT_CAMPAIGN_ANALYSIS_CONFIG;

function healthyCiv(civId: string, round: number, overrides: Partial<CampaignCivSample> = {}): CampaignCivSample {
  return {
    civId,
    isHuman: false,
    isEliminated: false,
    living: true,
    cities: 1 + Math.floor(round / 40),
    population: 4 + Math.floor(round / 8),
    units: 2 + Math.floor(round / 30),
    settlers: 0,
    workers: 1,
    completedTechs: Math.floor(round / 6),
    civEra: 1 + Math.floor(round / 120),
    hasCurrentResearch: true,
    availableTechCount: 20,
    gold: 40 + (round % 7) * 15 - (round % 3) * 10,
    citiesWithEmptyQueue: round % 5 === 0 ? 1 : 0,
    atWarWith: [],
    activePlanCount: 1,
    maxPlanNoProgressRounds: round % 4,
    nationalIntent: 'develop',
    capturesMade: 0,
    capturesSuffered: 0,
    peaceEventsInvolvingCiv: 0,
    warDeclarationsInvolvingCiv: 0,
    ...overrides,
  };
}

function series(
  rounds: number,
  perRound: (round: number) => CampaignCivSample[],
  world: (round: number) => Partial<CampaignRoundSample> = () => ({}),
): CampaignRoundSample[] {
  return Array.from({ length: rounds }, (_, round) => {
    const civs = perRound(round);
    return {
      round,
      turn: round + 1,
      era: 1,
      gameOver: false,
      winner: null,
      gameOverReason: null,
      minorCivCount: 3,
      barbarianCampCount: 2,
      totalUnits: civs.reduce((sum, c) => sum + c.units, 0),
      totalCities: civs.reduce((sum, c) => sum + c.cities, 0),
      stateBytesBeforeRound: 500_000 + round * 200,
      planProgressTransitions: round,
      civs,
      ...world(round),
    };
  });
}

function codes(samples: CampaignRoundSample[]): CampaignFindingCode[] {
  return analyzeCampaign(samples, CONFIG).findings.map(f => f.code);
}

describe('analyzeCampaign — healthy baseline', () => {
  it('produces no findings for a healthy 300-round two-AI campaign', () => {
    const samples = series(300, round => [
      healthyCiv('ai-1', round),
      healthyCiv('ai-2', round, { gold: 60 + (round % 5) * 12 - (round % 2) * 20 }),
      healthyCiv('player', round, { isHuman: true, hasCurrentResearch: false, completedTechs: 0, cities: 1 }),
    ]);
    const report = analyzeCampaign(samples, CONFIG);
    expect(report.findings).toEqual([]);
    expect(report.summary.rounds).toBe(300);
    expect(report.summary.livingCivIdsAtEnd).toEqual(['ai-1', 'ai-2', 'player']);
  });

  it('ignores the passive human placeholder entirely', () => {
    // human never researches, never expands, hoards nothing changes — still zero findings
    const samples = series(200, round => [
      healthyCiv('ai-1', round),
      healthyCiv('player', round, {
        isHuman: true,
        hasCurrentResearch: false,
        completedTechs: 0,
        cities: 1,
        population: 5,
        gold: 100 + round * 10,
      }),
    ]);
    expect(codes(samples)).toEqual([]);
  });
});

describe('analyzeCampaign — espionage campaign metrics (#419)', () => {
  it('summarizes mission mix, victim frequency, and event volume', () => {
    const samples = series(3, round => [
      healthyCiv('ai-1', round, round === 2 ? {
        spyMissionsStarted: 2,
        spyMissionsStartedByType: { gather_intel: 2 },
        operationsLanded: 1,
        operationsLandedByType: { cyber_attack: 1 },
        incidentsTraced: 1,
        wentPublic: 1,
      } : {}),
      healthyCiv('ai-2', round, round === 2 ? {
        operationsSuffered: 1,
        spyMissionsStarted: 1,
        spyMissionsStartedByType: { monitor_troops: 1 },
      } : {}),
    ], () => ({
      espionageEventCounts: { 'mission-started': 3, 'operation-landed': 1, 'went-public': 1 },
    }));

    const report = analyzeCampaign(samples, CONFIG);

    expect(report.summary.espionage).toEqual({
      spyMissionsStarted: 3,
      spyMissionMix: { gather_intel: 2, monitor_troops: 1 },
      operationsLanded: 1,
      operationMix: { cyber_attack: 1 },
      operationsSuffered: 1,
      incidentsTraced: 1,
      wentPublic: 1,
      spiesCaptured: 0,
      spiesTurned: 0,
      spiesExpelled: 0,
      spiesExecuted: 0,
      eventsByType: { 'mission-started': 9, 'operation-landed': 3, 'went-public': 3 },
    });
    const ai1 = report.perCiv.find(civ => civ.civId === 'ai-1')!;
    const ai2 = report.perCiv.find(civ => civ.civId === 'ai-2')!;
    expect(ai1.spyMissionsStarted).toBe(2);
    expect(ai2.operationsSuffered).toBe(1);
  });
});

describe('analyzeCampaign — detectors fire on injected stalls', () => {
  it('detects no-research-choice', () => {
    // A real stall completes nothing: hold `completedTechs` flat from the round before the window, otherwise each
    // completion legitimately explains an end-of-round `hasCurrentResearch: false` (#1479).
    const samples = series(120, round => [
      healthyCiv('ai-1', round, round >= 19 && round <= 40
        ? { hasCurrentResearch: round < 20, availableTechCount: 15, completedTechs: 20 }
        : {}),
    ]);
    const finding = analyzeCampaign(samples, CONFIG).findings.find(f => f.code === 'no-research-choice');
    expect(finding).toBeDefined();
    expect(finding!.civId).toBe('ai-1');
    expect(finding!.firstRound).toBe(20);
    expect(finding!.lastRound).toBe(40);
  });

  describe('no-research-choice ignores rounds that completed a technology (#1479)', () => {
    // The shape observed on `lh-veteran-large`: ai-3's science (~650/turn) finished a remaining technology every
    // round while end-of-round `currentResearch` sampled as null. That is maximum research throughput, not a stall.
    const inWindow = (round: number) => round >= 20 && round <= 40;
    const stalled = (round: number, completedTechs: number): Partial<CampaignCivSample> => inWindow(round)
      ? { hasCurrentResearch: false, availableTechCount: 3, completedTechs }
      : { completedTechs };

    it('does not fire when every no-research round completed a technology', () => {
      // completedTechs rises by exactly one in each of rounds 20-40.
      const samples = series(120, round => [
        healthyCiv('ai-1', round, stalled(round, inWindow(round) ? 19 + (round - 19) : 19)),
      ]);
      expect(codes(samples)).not.toContain('no-research-choice');
    });

    it('still fires for a genuine stall that begins the round after a completion', () => {
      // One completion at round 20, then nothing researched through round 40.
      const samples = series(120, round => [
        healthyCiv('ai-1', round, stalled(round, inWindow(round) ? 20 : 19)),
      ]);
      const finding = analyzeCampaign(samples, CONFIG).findings.find(f => f.code === 'no-research-choice');
      expect(finding).toBeDefined();
      expect(finding!.firstRound).toBe(21);
      expect(finding!.lastRound).toBe(40);
    });

    it('a single completion cannot mask a long stall split by it', () => {
      // Rounds 20-40 have no active research; round 30 also completes a technology. Each side is 10 rounds, so the
      // first 10-round streak must still be reported — one completion does not explain the whole window.
      const samples = series(120, round => [
        healthyCiv('ai-1', round, stalled(round, inWindow(round) ? (round === 30 ? 21 : 20) : 20)),
      ]);
      const finding = analyzeCampaign(samples, CONFIG).findings.find(f => f.code === 'no-research-choice');
      expect(finding).toBeDefined();
      expect(finding!.firstRound).toBe(20);
      expect(finding!.lastRound).toBe(29);
    });
  });

  describe('production-idle (#1407: empty AND unconverted)', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
    const idleRow = (cities: number, empty: string[], converting: string[]): Partial<CampaignCivSample> => ({
      cities, citiesWithEmptyQueue: empty.length, emptyQueueCityIds: empty, convertingCityIds: converting,
    });
    const run = (build: (round: number) => Partial<CampaignCivSample>) =>
      codes(series(120, round => [healthyCiv('ai-1', round, build(round))]));
    const inWindow = (round: number) => round >= 30 && round <= 80;

    it('fires when every city is empty and unconverted', () => {
      expect(run(r => inWindow(r) ? idleRow(2, ids(2), []) : { cities: 2 })).toContain('production-idle');
    });
    it('does not fire for a fully converting empire', () => {
      expect(run(r => inWindow(r) ? idleRow(2, ids(2), ids(2)) : { cities: 2 })).not.toContain('production-idle');
    });
    it('does not fire for a mixed 2+2 streak', () => {
      expect(run(r => inWindow(r) ? idleRow(4, ids(4), ids(2)) : { cities: 4 })).not.toContain('production-idle');
    });
    it('does not fire while one city is still building', () => {
      expect(run(() => idleRow(3, ids(2), []))).not.toContain('production-idle');
    });
    it('treats missing telemetry as unknown, never wasted', () => {
      expect(run(() => ({ cities: 2, citiesWithEmptyQueue: 2 }))).not.toContain('production-idle');
    });
    it('ignores zero-city civs and transient single-round emptiness', () => {
      expect(run(() => idleRow(0, [], []))).not.toContain('production-idle');
      expect(run(r => r % 5 === 0 ? idleRow(2, ids(2), []) : { cities: 2 })).not.toContain('production-idle');
    });
    it('ignores human civs', () => {
      const samples = series(120, round => [healthyCiv('h', round, { isHuman: true, ...idleRow(2, ids(2), []) })]);
      expect(codes(samples)).not.toContain('production-idle');
    });
    it('exact accounting overrides the snapshot: a queue emptied by one-turn completions discarded nothing', () => {
      const acc = (discarded: number) => ({
        produced: 10, appliedToBuild: 10 - discarded, carriedOver: 0, convertedGold: 0, convertedScience: 0, discarded, suppressedByLock: 0, withheldByMaterials: false,
      });
      expect(run(r => inWindow(r) ? { ...idleRow(2, ids(2), []), production: acc(0) } : { cities: 2 }))
        .not.toContain('production-idle');
      expect(run(r => inWindow(r) ? { ...idleRow(2, ids(2), []), production: acc(4) } : { cities: 2 }))
        .toContain('production-idle');
    });
    it('classifies each state', () => {
      const row = (o: Partial<CampaignCivSample>) => classifyProductionIdleState(healthyCiv('a', 1, o));
      expect(row(idleRow(2, ids(2), []))).toBe('all-unconverted-empty');
      expect(row(idleRow(2, ids(2), ids(2)))).toBe('all-converting');
      expect(row(idleRow(2, ids(2), ['c0']))).toBe('mixed-converting-and-unconverted');
      expect(row(idleRow(3, ids(1), []))).toBe('building');
      expect(row({ cities: 2 })).toBe('unknown');
    });
  });

  it('detects tech-frozen while research is available', () => {
    const samples = series(200, round => [
      healthyCiv('ai-1', round, { completedTechs: round < 30 ? round : 30, availableTechCount: 12 }),
    ]);
    expect(codes(samples)).toContain('tech-frozen');
  });

  it('does not flag tech-frozen when the tech tree is exhausted', () => {
    const samples = series(200, round => [
      healthyCiv('ai-1', round, { completedTechs: 90, availableTechCount: 0, hasCurrentResearch: false }),
    ]);
    expect(codes(samples)).not.toContain('tech-frozen');
  });

  it('does NOT treat a long population plateau as a finding', () => {
    // A one-city city legitimately sits at its ceiling for a long time — there is
    // no sample signal for "has room to grow", so a frozen population is not on
    // its own a bug. (It was a detector during design and dropped after the
    // matrix showed it only ever echoed expansion-frozen / production-idle.)
    const samples = series(250, round => [
      healthyCiv('ai-1', round, { population: 15, completedTechs: Math.floor(round / 5) }),
    ]);
    expect(codes(samples)).not.toContain('population-frozen' as never);
  });

  it('detects expansion-frozen across the whole campaign', () => {
    const samples = series(150, round => [
      healthyCiv('ai-1', round, { cities: 1 }), // never grows
      healthyCiv('ai-2', round, { cities: 1 + Math.floor(round / 30) }), // grows
    ]);
    const findings = analyzeCampaign(samples, CONFIG).findings.filter(f => f.code === 'expansion-frozen');
    expect(findings.map(f => f.civId)).toEqual(['ai-1']);
  });

  it('does not flag expansion-frozen for a civ eliminated early', () => {
    const samples = series(150, round => [
      healthyCiv('ai-1', round, round < 12
        ? { cities: 1 }
        : { cities: 0, units: 0, living: false, isEliminated: true }),
    ]);
    expect(codes(samples)).not.toContain('expansion-frozen');
  });

  it('detects gold-hoard (monotonic rise, no spend)', () => {
    const samples = series(160, round => [
      healthyCiv('ai-1', round, { gold: 20 + round * 12 }), // strictly rising, never falls
    ]);
    expect(codes(samples)).toContain('gold-hoard');
  });

  it('recognizes AI spending even when world income more than replenishes it', () => {
    const samples = series(160, round => [
      healthyCiv('ai-1', round, { gold: 20 + round * 12, rushGoldSpent: round % 30 === 0 ? 100 : 0 }),
    ]);
    expect(codes(samples)).not.toContain('gold-hoard');

    const contestSamples = series(160, round => [
      healthyCiv('ai-1', round, { gold: 20 + round * 12, contestGoldSpent: round % 30 === 0 ? 500 : 0 }),
    ]);
    expect(codes(contestSamples)).not.toContain('gold-hoard');
  });

  it('reports a fully explained surplus and fails on even one missed or unobserved purchase window', () => {
    const samples = series(73, round => [
      healthyCiv('ai-1', round, { cities: 1, gold: 1000 + round * 90, rushOptions: { 'finishes-this-turn': 1 } }),
    ]);
    expect(codes(samples)).not.toContain('gold-hoard');
    expect(analyzeCampaign(samples).observations.some(o => o.code === 'gold-surplus')).toBe(true);
    for (const reason of ['useful', 'reserve', 'no-active-production', 'unknown']) {
      samples[35]!.civs[0]!.rushOptions = { [reason]: 1 };
      expect(codes(samples)).toContain('gold-hoard');
    }
    samples[35]!.civs[0]!.rushOptions = { 'convert-science': 1 };
    samples[35]!.civs[0]!.cities = 2;
    expect(codes(samples)).toContain('gold-hoard');
    delete samples[35]!.civs[0]!.rushOptions;
    expect(codes(samples)).toContain('gold-hoard');
  });

  it('detects a shorter hoard even after a longer flat window', () => {
    const samples = series(160, round => [
      healthyCiv('ai-1', round, { gold: round <= 90 ? 2000 : (round - 90) * 12 }),
    ]);
    expect(codes(samples)).toContain('gold-hoard');
  });

  it('does not flag gold-hoard when gold oscillates', () => {
    const samples = series(160, round => [
      healthyCiv('ai-1', round, { gold: 200 + (round % 6) * 40 - (round % 4) * 55 }),
    ]);
    expect(codes(samples)).not.toContain('gold-hoard');
  });

  it('detects unit-count-runaway (units balloon, cities flat) — the F3 shape', () => {
    const samples = series(250, round => [
      // 1 city all game; ~1 unit/round from round 150 → ends ~102 units above start
      healthyCiv('ai-1', round, {
        cities: 1,
        units: 2 + Math.max(0, round - 150),
        population: 15,
        completedTechs: Math.floor(round / 5),
      }),
    ]);
    const finding = analyzeCampaign(samples, CONFIG).findings.find(f => f.code === 'unit-count-runaway');
    expect(finding).toBeDefined();
    expect(finding!.civId).toBe('ai-1');
  });

  it('does not flag unit-count-runaway for a big army that GREW its empire', () => {
    const samples = series(250, round => [
      healthyCiv('ai-1', round, {
        cities: 1 + Math.floor(round / 40), // expands
        units: 2 + round, // huge army, but the empire scaled with it
      }),
    ]);
    expect(codes(samples)).not.toContain('unit-count-runaway' as never);
  });

  it('detects unit-count-runaway after the empire stopped growing (#1693: the ai-3 stranded-cargo shape)', () => {
    const samples = series(250, round => [
      // 1 -> 4 cities by round 60, then flat while units pile up (28 -> 330 in the real campaign)
      healthyCiv('ai-1', round, {
        cities: Math.min(4, 1 + Math.floor(round / 20)),
        units: round < 80 ? 10 : 10 + (round - 80) * 2,
        population: 40,
        completedTechs: Math.floor(round / 5),
      }),
    ]);
    const finding = analyzeCampaign(samples, CONFIG).findings.find(f => f.code === 'unit-count-runaway');
    expect(finding).toBeDefined();
    expect(finding!.detail).toContain('city count stayed at 4');
  });

  it('does not flag growth inside a flat-city stretch shorter than the minimum', () => {
    const samples = series(250, round => [
      healthyCiv('ai-1', round, {
        cities: 1 + Math.floor(round / 30), // a new city every 30 rounds
        units: 2 + round,
        completedTechs: Math.floor(round / 5),
      }),
    ]);
    expect(codes(samples)).not.toContain('unit-count-runaway' as never);
  });

  it('does not flag unit-count-runaway for a stable one-city garrison', () => {
    const samples = series(250, round => [
      healthyCiv('ai-1', round, { cities: 1, units: 3, completedTechs: Math.floor(round / 5) }),
    ]);
    expect(codes(samples)).not.toContain('unit-count-runaway' as never);
  });

  it('does not flag unit-count-runaway for a transient spike that resolves', () => {
    const samples = series(250, round => [
      healthyCiv('ai-1', round, {
        cities: 1,
        units: round >= 100 && round <= 130 ? 45 : 3, // crisis stack that dissipates
        completedTechs: Math.floor(round / 5),
      }),
    ]);
    expect(codes(samples)).not.toContain('unit-count-runaway' as never);
  });

  it('detects plan-stuck', () => {
    const samples = series(120, round => [
      healthyCiv('ai-1', round, round >= 50 && round <= 90
        ? { maxPlanNoProgressRounds: CONFIG.planStuckRounds + 5 }
        : {}),
    ]);
    expect(codes(samples)).toContain('plan-stuck');
  });

  it('detects stagnant-war but not an active long war', () => {
    const stagnant = series(160, round => [
      healthyCiv('ai-1', round, round >= 20
        ? { atWarWith: ['ai-2'], capturesMade: 0, capturesSuffered: 0, peaceEventsInvolvingCiv: 0 }
        : {}),
      healthyCiv('ai-2', round),
    ]);
    expect(codes(stagnant)).toContain('stagnant-war');

    const activeWar = series(160, round => [
      healthyCiv('ai-1', round, round >= 20
        ? {
            atWarWith: ['ai-2'],
            capturesMade: Math.floor((round - 20) / 15), // a capture every 15 rounds
            capturesSuffered: 0,
            peaceEventsInvolvingCiv: 0,
          }
        : {}),
      healthyCiv('ai-2', round),
    ]);
    expect(codes(activeWar)).not.toContain('stagnant-war');

    const negotiatedWar = series(160, round => [
      healthyCiv('ai-1', round, round >= 20
        ? {
            atWarWith: ['ai-2'],
            capturesMade: 0,
            capturesSuffered: 0,
            peaceEventsInvolvingCiv: Math.floor((round - 20) / 20), // keeps offering peace
          }
        : {}),
      healthyCiv('ai-2', round),
    ]);
    expect(codes(negotiatedWar)).not.toContain('stagnant-war');
  });

  it('detects eliminated-resurrection', () => {
    const samples = series(80, round => [
      healthyCiv('ai-1', round, round < 30
        ? {}
        : round < 60
          ? { cities: 0, units: 0, living: false, isEliminated: true }
          : { cities: 1, units: 1, living: false, isEliminated: true }), // resurrected!
    ]);
    expect(codes(samples)).toContain('eliminated-resurrection');
  });
});

describe('analyzeCampaign — observations', () => {
  it('reports round-work growth without ever making it a finding', () => {
    const samples = series(50, round => [healthyCiv('ai-1', round)], round => ({
      stateBytesBeforeRound: 100_000 * (1 + round), // wildly superlinear vs entity growth
      totalUnits: 3,
      totalCities: 1,
    }));
    const report = analyzeCampaign(samples, CONFIG);
    expect(report.observations.map(o => o.code)).toContain('round-work-blowup');
    expect(report.findings).toEqual([]);
  });
});

describe('analyzeCampaign — report shape', () => {
  it('summarises termination and per-civ end state', () => {
    const samples = series(40, round => [
      healthyCiv('ai-1', round),
      healthyCiv('ai-2', round, round >= 30 ? { living: false, isEliminated: true, cities: 0, units: 0 } : {}),
    ], round => (round === 39 ? { gameOver: true, winner: 'ai-1', gameOverReason: 'domination' } : {}));
    const report = analyzeCampaign(samples, CONFIG);
    expect(report.summary.terminated).toBe(true);
    expect(report.summary.winner).toBe('ai-1');
    expect(report.summary.eliminatedCivIdsAtEnd).toEqual(['ai-2']);
    expect(report.perCiv.find(c => c.civId === 'ai-1')!.living).toBe(true);
  });
});

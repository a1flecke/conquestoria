import { describe, it, expect } from 'vitest';
import { computeThreatScore } from '@/systems/threat-pressure-system';
import type { GameState, HexTile, Civilization } from '@/core/types';
import { OPPONENT_CHALLENGE_PROFILES } from '@/domain/civs/opponent-challenge.catalog';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { owned } from '../helpers/owned-state';
import { simTimeout } from '../helpers/sim-timeout';
import { measureThreatCampaignTelemetry } from '../helpers/threat-balance-baseline';

function makeScenario(era: number, idleTurns: number, dominanceRatio: number): GameState {
  const tiles: Record<string, HexTile> = {};
  const totalTiles = 20;
  const ownedCount = Math.round(totalTiles * dominanceRatio);
  for (let q = 0; q < totalTiles; q++) {
    tiles[`${q},0`] = {
      coord: { q, r: 0 }, terrain: 'grassland', elevation: 'lowland', resource: null,
      improvement: 'none', owner: q < ownedCount ? 'p1' : null,
      improvementTurnsLeft: 0, hasRiver: false, wonder: null, regionKey: 'continent-0',
    };
  }
  const lastCombatTurn = 100 - idleTurns;
  const p1: Civilization = {
    id: 'p1', name: 'P1', color: '#fff', isHuman: true, civType: 'egypt',
    cities: ['c1'], units: [], gold: 0, visibility: { tiles: {} }, score: 0,
    techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} as any },
    diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 0, protectionTimers: [], peakCities: 1, peakMilitary: 0 } },
    lastCombatTurnByLandmass: { 'continent-0': lastCombatTurn },
  };
  owned(p1, 'techState').completed = TECH_TREE
    .filter(tech => tech.era <= era && tech.countsForEraAdvancement !== false)
    .map(tech => tech.id);
  return {
    turn: 100, era,
    civilizations: { p1 },
    map: { width: 25, height: 5, tiles, wrapsHorizontally: false, rivers: [] },
    units: {},
    cities: { c1: { id: 'c1', owner: 'p1', position: { q: 0, r: 0 } } as any },
    barbarianCamps: {}, minorCivs: {}, currentPlayer: 'p1',
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    gameOver: false, winner: null,
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false },
    tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    embargoes: [], defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as unknown as GameState;
}

describe('threat score balance bands', () => {
  it('uses the launch pressure caps and recovery bands without stat bonuses', () => {
    expect(Object.fromEntries(Object.entries(OPPONENT_CHALLENGE_PROFILES).map(
      ([challenge, profile]) => [challenge, {
        cap: profile.maxIndependentCrisesPerHuman,
        recovery: profile.recoveryRounds,
      }],
    ))).toEqual({
      explorer: { cap: 1, recovery: 3 },
      standard: { cap: 2, recovery: 2 },
      veteran: { cap: 3, recovery: 1 },
    });
  });

  it('era-2, 6 idle turns, 50% dominance: score ≥ 2.5 (land resurgence eligible)', () => {
    const state = makeScenario(2, 6, 0.5);
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBeGreaterThanOrEqual(2.5);
  });

  it('era-2, 10 idle turns, 70% dominance: score ≥ 4.0 (pirate eligible)', () => {
    const state = makeScenario(2, 10, 0.7);
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBeGreaterThanOrEqual(4.0);
  });

  it('era-3, dominant + 15 idle turns: score > 8 (bandit lord eligible)', () => {
    const state = makeScenario(3, 15, 0.9);
    expect(computeThreatScore(state, 'p1', 'continent-0')).toBeGreaterThan(8);
  });

  it('idleFactor caps at 1.5 — score does not increase past 20+ idle turns', () => {
    const s15 = makeScenario(3, 15, 0.9);
    const s25 = makeScenario(3, 25, 0.9);
    expect(computeThreatScore(s15, 'p1', 'continent-0')).toBeCloseTo(
      computeThreatScore(s25, 'p1', 'continent-0'), 5
    );
  });

  // Measured ~1.1s solo for two 8-turn small-map simulations.
  it('records deterministic pirate, beast, and crisis frequency, duration, and civ cost (#2333 F1/F9)', () => {
    const first = measureThreatCampaignTelemetry('f1-telemetry-seed', 8, 'small');
    const second = measureThreatCampaignTelemetry('f1-telemetry-seed', 8, 'small');
    expect(first).toEqual(second);
    expect(first.turnsSimulated).toBe(8);
    expect(first.beasts.lairsPlaced).toBeGreaterThanOrEqual(0);
    expect(first.pirates.factionsSpawned).toBeGreaterThanOrEqual(0);
    expect(first.crises.startedTotal).toBeGreaterThanOrEqual(0);
    expect(first.recurring.recurringPiratePairs).toBeLessThanOrEqual(first.recurring.uniquePiratePairs);
    expect(first.recurring.recurringBeastPairs).toBeLessThanOrEqual(first.recurring.uniqueBeastPairs);

    if (process.env.PRINT_F9_TELEMETRY === '1') {
      const seeds = ['f9-gate-alpha', 'f9-gate-beta', 'f9-gate-gamma'];
      const rows = seeds.map(seed => measureThreatCampaignTelemetry(seed, 50, 'small', 3));
      console.info('\n### #2333 F9 Recurring-Encounter Telemetry (3 seeds x 50 turns, Era 3 start, small map)\n' + JSON.stringify(rows, null, 2));
    }
  }, simTimeout(30_000));
});

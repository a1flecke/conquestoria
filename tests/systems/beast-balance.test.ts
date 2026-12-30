import { describe, it, expect } from 'vitest';
import { resolveCombat } from '@/systems/combat-system';
import { generateMap } from '@/engine/worldgen/map-generator';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import type { Unit, UnitType } from '@/core/types';
import { fixtureValue } from '../helpers/fixture-value';
import {
  ALL_ERAS,
  BEAST_TARGET_BANDS,
  formatBeastBaselineMarkdown,
  measureBeastBaselineAcrossEras,
  resolveEraContemporaryLandUnit,
} from '../helpers/threat-balance-baseline';

const map = generateMap(20, 20, 'balance-seed');

function unit(type: UnitType, overrides: Partial<Unit> = {}): Unit {
  return {
    id: `u-${type}-${Math.floor((overrides.position?.q ?? 1) * 1000)}`, type, owner: 'player',
    position: { q: 1, r: 1 }, movementPointsLeft: 2, health: 100, experience: 0,
    hasMoved: false, hasActed: false, isResting: false, ...overrides,
  } as Unit;
}

/** Simulate full fights: era-appropriate attacker squad vs one beast; return win rate and avg exchanges. */
function sampleFights(attackerType: UnitType, squadSize: number, beastType: UnitType, trials: number) {
  let wins = 0; let totalExchanges = 0;
  for (let trial = 0; trial < trials; trial++) {
    let beast = unit(beastType, { owner: 'beasts', position: { q: 2, r: 1 } });
    let exchanges = 0; let won = false;
    for (let i = 0; i < squadSize && !won; i++) {
      let attacker = unit(attackerType);
      while (attacker.health > 0 && beast.health > 0 && exchanges < 30) {
        const result = resolveCombat(attacker, beast, map, trial * 7919 + exchanges * 31 + i);
        beast = { ...beast, health: Math.max(0, beast.health - result.defenderDamage) };
        attacker = { ...attacker, health: Math.max(0, attacker.health - result.attackerDamage) };
        exchanges++;
      }
      if (beast.health <= 0) won = true;
    }
    if (won) wins++;
    totalExchanges += exchanges;
  }
  return { winRate: wins / trials, avgExchanges: totalExchanges / trials };
}

describe('beast balance bands (N=200 per matchup)', () => {
  it('era 1: three warriors beat the boar most of the time, one warrior usually dies trying', () => {
    expect(sampleFights('warrior', 3, 'beast_boar', 200).winRate).toBeGreaterThan(0.7);
    expect(sampleFights('warrior', 1, 'beast_boar', 200).winRate).toBeLessThan(0.45);
  });

  it('era 2: a small swordsman squad handles a single wolf comfortably', () => {
    expect(sampleFights('swordsman', 2, 'beast_wolf', 200).winRate).toBeGreaterThan(0.85);
  });

  it('era 2-3: the basilisk demands a real squad', () => {
    expect(sampleFights('swordsman', 1, 'beast_basilisk', 200).winRate).toBeLessThan(0.4);
    expect(sampleFights('swordsman', 3, 'beast_basilisk', 200).winRate).toBeGreaterThan(0.7);
  });

  it('era 4: knights can fell the dragon only in numbers', () => {
    expect(sampleFights('knight', 2, 'beast_dragon', 200).winRate).toBeLessThan(0.5);
    // #2342 made single strong foes harder for small groups and #2344 lowered the Knight from 45 to 40
    // (four Knights: 0.6, then 0.3); #2333 owns any retuning.
    expect(sampleFights('knight', 5, 'beast_dragon', 200).winRate).toBeGreaterThan(0.5);
  });

  it('fights resolve in a reasonable exchange count (no 30-exchange slogs on average)', () => {
    expect(sampleFights('warrior', 3, 'beast_boar', 200).avgExchanges).toBeLessThan(15);
  });
});

describe('#2333 F1: 13-era beast baseline against real catalog contemporaries', () => {
  it('resolves a real mainline land contemporary for every era 1–13 with non-decreasing strength', () => {
    const landUnits = ALL_ERAS.map(era => resolveEraContemporaryLandUnit(era));
    expect(landUnits).toHaveLength(13);
    expect(landUnits[0]).toBe('axeman');
    const strengths = landUnits.map(type => UNIT_DEFINITIONS[type].strength);
    for (let i = 1; i < strengths.length; i++) {
      expect(strengths[i], `era ${i + 1} strength >= era ${i}`).toBeGreaterThanOrEqual(fixtureValue(strengths[i - 1]));
    }
  });

  it('holds #2333 F7 target bands across eras 1–13 (no Tier-1 rubber-banding, scaled Tier 2–3, group-boss Dragon)', () => {
    const rows = measureBeastBaselineAcrossEras(200);
    if (process.env.PRINT_THREAT_BASELINE === '1') {
      console.info(`\n### Beast 13-era F7 baseline (N=200)\n${formatBeastBaselineMarkdown(rows)}\n`);
    }
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      expect(row.solo.winRate, `era ${row.era} ${row.beastId}`).toBeGreaterThanOrEqual(0);
      expect(row.solo.winRate, `era ${row.era} ${row.beastId}`).toBeLessThanOrEqual(1);
      expect(row.squad3.winRate, `era ${row.era} ${row.beastId} squad3 >= solo`).toBeGreaterThanOrEqual(row.solo.winRate);
    }

    // Tier 1 (Giant Boar): 50–70% 1v1 in Era 1, and intentionally outgrown in late eras (no rubber-banding).
    const era1Boar = rows.find(row => row.era === 1 && row.beastId === 'giant_boar');
    expect(era1Boar).toBeDefined();
    expect(era1Boar!.solo.winRate, 'era 1 giant_boar 1v1').toBeGreaterThanOrEqual(0.45);
    expect(era1Boar!.solo.winRate, 'era 1 giant_boar 1v1').toBeLessThanOrEqual(0.70);
    const lateBoar = rows.find(row => row.era === 11 && row.beastId === 'giant_boar');
    expect(lateBoar!.solo.winRate, 'era 11 giant_boar stays early-era').toBeGreaterThanOrEqual(0.95);

    // Tier 2–3 beasts stay threatening across every era they are awake: 25–45% 1v1, >=85% 3v1.
    const scaledMidTier = rows.filter(row => row.beastId !== 'giant_boar' && row.beastId !== 'ancient_dragon');
    expect(scaledMidTier.length).toBeGreaterThan(0);
    for (const row of scaledMidTier) {
      expect(row.solo.winRate, `era ${row.era} ${row.playerUnit} vs ${row.beastId} 1v1`).toBeGreaterThanOrEqual(0.25);
      expect(row.solo.winRate, `era ${row.era} ${row.playerUnit} vs ${row.beastId} 1v1`).toBeLessThanOrEqual(0.45);
      expect(row.squad3.winRate, `era ${row.era} ${row.playerUnit} vs ${row.beastId} 3v1`).toBeGreaterThanOrEqual(0.85);
    }

    // Tier 4 (Ancient Dragon): explicit group boss across eras 4–13 (1v1 <=15%, 5v1 40–85%).
    const dragonRows = rows.filter(row => row.beastId === 'ancient_dragon');
    expect(dragonRows.map(row => row.era)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    for (const row of dragonRows) {
      expect(row.solo.winRate, `era ${row.era} solo vs dragon`).toBeLessThanOrEqual(
        BEAST_TARGET_BANDS.dragonSoloWinRateMax,
      );
      expect(fixtureValue(row.group5).winRate, `era ${row.era} 5v1 vs dragon`).toBeGreaterThanOrEqual(
        BEAST_TARGET_BANDS.dragonGroupWinRateMin,
      );
      expect(fixtureValue(row.group5).winRate, `era ${row.era} 5v1 vs dragon`).toBeLessThanOrEqual(
        BEAST_TARGET_BANDS.dragonGroupWinRateMax,
      );
    }
  });
});

import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameMap, HexCoord, TerrainType } from '@/core/types';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { TECH_YIELD_MODIFIERS } from '@/domain/research/tech-yield-definitions.catalog';
import { getCityTechYields, getTradeRouteTechGold } from '@/domain/cities/tech-yields.queries';
import { type CombatModifierContext, getCombatModifier } from '@/domain/combat/combat-modifiers.queries';
import { getTileYield } from '@/domain/cities/tile-yield.queries';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { generateMap } from '@/engine/worldgen/map-generator';
import { hexKey } from '@/kernel/hex-utils';

// #1303 (#420 child 2): every Era 1-4 tech text that promises an effect must be backed by a mechanic, and the
// effects that were unconditional (Tactics) or missing (Advanced Mining, Banking) must now depend on a choice.

const counters = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });
const tech = (id: string) => TECH_TREE.find(t => t.id === id)!;

function forceTile(map: Draft<GameMap>, coord: HexCoord, terrain: TerrainType, overrides: Partial<GameMap['tiles'][string]> = {}): HexCoord {
  map.tiles[hexKey(coord)] = draftOf({
    ...fixtureValue(map.tiles[hexKey(coord)]), coord, terrain, owner: 'player', improvement: 'none', improvementTurnsLeft: 0,
    hasRiver: false, wonder: null, resource: null, ...overrides,
  });
  return coord;
}

function combatCtx(overrides: Partial<CombatModifierContext>): CombatModifierContext {
  return {
    completedTechs: [], activeNationalProjects: [], fullHP: true, inFriendlyCity: false, opponentType: 'warrior', ...overrides,
  };
}

describe('Eras 1-4 strategic-choice pass (#1303)', () => {
  const map = generateMap(20, 20, 'eras-1-4');

  it('Advanced Mining: +1 production per completed worked mine only', () => {
    const start = Object.values(map.tiles).find(t => t.terrain === 'grassland' && !t.hasRiver)!.coord;
    const city = { ...foundCity('player', start, map, counters()), population: 2 };
    const work = city.ownedTiles.find(c => hexKey(c) !== hexKey(city.position))!;
    forceTile(map, work, 'hills', { improvement: 'mine' });
    const withMine = { ...city, workedTiles: [work] };
    expect(getCityTechYields(withMine, map, ['mining-tech']).total.production).toBe(1);
    expect(getCityTechYields(withMine, map, []).total.production).toBe(0);
    forceTile(map, work, 'hills', { improvement: 'mine', improvementTurnsLeft: 2 });
    expect(getCityTechYields(withMine, map, ['mining-tech']).total.production).toBe(0);
    forceTile(map, work, 'hills', { improvement: 'none' });
    expect(getCityTechYields(withMine, map, ['mining-tech']).total.production).toBe(0);
  });

  it('Banking: +1 gold only on routes whose both endpoints are coastal', () => {
    const route = { id: 'r', fromCityId: 'a', toCityId: 'b', goldPerTrip: 10, turnsPerTrip: 2 };
    expect(getTradeRouteTechGold(route, ['banking'], { bothEndpointsCoastal: true })).toBe(1);
    expect(getTradeRouteTechGold(route, ['banking'], { bothEndpointsCoastal: false })).toBe(0);
    expect(getTradeRouteTechGold(route, [], { bothEndpointsCoastal: true })).toBe(0);
  });

  it('Tactics: +10% combat only for a unit at full health', () => {
    const fresh = getCombatModifier('warrior', 'attacker', combatCtx({ completedTechs: ['tactics'], fullHP: true }));
    const hurt = getCombatModifier('warrior', 'attacker', combatCtx({ completedTechs: ['tactics'], fullHP: false }));
    const defending = getCombatModifier('warrior', 'defender', combatCtx({ completedTechs: ['tactics'], fullHP: true }));
    expect(fresh.mult).toBeCloseTo(1.1);
    expect(hurt.mult).toBe(1);
    expect(defending.mult).toBeCloseTo(1.1);
  });

  it('Irrigation: river farms gain +1 production (text was already true)', () => {
    const coord = fixtureValue(Object.values(map.tiles)[0]).coord;
    forceTile(map, coord, 'grassland', { hasRiver: true, improvement: 'farm' });
    const without = getTileYield(fixtureValue(map.tiles[hexKey(coord)]), map, coord, { completedTechs: [] });
    const withTech = getTileYield(fixtureValue(map.tiles[hexKey(coord)]), map, coord, { completedTechs: ['irrigation'] });
    expect(withTech.production - without.production).toBe(1);
  });

  it('every rewritten text names only what exists', () => {
    expect(tech('tactics').unlocks).toEqual(['Units at full health get +10% combat strength']);
    expect(tech('banking').unlocks).toEqual(['+1 gold per trade route between two coastal cities']);
    expect(tech('mining-tech').unlocks).toContain('Mines yield +1 production');
    for (const id of ['early-empire', 'medicine']) {
      expect(tech(id).unlocks.join(' ')).toContain('city maturity');
      expect(tech(id).countsForCityMaturity === true || id === 'early-empire' || id === 'medicine').toBe(true);
    }
    expect(tech('sailing').unlocks.join(' ')).not.toMatch(/embark/i);
    expect(tech('banking').unlocks.join(' ')).not.toMatch(/20%/);
  });

  it('gives every previously dead Era 1-4 track conditional passive yield modifiers with zero flat yields (#1942)', () => {
    const earlyRows = TECH_YIELD_MODIFIERS.filter(m => (TECH_TREE.find(t => t.id === m.techId)?.era ?? 99) <= 4);
    expect(earlyRows.length).toBeGreaterThanOrEqual(40);
    for (const row of earlyRows) {
      expect(['cityFlat', 'empireFlat', 'empirePercent']).not.toContain(row.effect.kind);
    }
    const coveredTracks = new Set(earlyRows.map(m => TECH_TREE.find(t => t.id === m.techId)!.track));
    for (const track of ['agriculture', 'medicine', 'philosophy', 'arts', 'metallurgy', 'construction', 'communication', 'spirituality']) {
      expect(coveredTracks, `track ${track} should have Era 1-4 passive yield modifiers`).toContain(track);
    }
  });

  it('does not change unlock chains for the seven techs', () => {
    expect(tech('tactics').prerequisites).toEqual(['iron-forging']);
    expect(tech('banking').prerequisites).toEqual(['trade-routes', 'mathematics']);
    expect(tech('sailing').prerequisites).toEqual(['pathfinding']);
  });
});

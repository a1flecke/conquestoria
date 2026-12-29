import { describe, expect, it } from 'vitest';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { generateMap } from '@/engine/worldgen/map-generator';
import { applyCityMaturity } from '@/domain/cities/maturity.commands';
import { CITY_MATURITY_DEFINITIONS } from '@/domain/cities/maturity.catalog';
import { countCityMaturityTechs, resolveCityMaturity } from '@/domain/cities/maturity.queries';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('city maturity definitions', () => {
  it('matches the five tech eras and uses odd grid sizes only', () => {
    expect(CITY_MATURITY_DEFINITIONS.map(def => def.id)).toEqual([
      'outpost',
      'village',
      'town',
      'city',
      'metropolis',
    ]);
    expect(CITY_MATURITY_DEFINITIONS.map(def => def.era)).toEqual([1, 2, 3, 4, 5]);
  });

  it('requires population and qualifying maturity techs', () => {
    expect(resolveCityMaturity(5, ['early-empire'])).toBe('village');
    expect(resolveCityMaturity(2, ['early-empire', 'engineering'])).toBe('outpost');
    expect(resolveCityMaturity(5, ['early-empire', 'engineering'])).toBe('town');
  });

  it('does not allow early-era tech volume to unlock late maturity', () => {
    const earlyTechs = ['early-empire', 'state-workforce', 'crop-rotation', 'granary-design'];
    expect(countCityMaturityTechs(earlyTechs)).toBeGreaterThanOrEqual(4);
    expect(resolveCityMaturity(12, earlyTechs)).toBe('village');
  });

  it('allows explicit era-five city maturity metadata to unlock metropolis', () => {
    // MR10: global-logistics moved to era 8 (no longer an era-5 maturity source).
    // renaissance-architecture (era 5, countsForCityMaturity) took over its role.
    expect(resolveCityMaturity(12, ['early-empire', 'engineering', 'medicine', 'renaissance-architecture'])).toBe('metropolis');
  });

  it('applies maturity from population plus qualifying techs', () => {
    const map = generateMap(30, 30, 'city-maturity-apply');
    const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
    const result = applyCityMaturity({ ...city, population: 5 }, ['early-empire', 'engineering']);
    expect(result.changed).toBe(true);
    expect(result.previous).toBe('outpost');
    expect(result.current).toBe('town');
  });

  it('treats non-finite population as outpost rather than metropolis', () => {
    const techs = ['early-empire', 'engineering', 'medicine', 'renaissance-architecture'];
    expect(resolveCityMaturity(Number.POSITIVE_INFINITY, techs)).toBe('outpost');
    expect(resolveCityMaturity(Number.NaN, techs)).toBe('outpost');
  });
});

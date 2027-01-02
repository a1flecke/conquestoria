import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { BUILDINGS } from '@/domain/production/buildings.catalog';
import {
  getMinorCivLeagueScoreBonus,
  MINOR_CIV_LEAGUE_CHARTERS,
  MINOR_CIV_LEAGUE_RULES,
} from '@/domain/minor-civs/minor-civ-league.catalog';

describe('minor-civ league definitions', () => {
  it('references only real building definitions for every charter', () => {
    const preferred = Object.values(MINOR_CIV_LEAGUE_CHARTERS).flatMap(charter => charter.preferredBuildingIds);
    expect(preferred.length).toBeGreaterThan(0);
    expect(preferred.filter(id => BUILDINGS[id]?.id !== id)).toEqual([]);
  });

  it('awards the peaceful score bonus once when an explicit ID and yield category both match', () => {
    expect(getMinorCivLeagueScoreBonus(
      { kind: 'commerce', reason: 'charter' },
      { kind: 'building', building: fixtureValue(BUILDINGS.marketplace) },
    )).toBe(MINOR_CIV_LEAGUE_RULES.peacefulScoreBonus);
  });

  it('awards the defense bonus only to local defense buildings and non-scout units', () => {
    expect(getMinorCivLeagueScoreBonus(
      { kind: 'defense', reason: 'preparation' },
      { kind: 'building', building: fixtureValue(BUILDINGS.walls) },
    )).toBe(MINOR_CIV_LEAGUE_RULES.defenseScoreBonus);
    expect(getMinorCivLeagueScoreBonus(
      { kind: 'defense', reason: 'preparation' },
      { kind: 'unit', unitType: 'warrior' },
    )).toBe(MINOR_CIV_LEAGUE_RULES.defenseScoreBonus);
    expect(getMinorCivLeagueScoreBonus(
      { kind: 'defense', reason: 'preparation' },
      { kind: 'unit', unitType: 'scout' },
    )).toBe(0);
  });
});

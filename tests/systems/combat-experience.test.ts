import { describe, expect, it } from 'vitest';
import type { CombatResult, Unit, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { applyCombatOutcomeToState, calculateDefeatReward } from '@/systems/combat-reward-system';
import { GENERAL_PROGRESS_XP_RATIO, STRONGER_FORCE_MARGIN, GENERAL_PROGRESS_AWARDS } from '@/domain/generals/great-general.queries';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { getVeterancyTier } from '@/domain/roster/veterancy-tiers.catalog';

const counters = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });
const unit = (type: UnitType, owner: string, id: string): Unit =>
  ({ ...createUnit(type, owner, { q: owner === 'player' ? 0 : 1, r: 0 }, counters()), id });

function reward(victor: UnitType, defeated: UnitType, seed = 1) {
  return calculateDefeatReward({ victor: unit(victor, 'player', 'winner'), defeated: unit(defeated, 'ai-1', 'fallen'), seed });
}
const baseXp = (victor: UnitType, defeated: UnitType) => {
  const result = reward(victor, defeated);
  return result.experienceAwarded - (result.surprise?.experienceAwarded ?? 0);
};

describe('#2345 experience depends on how hard the fight was', () => {
  it.each([
    ['warrior', 'warrior', 10],
    ['tank', 'tank', 10],
    ['tank', 'warrior', 2],
    ['warrior', 'knight', 25],
    ['anti_tank_gun', 'tank', 14],
  ] as const)('a %s that defeats a %s earns %i XP', (victor, defeated, expected) => {
    expect(baseXp(victor, defeated)).toBe(expected);
  });

  it.each([['warrior', 1], ['musketeer', 5], ['infantry', 9], ['main_battle_tank', 11]] as const)(
    'a %s (era %i) reaches Elite after five even wins, not four', (type, _era) => {
      const xp = baseXp(type, type);
      expect(getVeterancyTier({ ...unit(type, 'player', 'u'), experience: xp * 4 }).id).not.toBe('elite');
      expect(getVeterancyTier({ ...unit(type, 'player', 'u'), experience: xp * 5 }).id).toBe('elite');
    });

  it('gives 3 XP for a unit that cannot fight, and the even-fight value to a winner with no strength', () => {
    expect(baseXp('warrior', 'settler')).toBe(3);
    expect(baseXp('settler', 'warrior')).toBe(10);
  });

  it('normalizes non-finite experience to 0 (recruit tier)', async () => {
    const { normalizedExperience, getExperienceToNextTier, getVeterancyCombatModifier } = await import('@/domain/roster/veterancy-tiers.catalog');
    const broken = { ...unit('warrior', 'player', 'u-nan'), experience: Number.NaN };
    expect(normalizedExperience(broken)).toBe(0);
    expect(getVeterancyTier(broken).id).toBe('recruit');
    expect(getVeterancyCombatModifier(broken)).toBe(0);
    expect(getExperienceToNextTier(broken)).toBe(10);
  });
});

describe('#2345 Great General progress does not change', () => {
  /** The XP formula before this change; General progress is still measured in it. */
  const oldXp = (defeated: UnitType) =>
    UNIT_DEFINITIONS[defeated].strength > 0 ? Math.max(8, Math.round(UNIT_DEFINITIONS[defeated].strength * 0.8)) : 3;

  it.each([
    ['warrior', 'warrior', 'ai-1'], ['warrior', 'knight', 'ai-1'], ['tank', 'warrior', 'ai-1'],
    ['tank', 'tank', 'ai-1'], ['anti_tank_gun', 'tank', 'ai-1'], ['swordsman', 'pikeman', 'barbarian'],
    ['musketeer', 'musketeer', 'ai-1'], ['rifleman', 'knight', 'barbarian'], ['warrior', 'settler', 'ai-1'],
    ['infantry', 'main_battle_tank', 'ai-1'], ['swordsman', 'beast_dragon', 'beasts'],
  ] as const)('%s defeating %s owned by %s', (victor, defeated, owner) => {
    const base = createNewGame(undefined, 'general-progress', 'small');
    const state = { ...base, units: { attacker: unit(victor, 'player', 'attacker'), defender: unit(defeated, owner, 'defender') } };
    const attackerStrength = UNIT_DEFINITIONS[victor].strength;
    const defenderStrength = UNIT_DEFINITIONS[defeated].strength;
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength, defenderStrength,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const surpriseXp = applied.rewards[0]?.surprise?.experienceAwarded ?? 0;
    const bonus = owner === 'ai-1' && attackerStrength > 0 && defenderStrength >= attackerStrength * STRONGER_FORCE_MARGIN
      ? GENERAL_PROGRESS_AWARDS.strongerForceVictory : 0;
    expect(applied.state.civilizations.player!.generalProgress?.points ?? 0)
      .toBe(Math.round((oldXp(defeated) + surpriseXp) * GENERAL_PROGRESS_XP_RATIO) + bonus);
  });

  it('ignores non-finite or negative surpriseExperience in generalProgressExperience', async () => {
    const { generalProgressExperience } = await import('@/domain/combat/combat-experience.queries');
    expect(generalProgressExperience('warrior', Number.NaN)).toBe(generalProgressExperience('warrior', 0));
    expect(generalProgressExperience('warrior', Number.POSITIVE_INFINITY)).toBe(generalProgressExperience('warrior', 0));
    expect(generalProgressExperience('warrior', -10)).toBe(generalProgressExperience('warrior', 0));
  });
});

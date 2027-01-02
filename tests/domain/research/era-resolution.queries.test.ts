import { fixtureValue } from '../../helpers/fixture-value';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createNewGame } from '@/engine/setup/game-state';
import { getEraAdvancementTechs, resolveCivilizationEra } from '@/domain/research/civilization-era.queries';
import { resolveCombatEra, resolveNeutralPressureEra } from '@/domain/research/era-resolution.queries';
import { owned } from '../../helpers/owned-state';

function advanceCivToEra(state: ReturnType<typeof createNewGame>, civId: string, era: number): void {
  owned(owned(state.civilizations, civId), 'techState').completed = Array.from({ length: era - 1 }, (_, index) => index + 2)
    .flatMap(candidate => getEraAdvancementTechs(candidate)
      .slice(0, Math.ceil(getEraAdvancementTechs(candidate).length * (candidate <= 3 ? 0.5 : candidate <= 8 ? 0.6 : 0.55)))
      .map(tech => tech.id));
}

it('uses the lower participant personal era for combat pacing', () => {
  const state = createNewGame(undefined, 'combat-era', 'small');
  const player = owned(state.civilizations, 'player');
  const ai = Object.values(state.civilizations).find(civ => !civ.isHuman)!;
  owned(fixtureValue(player), 'techState').completed = [];
  owned(ai, 'techState').completed = getEraAdvancementTechs(2).slice(0, Math.ceil(getEraAdvancementTechs(2).length * 0.5)).map(tech => tech.id);
  const playerUnit = { ...state.units[fixtureValue(fixtureValue(player).units[0])]!, owner: fixtureValue(player).id };
  const aiUnit = { ...state.units[fixtureValue(ai.units[0])]!, owner: ai.id };

  expect(resolveCombatEra(state, playerUnit, aiUnit)).toBe(1);
});

it('routes every AI and minor-civ combat resolution through the shared personal-era resolver', () => {
  const projectRoot = resolve(__dirname, '..', '..', '..');
  // #2462 (M2.3): all human, AI, pirate-response, and minor-civ unit-target combat moved into
  // the single shared unit-attack-execution module (dispatched via `unit:attack-target`).
  const sharedExecutor = readFileSync(resolve(projectRoot, 'src/systems/unit-attack-execution.ts'), 'utf8');
  expect(sharedExecutor).toMatch(/import \{[^}]*resolveCombatEra[^}]*\} from ['"]@\/domain\/research['"]/);
  expect(sharedExecutor).toMatch(/resolveCombatEra\((?:combatState|state),\s*attacker,\s*(?:liveDefender|defender)\)/);

  for (const caller of ['src/engine/ai/ai-pirate-response.ts', 'src/engine/ai/ai-unit-attack-execution.ts']) {
    const source = readFileSync(resolve(projectRoot, caller), 'utf8');
    expect(source, caller).toMatch(/dispatchEngineAttackTarget\(/);
  }
  const minorCivSource = readFileSync(resolve(projectRoot, 'src/domain/minor-civs/minor-civ.turn.ts'), 'utf8');
  expect(minorCivSource).toMatch(/combatPort\.dispatchAttackTarget\(/);
});

it('uses the intended target personal era for neutral pressure', () => {
  const state = createNewGame(undefined, 'neutral-target-era', 'small');
  const aiId = Object.values(state.civilizations).find(civ => !civ.isHuman)!.id;
  advanceCivToEra(state, aiId, 3);
  state.era = 12;

  expect(resolveNeutralPressureEra(state, { q: 0, r: 0 }, aiId)).toBe(3);
});

it('uses the safe lower median of nearby civilization eras when no neutral target is known', () => {
  const state = createNewGame(undefined, 'neutral-local-era', 'small');
  const aiId = Object.values(state.civilizations).find(civ => !civ.isHuman)!.id;
  advanceCivToEra(state, aiId, 3);
  state.cities = {
    'player-city': { id: 'player-city', owner: 'player', position: { q: 4, r: 4 } },
    'ai-city': { id: 'ai-city', owner: aiId, position: { q: 5, r: 4 } },
  } as never;
  owned(state.civilizations, 'player').cities = ['player-city'];
  owned(state.civilizations, aiId).cities = ['ai-city'];

  expect(resolveNeutralPressureEra(state, { q: 4, r: 5 })).toBe(1);
  expect(resolveNeutralPressureEra(state, { q: 30, r: 30 })).toBeNull();
});

it('#919 MR2: magistracy does not gate era advancement, so no save loses an era on load', () => {
  // magistracy is an optional stability side-tech (countsForEraAdvancement: false),
  // so the era-2 advancement pool and its threshold are exactly what they were pre-MR.
  const era2 = getEraAdvancementTechs(2);
  expect(era2.some(tech => tech.id === 'magistracy')).toBe(false);
  expect(era2).toHaveLength(30); // ceil(30 * 0.5) = 15 techs still gate era 2

  // A saved civ that sat at exactly the old era-2 threshold (15 era-2 techs) was era 2;
  // it must still resolve to era 2 after this MR, with or without magistracy completed.
  const fifteenEra2 = era2.slice(0, 15).map(tech => tech.id);
  expect(resolveCivilizationEra(['tribal-council', 'code-of-laws', ...fifteenEra2])).toBe(2);
  expect(resolveCivilizationEra(['tribal-council', 'code-of-laws', 'magistracy', ...fifteenEra2])).toBe(2);
});

describe('#1016/#1017 — blended eras stay honestly unbranded', () => {
  it('resolveCombatEra accepts either domain and returns a plain combat tier', () => {
    const state = createNewGame(undefined, 'combat-tier-honest', 'small');
    const player = owned(state.civilizations, 'player');
    const ai = Object.values(state.civilizations).find(civ => !civ.isHuman)!;
    owned(fixtureValue(player), 'techState').completed = [];
    owned(ai, 'techState').completed = getEraAdvancementTechs(2).slice(0, Math.ceil(getEraAdvancementTechs(2).length * 0.5)).map(tech => tech.id);
    const playerUnit = { ...state.units[fixtureValue(fixtureValue(player).units[0])]!, owner: fixtureValue(player).id };
    const aiUnit = { ...state.units[fixtureValue(ai.units[0])]!, owner: ai.id };

    // The combat tier blends two civ eras with a World Age fallback for
    // non-major owners, so it is neither domain: branded values from both
    // sides flow in, and the result stays a plain number.
    const civEra = resolveCivilizationEra(ai.techState.completed);
    expect(resolveCombatEra(state, playerUnit, aiUnit)).toBe(Math.min(1, civEra));
  });

  it('type level: the combat tier is not a CivilizationEra', () => {
    const state = createNewGame(undefined, 'combat-tier-type', 'small');
    const player = state.civilizations.player;
    const ai = Object.values(state.civilizations).find(civ => !civ.isHuman)!;
    const playerUnit = { ...state.units[fixtureValue(fixtureValue(player).units[0])]!, owner: fixtureValue(player).id };
    const aiUnit = { ...state.units[fixtureValue(ai.units[0])]!, owner: ai.id };
    // @ts-expect-error a blended combat tier must never claim to be one civ's era (#1017)
    const tier: import('@/domain/civs/era.types').CivilizationEra = resolveCombatEra(state, playerUnit, aiUnit);
    expect(tier).toBeGreaterThanOrEqual(1);
  });

  it('type level: the neutral pressure tier is not a CivilizationEra', () => {
    const state = createNewGame(undefined, 'pressure-tier-type', 'small');
    const aiId = Object.values(state.civilizations).find(civ => !civ.isHuman)!.id;
    advanceCivToEra(state, aiId, 3);
    // @ts-expect-error a local-median pressure tier must never claim to be one civ's era (#1017)
    const tier: import('@/domain/civs/era.types').CivilizationEra = resolveNeutralPressureEra(state, { q: 0, r: 0 }, aiId);
    expect(tier).toBe(3);
  });
});

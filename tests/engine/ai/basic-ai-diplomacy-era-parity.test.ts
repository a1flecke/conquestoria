import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { resolveCivilizationEra, resolveWorldAge } from '@/domain/research/civilization-era.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { owned, ownedDiplomacy } from '../../helpers/owned-state';

const LAGGARD = 'ai-1';
const TARGET = 'ai-2';

function techsThroughEra(era: number): string[] {
  return TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
}

/**
 * Four major civilizations: `player`, `ai-2` and `ai-3` advance through era 4
 * -- a majority of 4 -- while `ai-1` (the acting laggard, personality
 * `greece`, diplomacyFocus 0.9) stays at era 1 with no diplomacy techs. `ai-2`
 * doubles as the laggard's high-relationship, already-met treaty target;
 * `getAvailableActions` only gates on the *actor's* own techs/era, so the
 * target's own era is irrelevant to the bug. `resolveWorldAge` needs a
 * majority of living civs, so this requires >=4 total -- with 2 the World Age
 * collapses onto the laggard's own era and the divergence this reproduces is
 * invisible (the same reason #984's fixture needed >=3).
 */
function laggardAiWorldState(seed: string): GameState {
  const state = createNewGame({
    civType: 'rome',
    seed,
    mapSize: 'medium',
    opponentCount: 3,
    gameTitle: 'basic-ai-diplomacy-era-parity',
  });
  const advanced = techsThroughEra(4);
  owned(owned(state.civilizations, 'player'), 'techState').completed = [...advanced];
  owned(owned(state.civilizations, TARGET), 'techState').completed = [...advanced];
  owned(owned(state.civilizations, 'ai-3'), 'techState').completed = [...advanced];
  owned(owned(state.civilizations, LAGGARD), 'techState').completed = [];
  owned(state.civilizations, LAGGARD).civType = 'greece'; // diplomacyFocus 0.9 -- clears the >0.4 NAP bar unambiguously
  owned(state.civilizations, TARGET).civType = 'egypt'; // diplomacyFocus 0.7 -- clears evaluateTreatyConsent's >0.3 NAP bar
  state.era = resolveWorldAge(state);

  const laggard = owned(state.civilizations, LAGGARD);
  const target = owned(state.civilizations, TARGET);
  fixtureValue(laggard).knownCivilizations = [...(fixtureValue(laggard).knownCivilizations ?? []), TARGET];
  fixtureValue(target).knownCivilizations = [...(fixtureValue(target).knownCivilizations ?? []), LAGGARD];
  // >0 clears NAP's relationship bar without also clearing alliance's (>50)
  // or trade's (>10) -- `evaluateDiplomacy`'s if/else-if chain would otherwise
  // propose the higher-priority treaty instead of NAP, masking this exact bug.
  ownedDiplomacy(fixtureValue(laggard)).relationships[TARGET] = 5;
  ownedDiplomacy(fixtureValue(target)).relationships[LAGGARD] = 5;
  return state;
}

describe('#1027 — a laggard AI civ cannot sign treaties a laggard human could not', () => {
  it('the fixture separates World Age from the laggard civ era', () => {
    const state = laggardAiWorldState('basic-ai-fixture');
    expect(Object.keys(state.civilizations).length).toBeGreaterThanOrEqual(4);
    expect(state.era).toBe(4);
    expect(resolveCivilizationEra(fixtureValue(state.civilizations[LAGGARD]).techState.completed)).toBe(1);
  });

  it('does not sign a Non-Aggression Pact for a civ era 1 laggard, even at World Age 4', () => {
    const state = laggardAiWorldState('basic-ai-nap-parity');
    const working = structuredClone(state);
    const prepared = prepareMajorCivStrategicPlan(structuredClone(working), LAGGARD);
    const result = processPreparedAITurn(working, prepared, new EventBus()).state;

    const signedNap = fixtureValue(result.civilizations[LAGGARD]).diplomacy.treaties
      .some(t => t.type === 'non_aggression_pact');
    const pendingNap = (result.pendingDiplomacyRequests ?? [])
      .some(r => r.type === 'treaty' && r.treatyType === 'non_aggression_pact' && r.fromCivId === LAGGARD);

    expect(signedNap || pendingNap).toBe(false);
  });
});

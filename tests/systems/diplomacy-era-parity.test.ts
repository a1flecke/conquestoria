import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { getAvailableActions } from '@/domain/diplomacy/diplomacy.commands';
import { hasArmsControlTreaty } from '@/domain/diplomacy/diplomacy-treaties.commands';
import { evaluateDiplomacy } from '@/engine/ai/ai-diplomacy';
import { NATIONAL_INTENT_POSTURE } from '@/engine/ai/ai-national-intent-posture';
import { resolveCivilizationEra, resolveWorldAge } from '@/domain/research/civilization-era.queries';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { civilizationEraFromNumber } from '@/domain/civs/era.queries';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const LAGGARD = 'player';

function techsThroughEra(era: number): string[] {
  return TECH_TREE.filter(tech => tech.era <= era).map(tech => tech.id);
}

/**
 * Four major civilizations, three advanced through era 4 and one (`player`)
 * left behind with no diplomacy-track techs at all. `resolveWorldAge` needs a
 * majority, so a two-civ fixture collapses World Age onto the laggard's own
 * era and hides this divergence entirely (the same reason #984's fixture
 * needed >=3 civs).
 */
function laggardWorldState(seed: string): GameState {
  const state = createNewGame({
    civType: 'rome',
    seed,
    mapSize: 'medium',
    opponentCount: 3,
    gameTitle: 'diplomacy-era-parity',
  });
  const advanced = techsThroughEra(4);
  for (const civ of Object.values(state.civilizations)) {
    if (civ.id === LAGGARD) continue;
    owned(civ, 'techState').completed = [...advanced];
  }
  state.era = resolveWorldAge(state);
  owned(owned(state.civilizations, LAGGARD), 'techState').completed = [];
  return state;
}

describe('#1027 — diplomacy action gates must use the acting civ\'s own era', () => {
  it('the fixture really separates World Age from the laggard civ era', () => {
    const state = laggardWorldState('era-split');
    expect(Object.keys(state.civilizations).length).toBeGreaterThanOrEqual(4);
    expect(state.era).toBe(4);
    expect(resolveCivilizationEra(fixtureValue(state.civilizations[LAGGARD]).techState.completed)).toBe(1);
  });

  it('a laggard human and a laggard AI resolve the same available action set', () => {
    const state = laggardWorldState('human-ai-parity');
    const civ = owned(state.civilizations, LAGGARD);
    const civEra = resolveCivilizationEra(fixtureValue(civ).techState.completed);
    ownedDiplomacy(fixtureValue(civ)).relationships['ai-1'] = 90;

    // Human path (diplomacy-panel.ts): always uses the actor's own civ era.
    const humanActions = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: hasArmsControlTreaty(state, LAGGARD) });

    // AI path (basic-ai.ts -> evaluateDiplomacy): the same civ era since #1027.
    // Before #1027 this received `newState.era` (World Age) and unlocked
    // treaties an equally-behind human could not; that shape is now a compile
    // error (see the type-level test below), so this pins the fixed call chain.
    const decisions = evaluateDiplomacy(
      { traits: ['diplomatic'], warLikelihood: 0, diplomacyFocus: 0.9, expansionDrive: 0 },
      fixtureValue(civ).diplomacy,
      fixtureValue(civ).techState.completed,
      civEra,
      {},
      { exactVisible: 10, remembered: 10, uncertaintyLower: 10, uncertaintyUpper: 10, midpoint: 10, observedUnitCount: 1, hasUsableObservation: true },
      state.turn,
      { 'ai-1': { hasMet: true, hasBorderPressure: false, targetHasKnownStrategicCapability: false } },
      0,
      false,
      false,
      NATIONAL_INTENT_POSTURE.develop,
    );
    for (const decision of decisions) {
      expect(humanActions, decision.action).toContain(decision.action);
    }
    // At civ era 1 the era gate denies every treaty on both paths alike.
    expect(humanActions).not.toContain('non_aggression_pact');
    expect(decisions).toEqual([]);
  });

  it('type level: World Age cannot be supplied where a civ era is required', () => {
    const state = laggardWorldState('diplomacy-era-type');
    const civ = state.civilizations[LAGGARD];
    // @ts-expect-error World Age must never gate diplomacy (#1027, now structural via #1016/#1017)
    expect(getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: state.era, hasArmsControlTreaty: false })).toBeInstanceOf(Array);
  });

  it('NAP: unavailable below civ era 2 with no bypass tech, even at high World Age', () => {
    const state = laggardWorldState('nap-below-gate');
    const civ = state.civilizations[LAGGARD];
    const civEra = resolveCivilizationEra(fixtureValue(civ).techState.completed);
    expect(civEra).toBe(1);

    const actions = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).not.toContain('non_aggression_pact');
  });

  it('NAP: the diplomacy-tech bypass still works below the era gate', () => {
    const state = laggardWorldState('nap-tech-bypass');
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = ['diplomacy-tech'];
    const civEra = resolveCivilizationEra(civ.techState.completed);
    expect(civEra).toBe(1);

    const actions = getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).toContain('non_aggression_pact');
  });

  it('NAP: available once the civ actually reaches era 2', () => {
    const state = laggardWorldState('nap-era-gate');
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = techsThroughEra(2);
    const civEra = resolveCivilizationEra(civ.techState.completed);
    expect(civEra).toBeGreaterThanOrEqual(2);

    const actions = getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).toContain('non_aggression_pact');
  });

  it('Trade Agreement: unavailable below civ era 3 despite high World Age, relationship > 0 required', () => {
    const state = laggardWorldState('trade-below-gate');
    const civ = owned(state.civilizations, LAGGARD);
    ownedDiplomacy(civ).relationships['ai-1'] = 50;
    const civEra = resolveCivilizationEra(civ.techState.completed);
    expect(civEra).toBeLessThan(3);

    const actions = getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).not.toContain('trade_agreement');
  });

  it('Trade Agreement: tech bypass works; relationship <= 0 still blocks it', () => {
    const state = laggardWorldState('trade-tech-bypass');
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = ['currency'];
    const civEra = resolveCivilizationEra(civ.techState.completed);

    ownedDiplomacy(civ).relationships['ai-1'] = 50;
    expect(getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false }))
      .toContain('trade_agreement');

    ownedDiplomacy(civ).relationships['ai-1'] = 0;
    expect(getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false }))
      .not.toContain('trade_agreement');
  });

  it('Open Borders / Alliance: unavailable below civ era 4 despite high World Age', () => {
    const state = laggardWorldState('alliance-below-gate');
    const civ = state.civilizations[LAGGARD];
    const civEra = resolveCivilizationEra(fixtureValue(civ).techState.completed);
    expect(civEra).toBeLessThan(4);

    const actions = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).not.toContain('open_borders');
    expect(actions).not.toContain('alliance');
  });

  it('Open Borders / Alliance: the political-philosophy tech bypass still works', () => {
    const state = laggardWorldState('alliance-tech-bypass');
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = ['political-philosophy'];
    const civEra = resolveCivilizationEra(civ.techState.completed);

    const actions = getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).toContain('open_borders');
    expect(actions).toContain('alliance');
  });

  it('Alliance: an already-signed alliance is never offered again', () => {
    const state = laggardWorldState('alliance-duplicate');
    const civ = owned(state.civilizations, LAGGARD);
    owned(civ, 'techState').completed = techsThroughEra(4);
    ownedDiplomacy(civ).treaties = [{ type: 'alliance', civA: LAGGARD, civB: 'ai-1', turnsRemaining: -1 }];
    const civEra = resolveCivilizationEra(civ.techState.completed);

    const actions = getAvailableActions(civ.diplomacy, 'ai-1', { completedTechs: civ.techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(actions).not.toContain('alliance');
    // Open Borders is a distinct treaty and remains offerable.
    expect(actions).toContain('open_borders');
  });

  it('World Age alone (civ era and techs unchanged) does not change diplomacy availability', () => {
    const state = laggardWorldState('world-age-negative-control');
    const civ = state.civilizations[LAGGARD];
    const civEra = resolveCivilizationEra(fixtureValue(civ).techState.completed);
    const before = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });

    // Advance every OTHER civ further, changing World Age but not this civ's own era.
    for (const other of Object.values(state.civilizations)) {
      if (other.id === LAGGARD) continue;
      owned(other, 'techState').completed = techsThroughEra(8);
    }
    const higherWorldAge = resolveWorldAge(state);
    expect(higherWorldAge).toBeGreaterThan(state.era);

    const after = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    expect(after).toEqual(before);
  });

  it('civ era alone (World Age unchanged) does change diplomacy availability', () => {
    const state = laggardWorldState('civ-era-positive-control');
    const civ = owned(state.civilizations, LAGGARD);
    const before = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: resolveCivilizationEra(fixtureValue(civ).techState.completed), hasArmsControlTreaty: false });
    expect(before).not.toContain('non_aggression_pact');

    owned(fixtureValue(civ), 'techState').completed = techsThroughEra(2);
    const worldAgeUnchanged = resolveWorldAge(state);
    expect(worldAgeUnchanged).toBe(state.era);

    const after = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: resolveCivilizationEra(fixtureValue(civ).techState.completed), hasArmsControlTreaty: false });
    expect(after).toContain('non_aggression_pact');
  });

  it('evaluateDiplomacy cannot propose an action absent from getAvailableActions at the same era', () => {
    const state = laggardWorldState('ai-cannot-exceed-canonical');
    const civ = owned(state.civilizations, LAGGARD);
    const civEra = resolveCivilizationEra(fixtureValue(civ).techState.completed);
    ownedDiplomacy(fixtureValue(civ)).relationships['ai-1'] = 90;

    const canonical = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', { completedTechs: fixtureValue(civ).techState.completed, civilizationEra: civEra, hasArmsControlTreaty: false });
    const decisions = evaluateDiplomacy(
      { traits: ['diplomatic'], warLikelihood: 0, diplomacyFocus: 0.9, expansionDrive: 0 },
      fixtureValue(civ).diplomacy,
      fixtureValue(civ).techState.completed,
      civEra,
      {},
      { exactVisible: 10, remembered: 10, uncertaintyLower: 10, uncertaintyUpper: 10, midpoint: 10, observedUnitCount: 1, hasUsableObservation: true },
      state.turn,
      { 'ai-1': { hasMet: true, hasBorderPressure: false, targetHasKnownStrategicCapability: false } },
      0,
      false,
      false,
      NATIONAL_INTENT_POSTURE.develop,
    );
    for (const decision of decisions) {
      expect(canonical, decision.action).toContain(decision.action);
    }
    // Positive assertion the fixture is meaningful: at relationship 90 and civ
    // era 1, no treaty is proposed at all (era gate correctly denies them).
    expect(decisions).toEqual([]);
  });
});

describe('#1027 — vassalage keeps exactly one eligibility rule', () => {
  it('getAvailableActions never surfaces offer_vassalage', () => {
    // The action-surface function used to carry its own second, weaker
    // vassalage rule (`era >= 2 && !overlord`, with no "actually weakened"
    // check) that neither the human panel nor the AI ever consulted --
    // `vassalage-controls.ts` and `basic-ai.ts` both call
    // `getVassalageEligibility` directly instead. Removed as dead code; this
    // pins that it does not silently come back.
    const state = createNewGame({
      civType: 'rome', seed: 'no-second-vassalage-rule', mapSize: 'medium', opponentCount: 3, gameTitle: 'p',
    });
    const civ = state.civilizations[LAGGARD];
    const actions = getAvailableActions(fixtureValue(civ).diplomacy, 'ai-1', {
      completedTechs: techsThroughEra(6),
      civilizationEra: civilizationEraFromNumber(6),
      hasArmsControlTreaty: false,
    });
    expect(actions).not.toContain('offer_vassalage');
  });
});

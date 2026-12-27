import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { City, Unit } from '@/core/types';
import { usePropagandistActionsForAI } from '@/engine/ai/ai-propagandist';
import { owned } from '../../helpers/owned-state';

function city(id: string, owner: string, q: number): City {
  return { id, name: id, owner, position: { q, r: 0 }, population: 2, food: 0, foodNeeded: 10, buildings: [], productionQueue: [], productionProgress: 0, ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'village', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null };
}

describe('AI Propagandist use', () => {
  it('uses the same bounded Undermine action against a nearby bilateral-war city', () => {
    const state = createNewGame('rome', 'ai-propagandist', 'small');
    const enemy = city('enemy', 'player', 1);
    state.cities = { enemy };
    const unit: Unit = { id: 'ai-prop', type: 'propagandist', owner: 'ai-1', position: { q: 0, r: 0 }, movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false };
    state.units = {
      [unit.id]: unit,
      'ai-settler': { ...unit, id: 'ai-settler', type: 'settler' },
    };
    state.civilizations['ai-1'] = { ...fixtureValue(state.civilizations['ai-1']), units: [unit.id, 'ai-settler'], cities: [], diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: ['player'] } };
    state.civilizations.player = { ...fixtureValue(state.civilizations.player), cities: ['enemy'], diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] } };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['1,0'] = 'visible';

    const result = usePropagandistActionsForAI(state, 'ai-1');

    expect(fixtureValue(result.cities.enemy).spyUnrestBonus).toBe(10);
    expect(fixtureValue(result.units['ai-prop']).hasActed).toBe(true);
  });

  it.each(['neutral', 'eliminated', 'out of sight'])('rallies its own city when a nearby foreign city is %s', status => {
    const state = createNewGame('rome', 'ai-propagandist-rally', 'small');
    const neutral = city('neutral', 'player', 1);
    const own = { ...city('own', 'ai-1', -1), spyUnrestBonus: 20 };
    state.cities = { neutral, own };
    const unit: Unit = { id: 'ai-prop', type: 'propagandist', owner: 'ai-1', position: { q: 0, r: 0 }, movementPointsLeft: 3, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false };
    state.units = { [unit.id]: unit };
    state.civilizations['ai-1'] = { ...fixtureValue(state.civilizations['ai-1']), units: [unit.id], cities: ['own'] };
    state.civilizations.player = { ...fixtureValue(state.civilizations.player), cities: ['neutral'] };
    const actor = owned(state.civilizations, 'ai-1');
    const target = owned(state.civilizations, 'player');
    actor.visibility.tiles['1,0'] = status === 'out of sight' ? 'fog' : 'visible';
    if (status !== 'neutral') {
      actor.diplomacy.atWarWith = ['player'];
      target.diplomacy.atWarWith = ['ai-1'];
    }
    target.isEliminated = status === 'eliminated';

    const result = usePropagandistActionsForAI(state, 'ai-1');

    expect(fixtureValue(result.cities.own).spyUnrestBonus).toBe(10);
    expect(fixtureValue(result.cities.neutral).spyUnrestBonus).toBe(0);
    expect(fixtureValue(result.units['ai-prop']).hasActed).toBe(true);
  });

  it('skips a propagandist whose civic action was already used this turn, even if Seize re-opened its generic action', () => {
    const state = createNewGame('rome', 'ai-propagandist-seized', 'small');
    const enemy = city('enemy', 'player', 1);
    state.cities = { enemy };
    // The seized state: hasActed cleared by the grant, ability already spent.
    const unit: Unit = {
      id: 'ai-prop', type: 'propagandist', owner: 'ai-1', position: { q: 0, r: 0 },
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: false, hasActed: false, isResting: false,
      specialActionUsedTurn: state.turn,
    };
    state.units = { [unit.id]: unit };
    state.civilizations['ai-1'] = { ...fixtureValue(state.civilizations['ai-1']), units: [unit.id], cities: [], diplomacy: { ...fixtureValue(state.civilizations['ai-1']).diplomacy, atWarWith: ['player'] } };
    state.civilizations.player = { ...fixtureValue(state.civilizations.player), cities: ['enemy'], diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, atWarWith: ['ai-1'] } };

    const result = usePropagandistActionsForAI(state, 'ai-1');

    // Exactly one use this turn: the marker, not hasActed, is the gate.
    expect(result).toBe(state);
    expect(fixtureValue(result.cities.enemy).spyUnrestBonus).toBe(0);
  });
});

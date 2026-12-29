import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { AI_REUNIFICATION_GOLD_RESERVE } from '@/engine/ai/ai-gold-budget';
import { processPreparedAITurn } from '@/engine/ai/basic-ai';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { createBreakawayFromCity, getReabsorbQuote } from '@/systems/breakaway-system';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { owned } from '../../helpers/owned-state';

// No AI ever reabsorbed a breakaway: the action was unreachable and the AI never asked for it. An AI now buys back
// a city that broke away from it once the city is ready to talk, through the same quote the player is shown.
function seceded(seed: string, reunification: number, gold: number): { state: GameState; breakawayId: string; cityId: string } {
  let state = createNewGame(undefined, seed, 'small');
  const settlerId = fixtureValue(state.civilizations['ai-1']).units.find(id => state.units[id]?.type === 'settler')!;
  const city = foundCity('ai-1', fixtureValue(state.units[settlerId]).position, state.map, state.idCounters);
  const capitalTile = Object.values(state.map.tiles).find(
    tile => tile.terrain !== 'ocean' && tile.terrain !== 'coast' && tile.terrain !== 'mountain'
      && !city.ownedTiles.some(ownedTile => ownedTile.q === tile.coord.q && ownedTile.r === tile.coord.r),
  )!;
  const capital = foundCity('ai-1', capitalTile.coord, state.map, state.idCounters);
  state = {
    ...state,
    turn: 20,
    cities: { ...state.cities, [capital.id]: capital, [city.id]: city },
    civilizations: { ...state.civilizations, 'ai-1': { ...fixtureValue(state.civilizations['ai-1']), cities: [capital.id, city.id] } },
  };
  state = workingStateOf(createBreakawayFromCity(state, city.id, new EventBus()));
  const breakawayId = `breakaway-${city.id}`;
  owned(owned(state.civilizations, breakawayId), 'breakaway').reunification = reunification;
  owned(state.civilizations, 'ai-1').gold = gold;
  return { state, breakawayId, cityId: city.id };
}

function runAi1Turn(state: GameState): GameState {
  const working = structuredClone(state);
  const prepared = prepareMajorCivStrategicPlan(structuredClone(working), 'ai-1');
  return processPreparedAITurn(working, prepared, new EventBus()).state;
}

describe('AI reunifies its breakaway city', () => {
  it('pays the quoted price once the city is ready and the civ can keep a reserve', () => {
    const { state, breakawayId, cityId } = seceded('ai-reunify-pays', 80, 1000);
    const quote = getReabsorbQuote(state, 'ai-1', breakawayId);
    expect(quote.ok).toBe(true);

    const after = runAi1Turn(state);

    expect(fixtureValue(after.cities[cityId]).owner).toBe('ai-1');
    expect(after.civilizations[breakawayId]).toBeUndefined();
  });

  it('waits while the city is not yet ready to talk', () => {
    const { state, breakawayId, cityId } = seceded('ai-reunify-waits', 20, 1000);
    const after = runAi1Turn(state);
    expect(fixtureValue(after.cities[cityId]).owner).toBe(breakawayId);
  });

  it('does not spend its last reserve on it', () => {
    const { state, breakawayId, cityId } = seceded('ai-reunify-reserve', 80, 0);
    const cost = getReabsorbQuote({ ...state, civilizations: { ...state.civilizations, 'ai-1': { ...fixtureValue(state.civilizations['ai-1']), gold: 1e6 } } }, 'ai-1', breakawayId);
    owned(state.civilizations, 'ai-1').gold = (cost.ok ? cost.cost : 0) + AI_REUNIFICATION_GOLD_RESERVE - 1;
    const after = runAi1Turn(state);
    expect(fixtureValue(after.cities[cityId]).owner).toBe(breakawayId);
  });
});

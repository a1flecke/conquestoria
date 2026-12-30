import { published } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { processFactionTurn } from '@/systems/faction-system';
import { createBreakawayFromCity, processBreakawayTurn } from '@/systems/breakaway-system';
import { transferCapturedCityOwnership } from '@/systems/city-capture-system';
import { processCrisisTurn } from '@/systems/crisis-system';
import { processEventChainTurn } from '@/systems/event-chain-lifecycle';
import { processWorldRacesTurn } from '@/domain/victory';
import { processReligionTurn } from '@/systems/religion-system';
import { processLoyaltyTurn } from '@/systems/religion-loyalty-system';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Unrest and revolts, breakaway states, crises, event chains, world races, religion and loyalty resolve BEFORE any
 * city yield, so instability affects this round's production.
 */
function runInstability(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  // Resolve unrest and revolts before city yields so instability impacts the current turn.
  newState = published(bus, processFactionTurn(newState, createBreakawayFromCity));
  newState = published(bus, processBreakawayTurn(newState));
  newState = published(bus, processCrisisTurn(newState));
  newState = published(bus, processEventChainTurn(newState));
  newState = published(bus, processWorldRacesTurn(newState));
  newState = published(bus, processReligionTurn(newState));
  newState = published(bus, processLoyaltyTurn(newState, transferCapturedCityOwnership));
  return newState;
}

export const instabilityPhase: RoundPhase = { id: 'instability', run: runInstability };

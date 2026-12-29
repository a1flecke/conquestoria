import { published } from '@/kernel/event-bus';
import { workingStateOf } from '@/core/working-state';
import type { GameState } from '@/core/types';
import { processWonderEffects, reconcileLegendaryWonderAvailability, tickLegendaryWonderProjects } from '@/domain/wonders';
import { createSimulationRng } from '@/kernel/simulation-rng';
import type { RoundPhase, RoundPhaseContext } from './types';

/**
 * Legendary-wonder projects tick and their availability is reconciled; natural wonders apply their
 * effects (`wonder:eruption`). #1516 MR19 removed the global world-price/fashion roll: seller
 * offers are the only price source, so this phase no longer reprices a world market.
 */
function runWondersMarket(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  newState = published(bus, tickLegendaryWonderProjects(newState));
  newState = published(bus, reconcileLegendaryWonderAvailability(newState));

  // --- Process wonder effects (after city processing) ---
  const wonderRng = createSimulationRng(newState, {
    domain: 'wonder-eruption',
    eventId: 'wonders-market',
  });
  const affected = workingStateOf(newState);
  const eruptions = processWonderEffects(affected, wonderRng);
  for (const eruption of eruptions) {
    bus.emit('wonder:eruption', {
      wonderId: eruption.wonderId,
      position: eruption.position,
      tilesAffected: eruption.tilesAffected,
    });
  }
  return affected;
}

export const wondersMarketPhase: RoundPhase = { id: 'wonders-market', run: runWondersMarket };

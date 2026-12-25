import { workingStateOf, type WorkingState } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState } from '@/core/types';
import { foundCityInState } from '@/systems/city-founding-system';

export function makeLivenessGame(): WorkingState {
  const state = createNewGame('egypt', 'civilization-liveness-fixture');
  const settler = Object.values(state.units).find(unit =>
    unit.owner === 'player' && unit.type === 'settler');
  if (!settler) throw new Error('Fixture requires the initial player settler');
  return workingStateOf(foundCityInState(state, settler.id, new EventBus()).state);
}

export function withoutOwnedAssets(state: GameState, civId: string): WorkingState {
  const next = workingStateOf(state);
  next.cities = Object.fromEntries(
    Object.entries(next.cities).filter(([, city]) => city.owner !== civId),
  );
  next.units = Object.fromEntries(
    Object.entries(next.units).filter(([, unit]) => unit.owner !== civId),
  );
  owned(next.civilizations, civId).cities = [];
  owned(next.civilizations, civId).units = [];
  return next;
}

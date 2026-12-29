import { published, type EventBus } from '@/kernel/event-bus';
import type { GameState } from '@/core/types';
import { beginPlayerCityAssaultChoice, type PlayerCityAssaultChoiceResult } from '@/application/city-assault-flow';
import { declareMajorWar } from '@/systems/diplomacy-system';
import { resolveOpponentKind } from '@/systems/diplomacy-war';

export function beginConfirmedForeignCityEntry(
  state: GameState,
  attackerId: string,
  cityId: string,
  bus?: EventBus,
): PlayerCityAssaultChoiceResult {
  const city = state.cities[cityId];
  if (!city) {
    throw new Error(`Cannot enter missing city ${cityId}`);
  }

  let nextState = state;
  const attackerCivId = state.currentPlayer;
  const defenderId = city.owner;
  const attacker = nextState.civilizations[attackerCivId];
  const defender = nextState.civilizations[defenderId];
  const alreadyAtWar = (attacker?.diplomacy.atWarWith.includes(defenderId) ?? false)
    || (defender?.diplomacy.atWarWith.includes(attackerCivId) ?? false);

  if (attacker && defender && !alreadyAtWar) {
    nextState = published(bus, declareMajorWar(nextState, attackerCivId, defenderId));
    if (nextState !== state) {
      bus?.emit('diplomacy:war-declared', {
        attackerId: attackerCivId,
        defenderId,
        opponentKind: resolveOpponentKind(defenderId),
      });
    }
  }

  return beginPlayerCityAssaultChoice(
    nextState,
    attackerId,
    cityId,
    bus,
  );
}

import type { Result } from '@/kernel/result';
import type { EventBus } from '@/kernel/event-bus';
import type { CombatResult, GameState } from '@/core/types';
import { engineMovementCommandPort } from '@/engine/commands';
import {
  beginMajorCityAssault,
  recordCityCaptureCareerEvents,
  resolveMajorCityCapture,
  type MajorCityAssaultFailureReason,
  type MajorCityCaptureDisposition,
  type MajorCityCaptureResult,
  type PendingMajorCityCapture,
} from '@/systems/city-capture-system';

export type PendingCityCaptureChoice = PendingMajorCityCapture;

export type PlayerCityAssaultChoiceResult = Result<
  { state: GameState; pending: PendingCityCaptureChoice },
  MajorCityAssaultFailureReason,
  { state: GameState; attackerHpLost?: number }
>;

/** The one player-facing line for a failed city assault. */
export function describeFailedCityAssault(failure: { reason: MajorCityAssaultFailureReason; attackerHpLost?: number }): string {
  if (failure.reason !== 'repelled-by-city-defense') return 'The attack could not proceed.';
  const lost = failure.attackerHpLost ? ` Your unit lost ${failure.attackerHpLost} HP.` : '';
  return `Your attack was repelled by the city's defenses!${lost}`;
}

export function shouldPromptForPlayerCityCapture(
  city: { population: number },
): boolean {
  return city.population >= 1;
}

export function beginPlayerCityAssaultChoice(
  state: GameState,
  attackerId: string,
  cityId: string,
  bus?: EventBus,
  precedingCombat?: CombatResult,
  attackerMultiplier?: number,
): PlayerCityAssaultChoiceResult {
  return beginMajorCityAssault(
    state,
    attackerId,
    cityId,
    {
      actor: 'player',
      civId: state.currentPlayer,
      bus,
      precedingCombat,
      attackerMultiplier,
      movementPort: engineMovementCommandPort,
    },
  );
}

export function finalizePlayerCityAssaultChoice(
  state: GameState,
  pending: PendingCityCaptureChoice,
  disposition: MajorCityCaptureDisposition,
  turn: number,
  bus?: EventBus,
): MajorCityCaptureResult {
  // #887 MR1: capture the historical city name before resolve (a razed city is
  // gone from state.cities afterwards). No precedingCombat is available here —
  // it was consumed at beginMajorCityAssault time — but the capturing unit still
  // carries its own same-turn lastStandHold / seizeGrantedBy markers, which is
  // the attribution signal recordCityCaptureCareerEvents reads.
  const cityName = state.cities[pending.cityId]?.name ?? '';
  const result = resolveMajorCityCapture(state, pending.cityId, state.currentPlayer, disposition, turn, bus);
  return {
    ...result,
    state: recordCityCaptureCareerEvents(
      result.state,
      pending.cityId,
      cityName,
      state.currentPlayer,
      pending.attackerId,
    ),
  };
}

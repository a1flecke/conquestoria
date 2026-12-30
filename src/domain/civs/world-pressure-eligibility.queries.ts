import type { GameState } from '@/core/types';
import { getCivilizationLiveness } from './civilization-liveness.queries';
import { getChallengeProfileForCiv } from './opponent-challenge.queries';
import { resolveWorldPressureFlags } from './world-pressure-flags.queries';

type WorldPressureState = Pick<GameState, 'settings' | 'civilizations' | 'cities' | 'units'>;

export function isCrisisPressureEligible(state: WorldPressureState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ || !getCivilizationLiveness(state, civId).living) return false;
  if (civ.isHuman) return true;
  return resolveWorldPressureFlags(state.settings).aiPressure === 'full';
}

export function isPiratePressureEligible(state: WorldPressureState, civId: string): boolean {
  const civ = state.civilizations[civId];
  if (!civ || !getCivilizationLiveness(state, civId).living) return false;
  if (civ.isHuman) return true;
  return resolveWorldPressureFlags(state.settings).aiPressure !== 'off';
}

export function getCrisisEligibleCivIds(state: WorldPressureState): string[] {
  return Object.values(state.civilizations)
    .filter(civ => getCivilizationLiveness(state, civ.id).reason === 'city'
      && isCrisisPressureEligible(state, civ.id))
    .map(civ => civ.id)
    .sort();
}

/**
 * #1693: may an already-existing independent threat turn on `ownerId`? A camp counts against a human only once it
 * targets them, so turning on a human is where the cap is enforced: refused only while the human already carries
 * the cap of other threats. An owner with no pressure ledger is open.
 */
export function canTurnIndependentThreatOn(state: GameState, ownerId: string, threatId: string): boolean {
  const ledger = state.opponentAI?.pressureByCiv[ownerId];
  if (!ledger || ledger.activeIndependentThreatIds.includes(threatId)) return true;
  return ledger.activeIndependentThreatIds.length < getChallengeProfileForCiv(state, ownerId).maxIndependentCrisesPerHuman;
}

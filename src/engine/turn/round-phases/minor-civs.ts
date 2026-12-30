import type { GameState } from '@/core/types';
import { withoutBarbarianCamp } from '@/systems/barbarian-system';
import { engineCombatCommandPort, engineMovementCommandPort } from '@/engine/commands';
import { processMinorCivTurn, checkCampEvolution, registerEvolvedCamp } from '@/systems/minor-civ-system';
import { buildTerritoryTileFlippedEvents, getCityTerritoryClaimInputs, recalculateTerritory } from '@/domain/cities';
import type { RoundPhase, RoundPhaseContext } from './types';
import { withCity, withUnit } from '@/domain/civs';

/**
 * City-states take their turn and their borders follow any growth, then a barbarian camp that has grown evolves into a
 * minor civ (`minor-civ:evolved`).
 */
function runMinorCivs(state: GameState, context: RoundPhaseContext): GameState {
  let newState = state;
  const { bus } = context;
  // --- Minor civ turn phase ---
  const claimInputsBefore = getCityTerritoryClaimInputs(newState);
  newState = processMinorCivTurn(newState, bus, engineMovementCommandPort, engineCombatCommandPort);
  // #1985: city-states grow (or pay a levy in citizens) here, after the round's territory pass. Their borders follow
  // now, with the same recompute that pass and a reload use, so a save made between rounds reloads unchanged.
  if (getCityTerritoryClaimInputs(newState) !== claimInputsBefore) {
    const settled = recalculateTerritory(newState, { reason: 'turn', preserveCurrentHolderOnTie: true });
    for (const event of buildTerritoryTileFlippedEvents(newState, settled.state, settled.resolutions)) {
      bus.emit('territory:tile-flipped', event);
    }
    newState = settled.state;
  }

  // --- Barbarian evolution check ---
  const evolution = checkCampEvolution(newState, newState.turn);
  if (evolution) {
    newState = {
      ...withCity(withUnit(withoutBarbarianCamp(newState, evolution.removeCampId), evolution.newGarrison), evolution.newCity),
      idCounters: evolution.idCounters,
    };
    newState = registerEvolvedCamp(newState, evolution);
    // The raiders that joined it are no longer barbarians, so the barbarian AI no longer tracks their home camp.
    if (newState.opponentAI) {
      const homeCamps = { ...newState.opponentAI.barbarianHomeCampByUnitId };
      for (const uid of evolution.transferUnitIds) delete homeCamps[uid];
      newState = { ...newState, opponentAI: { ...newState.opponentAI, barbarianHomeCampByUnitId: homeCamps } };
    }
    // The new city claims its land now, under the rule a founded city uses (never taking foreign-held tiles),
    // rather than standing on unowned tiles until the next round's territory pass.
    newState = recalculateTerritory(newState, { reason: 'founding', preserveForeignHolders: true }).state;
    bus.emit('minor-civ:evolved', {
      campId: evolution.removeCampId,
      minorCivId: evolution.newMinorCiv.id,
      position: evolution.newCity.position,
    });
  }
  return newState;
}

export const minorCivsPhase: RoundPhase = { id: 'minor-civs', run: runMinorCivs };

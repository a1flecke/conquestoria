import type { WorkingState } from '@/core/working-state';
import type { GameState } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { healUnit } from '@/systems/unit-healing';
import { resetUnitTurn } from '@/systems/unit-lifecycle';
import { getLocalCityHealingBonus } from '@/systems/city-system';
import { getRestAvailability } from '@/systems/supply-combat';
import { getActiveNationalProjectsForCiv } from '@/systems/national-project-system';
import {
  getHealingBonus,
  isWithinRangeOfNeuralRehabilitationCenter,
  isWithinRangeOfTelemedicineHub,
} from '@/systems/unit-modifier-system';
import { applyGeneTherapyRecharge } from '@/systems/gene-therapy-system';
import { getTacticalFortOccupantHealingBonus } from '@/systems/legendary-wonder-tactical-effects';
import { retireGeneralsAtTurnEnd } from '@/systems/great-general-system';
import { resolveCivDefinition } from '@/systems/civ-registry';
import { UNIT_CLASS_BY_TYPE } from '@/systems/unit-modifier-definitions';
import type { CivTurn } from './types';

/**
 * The state with the civ's wounded units healed. Runs BEFORE movement is reset because
 * healing checks `hasMoved`/`hasActed`.
 */
export function healCivUnits(newState: GameState, turn: CivTurn, completedTechs: readonly string[]): GameState {
  const { civId, civ } = turn;
  const units: WorkingState['units'] = { ...newState.units };

  // Heal units BEFORE resetting hasMoved/hasActed (healing checks those flags)
  const friendlyCitiesByPosition = new Map(
    civ.cities.map(id => newState.cities[id]).filter(Boolean).map(city => [`${city!.position.q},${city!.position.r}`, city!] as const),
  );
  const healActiveNPs = getActiveNationalProjectsForCiv(newState, civId);
  const civBonus = resolveCivDefinition(newState, civ.civType ?? '')?.bonusEffect;
  for (const unitId of civ.units) {
    const unit = newState.units[unitId];
    if (!unit || unit.health >= 100) continue;
    if (unit.committedToRouteId) continue; // committed caravans do not heal
    const posKey = `${unit.position.q},${unit.position.r}`;
    const tile = newState.map.tiles[posKey];
    const friendlyCity = friendlyCitiesByPosition.get(posKey as `${number},${number}`);
    const inFriendlyCity = Boolean(friendlyCity) && (tile?.owner === civId);
    const inFriendlyTerritory = !inFriendlyCity && (tile?.owner === civId);
    const withinRangeOfFriendlyCity3 = isWithinRangeOfTelemedicineHub(newState, civId, unit.position, 3);
    const nearNeuralRehabilitationCenter = isWithinRangeOfNeuralRehabilitationCenter(newState, civId, unit.position, 1);
    const healingBonus = getHealingBonus({
      completedTechs: completedTechs,
      activeNationalProjects: healActiveNPs,
      inFriendlyCity,
      inFriendlyTerritory,
      withinRangeOfFriendlyCity3,
      withinRangeOfNeuralRehabilitationCenter: nearNeuralRehabilitationCenter,
      localCityHealingBonus: inFriendlyCity && friendlyCity
        ? getLocalCityHealingBonus(unit.type, friendlyCity.buildings)
        : 0,
      tacticalFortHealingBonus: getTacticalFortOccupantHealingBonus(newState, unit),
    });
    if (getRestAvailability(unit.landSupply).canRest) {
      const healed = healUnit(unit, inFriendlyCity, inFriendlyTerritory, healingBonus);
      // Rohan "Riders of the Mark" (#1692 A13): cavalry standing on grassland recover a fixed amount every
      // turn, on top of ordinary healing and even after moving or fighting. Supply still gates it.
      const grasslandHeal = civBonus?.type === 'grassland_cavalry_heal'
        && tile?.terrain === 'grassland'
        && UNIT_CLASS_BY_TYPE[unit.type].includes('mounted')
        ? civBonus.healPerTurn
        : 0;
      units[unitId] = grasslandHeal > 0
        ? { ...healed, health: Math.min(100, healed.health + grasslandHeal) }
        : healed;
    }
  }
  return { ...newState, units };
}

/**
 * Gene-therapy recharge for units that rested, then retirement of Generals that spent their charges.
 */
export function recoverUnitsAtTurnEnd(state: GameState, turn: CivTurn, bus: EventBus): GameState {
  let newState = state;
  const { civId, unitIdsAtTurnStart } = turn;

  // Reset geneTherapyReady cooldown for units that rested a full turn in a friendly city
  newState = applyGeneTherapyRecharge(newState, civId, unitIdsAtTurnStart);

  // #544 MR4 contract §21: retire any General who has spent all 3
  // Command Charges, before resetting movement for this civ's remaining
  // units -- the General "remains for rest of owner turn" (already true,
  // nothing removed it earlier this round) and "retires at end of turn"
  // (this is that end-of-turn point). bus is passed through so the
  // retirement notification actually reaches the player.
  newState = retireGeneralsAtTurnEnd(newState, civId, bus);
  return newState;
}

/**
 * Restores every unit's movement for the new turn; a committed caravan stays put.
 */
export function resetCivUnitMovement(newState: GameState, turn: CivTurn): GameState {
  const { civ } = turn;
  const units: WorkingState['units'] = { ...newState.units };

  // Reset unit movement
  for (const unitId of civ.units) {
    const unit = newState.units[unitId];
    if (unit) {
      let reset = resetUnitTurn(unit);
      // #1502 MR05: a committed trader keeps its one real per-round allowance — the automated
      // runner spends it walking the route — but stays flagged as acted so it never appears in
      // unmoved-unit cycling and cannot also be moved by hand in the same round.
      if (reset.committedToRouteId) {
        reset = { ...reset, hasActed: true };
      }
      units[unitId] = reset;
    }
  }
  return { ...newState, units };
}

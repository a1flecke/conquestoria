import type { GameState } from '@/core/types';
import type { Unit } from './unit.types';
import { getActiveNationalProjectsForCiv } from '@/domain/cities';
import { resolveCivDefinition } from '@/domain/civs';
import { getLocalCityHealingBonus } from '@/domain/production';
import { UNIT_CLASS_BY_TYPE } from '@/domain/roster';
import { getTacticalFortOccupantHealingBonus } from '@/domain/wonders';
import {
  getHealingBonus,
  isWithinRangeOfNeuralRehabilitationCenter,
  isWithinRangeOfTelemedicineHub,
} from './healing-bonus.queries';
import { healUnit } from './healing.commands';
import { hasFoughtRecently } from './healing.queries';
import { getPromotionHealBonus } from './promotions.queries';
import { getRestAvailability } from './rest.queries';

/**
 * The unit as the coming end of turn will leave it, healing-wise. The turn itself and the selected-unit panel both
 * ask this, so the number shown is the number gained (#2343).
 */
export function healUnitForTurn(state: GameState, unit: Unit): Unit {
  const civ = state.civilizations[unit.owner];
  if (!civ || !Number.isFinite(unit.health) || unit.health <= 0 || unit.health >= 100) return unit;
  if (unit.committedToRouteId) return unit; // committed caravans do not heal
  if (!getRestAvailability(unit.landSupply).canRest) return unit;

  const civId = unit.owner;
  const tile = state.map.tiles[`${unit.position.q},${unit.position.r}`];
  const friendlyCity = tile?.owner === civId
    ? civ.cities.map(id => state.cities[id]).find(city => city?.position.q === unit.position.q && city.position.r === unit.position.r)
    : undefined;
  const inFriendlyCity = Boolean(friendlyCity);
  const inFriendlyTerritory = !inFriendlyCity && (tile?.owner === civId);
  const completedTechs = civ.techState.completed;
  const bonus = getHealingBonus({
    completedTechs,
    activeNationalProjects: getActiveNationalProjectsForCiv(state, civId),
    inFriendlyCity,
    inFriendlyTerritory,
    withinRangeOfFriendlyCity3: isWithinRangeOfTelemedicineHub(state, civId, unit.position, 3),
    withinRangeOfNeuralRehabilitationCenter: isWithinRangeOfNeuralRehabilitationCenter(state, civId, unit.position, 1),
    localCityHealingBonus: friendlyCity ? getLocalCityHealingBonus(unit.type, friendlyCity.buildings) : 0,
    tacticalFortHealingBonus: getTacticalFortOccupantHealingBonus(state, unit),
  });
  const healed = healUnit(unit, inFriendlyCity, inFriendlyTerritory,
    { ...bonus, flat: bonus.flat + getPromotionHealBonus(unit) }, hasFoughtRecently(unit, state.turn));

  // Rohan "Riders of the Mark" (#1692 A13): cavalry standing on grassland recover a fixed amount every
  // turn, on top of ordinary healing and even after moving or fighting. Supply still gates it.
  const civBonus = resolveCivDefinition(state, civ.civType)?.bonusEffect;
  const grasslandHeal = civBonus?.type === 'grassland_cavalry_heal'
    && tile?.terrain === 'grassland'
    && UNIT_CLASS_BY_TYPE[unit.type].includes('mounted')
    ? civBonus.healPerTurn
    : 0;
  return grasslandHeal > 0 && Number.isFinite(healed.health) && healed.health > 0
    ? { ...healed, health: Math.min(100, healed.health + grasslandHeal) }
    : healed;
}

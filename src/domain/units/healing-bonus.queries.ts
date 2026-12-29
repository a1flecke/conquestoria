import type { GameState } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { UNIT_MODIFIERS } from '@/domain/roster';
import { mapDistance } from '@/kernel/hex-utils';
import { type ActiveNationalProject, formatPart, type ModifierPart, sourceIsActive } from './unit-modifiers.queries';

export interface HealingModifierContext {
  completedTechs: readonly string[];
  activeNationalProjects: ActiveNationalProject[];
  inFriendlyCity: boolean;
  inFriendlyTerritory: boolean;
  withinRangeOfFriendlyCity3: boolean;
  withinRangeOfNeuralRehabilitationCenter: boolean;
  localCityHealingBonus?: number;
  tacticalFortHealingBonus?: number;
}

export interface HealingModifierResult {
  flat: number;
  mult: number;
  parts: ModifierPart[];
}

export function getHealingBonus(ctx: HealingModifierContext): HealingModifierResult {
  let flat = 0;
  let mult = 1;
  const parts: ModifierPart[] = [];

  if (ctx.inFriendlyCity && ctx.localCityHealingBonus !== undefined && Number.isFinite(ctx.localCityHealingBonus) && ctx.localCityHealingBonus > 0) {
    flat += ctx.localCityHealingBonus;
    parts.push({ label: formatPart('Local infrastructure', 'flat', ctx.localCityHealingBonus), kind: 'flat' });
  }

  if (ctx.tacticalFortHealingBonus !== undefined && Number.isFinite(ctx.tacticalFortHealingBonus) && ctx.tacticalFortHealingBonus > 0) {
    flat += ctx.tacticalFortHealingBonus;
    parts.push({ label: formatPart('Legendary Fort', 'flat', ctx.tacticalFortHealingBonus), kind: 'flat' });
  }

  for (const modifier of UNIT_MODIFIERS) {
    if (modifier.effect !== 'healing') continue;

    const scale = sourceIsActive(modifier.source, ctx.completedTechs, ctx.activeNationalProjects);
    if (scale === undefined) continue;

    if (modifier.condition === 'inFriendlyCity' && !ctx.inFriendlyCity) continue;
    if (modifier.condition === 'inFriendlyTerritory' && !ctx.inFriendlyTerritory) continue;
    if (modifier.condition === 'withinRangeOfFriendlyCity3' && !ctx.withinRangeOfFriendlyCity3) continue;
    if (modifier.condition === 'withinRangeOfNeuralRehabilitationCenter' && !ctx.withinRangeOfNeuralRehabilitationCenter) continue;

    if (modifier.mode === 'multiplier') {
      mult *= modifier.value;
      parts.push({ label: formatPart(modifier.label, 'multiplier', modifier.value), kind: 'mult' });
    } else {
      const value = Math.floor(modifier.value * scale);
      if (value === 0) continue;
      flat += value;
      parts.push({ label: formatPart(modifier.label, 'flat', value), kind: 'flat' });
    }
  }

  return { flat, mult, parts };
}

export function isWithinRangeOfTelemedicineHub(
  state: GameState,
  civId: string,
  position: HexCoord,
  range: number,
): boolean {
  return Object.values(state.cities).some(city =>
    city.owner === civId
    && city.buildings.includes('telemedicine_hub')
    && mapDistance(state.map, position, city.position) <= range,
  );
}

export function isWithinRangeOfNeuralRehabilitationCenter(
  state: GameState,
  civId: string,
  position: HexCoord,
  range: number,
): boolean {
  return Object.values(state.cities).some(city =>
    city.owner === civId
    && city.buildings.includes('neural_rehabilitation_center')
    && mapDistance(state.map, position, city.position) <= range,
  );
}

import type { ResourceYield } from '@/core/types/resources';
import { getWonderDefinition } from './natural-wonders.catalog';

export function getWonderYieldBonus(wonderId: string): ResourceYield {
  const wonder = getWonderDefinition(wonderId);
  if (!wonder) return { food: 0, production: 0, gold: 0, science: 0 };
  return { ...wonder.yields };
}

export function getWonderVisionBonus(wonderId: string | null): number {
  if (!wonderId) return 0;
  const wonder = getWonderDefinition(wonderId);
  if (!wonder || wonder.effect.type !== 'vision') return 0;
  return wonder.effect.bonus;
}

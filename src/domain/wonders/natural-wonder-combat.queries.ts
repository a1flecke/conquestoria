import { getWonderDefinition } from '@/domain/world';

export function getWonderCombatBonus(wonderId: string | null): number {
  if (!wonderId) return 0;
  const wonder = getWonderDefinition(wonderId);
  if (!wonder || wonder.effect.type !== 'combat_bonus') return 0;
  return wonder.effect.defenseBonus;
}

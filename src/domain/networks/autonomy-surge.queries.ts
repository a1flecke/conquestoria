import type { AutonomyPostureId } from '@/core/autonomy-state';

const SURGE_RULES: Readonly<Record<AutonomyPostureId, { allowance: number; recoveryRounds: number }>> = {
  safeguarded: { allowance: 1, recoveryRounds: 2 },
  integrated: { allowance: 1, recoveryRounds: 2 },
  accelerated: { allowance: 3, recoveryRounds: 3 },
};

export function getAutonomySurgeRules(posture: AutonomyPostureId, completedTechs: readonly string[] = []) {
  const rules = SURGE_RULES[posture];
  return {
    ...rules,
    recoveryRounds: completedTechs.includes('machine-ethics')
      ? Math.max(1, rules.recoveryRounds - 1)
      : rules.recoveryRounds,
  };
}

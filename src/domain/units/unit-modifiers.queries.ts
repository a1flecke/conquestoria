import type { UnitType } from '@/core/types/unit-type';
import type { ModifierMode } from '@/domain/roster';

export interface ActiveNationalProject {
  id: string;
  fadeMultiplier: number;
}

export interface ModifierPart {
  label: string;
  kind: 'mult' | 'flat';
}

export function formatPart(label: string, mode: ModifierMode, value: number): string {
  return mode === 'multiplier' ? `${label} ×${value}` : `${label} +${value}`;
}

export function sourceIsActive(
  source: { kind: 'tech'; id: string } | { kind: 'nationalProject'; id: string } | { kind: 'unit'; id: UnitType },
  completedTechs: readonly string[],
  activeNationalProjects: ActiveNationalProject[],
  unitType?: UnitType,
): number | undefined {
  if (source.kind === 'tech') {
    return completedTechs.includes(source.id) ? 1 : undefined;
  }
  if (source.kind === 'unit') return source.id === unitType ? 1 : undefined;
  const np = activeNationalProjects.find(p => p.id === source.id);
  if (!np || !Number.isFinite(np.fadeMultiplier) || np.fadeMultiplier <= 0) return undefined;
  return np.fadeMultiplier;
}

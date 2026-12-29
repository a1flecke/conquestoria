import type { Unit } from './unit.types';

export const DEFAULT_WORKER_CHARGES = 2;

const MAX_WORKER_CHARGES = 5;

export function getWorkerChargesRemaining(unit: Unit): number {
  if (unit.type !== 'worker') return 0;
  const raw = unit.chargesRemaining ?? DEFAULT_WORKER_CHARGES;
  if (!Number.isFinite(raw)) return DEFAULT_WORKER_CHARGES;
  return Math.max(0, Math.min(MAX_WORKER_CHARGES, Math.floor(raw)));
}

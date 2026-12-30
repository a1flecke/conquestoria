import type { DominationObserverIntel } from '@/domain/victory/domination.types';

/** An observer's intel with one contender's political report dated `observedTurn`; the input is left as it was. */
export function withReportTurn(
  intel: DominationObserverIntel,
  contenderId: string,
  observedTurn: number,
): DominationObserverIntel {
  const report = intel.reportsByContenderId[contenderId];
  if (!report) throw new Error(`no political report on ${contenderId}`);
  return {
    ...intel,
    reportsByContenderId: { ...intel.reportsByContenderId, [contenderId]: { ...report, observedTurn } },
  };
}

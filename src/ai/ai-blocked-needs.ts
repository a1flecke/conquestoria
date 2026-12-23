import type { AIStrategicRole } from '@/core/types/ai';
import { getTrainableUnitsForCiv } from '@/systems/city-availability';
import { getAIStrategicRoles } from '@/systems/unit-strategic-roles';
import { hasServiceableShortage } from './ai-demand-reach';
import type { AIForceDemand } from './ai-unit-assignment';

/**
 * #1934: the unmet needs only research can answer: roles for which no unit the civ has the technology for exists.
 * Production cannot act on such a demand and says nothing about it, so before this it simply stood, unmet, for as long
 * as research happened to look elsewhere. Over five campaigns, 2,626 unmet demands were blocked this way, against 175
 * for want of a resource and 124 for want of a route, and two cheap technologies one step away explained all of them:
 * Foraging (19 science, up to 165 rounds in a row) and Archery.
 *
 * "Can fill" is production's own test (`canMeetProductionDemand`), its capture-for-frontline substitute included.
 */
export function techBlockedRoles(
  demands: readonly AIForceDemand[],
  completedTechs: readonly string[],
  civType?: string,
): ReadonlySet<AIStrategicRole> {
  const short = demands.filter(hasServiceableShortage);
  if (short.length === 0) return new Set();
  const buildable = new Set(getTrainableUnitsForCiv(completedTechs, civType).flatMap(unit => getAIStrategicRoles(unit.type)));
  if (buildable.has('capture')) buildable.add('frontline');
  return new Set(short.map(demand => demand.role).filter(role => !buildable.has(role)));
}

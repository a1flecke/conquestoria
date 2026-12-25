import type { DemandShortfall, DemandSource, StandingDemandId } from '@/core/types/ai';
import { STANDING_DEMANDS } from '@/engine/ai/ai-demand-sources';

const isStandingId = (key: string): key is StandingDemandId => Object.hasOwn(STANDING_DEMANDS, key);

/** The source a key names, the inverse of `demandSourceKeys`, so a fixture can name one as traces show it. */
export function demandSource(key: string): DemandSource {
  if (isStandingId(key)) return { kind: 'standing', id: key };
  if (key.startsWith('defense-overflow:')) return { kind: 'defense-overflow', cityId: key.slice('defense-overflow:'.length) };
  if (key.startsWith('domination-threat:')) return { kind: 'domination-threat', contenderId: key.slice('domination-threat:'.length) };
  return { kind: 'plan', planId: key };
}

/** Sources that each lack `missing` units of the demand's role. */
export function shortOf(keys: readonly string[], missing = 1): DemandShortfall[] {
  return keys.map(key => ({ source: demandSource(key), cause: 'role', missing }));
}

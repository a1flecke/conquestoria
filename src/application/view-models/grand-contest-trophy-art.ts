import type { GrandContestId } from '@/core/types/grand-contests';
import type { LegendaryLandmarkFamily } from './wonders/legendary-wonder-landmark-types';

/** The landmark art each contest's trophy uses. */
export const GRAND_CONTEST_TROPHY_FAMILIES: Readonly<Record<GrandContestId, LegendaryLandmarkFamily>> = {
  'grand-exhibition': 'hall',
  'harvest-fair': 'garden',
  'festival-of-flight': 'spire',
  'polar-expedition': 'gateway',
  'bazaar-gala': 'exchange',
  'space-showcase': 'observatory',
  'digital-expo': 'network',
  'robot-games': 'laboratory',
  'mars-gala': 'signal',
};

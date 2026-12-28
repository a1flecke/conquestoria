import type { Unit } from '@/core/types';
import type { BarbarianCampView } from '@/domain/visibility/actor-perception.types';
import { perceiveLocally } from '@/domain/visibility/actor-perception.queries';

/** A camp's view that senses every foreign unit in `units`, wherever it stands. */
export function campSeeing(units: readonly Unit[], campId = 'camp-a'): BarbarianCampView {
  return perceiveLocally('barbarian', { width: 40, wrapsHorizontally: false }, units, {
    actorId: campId, origins: [{ q: 0, r: 0 }], radius: Infinity, isOwn: owner => owner === 'barbarian',
  });
}

import type { GameMap } from '@/core/types';
import type { KnownMap } from '@/domain/visibility/actor-perception.types';

/** A fixture map every tile of which the civ already knows. In `src`, only `buildKnownPathMap` makes a `KnownMap`. */
export function fullyKnown(map: GameMap): KnownMap {
  return map as KnownMap;
}

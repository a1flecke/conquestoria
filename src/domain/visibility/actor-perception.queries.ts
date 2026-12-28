import type { GameMap, Unit } from '@/core/types';
import type { HexCoord } from '@/kernel/hex';
import { mapDistance } from '@/kernel/hex-utils';
import type { LocalActorKind, LocalPerception, PerceivedBy } from './actor-perception.types';

interface LocalSenses {
  readonly actorId: string;
  /** Where it senses from: a camp and its raiders, a city, a lair, a flagship. */
  readonly origins: readonly HexCoord[];
  readonly radius: number;
  isOwn(owner: string): boolean;
}

/**
 * The one constructor of a local actor's view (#2299): of `units`, the foreign ones on the map within `radius` of an
 * origin. It keeps their order, so a chooser that breaks ties by order chooses as it would from the whole list.
 */
export function perceiveLocally<K extends LocalActorKind>(
  _kind: K,
  map: Pick<GameMap, 'width' | 'wrapsHorizontally'>,
  units: readonly Unit[],
  senses: LocalSenses,
): PerceivedBy<K, LocalPerception> {
  const { actorId, origins, radius, isOwn } = senses;
  const perception: LocalPerception = {
    actorId,
    foreignUnits: units.filter(unit => !unit.transportId && !isOwn(unit.owner)
      && origins.some(origin => mapDistance(map, origin, unit.position) <= radius)),
  };
  return perception as PerceivedBy<K, LocalPerception>;
}

export function decayRememberedConfidence(age: number): number {
  if (!Number.isFinite(age)) return 0;
  return Math.max(0, 1 - Math.max(0, age) / 6);
}

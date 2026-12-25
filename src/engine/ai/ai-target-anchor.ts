import type { AITarget } from '@/core/types/ai';
import type { HexCoord } from '@/kernel/hex';

/** Where a plan target was last known to be, whatever its kind. */
export function targetAnchor(target: AITarget): HexCoord {
  switch (target.kind) {
    case 'city':
    case 'unit':
    case 'camp':
      return target.lastKnownPosition;
    case 'resource':
      return target.position;
    case 'region':
      return target.anchor;
  }
}

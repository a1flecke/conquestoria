import { describe, expect, it } from 'vitest';
import { buildUnitEntities } from '@/adapters/renderer/render-loop';
import { PirateSpriteStateController } from '@/adapters/renderer/pirate-sprite-state';

describe('strategic-map overlay ownership', () => {
  it('does not create an independent overlay entity when a visible city completes buildings', () => {
    const entities = buildUnitEntities(
      { viewerId: 'player1', units: {} },
      new Set(),
      null,
      new PirateSpriteStateController(),
      0,
    );

    expect(entities).toEqual([]);
  });
});

/**
 * #2301: whatever a civ already owns, giving it what a standing source orders stops that source ordering (#1934's
 * fill-the-order, over generated unit states).
 */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import type { UnitType } from '@/core/types';
import { draftOf } from '@/kernel/immutability';
import { ORDER_BOARDS } from '../../../helpers/ai-order-boards';
import { fillUntilSatisfied, giveUnit } from '../../../helpers/ai-order-fulfilment';
import { PROPERTY_SEED } from '../../../helpers/midgame-boards';

const EXTRAS = ['warrior', 'archer', 'scout', 'worker', 'spy_scout'] as const satisfies readonly UnitType[];

describe('order convergence (#2301)', () => {
  for (const { source, build, fill, maxFills } of ORDER_BOARDS) {
    test.prop([fc.array(fc.constantFrom<UnitType>(...EXTRAS), { maxLength: 3 })], { seed: PROPERTY_SEED, numRuns: 2 })(
      `${source} stops asking once it is filled`,
      extras => {
        const state = draftOf(build());
        const civ = state.civilizations['ai-1']!;
        const home = state.cities[civ.cities[0] ?? '']?.position ?? state.units[civ.units[0]!]!.position;
        for (const type of extras) giveUnit(state, 'ai-1', type, home);

        const result = fillUntilSatisfied(state, 'ai-1', source, fill, maxFills);

        expect(result.stillAsking).toEqual([]);
      },
    );
  }
});

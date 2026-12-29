/** #2301: production is neither created nor lost, and no civ orders past its caps. */
import { fc, test } from '@fast-check/vitest';
import { describe, expect } from 'vitest';
import { prepareMajorCivStrategicPlan } from '@/engine/ai/ai-prepared-turn';
import { createProductionCostContext } from '@/domain/production/production-cost.queries';
import { processCity } from '@/domain/cities/city.turn';
import { OPPONENT_CHALLENGE_PROFILES } from '@/domain/civs/opponent-challenge.catalog';
import { boardSpec, buildBoard, PROPERTY_SEED, techsThrough } from '../../../helpers/midgame-boards';
import { createMicroBoard } from '../../../helpers/micro-board';

const city = createMicroBoard({ civs: { player: { cities: [{ q: 4, r: 4 }], units: [] } } });
const [template] = Object.values(city.cities);

/** Needs for one more of a role: each may be short by one unit at a time (`incrementalDemandSeed`). */
const INCREMENTAL = [
  'home-guard', 'worker-infrastructure', 'trade-procurement', 'espionage-procurement',
  'naval-reconnaissance', 'land-reconnaissance',
];

describe('economy and force bounds (#2301)', () => {
  test.prop({
    queue: fc.array(fc.constantFrom('warrior', 'archer', 'settler', 'worker', 'shrine', 'library', 'no-such-item'), { maxLength: 4 }),
    progress: fc.nat(400),
    food: fc.nat(60),
    yielded: fc.nat(300),
    population: fc.integer({ min: 1, max: 12 }),
    idle: fc.constantFrom(null, 'gold' as const, 'science' as const),
  }, { seed: PROPERTY_SEED, numRuns: 150 })('a city turn accounts for every point of production', input => {
    const result = processCity(
      {
        ...template!, population: input.population, productionQueue: input.queue,
        productionProgress: input.progress, idleProduction: input.idle,
      },
      city.map, input.food, input.yielded,
      createProductionCostContext({ completedTechs: techsThrough(3) }),
    );
    const spent = result.production;

    expect(spent.produced).toBe(input.yielded);
    expect(spent.appliedToBuild + spent.carriedOver + spent.convertedGold + spent.convertedScience + spent.discarded)
      .toBe(spent.produced);
    for (const amount of Object.values(spent)) {
      if (typeof amount === 'number') expect(amount).toBeGreaterThanOrEqual(0);
    }
    expect(result.city.productionProgress).toBeGreaterThanOrEqual(0);
  });

  test.prop([boardSpec({ maxUnits: 20 }), fc.constantFrom('explorer' as const, 'standard' as const, 'veteran' as const)],
    { seed: PROPERTY_SEED, numRuns: 12 })('no order or plan exceeds its cap', (spec, challenge) => {
    const prepared = prepareMajorCivStrategicPlan(buildBoard(spec, challenge), 'ai-1');

    for (const demand of prepared.forceDemands) {
      expect(demand.missing).toBe(Math.max(0, demand.desired - demand.assigned));
      for (const { source, missing } of demand.shortfallBySource) {
        if (source.kind === 'standing' && INCREMENTAL.includes(source.id)) expect(missing).toBeLessThanOrEqual(1);
      }
    }
    expect(prepared.portfolio.primaryPlan?.assignedUnitIds.length ?? 0)
      .toBeLessThanOrEqual(OPPONENT_CHALLENGE_PROFILES[challenge].maxPrimaryForce);
  });
});

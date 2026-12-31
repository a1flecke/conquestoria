import { describe, expect, it } from 'vitest';
import { collectSpriteDemand } from '@/adapters/renderer/sprites/sprite-loader';

function source(overrides: Partial<Parameters<typeof collectSpriteDemand>[0]> = {}): Parameters<typeof collectSpriteDemand>[0] {
  return {
    knownCivIds: { player: true, 'ai-1': true },
    units: {},
    ownCityProductionQueues: [],
    ...overrides,
  };
}

describe('collectSpriteDemand (#1439 phase 5, #2472 M3.5)', () => {
  it('lists each distinct (unit type, owner) once', () => {
    const demand = collectSpriteDemand(source({
      units: {
        u1: { owner: 'player', type: 'warrior' },
        u2: { owner: 'player', type: 'warrior' },
        u3: { owner: 'player', type: 'settler' },
        u4: { owner: 'ai-1', type: 'warrior' },
      },
    }));
    expect(demand).toEqual([
      { id: 'warrior', civId: 'player' },
      { id: 'settler', civId: 'player' },
      { id: 'warrior', civId: 'ai-1' },
    ]);
  });

  it('adds each own city production-queue head under the city owner, and only the head', () => {
    const demand = collectSpriteDemand(source({
      ownCityProductionQueues: [
        { owner: 'player', productionQueue: ['granary', 'warrior'] },
        { owner: 'ai-1', productionQueue: ['great_pyramid'] },
        { owner: 'player', productionQueue: [] },
      ],
    }));
    expect(demand).toEqual([
      { id: 'granary', civId: 'player' },
      { id: 'great_pyramid', civId: 'ai-1' },
    ]);
  });

  it('skips owners without a known palette (barbarians, minor civs, pirates, unmet civs)', () => {
    const demand = collectSpriteDemand(source({
      units: {
        u1: { owner: 'barbarian', type: 'warrior' },
        u2: { owner: 'mc-sparta', type: 'warrior' },
        u3: { owner: 'pirates', type: 'pirate_galley' },
        u4: { owner: 'unmet-ai', type: 'tank' },
        u5: { owner: 'player', type: 'archer' },
      },
      ownCityProductionQueues: [{ owner: 'mc-sparta', productionQueue: ['granary'] }],
    }));
    expect(demand).toEqual([{ id: 'archer', civId: 'player' }]);
  });

  it('is empty for an empty demand source', () => {
    expect(collectSpriteDemand(source())).toEqual([]);
  });
});

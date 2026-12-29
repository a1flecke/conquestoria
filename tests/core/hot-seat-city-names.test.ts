import { describe, it, expect } from 'vitest';
import { createHotSeatGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { collectUsedCityNames } from '@/domain/cities/city-names.queries';
import { getCivDefinition } from '@/domain/civs/civ-definitions.catalog';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

const hotSeatConfig = (civType1: string, civType2: string) => ({
  playerCount: 2,
  mapSize: 'small' as const,
  players: [
    { slotId: 'p1', name: 'Alice', civType: civType1, isHuman: true },
    { slotId: 'p2', name: 'Bob', civType: civType2, isHuman: true },
  ],
});

describe('hot-seat first player city names (#83)', () => {
  it('France founds Paris first, not Alexandria', () => {
    const state = createHotSeatGame(hotSeatConfig('france', 'zulu'), 'test-83');
    const settler = Object.values(state.units).find(u => u.owner === 'p1' && u.type === 'settler')!;
    const def = getCivDefinition('france');
    const city = foundCity('p1', settler.position, state.map, mkC(), {
      civType: 'france',
      namingPool: def?.cityNames,
      civName: def?.name,
      usedNames: collectUsedCityNames(state),
    });
    expect(city.name).toBe('Paris');
    expect(city.name).not.toBe('Alexandria');
  });

  it('Zulu founds Ulundi first, not Egyptian/Greek names', () => {
    const state = createHotSeatGame(hotSeatConfig('zulu', 'egypt'), 'test-84');
    const settler = Object.values(state.units).find(u => u.owner === 'p1' && u.type === 'settler')!;
    const def = getCivDefinition('zulu');
    const city = foundCity('p1', settler.position, state.map, mkC(), {
      civType: 'zulu',
      namingPool: def?.cityNames,
      civName: def?.name,
      usedNames: collectUsedCityNames(state),
    });
    expect(city.name).toBe('Ulundi');
  });
});

import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { EventBus, publish } from '@/kernel/event-bus';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { makeAutoExploreFixture } from './helpers/auto-explore-fixture';
import { owned } from '../helpers/owned-state';

// The village's reward is a seeded roll; this pins the executor's contract, not the roll: whatever tech a
// village (or a first natural-wonder discovery) completes during a move is announced and settled.
vi.mock('@/domain/units/villages.commands', async importOriginal => {
  const actual = await importOriginal<typeof import('@/domain/units/villages.commands')>();
  return {
    ...actual,
    visitVillage: (state: Parameters<typeof actual.visitVillage>[0], villageId: string, unit: Parameters<typeof actual.visitVillage>[2]) => {
      delete state.tribalVillages[villageId];
      const techState = owned(owned(state.civilizations, unit.owner), 'techState');
      techState.completed = [...techState.completed, 'gathering'];
      return { outcome: 'free_tech' as const, message: 'The villagers taught us Gathering!' };
    },
  };
});

describe('a tech a move completes is settled like a researched one', () => {
  it('a village that teaches a tech announces it', () => {
    const { state, unitId } = makeAutoExploreFixture({ villageNorth: true, safeFogNorth: true });
    owned(owned(state.civilizations, 'player'), 'techState').completed = fixtureValue(state.civilizations.player).techState.completed.filter(id => id !== 'gathering');
    const bus = new EventBus();
    const completed: string[] = [];
    bus.on('tech:completed', ({ civId, techId }) => { if (civId === 'player') completed.push(techId); });

    const result = executeUnitMove(state, unitId, { q: 1, r: 0 }, { actor: 'player', civId: 'player' });

    expect(result.ok).toBe(true);
    if (result.ok) publish(bus, result.events);
    expect(completed).toEqual(['gathering']);
  });
});

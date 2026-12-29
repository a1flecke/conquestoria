import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/domain/cities/production-queue.commands', async importOriginal => {
  const actual = await importOriginal<typeof import('@/domain/cities/production-queue.commands')>();
  return {
    ...actual,
    enqueueCityProduction: () => ({ ok: false, reason: 'not-queueable' }),
  };
});

import { applyAIProductionWithReport } from '@/engine/ai/ai-production';
import { createNewGame } from '@/engine/setup/game-state';
import { foundCity } from '@/domain/cities/city-founding.commands';
import type { PersonalityTraits } from '@/core/types';

const calm: PersonalityTraits = { traits: [], warLikelihood: 0, diplomacyFocus: 0, expansionDrive: 0 };

describe('AI production: candidate offered but canonical enqueue refuses', () => {
  it('is reported as a refusal and is never masked by an idle-conversion fallback', () => {
    const state = createNewGame(undefined, 'ai-enqueue-refusal', 'small');
    const civ = owned(state.civilizations, 'ai-1');
    const settler = civ.units.map(id => state.units[id]).find(unit => unit?.type === 'settler')!;
    const city = foundCity(civ.id, settler.position, state.map, state.idCounters);
    city.id = 'city-a';
    city.productionQueue = [];
    state.cities['city-a'] = city;
    civ.cities = ['city-a'];

    const { state: after, report } = applyAIProductionWithReport(state, 'ai-1', [], calm);

    expect(report.enqueueRefused).toEqual(['city-a']);
    expect(report.converted).toEqual({});
    expect(fixtureValue(after.cities['city-a']).idleProduction ?? null).toBeNull();
    expect(fixtureValue(after.cities['city-a']).productionQueue).toEqual([]);
  });
});

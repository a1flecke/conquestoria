import { describe, expect, it } from 'vitest';
// @ts-expect-error jsdom is installed for tests but this repo does not ship @types/jsdom.
import { JSDOM } from 'jsdom';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { generateMap } from '@/engine/worldgen/map-generator';
import type { GameState } from '@/core/types';
import { createCityWorkSection } from '@/adapters/ui/city-grid';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('createCityWorkSection', () => {
  it('renders worked-land section without throwing', () => {
    const previousDocument = globalThis.document;
    const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/' });
    globalThis.document = dom.window.document;

    try {
      const map = generateMap(30, 30, 'city-work-section-test');
      const city = foundCity('player', { q: 15, r: 15 }, map, mkC());
      // #2045: the projection reads the owner's civ-wide bonuses, so the state carries a (here empty) civilization map.
      const state = { cities: { [city.id]: city }, civilizations: {}, map } as unknown as GameState;

      const panel = createCityWorkSection(city, map, {
        state,
        onSetCityFocus: () => {},
        onToggleWorkedTile: () => {},
      });

      expect(panel).toBeTruthy();
      expect(panel.id).toBe('city-grid');
      // #1693: a non-food focus keeps a growth surplus, and the panel says so beside the buttons.
      expect(panel.querySelector('[data-city-focus-hint]')?.textContent)
        .toBe('Production, Gold and Science focus still keep enough food for the city to grow.');
    } finally {
      globalThis.document = previousDocument;
    }
  });
});

import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { GameMap, GameState, HexTile } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';
import { buildTerrainLabelSuppressionSet } from '@/adapters/renderer/terrain-label-presentation';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import { completeCivs } from '../../helpers/complete-civs';

function tile(q: number, overrides: Partial<HexTile> = {}): Draft<HexTile> {
  return draftOf({
    coord: { q, r: 0 },
    terrain: 'plains',
    elevation: 'lowland',
    owner: null,
    improvement: 'none',
    improvementTurnsLeft: 0,
    resource: null,
    hasRiver: false,
    wonder: null,
    ...overrides,
  });
}

function makeState(options: { villageKeys?: string[]; lairKeys?: string[]; viewerTechs?: string[] } = {}): GameState {
  const tiles = Object.fromEntries(Array.from({ length: 10 }, (_, q) => [`${q},0`, tile(q)]));
  fixtureValue(tiles['3,0']).improvement = 'farm';
  fixtureValue(tiles['4,0']).resource = 'stone';
  fixtureValue(tiles['5,0']).wonder = 'great_volcano';
  fixtureValue(tiles['9,0']).improvement = 'mine';
  fixtureValue(tiles['9,0']).resource = 'stone';
  const visibility: Draft<VisibilityMap> = {
    tiles: Object.fromEntries(Array.from({ length: 10 }, (_, q) => [`${q},0`, q === 1 || q === 9 ? 'fog' : 'visible'])),
    lastSeen: {
      '1,0': {
        coord: { q: 1, r: 0 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: 'ai-1',
        hasRiver: false,
        wonder: null,
        city: { id: 'stale-city', name: 'Remembered', owner: 'ai-1', population: 4 },
      },
      '9,0': {
        coord: { q: 9, r: 0 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: null,
        hasRiver: false,
        wonder: null,
      },
    },
  };
  const tribalVillages = Object.fromEntries(
    (options.villageKeys ?? []).map((key, idx) => {
      const [q, r] = key.split(',').map(Number);
      return [`v-${idx}`, { id: `v-${idx}`, position: { q: q!, r: r! } }];
    }),
  );
  const lairs = Object.fromEntries(
    (options.lairKeys ?? []).map((key, idx) => {
      const [q, r] = key.split(',').map(Number);
      return [`l-${idx}`, { id: `l-${idx}`, position: { q: q!, r: r! }, status: 'active' }];
    }),
  );
  return completeCivs({
    turn: 1,
    currentPlayer: 'player',
    map: { width: 10, height: 1, wrapsHorizontally: false, rivers: [], tiles } as GameMap,
    cities: {
      live: { id: 'live', name: 'Live', owner: 'player', position: { q: 0, r: 0 }, population: 2, buildings: [], productionQueue: [], unrestLevel: 0 },
      hidden: { id: 'hidden', name: 'Hidden', owner: 'ai-1', position: { q: 9, r: 0 }, population: 2, buildings: [], productionQueue: [], unrestLevel: 0 },
    },
    units: {},
    minorCivs: {},
    tribalVillages,
    beasts: { lairs, slainByCiv: {} },
    civilizations: {
      player: { visibility, techState: { completed: options.viewerTechs ?? [], currentResearch: null, progress: 0 } },
      'ai-1': { visibility: { tiles: {} }, techState: { completed: [], currentResearch: null, progress: 0 } },
    },
  } as unknown as GameState);
}

describe('terrain label presentation', () => {
  it('suppresses every higher-priority presented object and keeps an empty tile labeled', () => {
    const view = projectMapRenderView(makeState({
      villageKeys: ['6,0'],
      lairKeys: ['7,0'],
      viewerTechs: ['gathering'],
    }));
    const suppressed = buildTerrainLabelSuppressionSet({
      view,
      visibleUnitCoords: [{ q: 2, r: 0 }],
    });

    for (const q of [0, 1, 2, 3, 4, 5, 6, 7]) {
      expect(suppressed.has(`${q},0`), `expected ${q},0 to suppress its terrain label`).toBe(true);
    }
    expect(suppressed.has('8,0')).toBe(false);
  });

  it('does not leak hidden current cities, improvements, or resources through suppression', () => {
    const view = projectMapRenderView(makeState({
      lairKeys: ['9,0'],
      viewerTechs: ['gathering'],
    }));
    const suppressed = buildTerrainLabelSuppressionSet({
      view,
      visibleUnitCoords: [],
    });

    expect(suppressed.has('9,0')).toBe(false);
  });

  it('does not suppress a resource the viewer cannot render yet', () => {
    const view = projectMapRenderView(makeState({
      viewerTechs: [],
    }));
    const suppressed = buildTerrainLabelSuppressionSet({
      view,
      visibleUnitCoords: [],
    });

    expect(suppressed.has('4,0')).toBe(false);
  });
});

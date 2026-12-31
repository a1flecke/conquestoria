import { describe, it, expect } from 'vitest';
import { buildUnitEntities, CIVTYPE_TO_FACTION, civTypeToFaction } from '@/adapters/renderer/render-loop';
import { PirateSpriteStateController } from '@/adapters/renderer/pirate-sprite-state';
import { projectMapRenderView } from '@/application/view-models/map-render-view';
import type { GameState, Unit } from '@/core/types';
import type { VisibilityMap } from '@/domain/visibility/visibility.types';
import { CIV_DEFINITIONS } from '@/domain/civs/civ-definitions.catalog';

function makeVisMap(coords: Array<{ q: number; r: number }>, status: 'visible' | 'fog' | 'unexplored'): VisibilityMap {
  const tiles: Record<string, typeof status> = {};
  for (const c of coords) tiles[`${c.q},${c.r}`] = status;
  return { tiles } as VisibilityMap;
}

function makeState(units: Unit[], visMap: VisibilityMap = { tiles: {} }): GameState {
  return {
    turn: 1,
    currentPlayer: 'player1',
    units: Object.fromEntries(units.map(u => [u.id, u])),
    cities: {},
    tribalVillages: {},
    civilizations: {
      // Use real CivDefinition ids so faction-mapping tests exercise the real code path
      'player1': { id: 'player1', color: '#b53026', civType: 'rome', visibility: visMap, cities: [], diplomacy: { atWarWith: [], relationships: {}, treaties: [], vassalage: { overlord: null, vassals: [] } }, techState: { completed: [], currentResearch: null, progress: 0 } } as any,
      'player2': { id: 'player2', color: '#1d4a8c', civType: 'england', visibility: { tiles: {} as Record<string, any> }, cities: [], diplomacy: { atWarWith: [], relationships: {}, treaties: [], vassalage: { overlord: null, vassals: [] } }, techState: { completed: [], currentResearch: null, progress: 0 } } as any,
      'player3': { id: 'player3', color: '#888888', civType: 'unknown_faction', visibility: { tiles: {} as Record<string, any> }, cities: [], diplomacy: { atWarWith: [], relationships: {}, treaties: [], vassalage: { overlord: null, vassals: [] } }, techState: { completed: [], currentResearch: null, progress: 0 } } as any,
    },
    espionage: {},
    map: { width: 20, height: 20, tiles: {}, rivers: [], wrapsHorizontally: false } as any,
    minorCivs: {},
  } as unknown as GameState;
}

function makeUnit(overrides: Partial<Unit> = {}): Unit {
  return { id: 'u1', type: 'warrior', position: { q: 2, r: 3 }, owner: 'player1', ...overrides } as Unit;
}

describe('buildUnitEntities', () => {
  it('includes units in visible hexes', () => {
    const u = makeUnit({ position: { q: 2, r: 3 } });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities.map(e => e.id)).toContain('u1');
  });

  it('excludes units in fog hexes', () => {
    const u = makeUnit({ position: { q: 2, r: 3 } });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'fog'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities.map(e => e.id)).not.toContain('u1');
  });

  it('excludes units in unexplored hexes', () => {
    const u = makeUnit({ position: { q: 2, r: 3 } });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'unexplored'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities.map(e => e.id)).not.toContain('u1');
  });

  it('excludes moving units (movement animation gate)', () => {
    const u = makeUnit({ position: { q: 2, r: 3 } });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(['u1']), null, new PirateSpriteStateController(), 0);
    expect(entities.map(e => e.id)).not.toContain('u1');
  });

  it('maps civType to faction', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player1' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities[0]?.faction).toBe('imperials');
  });

  it('uses owner faction not viewer faction', () => {
    // player2 is visible to player1, owns the unit
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player2' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    // player2 civType = 'england' → maps to 'vikings' via CIVTYPE_TO_FACTION
    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.faction).toBe('vikings');
  });

  it('falls back to imperials for unknown civType', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player3' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.faction).toBe('imperials');
  });

  it('returns kind=unit and correct subtype', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, type: 'archer' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities[0]?.kind).toBe('unit');
    expect(entities[0]?.subtype).toBe('archer');
  });

  it('sets civId from the unit owner (#760)', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player2' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.civId).toBe('player2');
  });
});

describe('#711 siege and capital-ship visibility', () => {
  const unitTypes = ['trebuchet', 'rocket_artillery', 'battleship', 'missile_cruiser'] as const;

  it.each(unitTypes.flatMap(type => ([
    [type, 'visible'],
    [type, 'fog'],
    [type, 'unexplored'],
  ] as const)))('%s is %s only through the expected renderer visibility path', (type, visibility) => {
    const unit = makeUnit({ type });
    const state = makeState([unit], makeVisMap([{ q: 2, r: 3 }], visibility));
    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);
    expect(entities.some(entity => entity.id === unit.id)).toBe(visibility === 'visible');
  });
});

// ── civTypeToFaction ───────────────────────────────────────────────────────────

describe('civTypeToFaction', () => {
  it('maps rome to imperials', () => expect(civTypeToFaction('rome')).toBe('imperials'));
  it('maps egypt to pharaohs', () => expect(civTypeToFaction('egypt')).toBe('pharaohs'));
  it('maps greece to hellenes', () => expect(civTypeToFaction('greece')).toBe('hellenes'));
  it('maps england to vikings', () => expect(civTypeToFaction('england')).toBe('vikings'));
  it('maps mongolia to khanate', () => expect(civTypeToFaction('mongolia')).toBe('khanate'));
  it('maps japan to shogunate', () => expect(civTypeToFaction('japan')).toBe('shogunate'));
  it('falls back to imperials for an unrecognized civType', () => expect(civTypeToFaction('__unknown_civ__')).toBe('imperials'));

  it('every CivDefinition.id has an explicit entry in CIVTYPE_TO_FACTION (no silent fallback for real civs)', () => {
    const missing = CIV_DEFINITIONS.filter(d => !(d.id in CIVTYPE_TO_FACTION));
    expect(missing.map(d => d.id)).toEqual([]);
  });
});

// ── pirate visual state (#760) ────────────────────────────────────────────────

describe('buildUnitEntities — pirate visual state (#760)', () => {
  it('resolves persistent mode/tier/stage for a pirate-owned unit', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'pirate-1', type: 'pirate_corsair' });
    const baseState = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const state = {
      ...baseState,
      pirates: { factions: { 'pirate-1': { behavior: 'raiding', maritimeStage: 2 } }, intelByCiv: {} },
    } as unknown as GameState;

    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);

    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.mode).toBe('raid');
    expect(entity?.tier).toBe(2);
    expect(entity?.stage).toBe(2);
  });
});

// ── combat-transient state (#760) ─────────────────────────────────────────────

describe('buildUnitEntities — combat-transient state (#760)', () => {
  it('surfaces an attack transient for a non-pirate unit', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player1' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));
    const pirateSpriteState = new PirateSpriteStateController();
    pirateSpriteState.apply({ type: 'attack', entityId: 'u1' }, 0);

    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, pirateSpriteState, 0);

    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.state).toBe('attack');
  });

  it('defaults to idle when no transient exists', () => {
    const u = makeUnit({ position: { q: 2, r: 3 }, owner: 'player1' });
    const state = makeState([u], makeVisMap([{ q: 2, r: 3 }], 'visible'));

    const entities = buildUnitEntities(projectMapRenderView(state), new Set(), null, new PirateSpriteStateController(), 0);

    const entity = entities.find(e => e.id === 'u1');
    expect(entity?.state).toBe('idle');
  });
});

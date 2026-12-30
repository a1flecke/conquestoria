import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTerritoryInspectionPanel } from '@/adapters/ui/territory-inspection-panel';
import { describeCursorTile } from '@/adapters/input/keyboard-map-cursor';
import { buildPlayerTileInspectionLines, describePlayerViewTile } from '@/application/view-models/player-tile-summary';
import type { GameState, HexCoord, HexTile, ResourceType, Unit } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { updateAndRefreshVisibility } from '@/domain/units/vision-refresh.commands';
import {
  refreshLastSeenPresentationsForCiv,
  rememberTilesLearnedSecondHand,
  withCivilizationContact,
} from '@/domain/visibility';
import { dispatchEngineMove } from '@/engine/commands';
import { decodeSaveEnvelopeText, encodeSaveEnvelopeText } from '@/engine/persistence/save-envelope';
import { createNewGame } from '@/engine/setup/game-state';
import {
  buildCurtainView,
  buildPlayerView,
  buildPlayerViewReference,
  createPlayerViewCache,
  getPlayerViewTile,
  invalidatePlayerViewCache,
  projectPlayerView,
  type CurtainView,
  type PlayerView,
  type PlayerViewCache,
  type PlayerViewProjectionResult,
} from '@/engine/views';
import { buildObserverView, type ObserverView } from '@/engine/views/observer-view';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { owned } from '../../helpers/owned-state';

const mkCounters = () => ({ nextUnitId: 500, nextCityId: 500, nextCampId: 500, nextQuestId: 500 });

class MockElement {
  children: MockElement[] = [];
  style: Record<string, string> = { cssText: '' };
  dataset: Record<string, string> = {};
  id = '';
  type = '';
  attributes: Record<string, string> = {};
  private ownText = '';

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  get textContent(): string {
    return `${this.ownText}${this.children.map(child => child.textContent).join('')}`;
  }

  set textContent(value: string) {
    this.ownText = value;
  }

  appendChild(child: MockElement): MockElement {
    this.children.push(child);
    return child;
  }
}

class MockDocument {
  createElement(): MockElement {
    return new MockElement();
  }
}

function assertPureSerializableFrozen(value: unknown, path = 'root'): void {
  if (value === null || value === undefined) return;
  const t = typeof value;
  expect(t, `${path} must not be a function or symbol`).not.toBe('function');
  expect(t, `${path} must not be a symbol`).not.toBe('symbol');
  if (t !== 'object') return;
  expect(value instanceof Map, `${path} must not be a Map`).toBe(false);
  expect(value instanceof Set, `${path} must not be a Set`).toBe(false);
  expect(Object.isFrozen(value), `${path} must be frozen in dev/test`).toBe(true);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertPureSerializableFrozen(item, `${path}[${index}]`));
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    assertPureSerializableFrozen(entry, `${path}.${key}`);
  }
}

function setTile(state: GameState, coord: HexCoord, patch: Partial<Draft<HexTile>>): void {
  const key = hexKey(coord);
  const existing = fixtureValue(state.map.tiles[key]);
  owned(state, 'map').tiles[key] = {
    ...draftOf(existing),
    ...patch,
    coord: { q: coord.q, r: coord.r },
  };
}

function addUnit(state: GameState, owner: string, type: Unit['type'], coord: HexCoord, id: string): Unit {
  const unit = {
    ...createUnit(type, owner, coord, mkCounters()),
    id,
  };
  owned(state, 'units')[id] = unit;
  const civ = owned(state.civilizations, owner);
  if (!civ.units.includes(id)) {
    civ.units = [...civ.units, id];
  }
  return unit;
}

function addCity(state: GameState, owner: string, coord: HexCoord, id: string, name: string, population = 2): void {
  const city = {
    ...foundCity(owner, coord, state.map, mkCounters()),
    id,
    name,
    population,
  };
  owned(state, 'cities')[id] = city;
  const civ = owned(state.civilizations, owner);
  if (!civ.cities.includes(id)) {
    civ.cities = [...civ.cities, id];
  }
  setTile(state, coord, { owner });
}

describe('#2468 (M3.1) PlayerView, CurtainView, and ObserverView', () => {
  const originalDocument = globalThis.document;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'document', {
      value: new MockDocument() as unknown as Document,
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'document', {
      value: originalDocument,
      configurable: true,
    });
  });

  it('produces immutable, serializable PlayerView, empty CurtainView, and explicitly separate ObserverView', () => {
    const state = createNewGame('rome', 'm31-shapes', 'small');
    const view: PlayerView = buildPlayerViewReference(state, 'player');

    expect(view.kind).toBe('player');
    expect(view.viewerExists).toBe(true);
    expect(view.viewerId).toBe('player');
    expect(view.playthroughId).toBe(state.playthroughId ?? null);
    expect(view.revisionKey).toContain(`player:${state.playthroughId ?? state.gameId}:player:`);
    assertPureSerializableFrozen(view);
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);

    // No raw entity backreferences: mutating a fresh draft clone cannot affect the built view.
    const serializedBefore = JSON.stringify(view);
    const visibleKey = fixtureValue(view.visibleTileKeys[0]);
    const ownUnitId = fixtureValue(view.viewer?.ownUnitIds[0]);
    const cloned = draftOf(state);
    cloned.map.tiles[visibleKey]!.terrain = 'volcanic';
    cloned.units[ownUnitId]!.health = 1;
    expect(JSON.stringify(view)).toBe(serializedBefore);

    // CurtainView is strictly empty with zero outgoing seat payload.
    const curtain: CurtainView = buildCurtainView(state, 'ai-1');
    expect(curtain.kind).toBe('curtain');
    expect(curtain.incomingSeatId).toBe('ai-1');
    expect(curtain.tiles).toEqual({});
    expect(curtain.knownCivs).toEqual({});
    expect(curtain.cities).toEqual({});
    expect(curtain.units).toEqual({});
    expect(curtain.knownResources).toEqual([]);
    assertPureSerializableFrozen(curtain);
    expect(JSON.parse(JSON.stringify(curtain))).toEqual(curtain);

    // ObserverView is explicitly separate for headless debug/replay only.
    const observer: ObserverView = buildObserverView(state);
    expect(observer.kind).toBe('observer');
    expect(observer.headlessDebugOnly).toBe(true);
    expect(observer.tileCount).toBe(Object.keys(state.map.tiles).length);
    assertPureSerializableFrozen(observer);
    expect(JSON.parse(JSON.stringify(observer))).toEqual(observer);
  });

  it('rejects unknown seats with zero permissive fallback across PlayerView, cursor tooltip, and inspection panel', () => {
    const state = createNewGame('rome', 'm31-unknown-seat', 'small');
    const someCoord = fixtureValue(Object.values(state.map.tiles)[0]).coord;

    for (const badViewer of ['ghost-civ', '']) {
      const view = buildPlayerViewReference(state, badViewer);
      expect(view.viewerExists).toBe(false);
      expect(view.viewer).toBeNull();
      expect(view.isActiveSeat).toBe(false);
      expect(view.tiles).toEqual({});
      expect(view.visibleTileKeys).toEqual([]);
      expect(view.fogTileKeys).toEqual([]);
      expect(view.knownCivIds).toEqual([]);
      expect(view.knownCivs).toEqual({});
      expect(view.cities).toEqual({});
      expect(view.units).toEqual({});
      expect(view.knownResources).toEqual([]);
      expect(view.visibleFrontiers).toEqual({});
      expect(getPlayerViewTile(view, someCoord)).toEqual({ visibility: 'unexplored', coord: someCoord });
      expect(describePlayerViewTile(view, someCoord)).toContain('unexplored');
      expect(describeCursorTile(state, someCoord, badViewer)).toContain('unexplored');

      const panel = createTerritoryInspectionPanel(state, someCoord, badViewer);
      expect(panel.dataset.territoryInspection).toBe('unexplored');
      expect(panel.textContent).toContain('Unexplored territory');
    }
  });

  it('applies reveal tech to Iron, Coal, Oil, and Uranium on both visible and remembered fogged tiles without inventing observations', () => {
    const base = createNewGame('rome', 'm31-reveal-techs', 'small');
    const strategicCases: Array<{ readonly resource: ResourceType; readonly tech: string; readonly visCoord: HexCoord; readonly fogCoord: HexCoord }> = [
      { resource: 'iron', tech: 'bronze-working', visCoord: { q: 2, r: 2 }, fogCoord: { q: 2, r: 3 } },
      { resource: 'coal', tech: 'steam-power', visCoord: { q: 3, r: 2 }, fogCoord: { q: 3, r: 3 } },
      { resource: 'oil', tech: 'petroleum-industry', visCoord: { q: 4, r: 2 }, fogCoord: { q: 4, r: 3 } },
      { resource: 'uranium', tech: 'nuclear-physics', visCoord: { q: 5, r: 2 }, fogCoord: { q: 5, r: 3 } },
    ];
    const noResourceFogCoord: HexCoord = { q: 6, r: 3 };

    const state = draftOf(base);
    state.turn = 3;
    owned(owned(state.civilizations, 'player'), 'techState').completed = [];
    const visTiles: Record<string, 'visible' | 'fog' | 'unexplored'> = {};
    for (const c of strategicCases) {
      setTile(state, c.visCoord, { terrain: 'hills', elevation: 'highland', resource: c.resource, improvement: 'none', owner: 'player' });
      setTile(state, c.fogCoord, { terrain: 'hills', elevation: 'highland', resource: c.resource, improvement: 'none', owner: null });
      visTiles[hexKey(c.visCoord)] = 'visible';
      visTiles[hexKey(c.fogCoord)] = 'visible';
    }
    setTile(state, noResourceFogCoord, { terrain: 'hills', elevation: 'highland', resource: null, improvement: 'none', owner: null });
    visTiles[hexKey(noResourceFogCoord)] = 'visible';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = visTiles;

    // Observe all tiles at turn 3, then move fogCoords + noResourceFogCoord into fog and advance to turn 7.
    const observed = draftOf(refreshLastSeenPresentationsForCiv(state, 'player'));
    for (const c of strategicCases) {
      observed.civilizations.player!.visibility.tiles[hexKey(c.fogCoord)] = 'fog';
    }
    observed.civilizations.player!.visibility.tiles[hexKey(noResourceFogCoord)] = 'fog';
    // Live map changes under fog on noResourceFogCoord after observation — tech must NOT invent an observation here!
    setTile(observed, noResourceFogCoord, { resource: 'uranium' });
    observed.turn = 7;

    // Before reveal techs: none of Iron, Coal, Oil, Uranium appear on visible or fogged tiles.
    const beforeTech = buildPlayerViewReference(observed, 'player');
    for (const c of strategicCases) {
      const visTile = getPlayerViewTile(beforeTech, c.visCoord);
      const fogTile = getPlayerViewTile(beforeTech, c.fogCoord);
      expect(visTile.visibility === 'visible' ? visTile.resource : 'wrong').toBeNull();
      expect(fogTile.visibility === 'fog' ? fogTile.observation?.resource : 'wrong').toBeNull();
      expect(describePlayerViewTile(beforeTech, c.visCoord).toLowerCase()).not.toContain(c.resource);
      expect(describePlayerViewTile(beforeTech, c.fogCoord).toLowerCase()).not.toContain(c.resource);
    }
    expect(beforeTech.knownResources.filter(r => ['iron', 'coal', 'oil', 'uranium'].includes(r.resource))).toEqual([]);

    // Complete all four reveal techs at turn 7 without re-observing fogged tiles.
    const withTechs = draftOf(observed);
    withTechs.civilizations.player!.techState.completed = strategicCases.map(c => c.tech);
    const cache = createPlayerViewCache();
    projectPlayerView(observed, 'player', cache);
    const afterTechResult = projectPlayerView(withTechs, 'player', cache);
    const afterTech = afterTechResult.view;

    expect(afterTech).toEqual(buildPlayerViewReference(withTechs, 'player'));
    for (const c of strategicCases) {
      const visTile = getPlayerViewTile(afterTech, c.visCoord);
      const fogTile = getPlayerViewTile(afterTech, c.fogCoord);
      expect(visTile.visibility === 'visible' ? visTile.resource : null).toBe(c.resource);
      expect(fogTile.visibility === 'fog' ? fogTile.trusted : false).toBe(true);
      expect(fogTile.visibility === 'fog' ? fogTile.observation?.resource : null).toBe(c.resource);
      // Must NOT invent a new observation turn on tech change: stays turn 3!
      expect(fogTile.visibility === 'fog' ? fogTile.observedTurn : null).toBe(3);
      expect(afterTechResult.dirtyTileKeys).toContain(hexKey(c.visCoord));
      expect(afterTechResult.dirtyTileKeys).toContain(hexKey(c.fogCoord));

      const panel = createTerritoryInspectionPanel(withTechs, c.fogCoord, 'player', undefined, afterTech);
      expect(panel.textContent.toLowerCase()).toContain(c.resource);
    }

    // Fogged tile that had no resource when observed must NOT pick up the live post-observation uranium!
    const noResTile = getPlayerViewTile(afterTech, noResourceFogCoord);
    expect(noResTile.visibility === 'fog' ? noResTile.observation?.resource : 'wrong').toBeNull();
    expect(noResTile.visibility === 'fog' ? noResTile.observedTurn : null).toBe(3);
  });

  it('two-world privacy proof: identical knowledge with different hidden facts produces identical serialized PlayerView and tooltips, then reveal diverges positively', () => {
    const base = createNewGame({
      civType: 'rome',
      seed: 'm31-two-world',
      mapSize: 'small',
      opponentCount: 2,
      gameTitle: 'M3.1 Two World',
    });
    const visibleCoord: HexCoord = { q: 3, r: 3 };
    const fogCoord: HexCoord = { q: 4, r: 3 };
    const unexploredCoord: HexCoord = { q: 10, r: 10 };
    const seaVisibleCoord: HexCoord = { q: 3, r: 4 };

    const prep = draftOf(base);
    prep.turn = 4;
    prep.cities = {};
    prep.units = {};
    for (const civ of Object.values(prep.civilizations)) {
      civ.cities = [];
      civ.units = [];
      civ.knownCivilizations = [];
      civ.diplomacy = { ...civ.diplomacy, relationships: {}, atWarWith: [], treaties: [] };
      civ.techState.completed = [];
      civ.visibility = { tiles: {}, lastSeen: {} };
    }

    const aiIds = Object.keys(prep.civilizations).filter(id => id !== 'player').sort();
    const ai1 = fixtureValue(aiIds[0]);
    const ai2 = fixtureValue(aiIds[1]);

    setTile(prep, visibleCoord, { terrain: 'plains', elevation: 'lowland', resource: null, improvement: 'none', owner: 'player', hasRoad: false });
    setTile(prep, fogCoord, { terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'farm', improvementTurnsLeft: 0, owner: ai1, hasRoad: false });
    setTile(prep, seaVisibleCoord, { terrain: 'ocean', elevation: 'lowland', resource: null, improvement: 'none', owner: null, hasRoad: false });
    setTile(prep, unexploredCoord, { terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none', owner: null, hasRoad: false });

    addCity(prep, ai1, fogCoord, 'enemy-city-1', 'Carthage', 2);
    addUnit(prep, ai1, 'warrior', fogCoord, 'enemy-garrison-1');
    prep.civilizations.player!.visibility.tiles = {
      [hexKey(visibleCoord)]: 'visible',
      [hexKey(fogCoord)]: 'visible',
      [hexKey(seaVisibleCoord)]: 'visible',
    };

    const captured = draftOf(refreshLastSeenPresentationsForCiv(prep, 'player'));
    // Lose sight of fogCoord (moves to fog with trusted frozen observation from turn 4).
    captured.civilizations.player!.visibility.tiles[hexKey(fogCoord)] = 'fog';
    captured.turn = 6;

    const worldA = draftOf(captured);
    const worldB = draftOf(captured);

    // Mutate ONLY hidden facts in worldB:
    // 1. Different unexplored terrain, wonder, improvement, owner, and hidden resource.
    setTile(worldB, unexploredCoord, {
      terrain: 'desert',
      elevation: 'highland',
      resource: 'uranium',
      improvement: 'mine',
      owner: ai2,
      hasRoad: true,
    });
    // 2. Hidden unseen enemy city & army on unexplored tile.
    addCity(worldB, ai2, unexploredCoord, 'hidden-city-b', 'Hidden Fortress', 9);
    addUnit(worldB, ai2, 'tank', unexploredCoord, 'hidden-tank-b');
    // 3. Out-of-sight enemy upgrades under fog: city grew 2 -> 7, built walls, tile upgraded to mine+rail, warrior upgraded to swordsman.
    setTile(worldB, fogCoord, { improvement: 'mine', hasRoad: true });
    worldB.civilizations[ai1]!.techState.completed = ['railway-expansion', 'nuclear-physics'];
    worldB.cities['enemy-city-1']!.population = 7;
    worldB.cities['enemy-city-1']!.buildings = ['walls'];
    worldB.units['enemy-garrison-1']!.type = 'swordsman';
    // 4. Unrevealed strategic resource on a VISIBLE tile (player lacks nuclear-physics) and on a FOGGED tile.
    setTile(worldB, visibleCoord, { resource: 'uranium' });
    setTile(worldB, fogCoord, { resource: 'oil' });
    // 5. Concealed enemy submarine on visible ocean tile (invisible without detector).
    addUnit(worldB, ai2, 'submarine', seaVisibleCoord, 'hidden-sub-b');
    // 6. Different hidden gold/score/active unmet AI seat/commandSequence.
    worldB.civilizations[ai2]!.gold = 99_999;
    worldB.civilizations[ai2]!.score = 50_000;
    worldA.currentPlayer = ai1;
    worldB.currentPlayer = ai2;
    worldA.commandSequence = 10;
    worldB.commandSequence = 77;

    const viewA = buildPlayerViewReference(worldA, 'player');
    const viewB = buildPlayerViewReference(worldB, 'player');

    // Byte-for-byte equal serialized views and revision keys!
    expect(JSON.stringify(viewB)).toBe(JSON.stringify(viewA));
    expect(viewB.revisionKey).toBe(viewA.revisionKey);
    expect(viewB.knownCivIds).not.toContain(ai2);
    expect(viewB.units['hidden-sub-b']).toBeUndefined();
    expect(viewB.cities['enemy-city-1']?.population).toBe(2);
    expect(viewB.cities['enemy-city-1']?.defense).toBe('open');
    expect(viewB.units['enemy-garrison-1']?.type).toBe('warrior');

    // Identical tooltips and live inspection panels across all three visibility states!
    for (const coord of [visibleCoord, fogCoord, unexploredCoord, seaVisibleCoord]) {
      expect(describePlayerViewTile(viewB, coord)).toBe(describePlayerViewTile(viewA, coord));
      expect(buildPlayerTileInspectionLines(viewB, coord)).toEqual(buildPlayerTileInspectionLines(viewA, coord));
      expect(createTerritoryInspectionPanel(worldB, coord, 'player', undefined, viewB).textContent)
        .toBe(createTerritoryInspectionPanel(worldA, coord, 'player', undefined, viewA).textContent);
    }

    // Positive control 1: reveal unexploredCoord -> views and tooltips now diverge!
    worldA.civilizations.player!.visibility.tiles[hexKey(unexploredCoord)] = 'visible';
    worldB.civilizations.player!.visibility.tiles[hexKey(unexploredCoord)] = 'visible';
    const afterRevealA = buildPlayerViewReference(worldA, 'player');
    const afterRevealB = buildPlayerViewReference(worldB, 'player');
    expect(JSON.stringify(afterRevealB)).not.toBe(JSON.stringify(afterRevealA));
    expect(afterRevealB.revisionKey).not.toBe(afterRevealA.revisionKey);
    expect(describePlayerViewTile(afterRevealB, unexploredCoord)).not.toBe(describePlayerViewTile(afterRevealA, unexploredCoord));
    expect(afterRevealB.cities['hidden-city-b']?.name).toBe('Hidden Fortress');

    // Positive control 2: re-observe fogCoord -> enemy's out-of-sight upgrades now become visible!
    worldB.civilizations.player!.visibility.tiles[hexKey(fogCoord)] = 'visible';
    const reObservedB = buildPlayerViewReference(worldB, 'player');
    expect(reObservedB.cities['enemy-city-1']?.population).toBe(7);
    expect(reObservedB.cities['enemy-city-1']?.defense).toBe('fortified');
    expect(reObservedB.units['enemy-garrison-1']?.type).toBe('swordsman');
    const reObservedTile = getPlayerViewTile(reObservedB, fogCoord);
    expect(reObservedTile.visibility === 'visible' ? reObservedTile.hasRail : false).toBe(true);
    expect(reObservedTile.visibility === 'visible' ? reObservedTile.improvement : null).toBe('mine');
  });

  it('isolates different seats with different completed techs and produces seat-scoped revision keys', () => {
    const state = draftOf(createNewGame('rome', 'm31-seat-isolation', 'small'));
    const coalCoord: HexCoord = { q: 4, r: 4 };
    const uraniumCoord: HexCoord = { q: 5, r: 4 };
    setTile(state, coalCoord, { terrain: 'hills', elevation: 'highland', resource: 'coal', owner: null });
    setTile(state, uraniumCoord, { terrain: 'hills', elevation: 'highland', resource: 'uranium', owner: null });

    state.civilizations.player!.techState.completed = ['steam-power', 'nuclear-physics'];
    state.civilizations['ai-1']!.techState.completed = ['steam-power'];
    state.civilizations.player!.visibility.tiles = {
      [hexKey(coalCoord)]: 'visible',
      [hexKey(uraniumCoord)]: 'visible',
    };
    state.civilizations['ai-1']!.visibility.tiles = {
      [hexKey(coalCoord)]: 'visible',
      [hexKey(uraniumCoord)]: 'visible',
    };

    const cache = createPlayerViewCache();
    const seatA = projectPlayerView(state, 'player', cache);
    const seatB = projectPlayerView(state, 'ai-1', cache);

    expect(seatA.revisionKey).not.toBe(seatB.revisionKey);
    expect(seatA.view.viewerId).toBe('player');
    expect(seatB.view.viewerId).toBe('ai-1');
    expect(getPlayerViewTile(seatA.view, coalCoord)).toMatchObject({ visibility: 'visible', resource: 'coal' });
    expect(getPlayerViewTile(seatA.view, uraniumCoord)).toMatchObject({ visibility: 'visible', resource: 'uranium' });
    expect(getPlayerViewTile(seatB.view, coalCoord)).toMatchObject({ visibility: 'visible', resource: 'coal' });
    expect(getPlayerViewTile(seatB.view, uraniumCoord)).toMatchObject({ visibility: 'visible', resource: null });
    expect(describePlayerViewTile(seatA.view, uraniumCoord)).toContain('Uranium');
    expect(describePlayerViewTile(seatB.view, uraniumCoord)).not.toContain('Uranium');
  });

  it('survives canonical save/reload with identical serialized PlayerView and revisionKey', () => {
    const initial = createNewGame('rome', 'm31-save-reload', 'small');
    const refreshed = refreshLastSeenPresentationsForCiv(initial, 'player');
    const cache = createPlayerViewCache();
    const beforeReload = projectPlayerView(refreshed, 'player', cache);

    const encoded = encodeSaveEnvelopeText(refreshed);
    const decoded = decodeSaveEnvelopeText(encoded);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error(decoded.message);

    const afterReload = projectPlayerView(decoded.payload, 'player', cache);
    const freshRef = buildPlayerViewReference(decoded.payload, 'player');

    expect(JSON.stringify(afterReload.view)).toBe(JSON.stringify(beforeReload.view));
    expect(afterReload.revisionKey).toBe(beforeReload.revisionKey);
    expect(afterReload.view).toEqual(freshRef);
    expect(buildPlayerView(decoded.payload, 'player', cache)).toBe(afterReload.view);
  });

  it('reuses unchanged views with zero whole-map clone, shares unchanged tiles across moves (#2450), and invalidates on every trigger', () => {
    let state: GameState = refreshLastSeenPresentationsForCiv(createNewGame('rome', 'm31-cache-invalidation', 'small'), 'player');
    const cache: PlayerViewCache = createPlayerViewCache();

    // 1. Initial build matches fresh reference.
    const first: PlayerViewProjectionResult = projectPlayerView(state, 'player', cache);
    expect(first.reusedView).toBe(false);
    expect(first.view).toEqual(buildPlayerViewReference(state, 'player'));

    // 2. Unchanged frame reuses the exact view object reference with zero rebuilt tiles.
    const unchanged = projectPlayerView(state, 'player', cache);
    expect(unchanged.reusedView).toBe(true);
    expect(unchanged.view).toBe(first.view);
    expect(unchanged.dirtyTileKeys).toEqual([]);
    expect(unchanged.rebuiltTileCount).toBe(0);
    expect(unchanged.revisionNumber).toBe(first.revisionNumber);

    // 3. Visibility change via canonical move (#2450 incremental vision + lastSeen):
    //    only dirty tiles rebuild; untouched tiles preserve exact object identity!
    const mover = Object.values(state.units).find(u => u.owner === 'player' && !u.transportId && !u.airBase);
    expect(mover).toBeDefined();
    const neighbor = mapNeighbors(state.map, fixtureValue(mover).position).find(coord => {
      const tile = state.map.tiles[hexKey(coord)];
      return tile && tile.terrain !== 'ocean' && tile.terrain !== 'coast' && tile.terrain !== 'mountain';
    });
    expect(neighbor).toBeDefined();

    const moved = dispatchEngineMove(state, {
      actor: { kind: 'human', civId: 'player' },
      unitId: fixtureValue(mover).id,
      to: fixtureValue(neighbor),
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) throw new Error(moved.reason);
    state = moved.state;
    const afterMove = projectPlayerView(state, 'player', cache);
    expect(afterMove.view).toEqual(buildPlayerViewReference(state, 'player'));
    expect(afterMove.reusedTileCount).toBeGreaterThan(0);
    // Every untouched tile kept the exact same object reference (structural sharing).
    const dirtySet = new Set(afterMove.dirtyTileKeys);
    for (const key of Object.keys(afterMove.view.tiles)) {
      if (!dirtySet.has(key) && first.view.tiles[key]) {
        expect(afterMove.view.tiles[key]).toBe(first.view.tiles[key]);
      }
    }

    // 4. Contact change invalidates and matches reference.
    const unmetAi = Object.keys(state.civilizations).find(id => id !== 'player' && !afterMove.view.knownCivIds.includes(id));
    expect(unmetAi).toBeDefined();
    state = withCivilizationContact(state, 'player', fixtureValue(unmetAi)).state;
    const afterContact = projectPlayerView(state, 'player', cache);
    expect(afterContact.reusedView).toBe(false);
    expect(afterContact.view.knownCivIds).toContain(fixtureValue(unmetAi));
    expect(afterContact.view).toEqual(buildPlayerViewReference(state, 'player'));

    // 5. Ownership change on a visible tile invalidates and marks that tile dirty.
    const ownedTargetKey = fixtureValue(afterContact.view.visibleTileKeys[0]);
    const ownedTargetTile = fixtureValue(state.map.tiles[ownedTargetKey]);
    const nextOwner = ownedTargetTile.owner === 'player' ? fixtureValue(unmetAi) : 'player';
    const ownershipDraft = draftOf(state);
    ownershipDraft.map.tiles[ownedTargetKey]!.owner = nextOwner;
    state = ownershipDraft;
    const afterOwnership = projectPlayerView(state, 'player', cache);
    expect(afterOwnership.reusedView).toBe(false);
    expect(afterOwnership.dirtyTileKeys).toContain(ownedTargetKey);
    expect(afterOwnership.view).toEqual(buildPlayerViewReference(state, 'player'));

    // 6. Last-seen memory change (second-hand fog memory) invalidates and marks tile dirty.
    const unexploredKey = Object.keys(state.map.tiles).find(key => !afterOwnership.view.tiles[key]);
    expect(unexploredKey).toBeDefined();
    const unexploredCoord = fixtureValue(state.map.tiles[fixtureValue(unexploredKey)]).coord;
    state = rememberTilesLearnedSecondHand(state, 'player', [unexploredCoord]);
    const afterMemory = projectPlayerView(state, 'player', cache);
    expect(afterMemory.reusedView).toBe(false);
    expect(afterMemory.dirtyTileKeys).toContain(fixtureValue(unexploredKey));
    expect(afterMemory.view).toEqual(buildPlayerViewReference(state, 'player'));

    // 7. Tech change invalidates and matches reference.
    const techDraft = draftOf(state);
    techDraft.civilizations.player!.techState.completed = [
      ...techDraft.civilizations.player!.techState.completed,
      'bronze-working',
      'steam-power',
      'petroleum-industry',
      'nuclear-physics',
    ];
    state = techDraft;
    const afterTech = projectPlayerView(state, 'player', cache);
    expect(afterTech.reusedView).toBe(false);
    expect(afterTech.view).toEqual(buildPlayerViewReference(state, 'player'));

    // 8. Seat change & playthrough change isolate caches cleanly.
    const otherSeat = projectPlayerView(state, fixtureValue(unmetAi), cache);
    expect(otherSeat.view.viewerId).toBe(fixtureValue(unmetAi));
    expect(otherSeat.view).toEqual(buildPlayerViewReference(state, fixtureValue(unmetAi)));

    const otherCampaign = updateAndRefreshVisibility(createNewGame('greece', 'm31-other-playthrough', 'small'), 'player');
    const otherCampaignResult = projectPlayerView(otherCampaign, 'player', cache);
    expect(otherCampaignResult.revisionKey).not.toBe(afterTech.revisionKey);
    expect(otherCampaignResult.view).toEqual(buildPlayerViewReference(otherCampaign, 'player'));

    // Explicit invalidation clears cached entries cleanly.
    invalidatePlayerViewCache(cache);
    const rebuiltAfterInvalidate = projectPlayerView(state, 'player', cache);
    expect(rebuiltAfterInvalidate.reusedView).toBe(false);
    expect(rebuiltAfterInvalidate.view).toEqual(afterTech.view);
  });
});

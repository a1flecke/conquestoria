import { workingStateOf } from '@/core/working-state';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import { SCENARIOS } from '@/engine/setup/scenarios';
import { buildDevScenario as buildScenario } from '@/engine/setup/dev-scenario-builder';
import { hexKey } from '@/kernel/hex-utils';
import { getBlockingMapEntityAt } from '@/domain/units/movement-legality.queries';
import { getMovementRangeDetails } from '@/domain/units/movement-range.queries';
import { EventBus } from '@/kernel/event-bus';
import { runCampaignRound } from '@/application/controllers/turn-round-replay';
import type { GameState } from '@/core/types';
import type { SaveEntrySource } from '@/application/ports';
import { processTurn } from '@/engine/turn/turn-manager';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { collectGameStateViolations, formatGameStateViolations } from '@/engine/state-invariants';
import { getTradeRouteQuote } from '@/domain/economy/trade-route-economy.queries';
import { getReserveBalance } from '@/domain/resources/reserve-ledger.queries';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { getRushBuyQuote } from '@/domain/economy/economy.queries';
import { getCityFuelStatus } from '@/domain/resources/fuel.queries';
import { applyCapitalOffer, getCapitalComparison } from '@/engine/setup/scenario-steps/freight-capital';
import { resumeFreightReplay } from '@/application/freight-replay-actions';
import { executeUnitMove } from '@/domain/units/movement.commands';
import { resolveOutpostFounding, getCivAvailableResources } from '@/domain/resources/resource-access.queries';
import { performEstablishOutpost } from '@/domain/units/outpost.commands';

describe('#1125 freight replay', () => {
  function finishRound(state: GameState): GameState {
    const result = runCampaignRound(state, new EventBus());
    if (!result.ok) throw result.error;
    return result.state;
  }

  it('resumes a legacy replay without the generated city that blocked the ivory site', async () => {
    const name = 'freight-strait-b';
    const baseline = buildScenario(fixtureValue(SCENARIOS[name]));
    const legacy = {
      ...baseline,
      turn: 11,
      cities: {
        ...baseline.cities,
        'city-3': {
          ...fixtureValue(baseline.cities['strait-west']), id: 'city-3', name: 'Zanzibar', owner: 'mc-zanzibar',
          position: { q: 0, r: 8 }, ownedTiles: [], workedTiles: [],
        },
      },
    };
    const saved = normalizeLoadedState(legacy);
    expect(fixtureValue(saved.map.tiles['0,9']).owner).toBe('mc-zanzibar');
    const loadSaveEntry = vi.fn(async (source: SaveEntrySource) => ({ state: saved, source }));
    const saves = {
      autoSave: vi.fn(),
      listSaves: async () => [{
        id: 'old-replay', name: 'Autosave Turn 11', civType: 'generic', turn: 11,
        kind: 'autosave' as const, gameTitle: baseline.gameTitle, lastPlayed: '2026-11-21T12:00:00Z',
      }],
      loadSaveEntry,
    };

    const resumed = await resumeFreightReplay(saves, name, baseline);

    expect(loadSaveEntry).toHaveBeenCalledWith({ id: 'old-replay', kind: 'autosave' });
    expect(resumed.turn).toBe(11);
    expect(resumed.cities['city-3']).toBeUndefined();
    expect(fixtureValue(resumed.map.tiles['0,9']).owner).toBeNull();
  });

  it.each([
    { name: 'freight-strait-a', trip: 8, choice: 'Harbor' },
    { name: 'freight-strait-b', trip: 5, choice: 'Harbor' },
    { name: 'freight-strait-a', trip: 8, choice: 'passage' },
    { name: 'freight-strait-b', trip: 5, choice: 'passage' },
    { name: 'freight-strait-a', trip: 8, choice: 'defer' },
    { name: 'freight-strait-b', trip: 5, choice: 'defer' },
  ])('$name delivers coal through ordinary rounds ($choice)', ({ name, trip, choice }) => {
    const definition = SCENARIOS[name];
    expect(definition).toBeDefined();
    let state: GameState = normalizeLoadedState(buildScenario(fixtureValue(definition)));
    expect(Object.keys(state.cities).sort()).toEqual(['strait-north', 'strait-supplier', 'strait-west']);
    const buyer = state.currentPlayer;
    const home = Object.values(state.cities).find(city => city.buildings.includes('factory'))!;
    const harbor = Object.values(state.cities).find(city => city.productionQueue[0] === 'harbor')!;
    const trader = Object.values(state.units).find(unit => unit.type === 'naval_trader' && hexKey(unit.position) === hexKey(home.position))!;
    const route = state.marketplace!.tradeRoutes.find(candidate => candidate.id === trader.committedToRouteId)!;
    const coal = resourceGoodId('coal');
    expect(home.owner).toBe(buyer);
    expect(fixtureValue(state.civilizations[buyer]).gold).toBe(80);
    expect(getRushBuyQuote(state, buyer, harbor.id)).toMatchObject({ cost: 45, available: true });
    const expedition = Object.values(state.units).find(unit => unit.owner === buyer && unit.type === 'expedition');
    expect(expedition?.position).toEqual({ q: 0, r: 7 });
    expect(getTradeRouteQuote(state, {
      originCityId: route.fromCityId, toCityId: route.toCityId, caravanUnitId: trader.id,
    })?.roundTripRounds).toBe(trip);
    const before = getCapitalComparison(state, buyer);
    expect(before).toMatchObject({ freeGold: 50, openRounds: 4, currentRounds: trip, factoryFueled: false });
    if (choice !== 'defer') {
      const offer = choice === 'Harbor' ? before!.harbor : before!.passage;
      expect(offer).toMatchObject({ choice, cost: 45 });
      const changed = { ...offer!, cost: 44 };
      expect(applyCapitalOffer(state, buyer, changed, new EventBus())).toMatchObject({ ok: false, reason: 'terms-changed' });
      const purchase = applyCapitalOffer(state, buyer, offer!, new EventBus());
      if (!purchase.ok) throw new Error(purchase.message);
      state = purchase.state;
      expect(fixtureValue(state.civilizations[buyer]).gold).toBe(35);
      expect(applyCapitalOffer(state, buyer, offer!, new EventBus())).toMatchObject({ ok: false, reason: 'terms-changed' });
      expect(getCapitalComparison(state, buyer)).toMatchObject({ freeGold: 5, passage: undefined, harbor: undefined });
    }

    const deliveryRound = choice === 'passage' ? 4 : trip;
    const firstLoad = choice === 'passage' ? 3 : 5;
    for (let elapsed = 1; elapsed <= deliveryRound; elapsed++) {
      state = finishRound(state);
      expect(state.gameOver).toBe(false);
      expect(getReserveBalance(fixtureValue(state.materialReservesByCiv![buyer]), coal).imported).toBe(elapsed < deliveryRound ? 0 : firstLoad);
      if (choice === 'passage') {
        expect(getCapitalComparison(state, buyer)?.harbor, `Harbor affordability after round ${state.turn}`).toBeUndefined();
      }
      if (elapsed === 1) {
        const movement = executeUnitMove(state, expedition!.id, { q: 0, r: 9 }, { actor: 'player', civId: buyer });
        if (!movement.ok) throw new Error(movement.reason);
        const intent = { civId: buyer, unitId: expedition!.id };
        expect(resolveOutpostFounding(movement.state, intent).ok).toBe(true);
        const outpost = performEstablishOutpost(movement.state, intent);
        if (!outpost.ok) throw new Error(outpost.reason);
        state = outpost.state;
      }
      if (elapsed <= 3) expect(getCivAvailableResources(state, buyer).has('ivory')).toBe(elapsed === 3);
    }
    expect(getCityFuelStatus(state, fixtureValue(state.cities[home.id]))).toContainEqual(expect.objectContaining({ powered: false }));
    state = finishRound(state);
    expect(getCityFuelStatus(state, fixtureValue(state.cities[home.id]))).toContainEqual(expect.objectContaining({ powered: true }));
  });

  it('reports the passage shortfall when only treasury gold covers the price after buying Harbor', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['freight-strait-b']));
    const viewer = state.currentPlayer;
    const harbor = getCapitalComparison(state, viewer)?.harbor;
    expect(harbor).toMatchObject({ choice: 'Harbor', cost: 45 });
    const purchase = applyCapitalOffer(state, viewer, harbor!, new EventBus());
    if (!purchase.ok) throw new Error(purchase.message);
    const treasury = owned(purchase.state.civilizations, viewer);

    treasury.gold = 60;
    expect(getCapitalComparison(purchase.state, viewer)).toMatchObject({
      treasuryGold: 60, protectedGold: 30, freeGold: 30, passageGoldShortfall: 15,
      harborBuilt: true, passage: undefined,
    });
    treasury.gold = 75;
    expect(getCapitalComparison(purchase.state, viewer)).toMatchObject({
      passageGoldShortfall: 0, passage: { choice: 'passage', cost: 45 },
    });
  });

  it('withholds the passage forecast from an unsurveyed viewer and ignores a foreign stock change', () => {
    const state = workingStateOf(buildScenario(fixtureValue(SCENARIOS['freight-strait-a'])));
    const viewer = state.currentPlayer;
    const before = getCapitalComparison(state, viewer);
    expect(before?.passage).toBeDefined();
    expect(before?.coalSupplierName).toBe('Eastport');
    expect(getCapitalComparison(state, 'ai-1')).toBeUndefined();
    const reserves = fixtureValue(state.materialReservesByCiv!['ai-1']);
    const coal = resourceGoodId('coal');
    state.materialReservesByCiv!['ai-1'] = {
      ...reserves, balances: { ...reserves.balances, [coal]: { ...fixtureValue(reserves.balances[coal]), native: 0 } },
    };
    expect(getCapitalComparison(state, viewer)).toEqual(before);
    for (const key of ['3,6', '4,6']) {
      delete owned(owned(state.civilizations, viewer), 'visibility').tiles[key];
      fixtureValue(owned(state, 'map').tiles[key]).terrain = 'coast';
    }
    expect(getCapitalComparison(state, viewer)?.currentRounds).toBe(8);
    delete owned(owned(state.civilizations, viewer), 'visibility').tiles['4,5'];
    expect(getCapitalComparison(state, viewer)).toMatchObject({
      passage: undefined, openRounds: undefined, passageKnown: false, coalSupplierName: undefined, passageGoldShortfall: 0,
    });
  });
});

describe('undefended-enemy-city scenario (#843)', () => {
  it('reproduces a player scout 2 hexes from an undefended, at-war AI city', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['undefended-enemy-city']));
    const scout = Object.values(state.units).find(u => u.type === 'scout' && u.owner === 'player');
    const city = Object.values(state.cities).find(c => c.owner === 'ai-1');
    expect(scout).toBeDefined();
    expect(city).toBeDefined();
    // city has no garrison unit
    expect(Object.values(state.units).some(u => hexKey(u.position) === hexKey(city!.position))).toBe(false);
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).toContain('ai-1');

    // Exactly what #843's fix guards: reachable adjacency-only, not walk-through.
    const range = getMovementRangeDetails(state, scout!.id);
    const keys = range.reachable.map(hexKey);
    expect(keys).not.toContain(hexKey(city!.position));
    const blocking = getBlockingMapEntityAt(state, scout!, city!.position);
    expect(blocking).toEqual({ reason: 'foreign-city', entityId: city!.id });
  });
});

describe('undefended-barbarian-camp scenario (#845)', () => {
  it('reproduces a player unit directly adjacent to an undefended camp', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['undefended-barbarian-camp']));
    const mover = Object.values(state.units).find(u => u.owner === 'player');
    const camp = Object.values(state.barbarianCamps)[0];
    expect(mover).toBeDefined();
    expect(camp).toBeDefined();
    const blocking = getBlockingMapEntityAt(state, mover!, camp!.position);
    expect(blocking).toEqual({ reason: 'barbarian-camp', entityId: camp!.id });
  });
});

describe('submarine-undetected scenario (#542)', () => {
  it('reproduces an enemy submarine concealed from the player with no nearby detector', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['submarine-undetected']));
    const sub = Object.values(state.units).find(u => u.type === 'submarine' && u.owner === 'ai-1');
    expect(sub).toBeDefined();
    expect(isUnitConcealedFrom(state, sub!, 'player')).toBe(true);
  });
});

describe('fort-citadel-visuals-712 scenario', () => {
  it('reaches a Citadel-capable city holding the Coastal Battery and Bunker with Workers alongside', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['fort-citadel-visuals-712']));
    const defenceCity = Object.values(state.cities).find(
      c => c.owner === 'player' && c.buildings.includes('bunker'),
    );
    expect(defenceCity).toBeDefined();
    expect(defenceCity!.buildings).toEqual(expect.arrayContaining(['walls', 'coastal_battery', 'bunker']));

    const workers = Object.values(state.units).filter(u => u.type === 'worker' && u.owner === 'player');
    expect(workers.length).toBe(2);

    const techs = fixtureValue(state.civilizations.player).techState.completed;
    expect(techs).toEqual(expect.arrayContaining(['fortresses', 'fortification-engineering']));
    expect(fixtureValue(state.civilizations.player).gold).toBeGreaterThanOrEqual(4000);
  });
});

describe('destroyer-sonar-detection scenario (#542)', () => {
  it('reproduces an enemy submarine detected by a player destroyer at range 2', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['destroyer-sonar-detection']));
    const sub = Object.values(state.units).find(u => u.type === 'submarine' && u.owner === 'ai-1');
    const destroyer = Object.values(state.units).find(u => u.type === 'destroyer' && u.owner === 'player');
    expect(sub).toBeDefined();
    expect(destroyer).toBeDefined();
    expect(isUnitConcealedFrom(state, sub!, 'player')).toBe(false);
  });
});

describe('every registered scenario is a legitimately reachable state', () => {
  for (const name of Object.keys(SCENARIOS)) {
    it(`${name}: survives real turn processing (AI civs, crisis/religion/loyalty ticks)`, () => {
      const state = buildScenario(fixtureValue(SCENARIOS[name]));
      expect(() => processTurn(state, new EventBus())).not.toThrow();
    });

    it(`${name}: round-trips through save normalization without losing data`, () => {
      const state = buildScenario(fixtureValue(SCENARIOS[name]));
      // normalizeLoadedState is allowed to backfill newer default fields (e.g.
      // lastCombatTurnByLandmass) the way it would for ANY freshly-created
      // game, scenario or not -- so this checks for no data LOSS, not byte
      // equality. Same civ/unit/city ids, and every gameplay-relevant field a
      // scenario step could have set survives the round trip untouched.
      const normalized = normalizeLoadedState(structuredClone(state));
      expect(() => normalizeLoadedState(structuredClone(state))).not.toThrow();
      expect(Object.keys(normalized.civilizations)).toEqual(Object.keys(state.civilizations));
      expect(Object.keys(normalized.units)).toEqual(Object.keys(state.units));
      expect(Object.keys(normalized.cities)).toEqual(Object.keys(state.cities));
      for (const civId of Object.keys(state.civilizations)) {
        expect(fixtureValue(normalized.civilizations[civId]).gold).toBe(fixtureValue(state.civilizations[civId]).gold);
        expect(fixtureValue(normalized.civilizations[civId]).techState.completed).toEqual(fixtureValue(state.civilizations[civId]).techState.completed);
        expect(fixtureValue(normalized.civilizations[civId]).diplomacy.atWarWith).toEqual(fixtureValue(state.civilizations[civId]).diplomacy.atWarWith);
      }
    });
  }
});

describe('strip-units-showcase scenario (#1627)', () => {
  it('places a full-health spearman and a tier-2 archer beside an at-war enemy spearman', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spearman']).toMatchObject({ type: 'spearman', owner: 'player', health: 100 });
    expect(state.units['showcase-archer']).toMatchObject({ type: 'archer', owner: 'player', health: 30 });
    expect(state.units['showcase-enemy-spearman']).toMatchObject({ type: 'spearman', owner: 'ai-1' });
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
  });

  it('places a player cavalry so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-cavalry']).toMatchObject({ type: 'cavalry', owner: 'player', health: 100 });
  });

  it('places a player rifleman so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-rifleman']).toMatchObject({ type: 'rifleman', owner: 'player', health: 100 });
  });

  it('places a player pre-dreadnought on water so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pre-dreadnought']).toMatchObject({ type: 'pre_dreadnought', owner: 'player', health: 100 });
  });

  it('places a player submarine on water so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-submarine']).toMatchObject({ type: 'submarine', owner: 'player', health: 100 });
  });

  it('places a player cannon at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-cannon']).toMatchObject({ type: 'cannon', owner: 'player', health: 100 });
    expect(state.units['showcase-cannon-hurt']).toMatchObject({ type: 'cannon', owner: 'player', health: 30 });
  });

  it('places a player artillery at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-artillery']).toMatchObject({ type: 'artillery', owner: 'player', health: 100 });
    expect(state.units['showcase-artillery-hurt']).toMatchObject({ type: 'artillery', owner: 'player', health: 30 });
  });

  it('places a player grenadier at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-grenadier']).toMatchObject({ type: 'grenadier', owner: 'player', health: 100 });
    expect(state.units['showcase-grenadier-hurt']).toMatchObject({ type: 'grenadier', owner: 'player', health: 30 });
  });

  it('places a player marine at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-marine']).toMatchObject({ type: 'marine', owner: 'player', health: 100 });
    expect(state.units['showcase-marine-hurt']).toMatchObject({ type: 'marine', owner: 'player', health: 30 });
  });

  it('places a player infantry at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-infantry']).toMatchObject({ type: 'infantry', owner: 'player', health: 100 });
    expect(state.units['showcase-infantry-hurt']).toMatchObject({ type: 'infantry', owner: 'player', health: 30 });
  });

  it('places a player paratrooper at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-paratrooper']).toMatchObject({ type: 'paratrooper', owner: 'player', health: 100 });
    expect(state.units['showcase-paratrooper-hurt']).toMatchObject({ type: 'paratrooper', owner: 'player', health: 30 });
  });

  it('places a player mechanized infantry at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-mechanized-infantry']).toMatchObject({ type: 'mechanized_infantry', owner: 'player', health: 100 });
    expect(state.units['showcase-mechanized-infantry-hurt']).toMatchObject({ type: 'mechanized_infantry', owner: 'player', health: 30 });
  });

  it('places a player swordsman at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-swordsman']).toMatchObject({ type: 'swordsman', owner: 'player', health: 100 });
    expect(state.units['showcase-swordsman-hurt']).toMatchObject({ type: 'swordsman', owner: 'player', health: 30 });
  });

  it('places a player warrior at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-warrior']).toMatchObject({ type: 'warrior', owner: 'player', health: 100 });
    expect(state.units['showcase-warrior-hurt']).toMatchObject({ type: 'warrior', owner: 'player', health: 30 });
  });

  it('places a player axeman at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-axeman']).toMatchObject({ type: 'axeman', owner: 'player', health: 100 });
    expect(state.units['showcase-axeman-hurt']).toMatchObject({ type: 'axeman', owner: 'player', health: 30 });
  });

  it('places a player pikeman at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pikeman']).toMatchObject({ type: 'pikeman', owner: 'player', health: 100 });
    expect(state.units['showcase-pikeman-hurt']).toMatchObject({ type: 'pikeman', owner: 'player', health: 30 });
  });

  it('places a player musketeer at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-musketeer']).toMatchObject({ type: 'musketeer', owner: 'player', health: 100 });
    expect(state.units['showcase-musketeer-hurt']).toMatchObject({ type: 'musketeer', owner: 'player', health: 30 });
  });

  it('places a player crossbowman at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-crossbowman']).toMatchObject({ type: 'crossbowman', owner: 'player', health: 100 });
    expect(state.units['showcase-crossbowman-hurt']).toMatchObject({ type: 'crossbowman', owner: 'player', health: 30 });
  });

  it('places a player scout at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-scout']).toMatchObject({ type: 'scout', owner: 'player', health: 100 });
    expect(state.units['showcase-scout-hurt']).toMatchObject({ type: 'scout', owner: 'player', health: 30 });
  });

  it('places a player knight at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-knight']).toMatchObject({ type: 'knight', owner: 'player', health: 100 });
    expect(state.units['showcase-knight-hurt']).toMatchObject({ type: 'knight', owner: 'player', health: 30 });
  });

  it('places a player cuirassier at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-cuirassier']).toMatchObject({ type: 'cuirassier', owner: 'player', health: 100 });
    expect(state.units['showcase-cuirassier-hurt']).toMatchObject({ type: 'cuirassier', owner: 'player', health: 30 });
  });

  it('places a player war elephant at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-war-elephant']).toMatchObject({ type: 'war_elephant', owner: 'player', health: 100 });
    expect(state.units['showcase-war-elephant-hurt']).toMatchObject({ type: 'war_elephant', owner: 'player', health: 30 });
  });

  it('places a player worker at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-worker']).toMatchObject({ type: 'worker', owner: 'player', health: 100 });
    expect(state.units['showcase-worker-hurt']).toMatchObject({ type: 'worker', owner: 'player', health: 30 });
  });

  it('places a player settler at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-settler']).toMatchObject({ type: 'settler', owner: 'player', health: 100 });
    expect(state.units['showcase-settler-hurt']).toMatchObject({ type: 'settler', owner: 'player', health: 30 });
  });

  it('places a player missionary at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-missionary']).toMatchObject({ type: 'missionary', owner: 'player', health: 100 });
    expect(state.units['showcase-missionary-hurt']).toMatchObject({ type: 'missionary', owner: 'player', health: 30 });
  });

  it('places a player propagandist at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-propagandist']).toMatchObject({ type: 'propagandist', owner: 'player', health: 100 });
    expect(state.units['showcase-propagandist-hurt']).toMatchObject({ type: 'propagandist', owner: 'player', health: 30 });
  });

  it('places a player great general at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-great-general']).toMatchObject({ type: 'great_general', owner: 'player', health: 100 });
    expect(state.units['showcase-great-general-hurt']).toMatchObject({ type: 'great_general', owner: 'player', health: 30 });
  });

  it('places a player catapult at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-catapult']).toMatchObject({ type: 'catapult', owner: 'player', health: 100 });
    expect(state.units['showcase-catapult-hurt']).toMatchObject({ type: 'catapult', owner: 'player', health: 30 });
  });

  it('places a player trebuchet at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-trebuchet']).toMatchObject({ type: 'trebuchet', owner: 'player', health: 100 });
    expect(state.units['showcase-trebuchet-hurt']).toMatchObject({ type: 'trebuchet', owner: 'player', health: 30 });
  });

  it('places a player ballista at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-ballista']).toMatchObject({ type: 'ballista', owner: 'player', health: 100 });
    expect(state.units['showcase-ballista-hurt']).toMatchObject({ type: 'ballista', owner: 'player', health: 30 });
  });

  it('places a player armored car at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-armored-car']).toMatchObject({ type: 'armored_car', owner: 'player', health: 100 });
    expect(state.units['showcase-armored-car-hurt']).toMatchObject({ type: 'armored_car', owner: 'player', health: 30 });
  });

  it('places a player anti tank gun at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-anti-tank-gun']).toMatchObject({ type: 'anti_tank_gun', owner: 'player', health: 100 });
    expect(state.units['showcase-anti-tank-gun-hurt']).toMatchObject({ type: 'anti_tank_gun', owner: 'player', health: 30 });
  });

  it('places a player mobile aa at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-mobile-aa']).toMatchObject({ type: 'mobile_aa', owner: 'player', health: 100 });
    expect(state.units['showcase-mobile-aa-hurt']).toMatchObject({ type: 'mobile_aa', owner: 'player', health: 30 });
  });

  it('places a player main battle tank at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-main-battle-tank']).toMatchObject({ type: 'main_battle_tank', owner: 'player', health: 100 });
    expect(state.units['showcase-main-battle-tank-hurt']).toMatchObject({ type: 'main_battle_tank', owner: 'player', health: 30 });
  });

  it('places a player rocket artillery at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-rocket-artillery']).toMatchObject({ type: 'rocket_artillery', owner: 'player', health: 100 });
    expect(state.units['showcase-rocket-artillery-hurt']).toMatchObject({ type: 'rocket_artillery', owner: 'player', health: 30 });
  });

  it('places a player chariot at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-chariot']).toMatchObject({ type: 'chariot', owner: 'player', health: 100 });
    expect(state.units['showcase-chariot-hurt']).toMatchObject({ type: 'chariot', owner: 'player', health: 30 });
  });

  it('places a player merchant wagon at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-merchant-wagon']).toMatchObject({ type: 'merchant_wagon', owner: 'player', health: 100 });
    expect(state.units['showcase-merchant-wagon-hurt']).toMatchObject({ type: 'merchant_wagon', owner: 'player', health: 30 });
  });

  it('places a player caravan at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-caravan']).toMatchObject({ type: 'caravan', owner: 'player', health: 100 });
    expect(state.units['showcase-caravan-hurt']).toMatchObject({ type: 'caravan', owner: 'player', health: 30 });
  });

  it('places a player exosuit infantry at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-exosuit-infantry']).toMatchObject({ type: 'exosuit_infantry', owner: 'player', health: 100 });
    expect(state.units['showcase-exosuit-infantry-hurt']).toMatchObject({ type: 'exosuit_infantry', owner: 'player', health: 30 });
  });

  it('places a player shadow warden at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-shadow-warden']).toMatchObject({ type: 'shadow_warden', owner: 'player', health: 100 });
    expect(state.units['showcase-shadow-warden-hurt']).toMatchObject({ type: 'shadow_warden', owner: 'player', health: 30 });
  });

  it('places a player beast handler at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-handler']).toMatchObject({ type: 'beast_handler', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-handler-hurt']).toMatchObject({ type: 'beast_handler', owner: 'player', health: 30 });
  });

  it('places a player rogue handler at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-rogue-handler']).toMatchObject({ type: 'rogue_handler', owner: 'player', health: 100 });
    expect(state.units['showcase-rogue-handler-hurt']).toMatchObject({ type: 'rogue_handler', owner: 'player', health: 30 });
  });

  it('places a player cyber unit at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-cyber-unit']).toMatchObject({ type: 'cyber_unit', owner: 'player', health: 100 });
    expect(state.units['showcase-cyber-unit-hurt']).toMatchObject({ type: 'cyber_unit', owner: 'player', health: 30 });
  });

  it('places a player drone controller at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-drone-controller']).toMatchObject({ type: 'drone_controller', owner: 'player', health: 100 });
    expect(state.units['showcase-drone-controller-hurt']).toMatchObject({ type: 'drone_controller', owner: 'player', health: 30 });
  });

  it('places a player spy scout at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-scout']).toMatchObject({ type: 'spy_scout', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-scout-hurt']).toMatchObject({ type: 'spy_scout', owner: 'player', health: 30 });
  });

  it('places a player spy informant at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-informant']).toMatchObject({ type: 'spy_informant', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-informant-hurt']).toMatchObject({ type: 'spy_informant', owner: 'player', health: 30 });
  });

  it('places a player spy agent at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-agent']).toMatchObject({ type: 'spy_agent', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-agent-hurt']).toMatchObject({ type: 'spy_agent', owner: 'player', health: 30 });
  });

  it('places a player spy operative at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-operative']).toMatchObject({ type: 'spy_operative', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-operative-hurt']).toMatchObject({ type: 'spy_operative', owner: 'player', health: 30 });
  });

  it('places a player spy intelligence officer at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-intelligence-officer']).toMatchObject({ type: 'spy_intelligence_officer', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-intelligence-officer-hurt']).toMatchObject({ type: 'spy_intelligence_officer', owner: 'player', health: 30 });
  });

  it('places a player spy station chief at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-station-chief']).toMatchObject({ type: 'spy_station_chief', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-station-chief-hurt']).toMatchObject({ type: 'spy_station_chief', owner: 'player', health: 30 });
  });

  it('places a player spy hacker at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-spy-hacker']).toMatchObject({ type: 'spy_hacker', owner: 'player', health: 100 });
    expect(state.units['showcase-spy-hacker-hurt']).toMatchObject({ type: 'spy_hacker', owner: 'player', health: 30 });
  });

  it('places a player scout hound at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-scout-hound']).toMatchObject({ type: 'scout_hound', owner: 'player', health: 100 });
    expect(state.units['showcase-scout-hound-hurt']).toMatchObject({ type: 'scout_hound', owner: 'player', health: 30 });
  });

  it('places a player war hound at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-war-hound']).toMatchObject({ type: 'war_hound', owner: 'player', health: 100 });
    expect(state.units['showcase-war-hound-hurt']).toMatchObject({ type: 'war_hound', owner: 'player', health: 30 });
  });

  it('places a player rogue elephant at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-rogue-elephant']).toMatchObject({ type: 'rogue_elephant', owner: 'player', health: 100 });
    expect(state.units['showcase-rogue-elephant-hurt']).toMatchObject({ type: 'rogue_elephant', owner: 'player', health: 30 });
  });

  it('places a player beast wolf at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-wolf']).toMatchObject({ type: 'beast_wolf', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-wolf-hurt']).toMatchObject({ type: 'beast_wolf', owner: 'player', health: 30 });
  });

  it('places a player beast boar at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-boar']).toMatchObject({ type: 'beast_boar', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-boar-hurt']).toMatchObject({ type: 'beast_boar', owner: 'player', health: 30 });
  });

  it('places a player beast basilisk at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-basilisk']).toMatchObject({ type: 'beast_basilisk', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-basilisk-hurt']).toMatchObject({ type: 'beast_basilisk', owner: 'player', health: 30 });
  });

  it('places a player beast dragon at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-dragon']).toMatchObject({ type: 'beast_dragon', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-dragon-hurt']).toMatchObject({ type: 'beast_dragon', owner: 'player', health: 30 });
  });

  it('places a player beast roc at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-roc']).toMatchObject({ type: 'beast_roc', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-roc-hurt']).toMatchObject({ type: 'beast_roc', owner: 'player', health: 30 });
  });

  it('places a player beast hydra at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-hydra']).toMatchObject({ type: 'beast_hydra', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-hydra-hurt']).toMatchObject({ type: 'beast_hydra', owner: 'player', health: 30 });
  });

  it('places a player beast sea serpent at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-sea-serpent']).toMatchObject({ type: 'beast_sea_serpent', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-sea-serpent-hurt']).toMatchObject({ type: 'beast_sea_serpent', owner: 'player', health: 30 });
  });

  it('places a player beast wurm at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-wurm']).toMatchObject({ type: 'beast_wurm', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-wurm-hurt']).toMatchObject({ type: 'beast_wurm', owner: 'player', health: 30 });
  });

  it('places a player beast stampede herd at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-beast-stampede-herd']).toMatchObject({ type: 'beast_stampede_herd', owner: 'player', health: 100 });
    expect(state.units['showcase-beast-stampede-herd-hurt']).toMatchObject({ type: 'beast_stampede_herd', owner: 'player', health: 30 });
  });

  it('places a player galley at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-galley']).toMatchObject({ type: 'galley', owner: 'player', health: 100 });
    expect(state.units['showcase-galley-hurt']).toMatchObject({ type: 'galley', owner: 'player', health: 30 });
  });

  it('places a player trireme at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-trireme']).toMatchObject({ type: 'trireme', owner: 'player', health: 100 });
    expect(state.units['showcase-trireme-hurt']).toMatchObject({ type: 'trireme', owner: 'player', health: 30 });
  });

  it('places a player pirate galley at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-galley']).toMatchObject({ type: 'pirate_galley', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-galley-hurt']).toMatchObject({ type: 'pirate_galley', owner: 'player', health: 30 });
  });

  it('places a player carrack at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-carrack']).toMatchObject({ type: 'carrack', owner: 'player', health: 100 });
    expect(state.units['showcase-carrack-hurt']).toMatchObject({ type: 'carrack', owner: 'player', health: 30 });
  });

  it('places a player galleon at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-galleon']).toMatchObject({ type: 'galleon', owner: 'player', health: 100 });
    expect(state.units['showcase-galleon-hurt']).toMatchObject({ type: 'galleon', owner: 'player', health: 30 });
  });

  it('places a player frigate at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-frigate']).toMatchObject({ type: 'frigate', owner: 'player', health: 100 });
    expect(state.units['showcase-frigate-hurt']).toMatchObject({ type: 'frigate', owner: 'player', health: 30 });
  });

  it('places a player pirate frigate at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-frigate']).toMatchObject({ type: 'pirate_frigate', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-frigate-hurt']).toMatchObject({ type: 'pirate_frigate', owner: 'player', health: 30 });
  });

  it('places a player destroyer at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-destroyer']).toMatchObject({ type: 'destroyer', owner: 'player', health: 100 });
    expect(state.units['showcase-destroyer-hurt']).toMatchObject({ type: 'destroyer', owner: 'player', health: 30 });
  });

  it('places a player battleship at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-battleship']).toMatchObject({ type: 'battleship', owner: 'player', health: 100 });
    expect(state.units['showcase-battleship-hurt']).toMatchObject({ type: 'battleship', owner: 'player', health: 30 });
  });

  it('places a player steamship at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-steamship']).toMatchObject({ type: 'steamship', owner: 'player', health: 100 });
    expect(state.units['showcase-steamship-hurt']).toMatchObject({ type: 'steamship', owner: 'player', health: 30 });
  });

  it('places a player troop transport at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-troop-transport']).toMatchObject({ type: 'troop_transport', owner: 'player', health: 100 });
    expect(state.units['showcase-troop-transport-hurt']).toMatchObject({ type: 'troop_transport', owner: 'player', health: 30 });
  });

  it('places a player container ship at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-container-ship']).toMatchObject({ type: 'container_ship', owner: 'player', health: 100 });
    expect(state.units['showcase-container-ship-hurt']).toMatchObject({ type: 'container_ship', owner: 'player', health: 30 });
  });

  it('places a player carrier at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-carrier']).toMatchObject({ type: 'carrier', owner: 'player', health: 100 });
    expect(state.units['showcase-carrier-hurt']).toMatchObject({ type: 'carrier', owner: 'player', health: 30 });
  });

  it('places a player supercarrier at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-supercarrier']).toMatchObject({ type: 'supercarrier', owner: 'player', health: 100 });
    expect(state.units['showcase-supercarrier-hurt']).toMatchObject({ type: 'supercarrier', owner: 'player', health: 30 });
  });

  it('places a player cargo freighter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-cargo-freighter']).toMatchObject({ type: 'cargo_freighter', owner: 'player', health: 100 });
    expect(state.units['showcase-cargo-freighter-hurt']).toMatchObject({ type: 'cargo_freighter', owner: 'player', health: 30 });
  });

  it('places a player naval trader at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-naval-trader']).toMatchObject({ type: 'naval_trader', owner: 'player', health: 100 });
    expect(state.units['showcase-naval-trader-hurt']).toMatchObject({ type: 'naval_trader', owner: 'player', health: 30 });
  });

  it('places a player steamship trader at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-steamship-trader']).toMatchObject({ type: 'steamship_trader', owner: 'player', health: 100 });
    expect(state.units['showcase-steamship-trader-hurt']).toMatchObject({ type: 'steamship_trader', owner: 'player', health: 30 });
  });

  it('places a player transport at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-transport']).toMatchObject({ type: 'transport', owner: 'player', health: 100 });
    expect(state.units['showcase-transport-hurt']).toMatchObject({ type: 'transport', owner: 'player', health: 30 });
  });

  it('places a player autonomous frigate at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-autonomous-frigate']).toMatchObject({ type: 'autonomous_frigate', owner: 'player', health: 100 });
    expect(state.units['showcase-autonomous-frigate-hurt']).toMatchObject({ type: 'autonomous_frigate', owner: 'player', health: 30 });
  });

  it('places a player missile submarine at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-missile-submarine']).toMatchObject({ type: 'missile_submarine', owner: 'player', health: 100 });
    expect(state.units['showcase-missile-submarine-hurt']).toMatchObject({ type: 'missile_submarine', owner: 'player', health: 30 });
  });

  it('places a player missile cruiser at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-missile-cruiser']).toMatchObject({ type: 'missile_cruiser', owner: 'player', health: 100 });
    expect(state.units['showcase-missile-cruiser-hurt']).toMatchObject({ type: 'missile_cruiser', owner: 'player', health: 30 });
  });

  it('places a player pirate corsair at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-corsair']).toMatchObject({ type: 'pirate_corsair', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-corsair-hurt']).toMatchObject({ type: 'pirate_corsair', owner: 'player', health: 30 });
  });

  it('places a player pirate ironclad at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-ironclad']).toMatchObject({ type: 'pirate_ironclad', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-ironclad-hurt']).toMatchObject({ type: 'pirate_ironclad', owner: 'player', health: 30 });
  });

  it('places a player pirate fast attack craft at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-fast-attack-craft']).toMatchObject({ type: 'pirate_fast_attack_craft', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-fast-attack-craft-hurt']).toMatchObject({ type: 'pirate_fast_attack_craft', owner: 'player', health: 30 });
  });

  it('places a player pirate mothership at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-pirate-mothership']).toMatchObject({ type: 'pirate_mothership', owner: 'player', health: 100 });
    expect(state.units['showcase-pirate-mothership-hurt']).toMatchObject({ type: 'pirate_mothership', owner: 'player', health: 30 });
  });

  it('places a player wwii fighter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-wwii-fighter']).toMatchObject({ type: 'wwii_fighter', owner: 'player', health: 100 });
    expect(state.units['showcase-wwii-fighter-hurt']).toMatchObject({ type: 'wwii_fighter', owner: 'player', health: 30 });
  });

  it('places a player recon aircraft at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-recon-aircraft']).toMatchObject({ type: 'recon_aircraft', owner: 'player', health: 100 });
    expect(state.units['showcase-recon-aircraft-hurt']).toMatchObject({ type: 'recon_aircraft', owner: 'player', health: 30 });
  });

  it('places a player maritime patrol aircraft at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-maritime-patrol-aircraft']).toMatchObject({ type: 'maritime_patrol_aircraft', owner: 'player', health: 100 });
    expect(state.units['showcase-maritime-patrol-aircraft-hurt']).toMatchObject({ type: 'maritime_patrol_aircraft', owner: 'player', health: 30 });
  });

  it('places a player stealth bomber at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-stealth-bomber']).toMatchObject({ type: 'stealth_bomber', owner: 'player', health: 100 });
    expect(state.units['showcase-stealth-bomber-hurt']).toMatchObject({ type: 'stealth_bomber', owner: 'player', health: 30 });
  });

  it('places a player bomber at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-bomber']).toMatchObject({ type: 'bomber', owner: 'player', health: 100 });
    expect(state.units['showcase-bomber-hurt']).toMatchObject({ type: 'bomber', owner: 'player', health: 30 });
  });

  it('places a player jet fighter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-jet-fighter']).toMatchObject({ type: 'jet_fighter', owner: 'player', health: 100 });
    expect(state.units['showcase-jet-fighter-hurt']).toMatchObject({ type: 'jet_fighter', owner: 'player', health: 30 });
  });

  it('places a player naval strike aircraft at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-naval-strike-aircraft']).toMatchObject({ type: 'naval_strike_aircraft', owner: 'player', health: 100 });
    expect(state.units['showcase-naval-strike-aircraft-hurt']).toMatchObject({ type: 'naval_strike_aircraft', owner: 'player', health: 30 });
  });

  it('places a player air freighter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-air-freighter']).toMatchObject({ type: 'air_freighter', owner: 'player', health: 100 });
    expect(state.units['showcase-air-freighter-hurt']).toMatchObject({ type: 'air_freighter', owner: 'player', health: 30 });
  });

  it('places a player jet freighter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-jet-freighter']).toMatchObject({ type: 'jet_freighter', owner: 'player', health: 100 });
    expect(state.units['showcase-jet-freighter-hurt']).toMatchObject({ type: 'jet_freighter', owner: 'player', health: 30 });
  });

  it('places a player global air cargo at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-global-air-cargo']).toMatchObject({ type: 'global_air_cargo', owner: 'player', health: 100 });
    expect(state.units['showcase-global-air-cargo-hurt']).toMatchObject({ type: 'global_air_cargo', owner: 'player', health: 30 });
  });

  it('places a player combat drone at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-combat-drone']).toMatchObject({ type: 'combat_drone', owner: 'player', health: 100 });
    expect(state.units['showcase-combat-drone-hurt']).toMatchObject({ type: 'combat_drone', owner: 'player', health: 30 });
  });

  it('places a player freight convoy at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-freight-convoy']).toMatchObject({ type: 'freight_convoy', owner: 'player', health: 100 });
    expect(state.units['showcase-freight-convoy-hurt']).toMatchObject({ type: 'freight_convoy', owner: 'player', health: 30 });
  });

  it('places a player attack helicopter at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-attack-helicopter']).toMatchObject({ type: 'attack_helicopter', owner: 'player', health: 100 });
    expect(state.units['showcase-attack-helicopter-hurt']).toMatchObject({ type: 'attack_helicopter', owner: 'player', health: 30 });
  });

  it('places a player expedition at full health and a wounded one so the strip e2e can find their roots', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-expedition']).toMatchObject({ type: 'expedition', owner: 'player', health: 100 });
    expect(state.units['showcase-expedition-hurt']).toMatchObject({ type: 'expedition', owner: 'player', health: 30 });
  });

  it('places a player observation balloon so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-observation-balloon']).toMatchObject({ type: 'observation_balloon', owner: 'player', health: 100 });
  });

  it('places a player machine gunner so the strip e2e can find its root', () => {
    const state = buildScenario(fixtureValue(SCENARIOS['strip-units-showcase']));
    expect(state.units['showcase-machine-gunner']).toMatchObject({ type: 'machine_gunner', owner: 'player', health: 100 });
  });
});

describe('every scenario starts from a state the game can reach (#1995)', () => {
  // e2e and dev play these through real rounds, where the development oracle fails a round that ends inconsistent;
  // checking the built state here names a bad scenario without a browser.
  it.each(Object.keys(SCENARIOS))('%s', id => {
    const state = buildScenario(SCENARIOS[id]!);
    expect(formatGameStateViolations(collectGameStateViolations(state), id)).toBeNull();
  });
});

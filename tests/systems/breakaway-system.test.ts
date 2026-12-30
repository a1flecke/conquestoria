import { workingStateOf } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { createEmptyAutonomyCivState } from '@/core/autonomy-state';
import { EventBus, published } from '@/kernel/event-bus';
import {
  createBreakawayFromCity,
  getReabsorbQuote,
  getReunificationRate,
  processBreakawayTurn,
  REABSORB_GOLD_COST,
  REABSORB_RELATIONSHIP_MINIMUM,
  REUNIFICATION_BASE_PER_TURN,
  REUNIFICATION_GOLD_PER_POINT,
  REUNIFICATION_NEIGHBOUR_RADIUS,
  REUNIFICATION_OFFER_THRESHOLD,
  REUNIFICATION_PER_NEIGHBOUR,
  REUNIFICATION_WAR_LOSS,
  reconquerBreakawayCity,
  tryReabsorbBreakaway,
} from '@/systems/breakaway-system';
import { makeBreakawayFixture } from './helpers/breakaway-fixture';
import { owned, ownedDiplomacy } from '../helpers/owned-state';
import { assertCargoReciprocity } from '../helpers/save-state-invariants';

describe('breakaway-system', () => {
  it('turns an unresolved revolt into a breakaway civ with deterministic metadata', () => {
    const { state } = makeBreakawayFixture({ unrestLevel: 2, unrestTurns: 10, turn: 40 });

    const outcome = createBreakawayFromCity(state, 'city-border');
    const result = outcome.state;
    const spawned = Object.values(result.civilizations).find(c => c.breakaway?.originCityId === 'city-border');

    expect(outcome.events).toContainEqual({
      type: 'faction:breakaway-started',
      data: { cityId: 'city-border', oldOwner: 'player', breakawayId: spawned!.id },
    });
    expect(result.autonomyByCiv?.[spawned!.id]).toEqual(createEmptyAutonomyCivState());
    expect(Object.keys(result.autonomyByCiv ?? {}).sort()).toEqual(Object.keys(result.civilizations).sort());
    expect(fixtureValue(result.cities['city-border']).owner).toBe(spawned!.id);
    expect(spawned!.breakaway?.status).toBe('secession');
    expect(spawned!.breakaway?.establishesOnTurn).toBe(90);
    expect(fixtureValue(result.units['unit-player']).owner).toBe(spawned!.id);
    expect(fixtureValue(result.civilizations.player).units).not.toContain('unit-player');
    expect(fixtureValue(result.map.tiles['4,0']).owner).toBe(spawned!.id);
    expect(fixtureValue(result.map.tiles['4,1']).owner).toBe(spawned!.id);
  });

  it('promotes a surviving breakaway state into an established civilization after 50 turns', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 62 });
    const bus = new EventBus();
    const criticalEvents: string[] = [];
    const establishedEvents: string[] = [];
    bus.on('faction:critical-status', event => criticalEvents.push(event.cityId));
    bus.on('faction:breakaway-established', event => establishedEvents.push(event.civId));

    const result = published(bus, processBreakawayTurn(state));

    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.status).toBe('established');
    expect(establishedEvents).toEqual([breakawayId]);
    expect(criticalEvents).toEqual([]);
  });

  it('emits a recurring critical status while a breakaway secession is unresolved', () => {
    const { state, breakawayId, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20 });
    const bus = new EventBus();
    const events: Array<{ cityId: string; owner: string; status: string; breakawayId?: string }> = [];
    bus.on('faction:critical-status', event => events.push(event));

    published(bus, processBreakawayTurn(state));

    expect(events).toEqual([
      { cityId, owner: 'player', status: 'breakaway', breakawayId },
    ]);
  });

  it('a seceding city cannot be bought back before it is halfway to rejoining', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, relationship: 70, gold: 1000, reunification: 49 });
    expect(getReabsorbQuote(state, 'player', breakawayId)).toEqual({ ok: false, reason: 'not-ready' });
    expect(() => tryReabsorbBreakaway(state, 'player', breakawayId).state).toThrow(/not ready/i);
  });

  it('prices an offer by how far the seceding city still has to come', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 100, reunification: 60 });
    expect(getReabsorbQuote(state, 'player', breakawayId)).toEqual({ ok: false, reason: 'gold-too-low', cost: 40 * REUNIFICATION_GOLD_PER_POINT });
    const richer = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 250, reunification: 90 });
    expect(getReabsorbQuote(richer.state, 'player', richer.breakawayId)).toEqual({ ok: true, cost: 10 * REUNIFICATION_GOLD_PER_POINT });
  });

  it('an offer brings a seceding city home and charges the quoted price', () => {
    const { state, breakawayId, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 250, reunification: 60 });
    const player = { ...createEmptyAutonomyCivState(), posture: 'accelerated' as const };
    state.autonomyByCiv = { player, [breakawayId]: createEmptyAutonomyCivState() };
    owned(state.civilizations, 'player').governorAssignments = { [cityId]: true };
    owned(state.civilizations, 'player').governorAssignmentChangedTurn = { [cityId]: state.turn };

    const result = tryReabsorbBreakaway(state, 'player', breakawayId).state;
    expect(result.autonomyByCiv).toEqual({ player });
    expect(state.autonomyByCiv[breakawayId]).toEqual(createEmptyAutonomyCivState());

    expect(fixtureValue(result.cities[cityId]).owner).toBe('player');
    expect(fixtureValue(result.civilizations.player).gold).toBe(250 - 40 * REUNIFICATION_GOLD_PER_POINT);
    expect(fixtureValue(result.civilizations.player).cities).toContain(cityId);
    expect(result.civilizations.player?.governorAssignments?.[cityId]).toBeUndefined();
    expect(result.civilizations.player?.governorAssignmentChangedTurn?.[cityId]).toBeUndefined();
    expect(result.civilizations[breakawayId]).toBeUndefined();
    expect(fixtureValue(result.units['unit-breakaway']).owner).toBe('player');
    expect(fixtureValue(result.civilizations.player).units).toContain('unit-breakaway');
    expect(fixtureValue(result.map.tiles['4,0']).owner).toBe('player');
    expect(fixtureValue(result.map.tiles['4,1']).owner).toBe('player');
  });

  it('an established breakaway needs relations peace alone can reach, plus gold', () => {
    const low = makeBreakawayFixture({ breakawayStartedTurn: 12, established: true, relationship: REABSORB_RELATIONSHIP_MINIMUM - 1, gold: 1000 });
    expect(getReabsorbQuote(low.state, 'player', low.breakawayId)).toEqual({ ok: false, reason: 'relationship-too-low' });
    const ready = makeBreakawayFixture({ breakawayStartedTurn: 12, established: true, relationship: REABSORB_RELATIONSHIP_MINIMUM, gold: 250 });
    expect(getReabsorbQuote(ready.state, 'player', ready.breakawayId)).toEqual({ ok: true, cost: REABSORB_GOLD_COST });
    // +30 is the ceiling of ordinary relationship drift: the old 50 could never be reached.
    expect(REABSORB_RELATIONSHIP_MINIMUM).toBeLessThanOrEqual(30);
  });

  it('refuses an offer while at war with the breakaway', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 1000, reunification: 80 });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [breakawayId];
    expect(getReabsorbQuote(state, 'player', breakawayId)).toEqual({ ok: false, reason: 'at-war' });

    const reverseWar = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 1000, reunification: 80 });
    ownedDiplomacy(owned(reverseWar.state.civilizations, reverseWar.breakawayId)).atWarWith = ['player'];
    expect(getReabsorbQuote(reverseWar.state, 'player', reverseWar.breakawayId)).toEqual({ ok: false, reason: 'at-war' });
  });

  it('refuses an offer when the origin owner or breakaway is eliminated', () => {
    const elimOwner = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 1000, reunification: 80 });
    owned(elimOwner.state.civilizations, 'player').isEliminated = true;
    expect(getReabsorbQuote(elimOwner.state, 'player', elimOwner.breakawayId)).toEqual({ ok: false, reason: 'not-a-breakaway' });

    const elimBreakaway = makeBreakawayFixture({ breakawayStartedTurn: 12, gold: 1000, reunification: 80 });
    owned(elimBreakaway.state.civilizations, elimBreakaway.breakawayId).isEliminated = true;
    expect(getReabsorbQuote(elimBreakaway.state, 'player', elimBreakaway.breakawayId)).toEqual({ ok: false, reason: 'not-a-breakaway' });
  });

  it('rejects reabsorption attempts from civs other than the origin owner', () => {
    const { state, breakawayId } = makeBreakawayFixture({
      breakawayStartedTurn: 12,
      relationship: 70,
      gold: 250,
      includeThirdCiv: true,
      reunification: 80,
    });

    expect(() => tryReabsorbBreakaway(state, 'outsider', breakawayId).state).toThrow(/broke away from/i);
  });

  it('reapplies instability pressure after reconquest instead of restoring a fully stable city', () => {
    const { state, breakawayId } = makeBreakawayFixture({ established: false, breakawayStartedTurn: 12 });

    const result = reconquerBreakawayCity(state, 'player', breakawayId, 'city-border');

    expect(fixtureValue(result.cities['city-border']).owner).toBe('player');
    expect(fixtureValue(result.cities['city-border']).unrestLevel).toBeGreaterThan(0);
  });

  it('spawned breakaway civ inherits lastSeen snapshots from the previous owner', () => {
    const { state } = makeBreakawayFixture({ unrestLevel: 2, unrestTurns: 10, turn: 40 });

    // Plant a lastSeen snapshot on the player at tile '3,0' (plains in the fixture map)
    owned(owned(state.civilizations, 'player'), 'visibility').lastSeen = {
      '3,0': {
        coord: { q: 3, r: 0 },
        terrain: 'plains',
        elevation: 'lowland',
        resource: null,
        improvement: 'none',
        improvementTurnsLeft: 0,
        owner: 'player',
        hasRiver: false,
        wonder: null,
      },
    };

    const result = createBreakawayFromCity(state, 'city-border').state;
    const spawned = Object.values(result.civilizations).find(c => c.breakaway?.originCityId === 'city-border');

    expect(spawned!.visibility.lastSeen?.['3,0']?.terrain).toBe('plains');
  });
});

// Reabsorbing a breakaway needed relationship 50 while the breakaway starts at -80 and peace alone stops at +30, so
// no one ever did it. A seceding city now has a reunification race: it grows with peace and the origin owner's cities
// nearby, falls in war, opens an offer at halfway and votes to come home at 100.
describe('the reunification race', () => {
  it('grows each turn of peace, faster with the origin owner\'s cities nearby', () => {
    // The fixture's capital is 4 tiles from the seceding city.
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20 });
    expect(getReunificationRate(state, breakawayId)).toEqual({ perTurn: REUNIFICATION_BASE_PER_TURN + REUNIFICATION_PER_NEIGHBOUR, nearbyCities: 1, atWar: false });

    const result = processBreakawayTurn(state).state;
    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.reunification).toBe(REUNIFICATION_BASE_PER_TURN + REUNIFICATION_PER_NEIGHBOUR);
  });

  it('a capital too far away adds nothing', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20 });
    state.cities['city-capital'] = { ...fixtureValue(state.cities['city-capital']), position: { q: 0, r: REUNIFICATION_NEIGHBOUR_RADIUS + 5 } };
    expect(getReunificationRate(state, breakawayId)?.perTurn).toBe(REUNIFICATION_BASE_PER_TURN);
  });

  it('falls during a war, and never below zero', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20, reunification: 15 });
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [breakawayId];
    ownedDiplomacy(owned(state.civilizations, breakawayId)).atWarWith = ['player'];

    const once = processBreakawayTurn(state).state;
    expect(fixtureValue(once.civilizations[breakawayId]).breakaway?.reunification).toBe(15 - REUNIFICATION_WAR_LOSS);
    const twice = processBreakawayTurn(once).state;
    expect(fixtureValue(twice.civilizations[breakawayId]).breakaway?.reunification).toBe(0);
  });

  it('peace alone does not bring the city home inside the 50-turn window', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 12 });
    state.cities['city-capital'] = { ...fixtureValue(state.cities['city-capital']), position: { q: 0, r: REUNIFICATION_NEIGHBOUR_RADIUS + 5 } };
    let next = state;
    for (let turn = 12; turn < 62; turn++) next = workingStateOf(processBreakawayTurn({ ...next, turn }).state);
    expect(fixtureValue(next.civilizations[breakawayId]).breakaway?.reunification).toBeLessThan(100);
    expect(fixtureValue(next.cities['city-border']).owner).toBe(breakawayId);
  });

  it('announces once when it passes halfway, with the price of an offer', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20, reunification: REUNIFICATION_OFFER_THRESHOLD - 1 });
    const bus = new EventBus();
    const ready: Array<{ offerCost: number }> = [];
    bus.on('faction:reunification-ready', event => ready.push(event));

    const once = published(bus, processBreakawayTurn(state));
    published(bus, processBreakawayTurn({ ...once, turn: 21 }));

    const meter = fixtureValue(once.civilizations[breakawayId]).breakaway!.reunification!;
    expect(ready).toEqual([expect.objectContaining({ breakawayId, originOwnerId: 'player', offerCost: (100 - meter) * REUNIFICATION_GOLD_PER_POINT })]);
  });

  it('at 100 the city votes to rejoin, free of charge', () => {
    const { state, breakawayId, cityId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 20, reunification: 99, gold: 7 });
    const bus = new EventBus();
    const reabsorbed: Array<{ how: string }> = [];
    bus.on('faction:breakaway-reabsorbed', event => reabsorbed.push(event));

    const result = published(bus, processBreakawayTurn(state));

    expect(fixtureValue(result.cities[cityId]).owner).toBe('player');
    expect(result.civilizations[breakawayId]).toBeUndefined();
    expect(fixtureValue(result.civilizations.player).gold).toBe(7);
    expect(reabsorbed).toEqual([{ civId: breakawayId, ownerId: 'player', cityId, how: 'vote' }]);
  });

  it('stops for good once the breakaway is established', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 30, established: true, reunification: 40 });
    const result = processBreakawayTurn(state).state;
    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.reunification).toBe(40);
    expect(getReunificationRate(result, breakawayId)).toBeNull();
  });

  it('skips eliminated breakaway civilizations in getReunificationRate and processBreakawayTurn', () => {
    const { state, breakawayId } = makeBreakawayFixture({ breakawayStartedTurn: 12, turn: 62, reunification: 99 });
    owned(state.civilizations, breakawayId).isEliminated = true;
    const bus = new EventBus();
    const events: string[] = [];
    bus.on('faction:breakaway-established', e => events.push(e.civId));
    bus.on('faction:breakaway-reabsorbed', e => events.push(e.civId));

    expect(getReunificationRate(state, breakawayId)).toBeNull();
    const result = published(bus, processBreakawayTurn(state));
    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.status).toBe('secession');
    expect(fixtureValue(result.civilizations[breakawayId]).breakaway?.reunification).toBe(99);
    expect(events).toEqual([]);
  });

  it('preserves transport cargo reciprocity when a loyal spy is embarked in seceding territory and releases transferred caravan commitments', () => {
    const { state } = makeBreakawayFixture({ unrestLevel: 2, unrestTurns: 10, turn: 40 });
    // Put a transport carrying a loyal spy and a regular warrior on a tile inside city-border's territory,
    // plus a caravan committed to an active trade route.
    state.units['transport-loyal'] = {
      ...fixtureValue(state.units['unit-player']),
      id: 'transport-loyal',
      type: 'transport',
      position: { q: 4, r: 1 },
      cargoUnitIds: ['spy-loyal', 'warrior-cargo'],
    };
    state.units['spy-loyal'] = {
      ...fixtureValue(state.units['unit-player']),
      id: 'spy-loyal',
      type: 'spy_agent',
      position: { q: 4, r: 1 },
      transportId: 'transport-loyal',
    };
    state.units['warrior-cargo'] = {
      ...fixtureValue(state.units['unit-player']),
      id: 'warrior-cargo',
      type: 'warrior',
      position: { q: 4, r: 1 },
      transportId: 'transport-loyal',
    };
    state.units['caravan-seceded'] = {
      ...fixtureValue(state.units['unit-player']),
      id: 'caravan-seceded',
      type: 'caravan',
      position: { q: 4, r: 0 },
      committedToRouteId: 'route-1',
    };
    owned(state.civilizations, 'player').units.push('transport-loyal', 'spy-loyal', 'warrior-cargo', 'caravan-seceded');
    state.marketplace = {
      ...(state.marketplace ?? { prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, purchasedResources: [] }),
      tradeRoutes: [{
        id: 'route-1',
        fromCityId: 'city-capital',
        toCityId: 'city-border',
        goldPerTrip: 10,
        turnsPerTrip: 2,
      }],
    };

    const result = createBreakawayFromCity(state, 'city-border').state;
    const spawned = Object.values(result.civilizations).find(c => c.breakaway?.originCityId === 'city-border')!;

    // Transport and all its cargo stay with 'player' so cargo reciprocity holds.
    expect(fixtureValue(result.units['transport-loyal']).owner).toBe('player');
    expect(fixtureValue(result.units['spy-loyal']).owner).toBe('player');
    expect(fixtureValue(result.units['warrior-cargo']).owner).toBe('player');
    assertCargoReciprocity(result);

    // Transferred caravan transfers cleanly without retaining the old owner's route commitment.
    expect(fixtureValue(result.units['caravan-seceded']).owner).toBe(spawned.id);
    expect(fixtureValue(result.units['caravan-seceded']).committedToRouteId).toBeUndefined();
  });

  it('rejects non-finite reunification meters and owner gold in getReabsorbQuote', async () => {
    const { tryReabsorbBreakaway } = await import('@/systems/breakaway-system');
    const state = createBreakawayFromCity(makeBreakawayFixture({ unrestLevel: 2, unrestTurns: 10, turn: 40 }).state, 'city-border').state;
    const spawned = Object.values(state.civilizations).find(c => c.breakaway?.originCityId === 'city-border')!;
    const nanMeter = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...state.civilizations.player!, gold: 500 },
        [spawned.id]: { ...spawned, breakaway: { ...spawned.breakaway!, reunification: Number.NaN } },
      },
    };
    expect(getReabsorbQuote(nanMeter, 'player', spawned.id)).toEqual({ ok: false, reason: 'not-ready' });

    const nanGold = {
      ...state,
      civilizations: {
        ...state.civilizations,
        player: { ...state.civilizations.player!, gold: Number.NaN },
        [spawned.id]: { ...spawned, breakaway: { ...spawned.breakaway!, reunification: 80 } },
      },
    };
    expect(getReabsorbQuote(nanGold, 'player', spawned.id)).toEqual({ ok: false, reason: 'gold-too-low', cost: 80 });
    expect(() => tryReabsorbBreakaway(nanGold, 'player', spawned.id).state).toThrow('You cannot afford the offer.');
  });
});


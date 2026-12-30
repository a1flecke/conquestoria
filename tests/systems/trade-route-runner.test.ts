import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf } from '@/kernel/immutability';
import { describe, expect, it } from 'vitest';
import type { GameState } from '@/core/types';
import { EventBus, published } from '@/kernel/event-bus';
import { applyCitySiegeOutcome } from '@/systems/city-siege-outcome';
import { advanceRouteRunners } from '@/domain/economy/trade-route-runner.turn';
import { getTradeRouteQuote, getRouteOperatingStatus, settleTradeRouteForCiv } from '@/domain/economy/trade-route-economy.queries';
import { getTradeRouteEligibility } from '@/domain/economy/trade-route-contract.queries';
import { getRouteLegRounds } from '@/domain/economy/trade-route-travel.queries';
import { applyRouteControl, getRouteControlOptions } from '@/domain/economy/trade-route-lifecycle.commands';
import { completeRouteLeg } from '@/domain/economy/trade-route-runner.turn';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

/**
 * #1502 MR05: ordinary routes run indefinitely and can be changed honestly.
 *
 * The fixture is a five-hex flat corridor between two cities of one civilization, with a trader
 * whose per-round allowance the test supplies exactly as the per-owner-turn reset would.
 */
function makeState(overrides: {
  movement?: number;
  caravanPosition?: { q: number; r: number };
  direction?: 'positioning' | 'outbound' | 'inbound';
  route?: Record<string, unknown>;
  secondTrader?: boolean;
  currentPlayer?: string;
} = {}): WorkingState {
  const {
    movement = 3,
    caravanPosition = { q: 0, r: 0 },
    direction = 'outbound',
    route = {},
    secondTrader = false,
    currentPlayer = 'alpha',
  } = overrides;

  const tiles: Record<string, unknown> = {};
  for (let q = 0; q < 5; q++) {
    // Two rows, so a detour around a blocked tile exists (MR05b).
    for (let r = 0; r < 2; r++) {
      tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', improvementTurnsLeft: 0, hasRiver: false, wonder: null, owner: 'alpha',
      };
    }
  }
  const visibility = { tiles: Object.fromEntries(Object.keys(tiles).map(key => [key, 'fog'])), fogMap: {} };

  const traders: Record<string, unknown> = {
    'trader-1': {
      id: 'trader-1', type: 'caravan', owner: 'alpha', position: caravanPosition,
      health: 100, movementPointsLeft: movement, hasActed: true, hasMoved: false, skippedTurn: false, isResting: false,
      committedToRouteId: 'route-1', routeDirection: direction,
    },
  };
  if (secondTrader) {
    traders['trader-2'] = {
      id: 'trader-2', type: 'caravan', owner: 'alpha', position: { q: 0, r: 0 },
      health: 100, movementPointsLeft: movement, hasActed: false, hasMoved: false, skippedTurn: false, isResting: false,
    };
  }

  return {
    turn: 7, era: 1, currentPlayer,
    map: { tiles, width: 5, height: 2, wrapsHorizontally: false, rivers: [] },
    idCounters: { nextUnitId: 10, nextCityId: 10, nextCampId: 10, nextQuestId: 10, nextRouteId: 2 },
    marketplace: {
      prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0, purchasedResources: [],
      tradeRoutes: [{
        id: 'route-1', fromCityId: 'alpha-city', toCityId: 'alpha-port',
        goldPerTrip: 12, turnsPerTrip: 4, serviceRoundsRemaining: 8, ...route,
      } as never],
    },
    civilizations: {
      alpha: {
        id: 'alpha', name: 'Alpha', color: '#00f', civType: 'generic', gold: 0,
        cities: ['alpha-city', 'alpha-port'], units: secondTrader ? ['trader-1', 'trader-2'] : ['trader-1'],
        techState: { completed: ['trade-routes'], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        knownCivilizations: [], visibility,
      },
      beta: {
        id: 'beta', name: 'Beta', color: '#f00', civType: 'generic', gold: 0,
        cities: [], units: [],
        techState: { completed: [], currentResearch: null, researchQueue: [], researchProgress: 0, trackPriorities: {} },
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0,
          vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        knownCivilizations: [], visibility,
      },
    },
    cities: {
      'alpha-city': { id: 'alpha-city', name: 'Alphaville', owner: 'alpha', position: { q: 0, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
      'alpha-port': { id: 'alpha-port', name: 'Alphaport', owner: 'alpha', position: { q: 4, r: 0 }, ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [] },
    },
    units: traders,
    barbarianCamps: {}, minorCivs: {}, espionage: {}, pendingEvents: {}, tribalVillages: {},
    discoveredWonders: {}, wonderDiscoverers: {},
    legendaryWonderHistory: { destroyedStrongholds: [], discoveredSites: [] },
    legendaryWonderIntel: {}, legendaryWonderProjects: {},
    settings: { mapSize: 'small', opponentCount: 1, advisorsEnabled: {}, councilTalkLevel: 'normal' },
  } as unknown as WorkingState;
}

/** The per-owner-turn movement reset the turn loop performs before the runner runs. */
function withResetAllowance(state: GameState, movement = 3): GameState {
  return {
    ...state,
    units: Object.fromEntries(Object.entries(state.units).map(([id, unit]) => [
      id,
      unit.committedToRouteId ? { ...unit, movementPointsLeft: movement, hasActed: true } : unit,
    ])),
  };
}

/** Runs rounds until the trader reaches `targetCityId`, returning the state and the round count. */
function walkUntilArrival(state: GameState, targetCityId: string, maxRounds = 20): { state: GameState; rounds: number } {
  let current = state;
  for (let rounds = 1; rounds <= maxRounds; rounds++) {
    current = advanceRouteRunners(withResetAllowance({ ...current, turn: current.turn + 1 }), new EventBus());
    const caravan = current.units['trader-1']!;
    const target = current.cities[targetCityId]!;
    if (caravan.position.q === target.position.q && caravan.position.r === target.position.r) {
      return { state: current, rounds };
    }
  }
  throw new Error(`trader never reached ${targetCityId}`);
}

describe('#1502 MR05 — travel matches the quote, and the trader repeats', () => {
  it('walks its whole leg in the quoted number of rounds', () => {
    const state = makeState();
    const quote = getTradeRouteQuote(state, {
      caravanUnitId: 'trader-1',
      originCityId: 'alpha-city',
      toCityId: 'alpha-port',
    })!;
    // Four flat hexes, three movement: three hexes in the first round, the last one in the second.
    expect(quote.legRounds).toBe(2);

    const { rounds } = walkUntilArrival(state, 'alpha-port');

    expect(rounds).toBe(quote.legRounds);
  });

  it('takes more rounds over rough ground, exactly as the quote prices it', () => {
    const rough = makeState();
    // Rough ground the detour cannot beat: mountains on the direct row, and no cheaper way round.
    owned(rough, 'map').tiles['1,0'] = { ...rough.map.tiles['1,0'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['2,0'] = { ...rough.map.tiles['2,0'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['3,0'] = { ...rough.map.tiles['3,0'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['0,1'] = { ...rough.map.tiles['0,1'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['1,1'] = { ...rough.map.tiles['1,1'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['2,1'] = { ...rough.map.tiles['2,1'], terrain: 'mountain' } as never;
    owned(rough, 'map').tiles['3,1'] = { ...rough.map.tiles['3,1'], terrain: 'mountain' } as never;
    const flatQuote = getTradeRouteQuote(makeState(), {
      caravanUnitId: 'trader-1',
      originCityId: 'alpha-city',
      toCityId: 'alpha-port',
    })!;
    const quote = getTradeRouteQuote(rough, {
      caravanUnitId: 'trader-1',
      originCityId: 'alpha-city',
      toCityId: 'alpha-port',
    })!;

    const { rounds } = walkUntilArrival(rough, 'alpha-port');

    expect(quote.legRounds).toBeGreaterThan(flatQuote.legRounds);
    expect(rounds).toBe(quote.legRounds);
  });

  it('keeps the same trader and route across many complete round trips', () => {
    let state = makeState({ movement: 2 });
    let paidRounds = 0;

    for (let trip = 0; trip < 3; trip++) {
      const outbound = walkUntilArrival(state, 'alpha-port');
      state = workingStateOf(outbound.state);
      const inbound = walkUntilArrival(state, 'alpha-city');
      state = workingStateOf(inbound.state);

      expect(state.units['trader-1']?.id).toBe('trader-1');
      expect(state.marketplace!.tradeRoutes).toHaveLength(1);
      paidRounds += outbound.rounds + inbound.rounds;
    }

    // Every round of travel was a payable round: the route never expired and never needed retraining.
    expect(paidRounds).toBeGreaterThan(0);
    expect(state.units['trader-1']!.committedToRouteId).toBe('route-1');
  });

  it('preserves the same next step across a save/reload of the running route', () => {
    const state = makeState({ movement: 2 });
    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;

    const fromLive = advanceRouteRunners(withResetAllowance(state), new EventBus());
    const fromSave = advanceRouteRunners(withResetAllowance(reloaded), new EventBus());

    expect(fromSave.units['trader-1']!.position).toEqual(fromLive.units['trader-1']!.position);
    expect(fromSave.marketplace!.tradeRoutes[0]!.lastProgressTurn).toBe(fromLive.marketplace!.tradeRoutes[0]!.lastProgressTurn);
  });

  it('rejects a committed runner with non-finite health in getRouteRunner and getRouteOperatingStatus', async () => {
    const { getRouteRunner } = await import('@/domain/economy/trade-route-runner.turn');
    const state = makeState();
    owned(state.units, 'trader-1').health = Number.POSITIVE_INFINITY;
    expect(getRouteRunner(state, 'route-1')).toBeNull();
    expect(getRouteOperatingStatus(state, 'route-1')).toMatchObject({ paying: false, reason: 'no-trader' });
  });
});

describe('#1502 MR05 — pause, resume and cancel-and-return', () => {
  it('holds the trader and earns nothing while paused, and resumes where it stopped', () => {
    const paused = applyRouteControl(makeState(), 'route-1', 'pause', 'alpha');
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;

    const held = advanceRouteRunners(withResetAllowance(paused.state), new EventBus());
    expect(held.units['trader-1']!.position).toEqual({ q: 0, r: 0 });
    expect(held.marketplace!.tradeRoutes[0]!.lastProgressTurn).toBeUndefined();
    expect(getRouteOperatingStatus(held, 'route-1').reason).toBe('paused');
    expect(settleTradeRouteForCiv(held, 'alpha').paid).toBe(0);

    const resumed = applyRouteControl(held, 'route-1', 'resume', 'alpha');
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    const moved = advanceRouteRunners(withResetAllowance(resumed.state), new EventBus());
    expect(moved.units['trader-1']!.position.q).toBeGreaterThan(0);
  });

  it('refuses a repeated pause and a resume that is not paused', () => {
    const paused = applyRouteControl(makeState(), 'route-1', 'pause', 'alpha');
    if (!paused.ok) throw new Error('pause refused');

    const again = applyRouteControl(paused.state, 'route-1', 'pause', 'alpha');
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.reason).toBe('already-paused');

    const resume = applyRouteControl(makeState(), 'route-1', 'resume', 'alpha');
    expect(resume.ok).toBe(false);
    if (resume.ok) return;
    expect(resume.reason).toBe('not-paused');
  });

  it('keeps the origin slot occupied until the cancelled trader is actually home', () => {
    const cancelled = applyRouteControl(makeState({ secondTrader: true }), 'route-1', 'cancel-and-return', 'alpha');
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;

    // Commerce stops at once and the trader turns for home, but the route (and its slot) stays.
    expect(cancelled.state.units['trader-1']!.routeDirection).toBe('inbound');
    expect(cancelled.state.marketplace!.tradeRoutes).toHaveLength(1);
    expect(getRouteOperatingStatus(cancelled.state, 'route-1').paying).toBe(false);
    const blockedAssignment = getTradeRouteEligibility(cancelled.state, {
      caravanUnitId: 'trader-2', toCityId: 'alpha-port', actingCivId: 'alpha',
    });
    expect(blockedAssignment.ok).toBe(false);

    const home = walkUntilArrival(cancelled.state, 'alpha-city').state;

    // Home at last: the route ends, the slot frees and the trader can be reassigned.
    expect(home.marketplace!.tradeRoutes).toHaveLength(0);
    expect(home.units['trader-1']!.committedToRouteId).toBeUndefined();
    expect(home.units['trader-1']!.routeDirection).toBeUndefined();
    const freedAssignment = getTradeRouteEligibility(home, {
      caravanUnitId: 'trader-2', toCityId: 'alpha-port', actingCivId: 'alpha',
    });
    expect(freedAssignment.ok).toBe(true);
  });

  it('refuses every control off-turn and for a route another civilization owns', () => {
    const offTurn = getRouteControlOptions(makeState({ currentPlayer: 'beta' }), 'route-1', 'alpha');
    expect(offTurn.every(option => !option.enabled && option.reason === 'not-your-turn')).toBe(true);

    const foreign = getRouteControlOptions(makeState(), 'route-1', 'beta');
    expect(foreign.every(option => !option.enabled && option.reason === 'not-owner')).toBe(true);

    const missing = applyRouteControl(makeState(), 'route-9', 'pause', 'alpha');
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.reason).toBe('route-missing');
  });
});

/** A foreign unit parked on a tile — the obstruction a detour has to work around. */
function parkForeignUnit(state: GameState, id: string, at: { q: number; r: number }): WorkingState {
  return workingStateOf({
    ...state,
    units: {
      ...state.units,
      [id]: {
        id, type: 'warrior', owner: 'beta', position: { ...at },
        health: 100, movementPointsLeft: 0, hasActed: true, hasMoved: false, skippedTurn: false, isResting: false,
      } as never,
    },
  });
}

function caravanPosition(state: GameState): { q: number; r: number } {
  return { ...state.units['trader-1']!.position };
}

describe('#1502 MR05b — a lost endpoint ends the route honestly', () => {
  it('stops service at destruction and releases the trader on its first arrival home', () => {
    const base = makeState({ caravanPosition: { q: 1, r: 0 }, movement: 1 });
    const bus = new EventBus();
    const events: object[] = [];
    bus.on('trade:route-delivered', event => events.push(event));
    bus.on('trade:route-ended', event => events.push(event));
    expect(getRouteOperatingStatus(base, 'route-1').paying).toBe(true);

    const state = published(bus, applyCitySiegeOutcome(base, 'alpha-port', {
      hpLost: 100, newHp: 0, outcome: 'destroyed', goldLost: 0,
    }));
    expect(state.cities['alpha-port']).toBeUndefined();
    expect.soft(getRouteOperatingStatus(state, 'route-1')).toMatchObject({ paying: false, reason: 'endpoint-lost' });
    expect(state.units['trader-1']!.committedToRouteId).toBe('route-1');
    expect(events).toEqual([]);

    const home = advanceRouteRunners(withResetAllowance(state, 1), bus);

    expect.soft(events).toEqual([{
      routeId: 'route-1', fromCityId: 'alpha-city', toCityId: 'alpha-port', reason: 'endpoint-lost',
    }]);
    expect(home.marketplace!.tradeRoutes).toHaveLength(0);
    expect(home.units['trader-1']!.committedToRouteId).toBeUndefined();
    expect(home.units['trader-1']!.position).toEqual(home.cities['alpha-city']!.position);
  });

  it('ends the route when the destination changes hands, even though the city still stands', () => {
    const base = makeState({ caravanPosition: { q: 2, r: 0 }, movement: 1 });
    // A domestic route's destination captured by somebody else is no longer this route's endpoint.
    const state = {
      ...base,
      cities: { ...base.cities, 'alpha-port': { ...base.cities['alpha-port']!, owner: 'beta' } },
    } as GameState;

    const planned = advanceRouteRunners(withResetAllowance(state, 1), new EventBus());

    expect(planned.marketplace!.tradeRoutes[0]!.endpointLost).toBe(true);
    expect(getRouteOperatingStatus(planned, 'route-1').paying).toBe(false);
    const home = advanceRouteRunners(withResetAllowance({ ...planned, turn: planned.turn + 1 }, 1), new EventBus());
    expect(home.marketplace!.tradeRoutes).toHaveLength(0);
  });

  it('recovers a stranded trader to its nearest known home, physically, when the origin is lost', () => {
    const base = makeState({ caravanPosition: { q: 2, r: 0 }, direction: 'inbound', movement: 1 });
    // The origin is razed; the civilization's other city is two steps away over land.
    const state = {
      ...base,
      cities: {
        ...base.cities,
        'alpha-fort': {
          id: 'alpha-fort', name: 'Fort', owner: 'alpha', position: { q: 0, r: 1 },
          ownedTiles: [], workedTiles: [], buildings: [], productionQueue: [],
        } as never,
      },
      civilizations: {
        ...base.civilizations,
        alpha: { ...base.civilizations['alpha']!, cities: ['alpha-port', 'alpha-fort'] },
      },
    } as GameState;
    delete (state.cities as Record<string, unknown>)['alpha-city'];

    const walking = advanceRouteRunners(withResetAllowance(state, 1), new EventBus());
    const route = walking.marketplace!.tradeRoutes[0]!;
    expect(route.returnHomeCityId).toBe('alpha-fort');
    expect(caravanPosition(walking)).toEqual({ q: 1, r: 0 });
    expect(completeRouteLeg(walking, route.id, 'trader-1')).toBe(walking);

    const arrived = advanceRouteRunners(withResetAllowance({ ...walking, turn: walking.turn + 1 }, 1), new EventBus());

    // Recovered: the trader walked to the alternative home and the route ended there — no teleport.
    expect(caravanPosition(arrived)).toEqual({ q: 0, r: 1 });
    expect(arrived.marketplace!.tradeRoutes).toHaveLength(0);
    expect(arrived.units['trader-1']!.committedToRouteId).toBeUndefined();
  });

  it('finishes recovery at the original home if it is owned again after the alternate home is destroyed', () => {
    const state = makeState({
      caravanPosition: { q: 1, r: 0 }, movement: 1, direction: 'inbound',
      route: { returnHomeCityId: 'destroyed-alternate' },
    });
    const bus = new EventBus();
    const ended: string[] = [];
    bus.on('trade:route-ended', event => ended.push(event.routeId));

    const home = advanceRouteRunners(withResetAllowance(state, 1), bus);

    expect(caravanPosition(home)).toEqual({ q: 0, r: 0 });
    expect(home.marketplace!.tradeRoutes).toHaveLength(0);
    expect(home.units['trader-1']!.committedToRouteId).toBeUndefined();
    expect(ended).toEqual(['route-1']);
  });

  it('holds a trader whose origin is lost and has no reachable alternative home', () => {
    const base = makeState({ caravanPosition: { q: 1, r: 0 }, direction: 'inbound' });
    // A foreign route whose partner city is its only destination: with the origin razed there is no
    // home of the trader's own civilization left to return to.
    const state = {
      ...base,
      marketplace: {
        ...base.marketplace!,
        tradeRoutes: [{ ...base.marketplace!.tradeRoutes[0]!, foreignCivId: 'beta' }],
      },
      cities: {
        ...base.cities,
        'alpha-port': { ...base.cities['alpha-port']!, owner: 'beta' },
      },
      civilizations: { ...base.civilizations, alpha: { ...base.civilizations['alpha']!, cities: [] } },
    } as GameState;
    delete (state.cities as Record<string, unknown>)['alpha-city'];

    const held = advanceRouteRunners(withResetAllowance(state), new EventBus());

    expect(caravanPosition(held)).toEqual({ q: 1, r: 0 });
    expect(held.marketplace!.tradeRoutes).toHaveLength(1);
    expect(settleTradeRouteForCiv(held, 'alpha').paid).toBe(0);
  });
});

describe('#1502 MR05b — a bounded detour allowance', () => {
  it('routes around a foreign unit on the committed path and charges a detour round', () => {
    const state = parkForeignUnit(makeState({ movement: 3 }), 'beta-guard', { q: 1, r: 0 });

    const moved = advanceRouteRunners(withResetAllowance(state), new EventBus());

    expect(caravanPosition(moved)).not.toEqual({ q: 0, r: 0 });
    expect(caravanPosition(moved)).not.toEqual({ q: 1, r: 0 });
    expect(moved.marketplace!.tradeRoutes[0]!.detourRoundsUsed).toBe(1);
  });

  it('waits once the leg has spent its whole detour allowance, and pays nothing', () => {
    const base = parkForeignUnit(makeState({ movement: 3 }), 'beta-guard', { q: 1, r: 0 });
    // The leg has already spent the whole allowance: the obstruction may no longer be routed around.
    // The route's last progress was a previous round, so this round earns nothing either.
    const state = {
      ...base,
      marketplace: {
        ...base.marketplace!,
        tradeRoutes: [{ ...base.marketplace!.tradeRoutes[0]!, detourRoundsUsed: 3, lastProgressTurn: base.turn - 1 }],
      },
    } as GameState;

    const held = advanceRouteRunners(withResetAllowance(state), new EventBus());

    expect(caravanPosition(held)).toEqual({ q: 0, r: 0 });
    expect(held.marketplace!.tradeRoutes[0]!.detourRoundsUsed).toBe(3);
    expect(settleTradeRouteForCiv(held, 'alpha').paid).toBe(0);
  });

  it('keeps the spent detour allowance across a save/reload instead of refreshing it', () => {
    const base = parkForeignUnit(makeState({ movement: 3 }), 'beta-guard', { q: 1, r: 0 });
    const state = {
      ...base,
      marketplace: {
        ...base.marketplace!,
        tradeRoutes: [{ ...base.marketplace!.tradeRoutes[0]!, detourRoundsUsed: 3 }],
      },
    } as GameState;
    const reloaded = JSON.parse(JSON.stringify(state)) as GameState;
    expect(reloaded.marketplace!.tradeRoutes[0]!.detourRoundsUsed).toBe(3);

    const fromLive = advanceRouteRunners(withResetAllowance(state), new EventBus());
    const fromSave = advanceRouteRunners(withResetAllowance(reloaded), new EventBus());

    expect(caravanPosition(fromSave)).toEqual(caravanPosition(fromLive));
    expect(caravanPosition(fromSave)).toEqual({ q: 0, r: 0 });
  });

  it('holds, with the blocked reason, when there is no way around at all', () => {
    // A wall across the corridor: the next step and every detour tile are held by foreign units.
    // `lastProgressTurn` from the previous round is what lets the settlement recognise the missed
    // service as `blocked` (a route with no progress record yet is treated as operating).
    let state = parkForeignUnit(makeState({ movement: 3, route: { lastProgressTurn: 6 } }), 'beta-guard', { q: 1, r: 0 });
    state = parkForeignUnit(state, 'beta-guard-2', { q: 0, r: 1 });
    state = parkForeignUnit(state, 'beta-guard-3', { q: 1, r: 1 });

    const bus = new EventBus();
    const interruptions: string[] = [];
    bus.on('trade:route-interrupted', payload => interruptions.push((payload as { reason: string }).reason));
    const held = advanceRouteRunners(withResetAllowance(state), bus);

    expect(caravanPosition(held)).toEqual({ q: 0, r: 0 });
    expect(held.marketplace!.tradeRoutes[0]!.detourRoundsUsed).toBeUndefined();

    // The settlement phase (after the pirate phase) is where the interruption is judged and announced.
    const settled = settleTradeRouteForCiv(held, 'alpha', bus);
    expect(settled.paid).toBe(0);
    expect(interruptions).toEqual(['blocked']);
    expect(settled.state.marketplace!.tradeRoutes[0]!.notifiedInterruption).toBe('blocked');
  });

  it('announces a stationary obstruction once, then again only after it clears (#1503)', () => {
    // A wall the trader cannot get around: the same blocked state now persists across rounds.
    let state = parkForeignUnit(makeState({ movement: 3, route: { lastProgressTurn: 6 } }), 'beta-guard', { q: 1, r: 0 });
    state = parkForeignUnit(state, 'beta-guard-2', { q: 0, r: 1 });
    state = parkForeignUnit(state, 'beta-guard-3', { q: 1, r: 1 });

    const bus = new EventBus();
    const interruptions: string[] = [];
    bus.on('trade:route-interrupted', payload => interruptions.push((payload as { reason: string }).reason));

    // One real world round: the runner walks (or holds), then the settlement judges and announces.
    const round = (s: GameState): GameState => settleTradeRouteForCiv(
      advanceRouteRunners(withResetAllowance({ ...s, turn: s.turn + 1 }), bus),
      'alpha',
      bus,
    ).state;

    // Round after round with the wall still there: exactly one notice for the whole stretch, and the
    // route still carries the interrupted flag (so the persistent status row keeps showing it).
    for (let step = 0; step < 4; step++) {
      state = workingStateOf(round(state));
      expect(state.marketplace!.tradeRoutes[0]!.notifiedInterruption).toBe('blocked');
    }
    expect(interruptions).toEqual(['blocked']);

    // Clear the actual threat: the trader moves again and the notice is forgotten.
    for (const guard of ['beta-guard', 'beta-guard-2', 'beta-guard-3']) delete state.units[guard];
    state = workingStateOf(round(state));
    expect(caravanPosition(state)).not.toEqual({ q: 0, r: 0 });
    expect(state.marketplace!.tradeRoutes[0]!.notifiedInterruption).toBeUndefined();

    // Blocked again later (the trader back at its origin, outward bound): a fresh interruption
    // announces once more.
    state = {
      ...state,
      units: {
        ...state.units,
        'trader-1': { ...state.units['trader-1']!, position: { q: 0, r: 0 }, routeDirection: 'outbound' },
      },
    };
    state = parkForeignUnit(state, 'beta-guard-4', { q: 1, r: 0 });
    state = parkForeignUnit(state, 'beta-guard-5', { q: 0, r: 1 });
    state = parkForeignUnit(state, 'beta-guard-6', { q: 1, r: 1 });
    state = workingStateOf(round(state));
    expect(interruptions).toEqual(['blocked', 'blocked']);
  });
});

describe('a foreign route reaches its destination by real movement', () => {
  function foreignRouteState(): GameState {
    const state = makeState({ route: { foreignCivId: 'beta' } });
    // The destination belongs to a trading partner the trader is not allied with.
    state.cities['alpha-port'] = { ...state.cities['alpha-port']!, owner: 'beta' };
    owned(state.civilizations, 'alpha').cities = ['alpha-city'];
    owned(state.civilizations, 'beta').cities = ['alpha-port'];
    for (const key of ['3,0', '4,0', '3,1', '4,1']) {
      owned(state, 'map').tiles[key] = { ...draftOf(state.map.tiles[key]!), owner: 'beta' };
    }
    const agreement = { type: 'trade_agreement', civA: 'alpha', civB: 'beta', turnsRemaining: -1 } as never;
    ownedDiplomacy(owned(state.civilizations, 'alpha')).treaties = [agreement];
    ownedDiplomacy(owned(state.civilizations, 'beta')).treaties = [agreement];
    return state;
  }

  it('turns the trader around at the foreign city instead of stalling outside it', () => {
    let current = foreignRouteState();
    let delivered = 0;
    for (let round = 1; round <= 12 && delivered === 0; round++) {
      const bus = new EventBus();
      bus.on('trade:route-delivered', () => { delivered++; });
      current = advanceRouteRunners(withResetAllowance({ ...current, turn: current.turn + 1 }), bus);
    }
    expect(delivered).toBe(1);
    expect(current.units['trader-1']!.routeDirection).toBe('inbound');
  });

  it('arrives beside the foreign city in exactly the quoted number of rounds', () => {
    const start = foreignRouteState();
    const legRounds = getRouteLegRounds(start, start.units['trader-1']!, 'alpha-port');
    // Three flat hexes to the tile beside the city, three movement: one round, never the extra step in.
    expect(legRounds).toBe(1);
    let current = start;
    let rounds = 0;
    let delivered = 0;
    while (delivered === 0 && rounds < 12) {
      rounds++;
      const bus = new EventBus();
      bus.on('trade:route-delivered', () => { delivered++; });
      current = advanceRouteRunners(withResetAllowance({ ...current, turn: current.turn + 1 }), bus);
    }
    expect(rounds).toBe(legRounds);
  });

  it('a naval trader serves its own coastal cities from the water beside them', () => {
    let current = makeState();
    // Land cities at each end of a coastal corridor; the trader is a ship in its home port.
    for (const key of ['1,0', '2,0', '3,0', '1,1', '2,1', '3,1', '0,1', '4,1']) {
      owned(current, 'map').tiles[key] = { ...draftOf(current.map.tiles[key]!), terrain: 'coast' };
    }
    current.units['trader-1'] = { ...current.units['trader-1']!, type: 'naval_trader' };
    let delivered = 0;
    let rounds = 0;
    // Out to the far port, then home again: a full trip, served from the water at both ends.
    while (rounds < 24 && !(delivered === 1 && current.units['trader-1']!.routeDirection === 'outbound')) {
      rounds++;
      const bus = new EventBus();
      bus.on('trade:route-delivered', () => { delivered++; });
      current = workingStateOf(advanceRouteRunners(withResetAllowance({ ...current, turn: current.turn + 1 }), bus));
    }
    expect(delivered).toBe(1);
    expect(current.units['trader-1']!.routeDirection).toBe('outbound');
    expect(current.map.tiles[`${current.units['trader-1']!.position.q},${current.units['trader-1']!.position.r}`]!.terrain).toBe('coast');
  });

  it('getRouteRunner ignores dead, embarked, or air-based traders and treats eliminated foreign partners as lost endpoints', async () => {
    const { getRouteRunner } = await import('@/domain/economy/trade-route-runner.turn');
    const deadState = makeState();
    deadState.units['trader-1'] = { ...deadState.units['trader-1']!, health: 0 };
    expect(getRouteRunner(deadState, 'route-1')).toBeNull();

    const embarkedState = makeState();
    embarkedState.units['trader-1'] = { ...embarkedState.units['trader-1']!, transportId: 'ship-1' };
    expect(getRouteRunner(embarkedState, 'route-1')).toBeNull();

    const basedState = makeState();
    basedState.units['trader-1'] = { ...basedState.units['trader-1']!, airBase: { kind: 'city', cityId: 'alpha-city' } };
    expect(getRouteRunner(basedState, 'route-1')).toBeNull();

    const eliminatedPartner = workingStateOf(foreignRouteState());
    owned(eliminatedPartner.civilizations, 'beta').isEliminated = true;
    const bus = new EventBus();
    const reasons: string[] = [];
    bus.on('trade:route-ended', event => reasons.push(event.reason));
    const after = advanceRouteRunners(withResetAllowance({ ...eliminatedPartner, turn: eliminatedPartner.turn + 1 }), bus);
    expect(reasons).toEqual(['endpoint-lost']);
    expect(after.marketplace!.tradeRoutes).toHaveLength(0);
  });

  it('guards trade economy, travel queries, completeRouteLeg, and getRouteDiplomacy against invalid inputs and dead/eliminated entities', async () => {
    const { calculateTradeRouteGold, getEffectiveGoldPerTurn } = await import('@/domain/economy/trade-route-economy.queries');
    const { getUncommittedTradeUnits, getForeignOccupiedHexKeys } = await import('@/domain/economy/trade-route-travel.queries');
    const { completeRouteLeg } = await import('@/domain/economy/trade-route-runner.turn');
    const { getRouteDiplomacy } = await import('@/domain/economy/trade-route-lifecycle.commands');

    expect(calculateTradeRouteGold(Number.NaN, -3)).toBe(2);
    expect(getEffectiveGoldPerTurn({ id: 'r1', fromCityId: 'a', toCityId: 'b', goldPerTrip: 12, turnsPerTrip: 0 })).toBe(12);
    expect(getEffectiveGoldPerTurn({ id: 'r2', fromCityId: 'a', toCityId: 'b', goldPerTrip: Number.NaN, turnsPerTrip: Number.NaN }, Number.NaN)).toBe(1);

    const state = makeState();
    const baseTrader = state.units['trader-1']!;
    state.units['dead-caravan'] = { ...baseTrader, id: 'dead-caravan', committedToRouteId: undefined, health: 0 };
    state.units['embarked-caravan'] = { ...baseTrader, id: 'embarked-caravan', committedToRouteId: undefined, transportId: 'ship-1' };
    state.units['foreign-dead'] = { ...baseTrader, id: 'foreign-dead', owner: 'beta', health: 0, position: { q: 2, r: 0 } };
    state.units['foreign-air'] = { ...baseTrader, id: 'foreign-air', owner: 'beta', airBase: { kind: 'city', cityId: 'beta-city' }, position: { q: 2, r: 1 } };
    expect(getUncommittedTradeUnits(state, 'alpha')).toEqual([]);
    const occupied = getForeignOccupiedHexKeys(state, baseTrader);
    expect(occupied.has('2,0')).toBe(false);
    expect(occupied.has('2,1')).toBe(false);

    const deadRunnerState = makeState();
    deadRunnerState.units['trader-1'] = { ...deadRunnerState.units['trader-1']!, health: 0 };
    expect(completeRouteLeg(deadRunnerState, 'route-1', 'trader-1')).toBe(deadRunnerState);

    const elimWarState = workingStateOf(foreignRouteState());
    ownedDiplomacy(owned(elimWarState.civilizations, 'alpha')).atWarWith = ['beta'];
    ownedDiplomacy(owned(elimWarState.civilizations, 'beta')).atWarWith = ['alpha'];
    owned(elimWarState.civilizations, 'beta').isEliminated = true;
    expect(getRouteDiplomacy(elimWarState, 'alpha', 'beta').atWar).toBe(false);
  });

  it('guards route operating status, travel service points, route controls, and runner planning against dead/eliminated/non-finite state', async () => {
    const { getRouteOperatingStatus } = await import('@/domain/economy/trade-route-economy.queries');
    const { getUncommittedTradeUnits, getForeignOccupiedHexKeys, isAtRouteServicePoint } = await import('@/domain/economy/trade-route-travel.queries');
    const { getRouteControlOptions, removeRouteById } = await import('@/domain/economy/trade-route-lifecycle.commands');
    const { completeRouteLeg, planRouteRunnerRound } = await import('@/domain/economy/trade-route-runner.turn');

    // Dead or embarked runner must not keep a settlement-aware route operating, and NaN serviceRoundsRemaining is service-complete.
    const deadRunnerState = makeState({ route: { lastSettledTurn: 1, serviceRoundsRemaining: 3 } });
    deadRunnerState.units['trader-1'] = { ...deadRunnerState.units['trader-1']!, health: 0 };
    expect(getRouteOperatingStatus(deadRunnerState, 'route-1')).toMatchObject({ paying: false, reason: 'no-trader' });

    const embarkedRunnerState = makeState({ route: { lastSettledTurn: 1, serviceRoundsRemaining: 3 } });
    embarkedRunnerState.units['trader-1'] = { ...embarkedRunnerState.units['trader-1']!, transportId: 'ship-1' };
    expect(getRouteOperatingStatus(embarkedRunnerState, 'route-1')).toMatchObject({ paying: false, reason: 'no-trader' });

    const nanRoundsState = makeState({ route: { lastSettledTurn: 1, serviceRoundsRemaining: Number.NaN } });
    expect(getRouteOperatingStatus(nanRoundsState, 'route-1')).toMatchObject({ paying: false, reason: 'service-complete' });

    // Eliminated civs have no uncommitted trade units, do not count as foreign blockers, and cannot control or complete route legs.
    const elimState = makeState();
    const baseTrader = elimState.units['trader-1']!;
    elimState.units['free-caravan'] = { ...baseTrader, id: 'free-caravan', committedToRouteId: undefined };
    elimState.units['foreign-elim'] = { ...baseTrader, id: 'foreign-elim', owner: 'beta', position: { q: 2, r: 0 } };
    owned(elimState.civilizations, 'alpha').isEliminated = true;
    owned(elimState.civilizations, 'beta').isEliminated = true;
    expect(getUncommittedTradeUnits(elimState, 'alpha')).toEqual([]);
    expect(getForeignOccupiedHexKeys(elimState, baseTrader).has('2,0')).toBe(false);
    expect(getRouteControlOptions(elimState, 'route-1', 'alpha').every(opt => !opt.enabled && opt.reason === 'not-owner')).toBe(true);
    expect(completeRouteLeg(elimState, 'route-1', 'trader-1')).toBe(elimState);

    // Dead or embarked trader on a city tile is not at a route service point.
    expect(isAtRouteServicePoint(deadRunnerState, deadRunnerState.units['trader-1']!, 'alpha-city')).toBe(false);
    expect(isAtRouteServicePoint(embarkedRunnerState, embarkedRunnerState.units['trader-1']!, 'alpha-city')).toBe(false);

    // Non-finite movementPointsLeft holds instead of advancing.
    const nanMoveState = makeState();
    nanMoveState.units['trader-1'] = { ...nanMoveState.units['trader-1']!, movementPointsLeft: Number.NaN };
    expect(planRouteRunnerRound(nanMoveState, nanMoveState.marketplace!.tradeRoutes[0]!).action).toBe('hold');

    // removeRouteById with manifest does not flip dead units to inbound.
    const manifestDeadState = makeState({
      route: {
        manifest: {
          ownerCivId: 'alpha',
          routeId: 'route-1',
          carrierUnitId: 'trader-1',
          destinationCityId: 'alpha-city',
          purchaseTurn: 1,
          items: [],
        },
      },
    });
    manifestDeadState.units['trader-1'] = { ...manifestDeadState.units['trader-1']!, health: 0, routeDirection: 'outbound' };
    const afterManifestCancel = removeRouteById(manifestDeadState, 'route-1', 'cancelled').state;
    expect(afterManifestCancel.units['trader-1']?.routeDirection).toBe('outbound');

    // Non-finite health is also ignored by foreign occupancy, service point, and manifest cancellation.
    const nanHealthState = makeState();
    nanHealthState.units['foreign-nan'] = { ...baseTrader, id: 'foreign-nan', owner: 'beta', position: { q: 2, r: 0 }, health: Number.NaN };
    expect(getForeignOccupiedHexKeys(nanHealthState, baseTrader).has('2,0')).toBe(false);
    expect(isAtRouteServicePoint(nanHealthState, { ...baseTrader, health: Number.NaN }, 'alpha-city')).toBe(false);
    manifestDeadState.units['trader-1'] = { ...manifestDeadState.units['trader-1']!, health: Number.NaN, routeDirection: 'outbound' };
    expect(removeRouteById(manifestDeadState, 'route-1', 'cancelled').state.units['trader-1']?.routeDirection).toBe('outbound');

    const infRunnerState = makeState();
    infRunnerState.units['trader-1'] = { ...infRunnerState.units['trader-1']!, health: Number.POSITIVE_INFINITY };
    expect(completeRouteLeg(infRunnerState, 'route-1', 'trader-1')).toBe(infRunnerState);
    infRunnerState.units['inf-free'] = { ...baseTrader, id: 'inf-free', committedToRouteId: undefined, health: Number.POSITIVE_INFINITY };
    expect(getUncommittedTradeUnits(infRunnerState, 'alpha')).toEqual([]);
  });
});


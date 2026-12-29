import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import * as movement from '@/domain/units/movement.commands';
import { applyPirateAiResponse } from '@/engine/ai/ai-pirate-response';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import type { Draft } from '@/kernel/immutability';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import type { HexCoord, UnitType } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { hexDistance } from '@/kernel/deterministic-hex-plane';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned, ownedAll, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';

function fixture(): WorkingState {
  const state = createNewGame(undefined, 'ai-pirates', 'small');
  state.turn = 20;
  state.era = 5;
  state.map = { width: 8, height: 4, wrapsHorizontally: false, rivers: [], tiles: {} };
  for (let q = 0; q < 8; q += 1) {
    for (let r = 0; r < 4; r += 1) {
      owned(state, 'map').tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: r === 1 ? 'plains' : 'ocean', elevation: 'lowland',
        resource: null, improvement: 'none', owner: null, improvementTurnsLeft: 0,
        hasRiver: false, wonder: null,
      };
    }
  }
  state.units = {};
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
    civ.gold = 200;
    civ.visibility = { tiles: {}, lastSeen: {} };
  }
  state.pirates = createEmptyPirateState();
  return state;
}

function addUnit(state: WorkingState, id: string, type: UnitType, owner: string, position: HexCoord) {
  const unit = createUnit(type, owner, position, state.idCounters);
  unit.id = id;
  state.units[id] = unit;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
  return unit;
}

function addFaction(state: WorkingState, overrides: Partial<Draft<PirateFactionState>> = {}): Draft<PirateFactionState> {
  const faction: Draft<PirateFactionState> = {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 2, behavior: 'blockading', maritimeStage: 4,
    notoriety: 6, shipIds: [],
    headquarters: { kind: 'coastal-enclave', position: { q: 6, r: 1 }, integrity: 100, maxIntegrity: 100 },
    tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
    transitionGuards: { emittedEventKeys: [] },
    ...overrides,
  };
  ownedPirates(state).factions[faction.id] = faction;
  return faction;
}

function revealFaction(state: WorkingState, overrides: Record<string, unknown> = {}): void {
  ownedPirates(state).intelByCiv['ai-1'] = {
    'pirate-1': {
      factionId: 'pirate-1', level: 'sighted', discoveredRound: 10, lastUpdatedRound: 20,
      knownBehavior: 'blockading', knownMaritimeStage: 4, observedUnitIds: [],
      ...overrides,
    },
  };
}

describe('AI pirate response', () => {
  it('does not treat an adjacent unfavorable attack as a movement destination', () => {
    const state = fixture();
    const faction = addFaction(state);
    const pirate = addUnit(state, 'pirate-a', 'pirate_frigate', faction.id, { q: 1, r: 0 });
    faction.shipIds = [pirate.id];
    const ship = addUnit(state, 'escort', 'trireme', 'ai-1', { q: 0, r: 0 });
    ship.health = 10;
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(pirate.position)] = 'visible';
    revealFaction(state, { observedUnitIds: [pirate.id] });
    const moves = vi.spyOn(movement, 'executeUnitMove');
    try {
      const after = applyPirateAiResponse(state, 'ai-1', new EventBus());
      expect(fixtureValue(after.units[ship.id]).position).toEqual(ship.position);
      expect(moves).not.toHaveBeenCalled();
    } finally {
      moves.mockRestore();
    }
  });

  it('escorts a loaded transport with an available combat warship', () => {
    const state = fixture();
    addFaction(state);
    revealFaction(state);
    // #751: Galley is coastal-only and this fixture's map is all-ocean apart from the r===1
    // land row, so a Galley placed on ocean could never move at all. Use Trireme (ocean-going)
    // instead — the test is about AI escort behavior generally, not the Galley hull.
    const escort = addUnit(state, 'escort', 'trireme', 'ai-1', { q: 0, r: 0 });
    const transport = addUnit(state, 'transport', 'transport', 'ai-1', { q: 3, r: 0 });
    const cargo = addUnit(state, 'cargo', 'warrior', 'ai-1', { q: 3, r: 0 });
    transport.cargoUnitIds = [cargo.id];
    cargo.transportId = transport.id;

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(hexDistance(fixtureValue(result.units[escort.id]).position, transport.position)).toBeLessThan(3);
  });

  it('hunts only an earned headquarters location and never a hidden live coordinate', () => {
    const hidden = fixture();
    addFaction(hidden);
    // #751: Trireme (ocean-going) instead of Galley (coastal-only) — this fixture's map is
    // all-ocean apart from the land row, so a coastal-only hull could never move to hunt.
    const ship = addUnit(hidden, 'hunter', 'trireme', 'ai-1', { q: 0, r: 0 });

    const hiddenResult = applyPirateAiResponse(hidden, 'ai-1', new EventBus());
    expect(fixtureValue(hiddenResult.units[ship.id]).position).toEqual({ q: 0, r: 0 });

    const known = fixture();
    addFaction(known);
    const knownShip = addUnit(known, 'hunter', 'trireme', 'ai-1', { q: 0, r: 0 });
    owned(owned(known.civilizations, 'ai-1'), 'visibility').tiles['6,1'] = 'visible';
    revealFaction(known, {
      lastKnownHeadquarters: { kind: 'coastal-enclave', position: { q: 6, r: 1 }, observedRound: 20, integrityBand: 'healthy' },
    });

    const knownResult = applyPirateAiResponse(known, 'ai-1', new EventBus());
    expect(hexDistance(fixtureValue(knownResult.units[knownShip.id]).position, { q: 6, r: 1 })).toBeLessThan(6);
  });

  it('dispatches a warship toward an observed besieging faction\'s ship, same as a blockading one (#522)', () => {
    const state = fixture();
    const faction = addFaction(state, { behavior: 'besieging', maritimeStage: 3, notoriety: 9 });
    const pirateShip = addUnit(state, 'pirate-a', 'pirate_frigate', faction.id, { q: 3, r: 0 });
    faction.shipIds = [pirateShip.id];
    const warship = addUnit(state, 'ai-warship', 'trireme', 'ai-1', { q: 0, r: 0 });
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(pirateShip.position)] = 'visible';
    // No lastKnownHeadquarters -> the higher-priority headquarters-assault goal doesn't
    // apply, isolating the blockading/besieging-ship targeting tier this fix touches.
    revealFaction(state, { knownBehavior: 'besieging', observedUnitIds: [pirateShip.id] });

    const bus = new EventBus();
    const moves: string[] = [];
    bus.on('unit:move', ({ unitId }) => moves.push(unitId));

    const result = applyPirateAiResponse(state, 'ai-1', bus);

    expect(hexDistance(fixtureValue(result.units[warship.id]).position, pirateShip.position)).toBeLessThan(
      hexDistance(warship.position, pirateShip.position),
    );
    // The warship move must go through the canonical executor WITH the bus, so its
    // state mutations (position, fog reveal, first-contact) match their events —
    // like every other executeUnitMove call in basic-ai.ts (#1025 review fix).
    expect(moves).toContain(warship.id);
  });

  it('chases the nearest pirate ship it can sail to when a nearer one is on another sea (#1934)', () => {
    const state = fixture();
    const faction = addFaction(state);
    // The land row r === 1 parts the sea at r === 0 from the sea at r === 2.
    const otherSea = addUnit(state, 'pirate-a', 'pirate_frigate', faction.id, { q: 1, r: 2 });
    const sameSea = addUnit(state, 'pirate-b', 'pirate_frigate', faction.id, { q: 7, r: 0 });
    faction.shipIds = [otherSea.id, sameSea.id];
    const warship = addUnit(state, 'ai-warship', 'trireme', 'ai-1', { q: 1, r: 0 });
    const { tiles } = owned(state.civilizations['ai-1'], 'visibility');
    for (const key of Object.keys(state.map.tiles)) tiles[key] = 'visible';
    revealFaction(state, { observedUnitIds: [otherSea.id, sameSea.id] });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(hexDistance(fixtureValue(result.units[warship.id]).position, sameSea.position))
      .toBeLessThan(hexDistance(warship.position, sameSea.position));
  });

  it('pays affordable tribute for an active blockade but refuses debt', () => {
    const state = fixture();
    const faction = addFaction(state);
    faction.demandByCiv['ai-1'] = { demandedRound: 20, lastReminderRound: 20, quotedCost: 50 };
    const cityId = 'ai-port';
    state.cities[cityId] = {
      id: cityId, name: 'AI Port', owner: 'ai-1', position: { q: 3, r: 1 }, population: 3,
      food: 0, foodNeeded: 15, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 3, r: 1 }], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    };
    owned(state.civilizations, 'ai-1').cities = [cityId];
    const first = addUnit(state, 'pirate-a', 'pirate_ironclad', faction.id, { q: 3, r: 0 });
    const second = addUnit(state, 'pirate-b', 'pirate_frigate', faction.id, { q: 2, r: 0 });
    addUnit(state, 'ai-warship', 'trireme', 'ai-1', { q: 4, r: 0 });
    faction.shipIds = [first.id, second.id];
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(first.position)] = 'visible';
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(second.position)] = 'visible';
    revealFaction(state, { observedUnitIds: [first.id, second.id] });

    const paid = applyPirateAiResponse(state, 'ai-1', new EventBus());
    expect(fixtureValue(paid.pirates!.factions[faction.id]).tributeByCiv['ai-1']).toBeDefined();
    expect(fixtureValue(paid.civilizations['ai-1']).gold).toBeLessThan(200);
    expect(fixtureValue(paid.units[first.id]).health).toBe(100);

    owned(state.civilizations, 'ai-1').gold = 1;
    const refused = applyPirateAiResponse(state, 'ai-1', new EventBus());
    expect(fixtureValue(refused.pirates!.factions[faction.id]).tributeByCiv['ai-1']).toBeUndefined();
    expect(fixtureValue(refused.civilizations['ai-1']).gold).toBe(1);
  });

  it('hires only a known eligible final-era flotilla against a strategic rival', () => {
    const state = fixture();
    owned(state.civilizations, 'ai-1').gold = 500;
    const flagship = addUnit(state, 'flagship', 'pirate_mothership', 'pirate-1', { q: 5, r: 0 });
    const faction = addFaction(state, {
      maritimeStage: 5, shipIds: [flagship.id],
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: flagship.id, relocation: { planned: null, lastRelocatedRound: null } },
    });
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = -50;
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    owned(state.civilizations, 'player').cities = ['player-port'];
    state.cities['player-port'] = {
      id: 'player-port', name: 'Player Port', owner: 'player', position: { q: 4, r: 1 }, population: 3,
      food: 0, foodNeeded: 15, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 4, r: 1 }], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['4,1'] = 'fog';
    revealFaction(state, {
      knownMaritimeStage: 5,
      lastKnownHeadquarters: { kind: 'deep-sea-flotilla', position: { q: 5, r: 0 }, observedRound: 20 },
      observedUnitIds: [flagship.id],
    });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.pirates!.factions[faction.id]).contract).toMatchObject({ employerId: 'ai-1', targetId: 'player' });
  });

  it('uses favorable combat and canonical destruction for a known flagship', () => {
    const state = fixture();
    state.cities['ai-harbor'] = {
      id: 'ai-harbor', name: 'AI Harbor', owner: 'ai-1', position: { q: 1, r: 1 }, population: 3,
      food: 0, foodNeeded: 15, buildings: [], productionQueue: [], productionProgress: 0,
      ownedTiles: [{ q: 1, r: 1 }], workedTiles: [], focus: 'balanced', maturity: 'town',
      unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
    };
    owned(state.civilizations, 'ai-1').cities = ['ai-harbor'];
    const hunter = addUnit(state, 'hunter', 'trireme', 'ai-1', { q: 1, r: 0 });
    const flagship = addUnit(state, 'flagship', 'pirate_galley', 'pirate-1', { q: 2, r: 0 });
    flagship.health = 1;
    addFaction(state, {
      maritimeStage: 2, shipIds: [flagship.id],
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: flagship.id, relocation: { planned: null, lastRelocatedRound: null } },
    });
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['2,0'] = 'visible';
    revealFaction(state, { observedUnitIds: [flagship.id] });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(result.pirates!.factions['pirate-1']).toBeUndefined();
    expect(result.pirates!.history.some(entry => entry.kind === 'destroyed' && entry.destroyedByOwnerId === 'ai-1')).toBe(true);
    expect(result.units[hunter.id]).toBeDefined();
  });

  it('#1219 fights a stacked pirate only through the ship an attack on that tile actually resolves against', () => {
    const state = fixture();
    addUnit(state, 'hunter', 'trireme', 'ai-1', { q: 1, r: 0 });
    // Two favourable pirate ships share a hex. The lowest id sorts first, but an attack on a tile fights
    // that tile's defender (the strongest), so `a-galley` is not a fight the player could ever start there.
    const weak = addUnit(state, 'a-galley', 'pirate_galley', 'pirate-1', { q: 2, r: 0 });
    const strong = addUnit(state, 'b-corsair', 'pirate_corsair', 'pirate-1', { q: 2, r: 0 });
    addFaction(state, { shipIds: [weak.id, strong.id], maritimeStage: 2 });
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['2,0'] = 'visible';
    revealFaction(state, { observedUnitIds: [weak.id, strong.id] });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.units[weak.id]).health).toBe(100);
    expect(fixtureValue(result.units[strong.id]).health).toBeLessThan(100);
  });

  it('#1219 declines a favourable adjacent pirate the canonical legality refuses (nothing is mutated)', () => {
    const state = fixture();
    const hunter = addUnit(state, 'hunter', 'trireme', 'ai-1', { q: 1, r: 0 });
    const galley = addUnit(state, 'galley', 'pirate_galley', 'pirate-1', { q: 2, r: 0 });
    addFaction(state, { shipIds: [galley.id], maritimeStage: 2 });
    // The target tile is not visible to the actor: the player could not order this attack either.
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['2,0'] = 'fog';
    revealFaction(state, { observedUnitIds: [galley.id] });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(fixtureValue(result.units[galley.id]).health).toBe(100);
    expect(fixtureValue(result.units[hunter.id]).health).toBe(100);
  });

  it('declines a materially unfavorable known pirate fight', () => {
    const state = fixture();
    const hunter = addUnit(state, 'hunter', 'galley', 'ai-1', { q: 1, r: 0 });
    hunter.health = 20;
    const flagship = addUnit(state, 'flagship', 'pirate_mothership', 'pirate-1', { q: 2, r: 0 });
    const faction = addFaction(state, {
      maritimeStage: 5, shipIds: [flagship.id],
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: flagship.id, relocation: { planned: null, lastRelocatedRound: null } },
    });
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['2,0'] = 'visible';
    revealFaction(state, { knownMaritimeStage: 5, observedUnitIds: [flagship.id] });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(result.pirates!.factions[faction.id]).toBeDefined();
    expect(fixtureValue(result.units[flagship.id]).health).toBe(100);
  });

  it('destroys an exposed enclave through the canonical assault path', () => {
    const state = fixture();
    addUnit(state, 'hunter', 'trireme', 'ai-1', { q: 6, r: 0 });
    addFaction(state, {
      shipIds: [],
      headquarters: { kind: 'coastal-enclave', position: { q: 6, r: 1 }, integrity: 1, maxIntegrity: 100 },
    });
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles['6,1'] = 'visible';
    revealFaction(state, {
      lastKnownHeadquarters: { kind: 'coastal-enclave', position: { q: 6, r: 1 }, observedRound: 20, integrityBand: 'critical' },
    });

    const result = applyPirateAiResponse(state, 'ai-1', new EventBus());

    expect(result.pirates!.factions['pirate-1']).toBeUndefined();
    expect(result.pirates!.history).toContainEqual(expect.objectContaining({
      kind: 'destroyed', factionId: 'pirate-1', destroyedByOwnerId: 'ai-1', reason: 'enclave-assault',
    }));
  });
});

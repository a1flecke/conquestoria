import { workingStateOf, type WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import type { City, GameMap, HexCoord, Unit, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { createEmptyPirateState, type PirateBehavior, type PirateFactionState } from '@/core/pirate-state';
import {
  assaultPirateEnclave,
  breakPirateTributeOnAttack,
  destroyPirateFaction,
  getEnclaveAssaultPreview,
  getPirateContractQuote,
  getPirateTributeQuote,
  hirePirateFlotilla,
  recordPirateContractRaid,
  recordPirateShipLoss,
  refreshPirateTributeDemand,
  payPirateTribute,
} from '@/systems/pirate-actions';
import { getPirateBounty, getPirateTributeCost, PIRATE_REBUILD } from '@/systems/pirate-definitions';
import { owned, ownedAll, ownedDiplomacy, ownedPirates } from '../helpers/owned-state';

function mapWith(entries: Array<[number, number, GameMap['tiles'][string]['terrain']]>): Draft<GameMap> {
  return {
    width: 16,
    height: 16,
    wrapsHorizontally: false,
    rivers: [],
    tiles: Object.fromEntries(entries.map(([q, r, terrain]) => [`${q},${r}`, {
      coord: { q, r }, terrain, elevation: 'lowland', resource: null,
      improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
    }])),
  };
}

function oceanAndEnclaveMap(): Draft<GameMap> {
  const entries: Array<[number, number, 'ocean' | 'coast' | 'plains']> = [];
  for (let q = 0; q < 12; q++) {
    for (let r = 0; r < 12; r++) entries.push([q, r, 'ocean']);
  }
  entries.push([5, 5, 'plains']);
  entries.push([5, 4, 'coast']);
  return mapWith(entries);
}

function stateFixture(): WorkingState {
  const state = createNewGame(undefined, 'pirate-actions', 'small');
  state.turn = 20;
  state.map = oceanAndEnclaveMap();
  state.units = {};
  state.cities = {};
  state.pirates = createEmptyPirateState();
  for (const civ of ownedAll(state.civilizations)) {
    civ.units = [];
    civ.cities = [];
    civ.gold = 500;
    civ.visibility = { tiles: {}, lastSeen: {} };
  }
  return state;
}

function addCity(state: WorkingState, id: string, owner: string, position: HexCoord): City {
  const value: City = {
    id, owner, position, name: id, population: 3, food: 0, foodNeeded: 15,
    buildings: ['marketplace'], productionQueue: [], productionProgress: 0,
    ownedTiles: [position], workedTiles: [], focus: 'balanced', maturity: 'town',
    unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0, idleProduction: null,
  };
  state.cities[id] = value;
  owned(state.civilizations, owner).cities.push(id);
  return value;
}

function addUnit(
  state: WorkingState,
  id: string,
  type: UnitType,
  owner: string,
  position: HexCoord,
  overrides: Partial<Unit> = {},
): Unit {
  const value: Unit = {
    id, type, owner, position, movementPointsLeft: 3, health: 100,
    experience: 0, hasMoved: false, hasActed: false, isResting: false,
    ...overrides,
  };
  state.units[id] = value;
  if (state.civilizations[owner]) owned(state.civilizations, owner).units.push(id);
  return value;
}

function faction(
  behavior: PirateBehavior = 'raiding',
  headquarters: Draft<PirateFactionState['headquarters']> = {
    kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100,
  },
  stage: PirateFactionState['maritimeStage'] = 3,
): Draft<PirateFactionState> {
  return {
    id: 'pirate-1', name: 'The Red Wake', spawnedRound: 4, behavior,
    maritimeStage: stage, notoriety: behavior === 'blockading' ? 5 : behavior === 'raiding' ? 2 : 0,
    shipIds: [], headquarters, tributeByCiv: {}, demandByCiv: {}, contract: null,
    intent: null, transitionGuards: { emittedEventKeys: [] },
  };
}

function addFaction(state: WorkingState, value = faction()): Draft<PirateFactionState> {
  ownedPirates(state).factions[value.id] = value;
  return value;
}

function revealKnownCoastalTarget(state: WorkingState): void {
  ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 0;
  addCity(state, 'target-port', 'ai-1', { q: 8, r: 8 });
  owned(state, 'map').tiles['8,8'] = { ...draftOf(fixtureValue(state.map.tiles['8,8'])), terrain: 'plains' };
  owned(state, 'map').tiles['8,7'] = { ...draftOf(fixtureValue(state.map.tiles['8,7'])), terrain: 'coast' };
  owned(owned(state.civilizations, 'player'), 'visibility').tiles['8,8'] = 'fog';
}

describe('pirate tribute', () => {
  it('quotes behavior plus stage surcharge and refuses payment that would create debt', () => {
    for (const [behavior, stage] of [
      ['patrolling', 1], ['raiding', 3], ['blockading', 5],
    ] as const) {
      const state = stateFixture();
      const current = addFaction(state, faction(behavior, undefined, stage));
      current.demandByCiv.player = { demandedRound: state.turn, lastReminderRound: state.turn, quotedCost: 0 };
      const quote = getPirateTributeQuote(state, current.id, 'player');
      expect(quote.cost).toBe(getPirateTributeCost(behavior, stage));
    }

    const state = stateFixture();
    const current = addFaction(state);
    current.demandByCiv.player = { demandedRound: state.turn, lastReminderRound: state.turn, quotedCost: 40 };
    owned(state.civilizations, 'player').gold = 39;
    const result = payPirateTribute(state, current.id, 'player');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/gold/i);
    expect(result.state).toBe(state);
  });

  it('protects for 15 completed rounds and cancels a pending raid or blockade intent immediately', () => {
    const state = stateFixture();
    const current = addFaction(state);
    current.demandByCiv.player = { demandedRound: state.turn, lastReminderRound: state.turn, quotedCost: 40 };
    current.intent = { kind: 'blockade', targetCivId: 'player', targetCityId: 'port', plannedRound: state.turn };

    const result = payPirateTribute(state, current.id, 'player');

    expect(result.ok).toBe(true);
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(500 - getPirateTributeCost('raiding', 3));
    expect(fixtureValue(result.state.pirates!.factions[current.id]).tributeByCiv.player).toEqual({
      paidRound: 20,
      protectedUntilRound: 35,
    });
    expect(fixtureValue(result.state.pirates!.factions[current.id]).intent).toBeNull();
    expect(fixtureValue(result.state.pirates!.factions[current.id]).demandByCiv.player).toBeUndefined();
  });

  it('ends only the attacked faction protection when the payer attacks', () => {
    const state = stateFixture();
    const current = addFaction(state);
    current.tributeByCiv.player = { paidRound: 10, protectedUntilRound: 30 };
    const other = { ...faction(), id: 'pirate-2' as const, name: 'The Black Current' };
    other.tributeByCiv = { player: { paidRound: 10, protectedUntilRound: 30 } };
    ownedPirates(state).factions[other.id] = other;

    const next = breakPirateTributeOnAttack(state, current.id, 'player');

    expect(fixtureValue(next.pirates!.factions[current.id]).tributeByCiv.player).toBeUndefined();
    expect(fixtureValue(next.pirates!.factions[other.id]).tributeByCiv.player).toEqual({ paidRound: 10, protectedUntilRound: 30 });
  });

  it('creates one demand only for positive projected income and reminds no more often than every eight rounds', () => {
    const state = stateFixture();
    addCity(state, 'port', 'player', { q: 2, r: 2 });
    const current = addFaction(state);

    const first = refreshPirateTributeDemand(state, current.id, 'player');
    expect(first.created).toBe(true);
    expect(first.reminderDue).toBe(true);

    const duplicate = refreshPirateTributeDemand({ ...first.state, turn: 27 }, current.id, 'player');
    expect(duplicate.created).toBe(false);
    expect(duplicate.reminderDue).toBe(false);
    const reminder = refreshPirateTributeDemand({ ...first.state, turn: 28 }, current.id, 'player');
    expect(reminder.created).toBe(false);
    expect(reminder.reminderDue).toBe(true);

    const noIncome = stateFixture();
    owned(noIncome.civilizations, 'player').gold = 0;
    const noIncomeFaction = addFaction(noIncome);
    expect(refreshPirateTributeDemand(noIncome, noIncomeFaction.id, 'player').state).toBe(noIncome);
  });
});

describe('pirate contracts', () => {
  it('requires a Stage 5 flotilla and a living known rival with earned coastal or naval sighting', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, 5));
    addUnit(state, 'flagship', 'pirate_mothership', current.id, { q: 4, r: 4 });

    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(false);
    revealKnownCoastalTarget(state);
    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(true);

    current.maritimeStage = 4;
    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(false);
    current.maritimeStage = 5;
    current.headquarters = { kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100 };
    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(false);
  });

  it('#1247 — a fully unexplored target is not an earned sighting, but a fogged tile is', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, 5));
    addUnit(state, 'flagship', 'pirate_mothership', current.id, { q: 4, r: 4 });
    ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 0;
    addCity(state, 'target-port', 'ai-1', { q: 8, r: 8 });
    owned(state, 'map').tiles['8,8'] = { ...draftOf(fixtureValue(state.map.tiles['8,8'])), terrain: 'plains' };
    owned(state, 'map').tiles['8,7'] = { ...draftOf(fixtureValue(state.map.tiles['8,7'])), terrain: 'coast' };

    // Unexplored (absent key) is NOT knowledge — the query must answer through
    // `getVisibility`, where "absent" means `unexplored`, not a false positive.
    expect(fixtureValue(state.civilizations.player).visibility.tiles['8,8']).toBeUndefined();
    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(false);

    // Seen-then-fogged is earned knowledge and must still count.
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['8,8'] = 'fog';
    expect(getPirateContractQuote(state, current.id, 'player', 'ai-1').available).toBe(true);
  });

  it('costs twice tribute, lasts eight rounds, and is mutually exclusive with tribute', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('blockading', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, 5));
    addUnit(state, 'flagship', 'pirate_mothership', current.id, { q: 4, r: 4 });
    revealKnownCoastalTarget(state);

    const quote = getPirateContractQuote(state, current.id, 'player', 'ai-1');
    expect(quote.cost).toBe(getPirateTributeCost('blockading', 5) * 2);
    expect(quote.durationRounds).toBe(8);
    const hired = hirePirateFlotilla(state, current.id, 'player', 'ai-1');
    expect(hired.ok).toBe(true);
    expect(fixtureValue(hired.state.pirates!.factions[current.id]).contract).toMatchObject({
      employerId: 'player', targetId: 'ai-1', startedRound: 20, expiresAfterRound: 28,
    });
    expect(getPirateTributeQuote(hired.state, current.id, 'player').available).toBe(false);

    const protectedState = stateFixture();
    const protectedFaction = addFaction(protectedState, faction('raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, 5));
    addUnit(protectedState, 'flagship', 'pirate_mothership', protectedFaction.id, { q: 4, r: 4 });
    revealKnownCoastalTarget(protectedState);
    protectedFaction.tributeByCiv.player = { paidRound: 10, protectedUntilRound: 30 };
    expect(getPirateContractQuote(protectedState, protectedFaction.id, 'player', 'ai-1').available).toBe(false);
  });

  it('rolls exposure once per successful raid, penalizes only the target opinion, and creates no war', () => {
    let state = stateFixture();
    const current = addFaction(state, faction('raiding', {
      kind: 'deep-sea-flotilla', flagshipUnitId: 'flagship', relocation: { planned: null, lastRelocatedRound: null },
    }, 5));
    current.contract = {
      employerId: 'player', targetId: 'ai-1', startedRound: 12, expiresAfterRound: 28,
      successfulRaidCount: 0, exposed: false, exposureResolvedRaidKeys: [],
    };
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).relationships.player = 10;

    let exposedResult: ReturnType<typeof recordPirateContractRaid> | undefined;
    for (let index = 0; index < 100 && !exposedResult?.exposed; index++) {
      const result = recordPirateContractRaid(state, current.id, `raid-${index}`);
      state = workingStateOf(result.state);
      if (result.exposed) exposedResult = result;
    }
    expect(exposedResult?.exposed).toBe(true);
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.relationships.player).toBe(-20);
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).not.toContain('ai-1');
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.events.at(-1)).toMatchObject({
      type: 'pirate_contract_exposed', otherCiv: 'player', weight: -30,
    });
    expect(fixtureValue(state.notificationLog!['ai-1']).at(-1)?.message).toMatch(/employer/i);
    expect(fixtureValue(state.notificationLog!.player).at(-1)?.message).toMatch(/exposed/i);

    const raidsBefore = fixtureValue(state.pirates!.factions[current.id]).contract!.successfulRaidCount;
    const duplicate = recordPirateContractRaid(state, current.id, fixtureValue(fixtureValue(state.pirates!.factions[current.id]).contract!.exposureResolvedRaidKeys[0]));
    expect(duplicate.state).toBe(state);
    expect(fixtureValue(duplicate.state.pirates!.factions[current.id]).contract!.successfulRaidCount).toBe(raidsBefore);
  });
});

describe('enclave assault and canonical destruction', () => {
  it('requires an exposed enclave and an adjacent available major combat naval unit', () => {
    const state = stateFixture();
    const current = addFaction(state);
    addUnit(state, 'attacker', 'galley', 'player', { q: 5, r: 4 });
    addUnit(state, 'guard', 'pirate_corsair', current.id, { q: 4, r: 5 });
    current.shipIds = ['guard'];
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(false);

    delete state.units.guard;
    current.shipIds = [];
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(true);
    owned(state.units, 'attacker').hasActed = true;
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(false);
    owned(state.units, 'attacker').hasActed = false;
    owned(state.units, 'attacker').type = 'transport';
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(false);
  });

  it('uses one deterministic preview for damage and Tier 2/3 counterfire', () => {
    for (const behavior of ['patrolling', 'raiding', 'blockading'] as const) {
      const state = stateFixture();
      const current = addFaction(state, faction(behavior));
      addUnit(state, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
      const preview = getEnclaveAssaultPreview(state, current.id, 'attacker');
      const result = assaultPirateEnclave(state, current.id, 'attacker');
      expect(result.ok).toBe(true);
      expect(result.damageToHeadquarters).toBe(preview.damageToHeadquarters);
      expect(result.counterfireDamage).toBe(preview.counterfireDamage);
      expect(fixtureValue(result.state.pirates!.factions[current.id]).headquarters).toMatchObject({
        integrity: 100 - preview.damageToHeadquarters,
      });
      expect(fixtureValue(result.state.units.attacker).health).toBe(100 - preview.counterfireDamage);
      expect(result.state.units.attacker).toMatchObject({ hasActed: true, movementPointsLeft: 0 });
      expect(preview.counterfireDamage === 0).toBe(behavior === 'patrolling');
    }
  });

  it('a gene-therapy-ready attacker survives lethal enclave counterfire at 1 HP', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('blockading'));
    addUnit(state, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
    state.units.attacker = { ...fixtureValue(state.units.attacker), health: 1, geneTherapyReady: true };

    const preview = getEnclaveAssaultPreview(state, current.id, 'attacker');
    const result = assaultPirateEnclave(state, current.id, 'attacker');

    expect(preview.counterfireDamage).toBeGreaterThan(0);
    expect(preview.attackerHealthAfter).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.state.units.attacker).toMatchObject({ health: 1, geneTherapyReady: false, hasActed: true });
  });

  it('destroys an enclave through the canonical helper and does not duplicate side effects', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('blockading'));
    current.headquarters = { ...current.headquarters, integrity: 1 } as Draft<PirateFactionState['headquarters']>;
    addUnit(state, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
    ownedPirates(state).intelByCiv.player = { [current.id]: {
      factionId: current.id, level: 'sighted', discoveredRound: 10, lastUpdatedRound: 20,
    } };

    const result = assaultPirateEnclave(state, current.id, 'attacker');
    const bounty = getPirateBounty('blockading', 3);
    expect(result.destroyed).toBe(true);
    expect(result.state.pirates!.factions[current.id]).toBeUndefined();
    expect(fixtureValue(result.state.civilizations.player).gold).toBe(500 + bounty);
    expect(result.state.pirates!.history.filter(entry => entry.kind === 'destroyed')).toHaveLength(1);
    expect(result.state.pirates!.pressure.suppression).toHaveLength(1);
    expect(result.events.filter(event => event.type === 'faction-destroyed')).toHaveLength(1);

    const repeated = destroyPirateFaction(result.state, {
      factionId: current.id, destroyedByOwnerId: 'player', reason: 'enclave-assault',
    });
    expect(repeated.destroyed).toBe(false);
    expect(repeated.state).toBe(result.state);
    expect(repeated.events).toEqual([]);
    expect(fixtureValue(repeated.state.civilizations.player).gold).toBe(500 + bounty);
    expect(repeated.state.pirates!.history.filter(entry => entry.kind === 'destroyed')).toHaveLength(1);
    expect(repeated.state.pirates!.pressure.suppression).toHaveLength(1);
  });

  it('awards behavior and stage bounty only to a major civilization destroyer', () => {
    for (const [behavior, expectedBase] of [
      ['patrolling', 10], ['raiding', 25], ['blockading', 45],
    ] as const) {
      const state = stateFixture();
      const current = addFaction(state, faction(behavior, undefined, 4));
      const major = destroyPirateFaction(state, {
        factionId: current.id, destroyedByOwnerId: 'player', reason: 'combat', position: { q: 5, r: 5 },
      });
      expect(major.bountyAwarded).toBe(expectedBase + 20);
    }

    const state = stateFixture();
    const current = addFaction(state);
    const autonomous = destroyPirateFaction(state, {
      factionId: current.id, destroyedByOwnerId: 'beasts', reason: 'combat', position: { q: 5, r: 5 },
    });
    expect(autonomous.bountyAwarded).toBe(0);
  });

  it('breaks active pirate tribute protection when assaulting a surviving enclave', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding'));
    current.tributeByCiv.player = { paidRound: state.turn - 1, protectedUntilRound: state.turn + 5 };
    addUnit(state, 'attacker', 'trireme', 'player', { q: 5, r: 4 });

    const result = assaultPirateEnclave(state, current.id, 'attacker');
    expect(result.ok).toBe(true);
    expect(result.destroyed).toBe(false);
    expect(result.state.pirates!.factions[current.id]?.tributeByCiv.player).toBeUndefined();
  });

  it('rejects eliminated civilizations in tribute quotes, tribute demands, and contract quotes', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding'));
    current.demandByCiv.player = { demandedRound: state.turn - 1, lastReminderRound: state.turn - 1, quotedCost: 30 };
    owned(state.civilizations, 'player').isEliminated = true;

    expect(getPirateTributeQuote(state, current.id, 'player').available).toBe(false);
    expect(refreshPirateTributeDemand(state, current.id, 'player').created).toBe(false);

    const flotilla = addFaction(state, {
      ...faction('raiding', {
        kind: 'deep-sea-flotilla',
        flagshipUnitId: 'flag-1',
        relocation: { planned: null, lastRelocatedRound: null },
      }, 5),
      id: 'pirate-2',
    });
    expect(getPirateContractQuote(state, flotilla.id, 'player', 'ai-1').available).toBe(false);

    owned(state.civilizations, 'player').isEliminated = false;
    owned(state.civilizations, 'player').gold = Number.NaN;
    expect(getPirateTributeQuote(state, current.id, 'player').available).toBe(false);
    expect(getPirateContractQuote(state, flotilla.id, 'player', 'ai-1').available).toBe(false);
  });

  it('ignores dead, embarked, or air-based rival naval units when checking earned target sighting', () => {
    const makeFlotillaState = (unitOverrides: Record<string, unknown>) => {
      const state = stateFixture();
      const flotilla = addFaction(state, faction('raiding', {
        kind: 'deep-sea-flotilla',
        flagshipUnitId: 'flagship',
        relocation: { planned: null, lastRelocatedRound: null },
      }, 5));
      addUnit(state, 'flagship', 'pirate_mothership', flotilla.id, { q: 4, r: 4 });
      addCity(state, 'inland-city', 'ai-1', { q: 0, r: 0 });
      ownedDiplomacy(owned(state.civilizations, 'player')).relationships['ai-1'] = 0;
      addUnit(state, 'rival-ship', 'trireme', 'ai-1', { q: 8, r: 7 });
      state.units['rival-ship'] = { ...fixtureValue(state.units['rival-ship']), ...unitOverrides };
      owned(owned(state.civilizations, 'player'), 'visibility').tiles['8,7'] = 'visible';
      return { state, factionId: flotilla.id };
    };

    const live = makeFlotillaState({});
    expect(getPirateContractQuote(live.state, live.factionId, 'player', 'ai-1').available).toBe(true);

    const dead = makeFlotillaState({ health: 0 });
    expect(getPirateContractQuote(dead.state, dead.factionId, 'player', 'ai-1').available).toBe(false);

    const embarked = makeFlotillaState({ transportId: 'carrier-1' });
    expect(getPirateContractQuote(embarked.state, embarked.factionId, 'player', 'ai-1').available).toBe(false);

    const airBased = makeFlotillaState({ airBase: { kind: 'city', cityId: 'c1' } });
    expect(getPirateContractQuote(airBased.state, airBased.factionId, 'player', 'ai-1').available).toBe(false);

    const infHealth = makeFlotillaState({ health: Number.POSITIVE_INFINITY });
    expect(getPirateContractQuote(infHealth.state, infHealth.factionId, 'player', 'ai-1').available).toBe(false);
  });

  it('rejects dead or non-finite-health attackers and eliminated owners in enclave assault and pirate destruction', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding'));
    addUnit(state, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
    owned(state.units, 'attacker').health = Number.NaN;
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(false);

    owned(state.units, 'attacker').health = 100;
    owned(state.civilizations, 'player').isEliminated = true;
    expect(getEnclaveAssaultPreview(state, current.id, 'attacker').available).toBe(false);

    const destroyed = destroyPirateFaction(state, {
      factionId: current.id,
      destroyedByOwnerId: 'player',
      reason: 'combat',
      position: { q: 5, r: 5 },
    });
    expect(destroyed.bountyAwarded).toBe(0);

    const nanGoldState = stateFixture();
    const current2 = addFaction(nanGoldState, faction('raiding'));
    owned(nanGoldState.civilizations, 'player').gold = Number.NaN;
    const destroyed2 = destroyPirateFaction(nanGoldState, {
      factionId: current2.id,
      destroyedByOwnerId: 'player',
      reason: 'combat',
      position: { q: 5, r: 5 },
    });
    expect(Number.isFinite(fixtureValue(destroyed2.state.civilizations.player).gold)).toBe(true);
    expect(fixtureValue(destroyed2.state.civilizations.player).gold).toBe(destroyed2.bountyAwarded);

    const nanIntegrityState = stateFixture();
    const enclave = addFaction(nanIntegrityState, faction('raiding', {
      kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: Number.NaN, maxIntegrity: 100,
    }));
    addUnit(nanIntegrityState, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
    const preview = getEnclaveAssaultPreview(nanIntegrityState, enclave.id, 'attacker');
    expect(preview.available).toBe(true);
    expect(Number.isFinite(preview.damageToHeadquarters)).toBe(true);
    expect(Number.isFinite(preview.integrityAfter)).toBe(true);

    const nanReminderState = stateFixture();
    const factionWithNan = addFaction(nanReminderState, faction('raiding'));
    factionWithNan.demandByCiv.player = { demandedRound: 10, lastReminderRound: Number.NaN, quotedCost: 30 };
    const nanTurnInput = { ...nanReminderState, turn: Number.NaN };
    const refreshed = refreshPirateTributeDemand(nanTurnInput, factionWithNan.id, 'player');
    expect(refreshed.created).toBe(false);
    expect(refreshed.reminderDue).toBe(false);
    expect(getPirateTributeQuote(nanTurnInput, factionWithNan.id, 'player').available).toBe(false);
    expect(getPirateContractQuote(nanTurnInput, factionWithNan.id, 'player', 'ai-1').available).toBe(false);
    expect(payPirateTribute(nanTurnInput, factionWithNan.id, 'player').ok).toBe(false);
  });

  it('funds pirate rebuild progress when tribute is paid and applies setbacks on ship loss or enclave assault (#2333 F5)', () => {
    const state = stateFixture();
    const current = addFaction(state, faction('raiding'));
    current.demandByCiv.player = { demandedRound: state.turn - 1, lastReminderRound: state.turn - 1, quotedCost: 30 };

    const paid = payPirateTribute(state, current.id, 'player');
    expect(paid.ok).toBe(true);
    expect(paid.state.pirates!.factions[current.id]?.transitionGuards.rebuildProgress)
      .toBe(PIRATE_REBUILD.tributeBonus);

    const afterLoss = recordPirateShipLoss(paid.state, current.id);
    const lossGuards = afterLoss.pirates!.factions[current.id]?.transitionGuards;
    expect(lossGuards?.rebuildProgress).toBeUndefined();
    expect(lossGuards?.rebuildPausedUntilRound).toBe(state.turn + PIRATE_REBUILD.shipLossCooldownRounds);

    const assaultState = stateFixture();
    const enclave = addFaction(assaultState, faction('raiding'));
    enclave.transitionGuards = { emittedEventKeys: [], rebuildProgress: 5 };
    addUnit(assaultState, 'attacker', 'trireme', 'player', { q: 5, r: 4 });
    const assaulted = assaultPirateEnclave(assaultState, enclave.id, 'attacker');
    expect(assaulted.ok).toBe(true);
    expect(assaulted.destroyed).toBe(false);
    const assaultGuards = assaulted.state.pirates!.factions[enclave.id]?.transitionGuards;
    expect(assaultGuards?.rebuildProgress).toBe(5 - PIRATE_REBUILD.enclaveAssaultPenalty);
    expect(assaultGuards?.rebuildPausedUntilRound).toBe(assaultState.turn + PIRATE_REBUILD.enclaveAssaultCooldownRounds);
  });

  it('scales tribute, late-era contracts (stage 5-9), and bounties with civ economy (#2333 F6)', () => {
    const poorState = stateFixture();
    const richState = stateFixture();
    owned(richState.civilizations, 'player').gold = 2000;
    // Give richState several gold-producing coastal cities so grossGoldPerTurn exceeds the base floor.
    for (let i = 0; i < 4; i++) {
      const city = addCity(richState, `rich-${i}`, 'player', { q: i, r: 0 });
      richState.cities[city.id] = { ...city, population: 12, buildings: ['market', 'bank', 'stock_exchange'] };
    }

    const poorFaction = addFaction(poorState, faction('raiding', undefined, 6));
    poorFaction.demandByCiv.player = { demandedRound: 19, lastReminderRound: 19, quotedCost: 55 };
    const richFaction = addFaction(richState, faction('raiding', undefined, 6));
    richFaction.demandByCiv.player = { demandedRound: 19, lastReminderRound: 19, quotedCost: 55 };

    const poorQuote = getPirateTributeQuote(poorState, poorFaction.id, 'player');
    const richQuote = getPirateTributeQuote(richState, richFaction.id, 'player');
    expect(poorQuote.cost).toBe(getPirateTributeCost('raiding', 6));
    expect(richQuote.cost).toBeGreaterThan(poorQuote.cost);

    const poorDestroyed = destroyPirateFaction(poorState, {
      factionId: poorFaction.id, destroyedByOwnerId: 'player', reason: 'combat', position: { q: 5, r: 5 },
    });
    const richDestroyed = destroyPirateFaction(richState, {
      factionId: richFaction.id, destroyedByOwnerId: 'player', reason: 'combat', position: { q: 5, r: 5 },
    });
    expect(richDestroyed.bountyAwarded).toBeGreaterThan(poorDestroyed.bountyAwarded);

    // Stage 8 deep-sea flotilla is hireable and scales contract cost with employer economy.
    const flotilla = addFaction(richState, {
      ...faction('blockading', {
        kind: 'deep-sea-flotilla', flagshipUnitId: 'flag-8', relocation: { planned: null, lastRelocatedRound: null },
      }, 8),
      id: 'pirate-8',
    });
    addUnit(richState, 'flag-8', 'pirate_mothership', flotilla.id, { q: 4, r: 4 });
    revealKnownCoastalTarget(richState);
    const contractQuote = getPirateContractQuote(richState, flotilla.id, 'player', 'ai-1');
    expect(contractQuote.available).toBe(true);
    expect(contractQuote.cost).toBeGreaterThan(getPirateTributeCost('blockading', 8) * 2);
  });
});




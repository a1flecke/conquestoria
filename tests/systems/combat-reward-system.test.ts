import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { claimIncomingStock, deliverIncomingStock } from '@/domain/resources/reserve-ledger.commands';
import { createEmptyReserveLedger, getStoredQuantity } from '@/domain/resources/reserve-ledger.queries';
import { resourceGoodId } from '@/domain/resources/trade-goods.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { BEAST_OWNER, CRISIS_FORCE_OWNER } from '@/kernel/owner-kind';
import {
  applyCombatOutcomeToState,
  calculateDefeatReward,
  collectCombatRewards,
  getCaptureKind,
  getCaptureNotificationLabel,
  isCapturableNavalMilitary,
  meetsCaptureMargin,
} from '@/systems/combat-reward-system';
import { getExperienceToNextTier, getVeterancyCombatModifier, getVeterancyTier } from '@/domain/roster/veterancy-tiers.catalog';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';
import type { BeastLair, City, CombatResult, GameState, GeneralCareerEvent, GeneralHistoryEntry, UnitType } from '@/core/types';
import { createNewGame } from '@/engine/setup/game-state';
import { EventBus } from '@/kernel/event-bus';
import { selectDefenderForAttack } from '@/domain/combat/combat-defense-strength.queries';
import { assertAirBaseIntegrity, assertNoIllegalBlockingOccupancy } from '../helpers/save-state-invariants';
import { owned, ownedDiplomacy, ownedPirates } from '../helpers/owned-state';
import { completeCivs } from '../helpers/complete-civs';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

describe('combat-reward-system', () => {
  it('maps experience to named veterancy tiers and next thresholds', () => {
    const recruit = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());
    const seasoned = { ...recruit, experience: 10 };
    const veteran = { ...recruit, experience: 25 };
    const elite = { ...recruit, experience: 50 };

    expect(getVeterancyTier(recruit)).toMatchObject({ id: 'recruit', label: 'Recruit' });
    expect(getVeterancyTier(seasoned)).toMatchObject({ id: 'seasoned', label: 'Seasoned' });
    expect(getVeterancyTier(veteran)).toMatchObject({ id: 'veteran', label: 'Veteran' });
    expect(getVeterancyTier(elite)).toMatchObject({ id: 'elite', label: 'Elite' });
    expect(getExperienceToNextTier(recruit)).toBe(10);
    expect(getExperienceToNextTier(seasoned)).toBe(15);
    expect(getExperienceToNextTier(veteran)).toBe(25);
    expect(getExperienceToNextTier(elite)).toBeNull();
  });

  it('converts veterancy tiers into small combat modifiers', () => {
    const unit = createUnit('warrior', 'player', { q: 0, r: 0 }, mkC());

    expect(getVeterancyCombatModifier({ ...unit, experience: 0 })).toBe(0);
    expect(getVeterancyCombatModifier({ ...unit, experience: 10 })).toBe(0.05);
    expect(getVeterancyCombatModifier({ ...unit, experience: 25 })).toBe(0.1);
    expect(getVeterancyCombatModifier({ ...unit, experience: 50 })).toBe(0.15);
  });

  it('calculates deterministic combat spoils for the same seed', () => {
    const victor = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'winner', health: 44 };
    const defeated = { ...createUnit('warrior', 'barbarian', { q: 1, r: 0 }, mkC()), id: 'fallen' };

    const first = calculateDefeatReward({ victor, defeated, seed: 64 });
    const second = calculateDefeatReward({ victor, defeated, seed: 64 });

    expect(first).toEqual(second);
    expect(first.experienceAwarded).toBeGreaterThanOrEqual(10);
    expect(first.healthRestored).toBeGreaterThan(0);
    expect(first.goldAwarded).toBeGreaterThan(0);
  });

  it('gives reduced rewards for defeating non-combat units', () => {
    const victor = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'winner', health: 60 };
    const defeated = { ...createUnit('settler', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'settler' };

    const reward = calculateDefeatReward({ victor, defeated, seed: 64 });

    expect(reward.experienceAwarded).toBe(3);
    expect(reward.goldAwarded).toBe(1);
    expect(reward.surprise).toBeNull();
  });

  it('does not report gold rewards for victors without a gold ledger', () => {
    const victor = { ...createUnit('warrior', 'barbarian', { q: 0, r: 0 }, mkC()), id: 'winner', health: 60 };
    const defeated = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'fallen' };

    const reward = calculateDefeatReward({ victor, defeated, seed: 64 });

    expect(reward.goldAwarded).toBe(0);
  });

  it('does not report ordinary civilization gold for pirate victors', () => {
    const victor = { ...createUnit('warrior', 'pirate-7', { q: 0, r: 0 }, mkC()), id: 'winner', health: 60 };
    const defeated = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'fallen' };

    const reward = calculateDefeatReward({ victor, defeated, seed: 64 });

    expect(reward.experienceAwarded).toBeGreaterThan(0);
    expect(reward.goldAwarded).toBe(0);
  });

  it('collects a reward for the surviving attacker when the defender dies', () => {
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 50 };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender' };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 12,
      defenderDamage: 100,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const rewards = collectCombatRewards(result, attacker, defender, 64);

    expect(rewards).toHaveLength(1);
    expect(rewards[0]).toMatchObject({
      recipientUnitId: 'attacker',
      recipientCivId: 'player',
      defeatedUnitId: 'defender',
    });
  });

  it('collects a reward for the surviving defender when the attacker dies', () => {
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 50 };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 100,
      defenderDamage: 12,
      attackerSurvived: false,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const rewards = collectCombatRewards(result, attacker, defender, 64);

    expect(rewards).toHaveLength(1);
    expect(rewards[0]).toMatchObject({
      recipientUnitId: 'defender',
      recipientCivId: 'ai-1',
      defeatedUnitId: 'attacker',
    });
  });

  it('collects no reward when both units die', () => {
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker' };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender' };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 100,
      defenderDamage: 100,
      attackerSurvived: false,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    expect(collectCombatRewards(result, attacker, defender, 64)).toEqual([]);
  });

  // #1985: the fight that sank a pirate raid's target left the raid naming the dead ship (the cascade's scrub ran on
  // working copies that did not carry `pirates`), and a reload ends such a raid, so the round ended off the fixed point.
  it('ends a pirate raid whose target the fight destroys', () => {
    const state = makeRewardState();
    state.pirates = { ...createEmptyPirateState(), factions: { 'pirate-1': {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding', maritimeStage: 1, notoriety: 2,
      shipIds: ['raider'], headquarters: { kind: 'coastal-enclave', position: { q: 5, r: 5 }, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: {}, demandByCiv: {}, contract: null, transitionGuards: { emittedEventKeys: [] },
      intent: { kind: 'raid', targetCivId: state.units.defender!.owner, targetUnitId: 'defender', plannedRound: state.turn, mode: 'engage', leaderUnitId: 'raider' },
    } satisfies PirateFactionState } };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.pirates!.factions['pirate-1']!.intent).toBeNull();
  });

  it('records one surviving combat win at the shared settled-outcome source', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.legendaryWonderHistory?.militaryFacts).toContainEqual({
      id: 'combat-win:3:attacker:defender:attacker',
      kind: 'surviving-combat-win', civId: 'player', unitId: 'attacker', role: 'frontline', turn: 3,
    });
  });

  it('records a Fort repel only when the settled defender survives on its own completed Fort', () => {
    const state = makeRewardState();
    owned(state, 'map').tiles['1,0'] = {
      coord: { q: 1, r: 0 }, terrain: 'plains', elevation: 'lowland', resource: null,
      improvement: 'fort', improvementTurnsLeft: 0, owner: 'ai-1', hasRiver: false, wonder: null,
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 0,
      attackerSurvived: false, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.legendaryWonderHistory?.militaryFacts).toContainEqual({
      id: 'fortification-repel:3:attacker:defender:defender',
      kind: 'fortification-repel', civId: 'ai-1', unitId: 'defender', tier: 'fort', turn: 3,
    });
  });
});

function makeRewardState(): WorkingState {
  const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 40 };
  const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 1 };
  return completeCivs({
    turn: 3,
    era: 1,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: { width: 4, height: 4, wrapsHorizontally: false, rivers: [], tiles: {} },
    units: { attacker, defender },
    cities: {
      'player-survival-city': {
        id: 'player-survival-city', owner: 'player', name: 'Player City',
        position: { q: 3, r: 3 }, ownedTiles: [], buildings: [], population: 1,
      } as unknown as City,
      'ai-survival-city': {
        id: 'ai-survival-city', owner: 'ai-1', name: 'AI City',
        position: { q: 2, r: 3 }, ownedTiles: [], buildings: [], population: 1,
      } as unknown as City,
    },
    civilizations: {
      player: {
        id: 'player',
        name: 'Player',
        color: '#fff',
        isHuman: true,
        civType: 'rome',
        cities: [],
        units: ['attacker'],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 1 } },
      },
      'ai-1': {
        id: 'ai-1',
        name: 'AI',
        color: '#d94a4a',
        isHuman: false,
        civType: 'egypt',
        cities: [],
        units: ['defender'],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 1 } },
      },
    },
    barbarianCamps: {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: { mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0, tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal' },
    tribalVillages: {},
    discoveredWonders: {},
    wonderDiscoverers: {},
    embargoes: [],
    defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 },
  } as WorkingState);
}

describe('applyCombatOutcomeToState', () => {
  it('cleans up a defeated crisis force through the shared human or AI combat path', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), owner: CRISIS_FORCE_OWNER };
    owned(state.civilizations, 'ai-1').units = [];
    state.crisisForces = {
      'force-1': {
        id: 'force-1', targetCivId: 'player', severity: 'standard', createdTurn: 1,
        unitIds: ['defender'],
      },
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.crisisForces).toEqual({});
  });

  it('breaks a Rogue Host immediately when the shared combat path removes its Handler', () => {
    const state = makeRewardState();
    const handler = { ...fixtureValue(state.units.defender), id: 'handler', type: 'rogue_handler' as const, owner: CRISIS_FORCE_OWNER };
    const elephant = { ...fixtureValue(state.units.defender), id: 'elephant', type: 'rogue_elephant' as const, owner: CRISIS_FORCE_OWNER, position: { q: 2, r: 0 } };
    state.units = { attacker: fixtureValue(state.units.attacker), handler, elephant };
    owned(state.civilizations, 'ai-1').units = [];
    state.crisisForces = { host: { id: 'host', targetCivId: 'player', severity: 'standard', createdTurn: 1, unitIds: ['handler', 'elephant'] } };
    state.rogueElephantHosts = { player: { targetCivId: 'player', forceId: 'host', phase: 'active', createdTurn: 1 } };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'handler', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.handler).toBeUndefined();
    expect(applied.state.units.elephant?.type).toBe('beast_stampede_herd');
    expect(applied.state.rogueElephantHosts?.player).toMatchObject({ phase: 'dispersing', dispersalTurnsRemaining: 3 });
    expect(applied.state.stampedes?.player).toBeUndefined();
    expect(applied.rewards).toEqual([]);
  });

  it('destroys aircraft based on a carrier that combat removes', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'warrior', owner: 'player' };
    const carrier = { ...fixtureValue(state.units.defender), id: 'carrier', type: 'carrier' as const, owner: 'ai-1' };
    state.units = { attacker: fixtureValue(state.units.attacker), carrier, based: { ...carrier, id: 'based', type: 'biplane', airBase: { kind: 'carrier', unitId: 'carrier' } } };
    owned(state.civilizations, 'ai-1').units = ['carrier', 'based'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'carrier', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20, attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.based).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).not.toContain('based');
  });

  // #1198: the air wing used to be destroyed only when the carrier was the attacker/defender of the fight. A
  // carrier killed by SPLASH went through the same removal but kept its jets alive (air-base-integrity violated).
  it('a carrier killed by splash takes its based aircraft with it (#1198)', () => {
    const state = makeRewardState();
    const carrier = { ...fixtureValue(state.units.defender), id: 'carrier', type: 'carrier' as const, owner: 'ai-1', health: 10, position: { q: 2, r: 0 } };
    state.units = {
      attacker: fixtureValue(state.units.attacker),
      defender: fixtureValue(state.units.defender),
      carrier,
      based: { ...carrier, id: 'based', type: 'biplane', health: 100, airBase: { kind: 'carrier', unitId: 'carrier' } },
    };
    owned(state.civilizations, 'ai-1').units = ['defender', 'carrier', 'based'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 10,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      splashHits: [{ unitId: 'carrier', damage: 50 }],
    } as CombatResult;

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.carrier).toBeUndefined();
    expect(applied.state.units.based).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).toEqual(['defender']);
  });

  // Gene Therapy promises "Units survive a lethal hit once per cooldown": a lethal splash hit is one.
  it('a gene-therapy-ready unit survives a lethal splash hit at 1 HP and spends the charge', () => {
    const state = makeRewardState();
    const bystander = { ...fixtureValue(state.units.defender), id: 'bystander', owner: 'ai-1', health: 10, position: { q: 2, r: 0 }, geneTherapyReady: true };
    state.units = { attacker: fixtureValue(state.units.attacker), defender: fixtureValue(state.units.defender), bystander };
    owned(state.civilizations, 'ai-1').units = ['defender', 'bystander'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 10,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      splashHits: [{ unitId: 'bystander', damage: 50 }],
    } as CombatResult;

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.bystander).toMatchObject({ health: 1, geneTherapyReady: false });
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).toContain('bystander');
  });

  // #1198: a caravan killed in combat ends the route it was running, whoever the executor is. The removal is
  // the one place that knows; the route event is announced from the shared result, once, only for a real
  // execution (a bus), never for a hypothetical fight.
  describe('a caravan killed in combat (#1198)', () => {
    function withCaravan() {
      const state = makeRewardState();
      state.marketplace = {
        prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
        tradeRoutes: [{ id: 'route-1', fromCityId: 'a', toCityId: 'b', goldPerTrip: 5, turnsPerTrip: 3 }],
      } as unknown as GameState['marketplace'];
      // A barbarian cannot take prisoners (`canCaptureDefeatedUnits`), so the caravan is destroyed, not captured.
      // (A caravan captured by a major civ is released from its route instead: `releaseCapturedUnitCommitments`
      // ends the route with reason 'unit-captured' — pinned in the capture tests below.)
      state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'barbarian' };
      state.units.defender = { ...fixtureValue(state.units.defender), type: 'caravan', committedToRouteId: 'route-1' };
      const result: CombatResult = {
        attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
        attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 1,
        attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
      };
      return { state, result };
    }

    it('removes only the defeated hunt ship’s fleet in the combat result', () => {
      const { state, result } = withCaravan();
      state.units.defender = { ...fixtureValue(state.units.defender), type: 'trireme', owner: 'pirate', committedToRouteId: undefined };
      const hunt = { id: 'hunt', unitId: 'defender', targetCivId: 'player', targetCityId: 'port',
        landmassId: 'continent-1', era: 5, plunderCooldown: 0 } as const;
      const other = { ...hunt, id: 'other', unitId: 'other-ship' };
      state.pirateFleets = { hunt, other };
      const applied = applyCombatOutcomeToState(state, result, 64);
      expect(applied.state.units.defender).toBeUndefined();
      expect(applied.state.pirateFleets).toEqual({ other });
      expect(state.pirateFleets.hunt).toBe(hunt);
    });

    it.each(['player', 'barbarian'])('destroys incoming claims when %s defeats the carrier', owner => {
      const { state, result } = withCaravan();
      state.units.attacker = { ...fixtureValue(state.units.attacker), owner };
      const goodId = resourceGoodId('iron');
      const claim = claimIncomingStock(createEmptyReserveLedger(), { id: 'cargo', ownerCivId: 'ai-1', goodId, amount: 4 });
      if (!claim.ok) throw new Error('fixture could not reserve shipment');
      state.materialReservesByCiv = { 'ai-1': claim.ledger };
      Object.assign(fixtureValue(state.marketplace!.tradeRoutes[0]), {
        manifest: { ownerCivId: 'ai-1', items: [{ claimId: 'cargo', goodId, amount: 4 }] },
      });
      const applied = applyCombatOutcomeToState(state, result, 64);
      expect(Boolean(applied.defenderCaptured)).toBe(owner === 'player');
      expect(applied.state.marketplace!.tradeRoutes).toEqual([]);
      const ledger = applied.state.materialReservesByCiv!['ai-1'];
      expect(getStoredQuantity(fixtureValue(ledger), goodId)).toBe(0);
      expect(deliverIncomingStock(fixtureValue(ledger), 'cargo').ok).toBe(false);
      expect(deliverIncomingStock(claim.ledger, 'cargo').ok).toBe(true);
    });

    it('ends its route in state and announces it exactly once', () => {
      const { state, result } = withCaravan();
      const bus = new EventBus();
      const ended: unknown[] = [];
      bus.on('trade:route-ended', payload => ended.push(payload));

      const applied = applyCombatOutcomeToState(state, result, 64, bus);

      expect(applied.state.units.defender).toBeUndefined();
      expect(applied.state.marketplace!.tradeRoutes).toEqual([]);
      expect(ended).toEqual([{ routeId: 'route-1', fromCityId: 'a', toCityId: 'b', reason: 'unit-died' }]);
    });

    it('still ends the route without a bus, but announces nothing (lookahead)', () => {
      const { state, result } = withCaravan();
      const applied = applyCombatOutcomeToState(state, result, 64);
      expect(applied.state.marketplace!.tradeRoutes).toEqual([]);
    });
  });

  // #1200: these are consequences of the FIGHT, not of whichever executor ran it. They used to be re-applied
  // (or forgotten) by the player controller, the AI turn and the barbarian loop separately.
  describe('consequences of a kill belong to the shared outcome (#1200)', () => {
    const killResult = (): CombatResult => ({
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 1,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    });
    const withCamp = (state: WorkingState): WorkingState => {
      state.barbarianCamps = { 'camp-1': { id: 'camp-1', position: { q: 1, r: 0 }, strength: 5, spawnCooldown: 5 } } as GameState['barbarianCamps'];
      return state;
    };
    const barbarianDefender = (state: WorkingState): WorkingState => {
      state.units.defender = { ...fixtureValue(state.units.defender), owner: 'barbarian' };
      owned(state.civilizations, 'ai-1').units = [];
      return state;
    };

    it('destroys the camp under a unit a major civ kills, and reports it as a fact', () => {
      const control = applyCombatOutcomeToState(barbarianDefender(makeRewardState()), killResult(), 64);
      const applied = applyCombatOutcomeToState(withCamp(barbarianDefender(makeRewardState())), killResult(), 64);

      expect(applied.campDestroyed).toEqual({ campId: 'camp-1', reward: 25 });
      expect(applied.state.barbarianCamps).toEqual({});
      expect(fixtureValue(applied.state.civilizations.player).gold - fixtureValue(control.state.civilizations.player).gold).toBe(25);
    });

    it('announces the destroyed camp once, for a real execution only', () => {
      const bus = new EventBus();
      const destroyed: unknown[] = [];
      bus.on('barbarian:camp-destroyed', payload => destroyed.push(payload));

      applyCombatOutcomeToState(withCamp(barbarianDefender(makeRewardState())), killResult(), 64);
      expect(destroyed).toEqual([]);
      applyCombatOutcomeToState(withCamp(barbarianDefender(makeRewardState())), killResult(), 64, bus);
      expect(destroyed).toEqual([{ campId: 'camp-1', reward: 25 }]);
    });

    it('leaves the camp alone when the defender survives, or the killer is not a major civ', () => {
      const survives = { ...killResult(), defenderSurvived: true, defenderDamage: 0 };
      expect(applyCombatOutcomeToState(withCamp(barbarianDefender(makeRewardState())), survives, 64).state.barbarianCamps)
        .toHaveProperty('camp-1');

      const pirateKill = withCamp(barbarianDefender(makeRewardState()));
      pirateKill.units.attacker = { ...fixtureValue(pirateKill.units.attacker), owner: 'pirate-1' };
      owned(pirateKill.civilizations, 'player').units = [];
      const applied = applyCombatOutcomeToState(pirateKill, killResult(), 64);
      expect(applied.campDestroyed).toBeUndefined();
      expect(applied.state.barbarianCamps).toHaveProperty('camp-1');
    });

    it('ends the route of a caravan that is CAPTURED, and frees the prize from its commitment', () => {
      const state = makeRewardState();
      state.marketplace = {
        prices: {}, priceHistory: {}, fashionable: null, fashionTurnsLeft: 0,
        tradeRoutes: [{ id: 'route-1', fromCityId: 'a', toCityId: 'b', goldPerTrip: 5, turnsPerTrip: 3 }],
      } as unknown as GameState['marketplace'];
      state.units.defender = { ...fixtureValue(state.units.defender), type: 'caravan', committedToRouteId: 'route-1', routeDirection: 'outbound' };
      const bus = new EventBus();
      const ended: unknown[] = [];
      bus.on('trade:route-ended', payload => ended.push(payload));

      const applied = applyCombatOutcomeToState(state, killResult(), 64, bus);

      expect(applied.defenderCaptured).toBe(true);
      expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
      expect(fixtureValue(applied.state.units.defender).committedToRouteId).toBeUndefined();
      expect(fixtureValue(applied.state.units.defender).routeDirection).toBeUndefined();
      expect(applied.state.marketplace!.tradeRoutes).toEqual([]);
      expect(ended).toEqual([{ routeId: 'route-1', fromCityId: 'a', toCityId: 'b', reason: 'unit-captured' }]);
    });

    it('records the fight for EVERY major civ in it, at the fight\'s landmass (idle-pressure bookkeeping)', () => {
      const state = makeRewardState();
      owned(state, 'map').tiles['1,0'] = draftOf({ coord: { q: 1, r: 0 }, terrain: 'grassland', regionKey: 'land-1' } as unknown as GameState['map']['tiles'][string]);
      const applied = applyCombatOutcomeToState(state, { ...draftOf(killResult()), defenderSurvived: true, defenderDamage: 10 }, 64);

      expect(fixtureValue(applied.state.civilizations.player).lastCombatTurnByLandmass).toEqual({ 'land-1': 3 });
      expect(fixtureValue(applied.state.civilizations['ai-1']).lastCombatTurnByLandmass).toEqual({ 'land-1': 3 });
    });

    // The actor-complete parity the issue asks for, at the one function every executor funnels through
    // (the architecture pin in architecture-boundaries.test.ts proves they all do): the same kill by a human
    // and by an AI civ yields the same consequences.
    it.each([
      ['player', 'ai-1'],
      ['ai-1', 'player'],
    ])('applies identical consequences whether the killer is %s (human) or its mirror (%s)', (killer, bystander) => {
      const state = barbarianDefender(withCamp(makeRewardState()));
      state.units.attacker = { ...fixtureValue(state.units.attacker), owner: killer };
      owned(state.civilizations, 'player').units = killer === 'player' ? ['attacker'] : [];
      owned(state.civilizations, 'ai-1').units = killer === 'ai-1' ? ['attacker'] : [];
      owned(state, 'map').tiles['1,0'] = draftOf({ coord: { q: 1, r: 0 }, terrain: 'grassland', regionKey: 'land-1' } as unknown as GameState['map']['tiles'][string]);

      const applied = applyCombatOutcomeToState(state, killResult(), 64);

      expect(applied.campDestroyed).toEqual({ campId: 'camp-1', reward: 25 });
      expect(applied.state.barbarianCamps).toEqual({});
      expect(fixtureValue(applied.state.civilizations[killer]).lastCombatTurnByLandmass).toEqual({ 'land-1': 3 });
      expect(fixtureValue(applied.state.civilizations[killer]).gold).toBeGreaterThanOrEqual(25);
      expect(fixtureValue(applied.state.civilizations[bystander]).gold).toBe(0);
    });

    it('does not invent a record for a rosterless owner', () => {
      const state = barbarianDefender(makeRewardState());
      owned(state, 'map').tiles['1,0'] = draftOf({ coord: { q: 1, r: 0 }, terrain: 'grassland', regionKey: 'land-1' } as unknown as GameState['map']['tiles'][string]);
      const applied = applyCombatOutcomeToState(state, killResult(), 64);
      expect(Object.keys(applied.state.civilizations).sort()).toEqual(['ai-1', 'player']);
      expect(fixtureValue(applied.state.civilizations['ai-1']).lastCombatTurnByLandmass).toBeUndefined();
    });
  });

  it.each([
    ['player', 'ai-1'],
    ['ai-1', 'player'],
  ])('records a %s attack in the defending major civilization history', (attackerOwner, defenderOwner) => {
    const state = makeRewardState();
    owned(state.units, 'attacker').owner = attackerOwner;
    owned(state.units, 'defender').owner = defenderOwner;
    owned(state.civilizations, 'player').units = attackerOwner === 'player' ? ['attacker'] : ['defender'];
    owned(state.civilizations, 'ai-1').units = attackerOwner === 'ai-1' ? ['attacker'] : ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.civilizations[defenderOwner]).diplomacy.events).toContainEqual({
      type: 'military_attacked',
      turn: state.turn,
      otherCiv: attackerOwner,
      weight: 1,
    });
  });

  it('sets revealedThisTurn on a surviving submarine attacker', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'submarine', owner: 'ai-1' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'player' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 20,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.attacker?.revealedThisTurn).toBe(true);
  });

  it('sets revealedThisTurn on a missile_submarine attacker too', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'missile_submarine', owner: 'ai-1' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'player' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 20,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.attacker?.revealedThisTurn).toBe(true);
  });

  it('does not set revealedThisTurn on a non-submarine attacker', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'destroyer', owner: 'ai-1' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'player' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 20,
      attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.attacker?.revealedThisTurn).toBeUndefined();
  });

  it('does not create major-civilization attack history for world actors', () => {
    const state = makeRewardState();
    owned(state.units, 'attacker').owner = 'barbarian';
    owned(state.civilizations, 'player').units = [];
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.civilizations['ai-1']).diplomacy.events)
      .not.toContainEqual(expect.objectContaining({ type: 'military_attacked' }));
  });

  it('records the killer civ on a Hunt crisis (MR3) when its beast defender is defeated', () => {
    const state = makeRewardState();
    owned(state.units, 'defender').owner = 'beasts';
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'ai-1',
        cityIds: [], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 1,
        huntEntityId: 'defender', foeName: 'Test Beast',
      },
    };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);
    expect(applied.defenderDefeated).toBe(true);
    expect(fixtureValue(applied.state.activeCrises!['crisis-1']).lastHuntKillerCivId).toBe('player');
  });

  it('does not attribute a hunt kill to a non-major-civ killer (e.g. a barbarian), leaving lastHuntKillerCivId unset so the target-civ fallback still applies at resolution', () => {
    const state = makeRewardState();
    owned(state.units, 'attacker').owner = 'barbarian';
    owned(state.units, 'defender').owner = 'beasts';
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'ai-1',
        cityIds: [], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 1,
        huntEntityId: 'defender', foeName: 'Test Beast',
      },
    };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);
    expect(applied.defenderDefeated).toBe(true);
    expect(fixtureValue(applied.state.activeCrises!['crisis-1']).lastHuntKillerCivId).toBeUndefined();
  });

  it('does not record hunt-killer attribution for an ordinary (non-hunt) unit kill', () => {
    const state = makeRewardState();
    state.activeCrises = {
      'crisis-1': {
        id: 'crisis-1', flavorId: 'beast-awakening', archetype: 'hunt', targetCivId: 'ai-1',
        cityIds: [], tileKeys: [], startedTurn: 1, stage: 'menacing', turnsInStage: 1,
        huntEntityId: 'some-other-unit', foeName: 'Test Beast',
      },
    };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);
    expect(fixtureValue(applied.state.activeCrises!['crisis-1']).lastHuntKillerCivId).toBeUndefined();
  });

  it('records a recent aggressor in minor-civ diplomacy at the combat source', () => {
    const state = makeRewardState();
    owned(state.units, 'defender').owner = 'mc-test';
    owned(state.civilizations, 'ai-1').units = [];
    state.minorCivs['mc-test'] = {
      id: 'mc-test',
      definitionId: 'sparta',
      cityId: 'minor-city',
      units: ['defender'],
      diplomacy: {
        relationships: { player: -50 },
        treaties: [],
        events: [],
        atWarWith: ['player'],
      },
      activeQuests: {},
      chainStatusByCiv: {},
      questCooldownUntilByCiv: {},
      lastNotifiedStatusByCiv: {},
      isDestroyed: false,
      garrisonCooldown: 0,
      lastEraUpgrade: 1,
    } as never;
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 5,
      defenderDamage: 5,
      attackerSurvived: true,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(completeCivs(state), result, 64);

    expect(fixtureValue(applied.state.minorCivs['mc-test']).diplomacy.events).toContainEqual({
      type: 'military_attacked',
      turn: state.turn,
      otherCiv: 'player',
      weight: 1,
    });
  });

  it('removes the defeated unit, spends the attacker, and applies XP, healing, and gold', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 10,
      defenderDamage: 100,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.defender).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).toEqual([]);
    expect(fixtureValue(applied.state.units.attacker).experience).toBeGreaterThan(0);
    expect(fixtureValue(applied.state.units.attacker).health).toBeGreaterThan(30);
    expect(fixtureValue(applied.state.units.attacker).movementPointsLeft).toBe(0);
    expect(fixtureValue(applied.state.units.attacker).hasMoved).toBe(true);
    expect(fixtureValue(applied.state.civilizations.player).gold).toBeGreaterThan(0);
    expect(applied.rewards[0]?.message).toMatch(/Combat reward/);
  });

  it('records an attributed hostile defeat at the combat mutation source', () => {
    const state = makeRewardState();
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, relationships: { player: 0 } },
      activeQuests: {
        player: {
          id: 'quest-defeat', type: 'defeat_units', description: 'Defeat one enemy',
          target: { type: 'defeat_units', count: 1, nearPosition: { q: 1, r: 0 }, radius: 3 },
          reward: { relationshipBonus: 10 }, progress: 0, status: 'active',
          turnIssued: state.turn, expiresOnTurn: state.turn + 20,
        },
      },
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 10, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.questTransitions.some(transition => transition.type === 'completed')).toBe(true);
    expect(fixtureValue(applied.state.minorCivs['mc-sparta']).activeQuests.player).toBeUndefined();
  });

  it.each(['barbarian', 'pirate-1', 'missing-major'])('destroys a civilian without creating a partial civilization for %s', owner => {
    // 'barbarian' is not a key in state.civilizations (classifyOwner routes it separately).
    // Before this fix, the capture branch unconditionally wrote
    // civilizations['barbarian'] = { ...undefined, units: [...] } — a malformed partial
    // civ object missing every required field (cities, techState, diplomacy, ...), which
    // crashes the first downstream code that iterates Object.values(state.civilizations)
    // assuming complete civ objects (e.g. getCrisisEligibleCivIds's civ.cities.length).
    // Barbarians raiding workers/caravans (their core raid behavior, see barbarian-system.ts)
    // makes this the single most common combat outcome in the game — this must destroy, not
    // silently corrupt state.
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
    expect(Object.hasOwn(applied.state.civilizations, owner)).toBe(false);
  });

  it('destroys (never captures) a civilian defeated by a minor civ — minor civs track units in state.minorCivs, not state.civilizations (#541 second-pass review)', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'mc-sparta' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: ['attacker'],
      diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 1 } },
      activeQuests: {}, chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.civilizations['mc-sparta']).toBeUndefined();
  });

  it('still counts a captured (not destroyed) civilian toward a defeat_units quest (#541 second-pass review)', () => {
    // eligibleHostileUnits (quest-objective-system.ts) treats any hostile unit as a valid
    // defeat_units target, civilians included. Capture sets defenderActuallyDefeated to
    // false, so without this the quest silently stops progressing whenever the player
    // captures rather than kills — a real regression the capture generalization exposed.
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    state.minorCivs['mc-sparta'] = {
      id: 'mc-sparta', definitionId: 'sparta', cityId: 'mc-city', units: [],
      diplomacy: { ...fixtureValue(state.civilizations.player).diplomacy, relationships: { player: 0 } },
      activeQuests: {
        player: {
          id: 'quest-defeat', type: 'defeat_units', description: 'Defeat one enemy',
          target: { type: 'defeat_units', count: 1, nearPosition: { q: 1, r: 0 }, radius: 3 },
          reward: { relationshipBonus: 10 }, progress: 0, status: 'active',
          turnIssued: state.turn, expiresOnTurn: state.turn + 20,
        },
      },
      chainStatusByCiv: {}, questCooldownUntilByCiv: {}, lastNotifiedStatusByCiv: {},
      isDestroyed: false, garrisonCooldown: 0, lastEraUpgrade: 1,
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(applied.questTransitions.some(transition => transition.type === 'completed')).toBe(true);
    expect(fixtureValue(applied.state.minorCivs['mc-sparta']).activeQuests.player).toBeUndefined();
  });

  it('restores victory health from the survivor post-combat health', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), health: 100 };
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 20,
      defenderDamage: 100,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.rewards[0]?.healthRestored).toBe(8);
    expect(fixtureValue(applied.state.units.attacker).health).toBe(88);
  });

  it('does not award civilization gold to barbarian victors without a civ ledger', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'barbarian' };
    owned(state.civilizations, 'player').units = [];
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 0,
      defenderDamage: 100,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.units.attacker).experience).toBeGreaterThan(0);
    expect(fixtureValue(applied.state.civilizations.player).gold).toBe(0);
  });

  it('surviving attacker has hasActed set to true after combat', () => {
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 80 };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 80 };

    const minimalState = {
      units: { attacker, defender },
      civilizations: {
        player: { units: ['attacker'], cities: ['home'] },
        'ai-1': { units: ['defender'], cities: ['away'] },
      },
      cities: { home: { id: 'home', owner: 'player' }, away: { id: 'away', owner: 'ai-1' } },
      map: { tiles: {}, rivers: [] },
    } as unknown as import('@/core/types').GameState;

    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 10,
      defenderDamage: 20,
      attackerSurvived: true,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(completeCivs(minimalState), result, 42);
    const updatedAttacker = applied.state.units['attacker'];
    expect(updatedAttacker?.hasActed).toBe(true);
    expect(updatedAttacker?.movementPointsLeft).toBe(0);
  });

  it('surviving attacker who is destroyed does not appear in the updated unit map', () => {
    const attacker = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 10 };
    const defender = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 80 };

    const minimalState = {
      units: { attacker, defender },
      civilizations: {
        player: { units: ['attacker'] },
        'ai-1': { units: ['defender'] },
      },
      map: { tiles: {}, rivers: [] },
    } as unknown as import('@/core/types').GameState;

    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'defender',
      attackerDamage: 100,
      defenderDamage: 5,
      attackerSurvived: false,
      defenderSurvived: true,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(completeCivs(minimalState), result, 42);
    expect(applied.state.units['attacker']).toBeUndefined();
    expect(applied.attackerDefeated).toBe(true);
  });

  it('removes loaded cargo when a Transport is destroyed in combat', () => {
    const state = makeRewardState();
    const transport = {
      ...createUnit('transport', 'ai-1', { q: 1, r: 0 }, mkC()),
      id: 'transport',
      cargoUnitIds: ['cargo'],
    };
    const cargo = {
      ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()),
      id: 'cargo',
      transportId: 'transport',
    };
    state.units = {
      attacker: fixtureValue(state.units.attacker),
      transport,
      cargo,
    };
    owned(state.civilizations, 'ai-1').units = ['transport', 'cargo'];
    const result: CombatResult = {
      attackerId: 'attacker',
      defenderId: 'transport',
      attackerDamage: 0,
      defenderDamage: 100,
      attackerSurvived: true,
      defenderSurvived: false,
      attackerStrength: 20,
      defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 },
      defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.transport).toBeUndefined();
    expect(applied.state.units.cargo).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).toEqual([]);
  });

  it('breaks tribute as soon as its payer attacks that pirate faction', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), owner: 'pirate-1' };
    owned(state.civilizations, 'ai-1').units = [];
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding',
      maritimeStage: 3, notoriety: 2, shipIds: ['defender'],
      headquarters: { kind: 'coastal-enclave', position: { q: 3, r: 3 }, integrity: 100, maxIntegrity: 100 },
      tributeByCiv: { player: { paidRound: 1, protectedUntilRound: 30 } },
      demandByCiv: {}, contract: null, intent: null, transitionGuards: { emittedEventKeys: [] },
    } satisfies PirateFactionState;
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 5, defenderDamage: 5,
      attackerSurvived: true, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.pirates!.factions['pirate-1']).tributeByCiv.player).toBeUndefined();
  });

  it('destroys a deep-sea faction once when its flagship sinks and awards the headquarters bounty', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), owner: 'pirate-1', type: 'pirate_frigate' };
    owned(state.civilizations, 'ai-1').units = [];
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding',
      maritimeStage: 3, notoriety: 2, shipIds: ['defender'],
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: 'defender', relocation: { planned: null, lastRelocatedRound: null } },
      tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
      transitionGuards: { emittedEventKeys: [] },
    } satisfies PirateFactionState;
    const beforeGold = fixtureValue(state.civilizations.player).gold;
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 5, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.pirates!.factions['pirate-1']).toBeUndefined();
    expect(applied.state.pirates!.history.filter(entry => entry.kind === 'destroyed')).toHaveLength(1);
    expect(applied.pirateEvents.filter(event => event.type === 'faction-destroyed')).toHaveLength(1);
    expect(fixtureValue(applied.state.civilizations.player).gold).toBeGreaterThan(beforeGold + 39);
  });

  it('does not grant ordinary combat rewards to a pirate victor', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'pirate-1', type: 'pirate_galley', health: 40 };
    owned(state.civilizations, 'player').units = [];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 10, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.rewards).toEqual([]);
    expect(fixtureValue(applied.state.units.attacker).experience).toBe(0);
    expect(fixtureValue(applied.state.units.attacker).health).toBe(30);
  });

  it('a defeated unescorted Great General dies; it is never captured into the enemy army', () => {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender), type: 'great_general', owner: 'ai-1', generalDefinitionId: 'gen_universal_1',
    } as any;
    owned(state.civilizations, 'ai-1').units = ['defender'];
    owned(state.civilizations, 'ai-1').generalHistory = [
      { unitId: 'defender', generalDefinitionId: 'gen_universal_1', recruitedTurn: 1, events: [] } as any,
    ];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 0,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations.player).units).not.toContain('defender');
    expect(fixtureValue(applied.state.civilizations['ai-1']).generalHistory?.[0]).toMatchObject({ diedTurn: state.turn });
  });

  it('captures an unescorted worker instead of destroying it, transferring civ.units[] both ways', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(false);
    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
    expect(fixtureValue(applied.state.units.defender).type).toBe('worker');
    expect(fixtureValue(applied.state.civilizations.player).units).toContain('defender');
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).not.toContain('defender');
  });

  it('a civilian captured out of a stack never leaves two owners on one tile', () => {
    // A worker and a settler of ai-1 share a tile with no escort; the worker defends and is captured.
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1', health: 100 };
    state.units['stack-mate'] = { ...createUnit('settler', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'stack-mate' };
    owned(state.civilizations, 'ai-1').units = ['defender', 'stack-mate'];
    expect(selectDefenderForAttack([fixtureValue(state.units.defender), state.units['stack-mate']], state.map)?.id).toBe('defender');
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    // With no fighter left, the whole civilian stack is taken (a settler becomes a worker).
    expect(applied.state.units['stack-mate']).toMatchObject({ owner: 'player', type: 'worker' });
    expect(fixtureValue(applied.state.civilizations.player).units).toContain('stack-mate');
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).not.toContain('stack-mate');
    assertNoIllegalBlockingOccupancy(applied.state);
  });

  it('a civilian captured inside its own city steps out of the city it can no longer hold (#1693)', () => {
    // Found by the long-horizon matrix once AI wars actually formed: ai-1 took a worker standing in an ai-2 city and
    // the worker stayed on that foreign city tile (`no-illegal-blocking-occupancy`).
    const state = makeRewardState();
    for (const [q, r] of [[0, 0], [1, 0], [2, 0], [1, 1], [0, 1], [2, -1], [1, -1]] as const) {
      owned(state, 'map').tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
        owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }
    state.cities['ai-city'] = { id: 'ai-city', name: 'Hold', owner: 'ai-1', position: { q: 1, r: 0 } } as City;
    owned(state.civilizations, 'ai-1').cities = ['ai-city'];
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1', health: 100 };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
    expect(fixtureValue(applied.state.units.defender).position).not.toEqual({ q: 1, r: 0 });
    assertNoIllegalBlockingOccupancy(applied.state);
  });

  it('every civilian taken with a stack inside its own city steps out, not only the one attacked (#1693)', () => {
    // Found by the long-horizon matrix: two ai-1 workers stood in an ai-1 city; the attacked one stepped out, its
    // captured stack-mate stayed on the foreign city tile.
    const state = makeRewardState();
    for (const [q, r] of [[0, 0], [1, 0], [2, 0], [1, 1], [0, 1], [2, -1], [1, -1]] as const) {
      owned(state, 'map').tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
        owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }
    state.cities['ai-city'] = { id: 'ai-city', name: 'Hold', owner: 'ai-1', position: { q: 1, r: 0 } } as City;
    owned(state.civilizations, 'ai-1').cities = ['ai-city'];
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1', health: 100 };
    state.units.mate = { ...createUnit('worker', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'mate' };
    owned(state.civilizations, 'ai-1').units = ['defender', 'mate'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.units.mate).owner).toBe('player');
    expect(fixtureValue(applied.state.units.mate).position).not.toEqual({ q: 1, r: 0 });
    expect(fixtureValue(applied.state.units.defender).position).not.toEqual({ q: 1, r: 0 });
    assertNoIllegalBlockingOccupancy(applied.state);
  });

  it('a Great General beside a captured civilian withdraws instead of changing sides', () => {
    const state = makeRewardState();
    for (const [q, r] of [[0, 0], [1, 0], [2, 0], [1, 1], [0, 1], [2, -1], [1, -1]] as const) {
      owned(state, 'map').tiles[`${q},${r}`] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null, improvement: 'none',
        owner: null, improvementTurnsLeft: 0, hasRiver: false, wonder: null,
      };
    }
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'worker', owner: 'ai-1', health: 100 };
    state.units.general = { ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'general', health: 50 };
    owned(state.civilizations, 'ai-1').units = ['defender', 'general'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
    expect(fixtureValue(applied.state.units.general).owner).toBe('ai-1');
    expect(fixtureValue(applied.state.units.general).position).not.toEqual({ q: 1, r: 0 });
    assertNoIllegalBlockingOccupancy(applied.state);
  });

  it('a captured carrier never leaves its air wing based on a ship of another owner', () => {
    const state = makeRewardState();
    state.units.attacker = { ...createUnit('frigate', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 100 };
    state.units.defender = { ...createUnit('carrier', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 20 };
    state.units.wing = {
      ...createUnit('biplane', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'wing', airBase: { kind: 'carrier', unitId: 'defender' },
    };
    owned(state.civilizations, 'ai-1').units = ['defender', 'wing'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 60, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    // Like a loaded transport, a carrier with aircraft aboard is sunk, not taken as a prize.
    expect(applied.defenderCaptured).toBe(false);
    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.units.wing).toBeUndefined();
    assertAirBaseIntegrity(applied.state);
  });

  it('still takes an empty carrier as a prize', () => {
    const state = makeRewardState();
    state.units.attacker = { ...createUnit('frigate', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 100 };
    state.units.defender = { ...createUnit('carrier', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 20 };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 60, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
  });

  it('a prize ship sails with its captor\'s naval bonus, not its former owner\'s', () => {
    const state = makeRewardState();
    state.units.attacker = { ...createUnit('frigate', 'player', { q: 0, r: 0 }, mkC()), id: 'attacker', health: 100 };
    // ai-1 had both naval bonuses when it built the frigate; the captor has only trade-winds.
    state.units.defender = { ...createUnit('frigate', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'defender', health: 20, movementBonus: 2 };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    owned(owned(state.civilizations, 'player'), 'techState').completed = [...fixtureValue(state.civilizations.player).techState.completed, 'trade-winds'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 60, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).movementBonus).toBe(1);
  });

  it('downgrades a captured settler to worker, keeping health/hasActed unchanged from before combat', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'settler', owner: 'ai-1', health: 77, hasActed: false };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.units.defender).type).toBe('worker');
    expect(fixtureValue(applied.state.units.defender).health).toBe(77);
    expect(fixtureValue(applied.state.units.defender).hasActed).toBe(false);
  });

  it('keeps a captured caravan as a caravan (no type downgrade beyond settler)', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'caravan', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.units.defender).type).toBe('caravan');
    expect(applied.defenderCaptured).toBe(true);
  });

  it('captures a losing attacker civilian too (attacker-loses side), mirroring the defender side', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'worker', owner: 'player' };
    owned(state.civilizations, 'player').units = ['attacker'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 0,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.attackerDefeated).toBe(false);
    expect(applied.attackerCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.attacker).owner).toBe('ai-1');
  });

  it('releases a captured worker from the old owner\'s work commitment — the captor\'s prize is never pinned working for the enemy', () => {
    const state = makeRewardState();
    // The exact post-applyWorkerAction shape: ai-1's worker mid-farm on the tile it stands on.
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      type: 'worker', owner: 'ai-1',
      workerTask: { action: 'farm', coord: { q: 1, r: 0 } },
    };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    owned(state, 'map').tiles['1,0'] = {
      coord: { q: 1, r: 0 }, terrain: 'plains', elevation: 'lowland',
      resource: null, improvement: 'farm', improvementTurnsLeft: 3, improvementOwner: 'ai-1',
      owner: 'ai-1', hasRiver: false, wonder: null,
    };
    // Prerequisite: the commissioned site is genuinely in progress.
    expect(state.map.tiles['1,0']!.improvementTurnsLeft).toBeGreaterThan(0);
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).workerTask, 'the commitment ends with the old owner').toBeUndefined();
    // The commissioned site keeps ticking for its owner: the worker's continued presence is not
    // required (a worker spending its final charge leaves the same way), and only the worker's
    // own owner can demolish it.
    expect(applied.state.map.tiles['1,0']).toMatchObject({ improvement: 'farm', improvementTurnsLeft: 3, improvementOwner: 'ai-1' });
  });

  it('releases a captured attacker\'s work commitment too (attacker-loses side)', () => {
    const state = makeRewardState();
    state.units.attacker = {
      ...fixtureValue(state.units.attacker),
      type: 'worker', owner: 'player',
      workerTask: { action: 'build_road', coord: { q: 0, r: 0 } },
    };
    owned(state.civilizations, 'player').units = ['attacker'];
    owned(state, 'map').tiles['0,0'] = draftOf({
      coord: { q: 0, r: 0 }, terrain: 'plains', elevation: 'lowland',
      resource: null, improvement: 'none', improvementTurnsLeft: 0,
      owner: 'player', hasRoad: true, roadTurnsLeft: 2, roadOwner: 'player', hasRiver: false, wonder: null,
    } as GameState['map']['tiles'][string]);
    expect(state.map.tiles['0,0']!.roadTurnsLeft).toBeGreaterThan(0);
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 0,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.attackerCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.attacker).workerTask).toBeUndefined();
    expect(applied.state.map.tiles['0,0']).toMatchObject({ roadTurnsLeft: 2, roadOwner: 'player' });
  });

  it('releases a captured civilian\'s standing automation order — the new owner never inherits the old owner\'s march', () => {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      type: 'worker', owner: 'ai-1',
      automation: { mode: 'journey', destination: { q: 3, r: 3 } },
    };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).automation).toBeUndefined();
  });

  it('captures an empty naval-civilian transport instead of sinking it', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'transport', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
  });

  it('still destroys (never captures) a naval-civilian transport that is currently carrying cargo', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'transport', owner: 'ai-1', cargoUnitIds: ['cargo-1'] };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
  });

  it('still destroys a defeated combat unit — capture only applies to civilian-class units', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(true);
    expect(applied.defenderCaptured).toBe(false);
    expect(applied.state.units.defender).toBeUndefined();
  });

  it('captures a decisively-defeated naval military unit instead of sinking it', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player', health: 100 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 8,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(false);
    expect(applied.defenderCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.defender).owner).toBe('player');
    expect(fixtureValue(applied.state.units.defender).type).toBe('galley');
    expect(applied.state.legendaryWonderHistory?.militaryFacts).toContainEqual(expect.objectContaining({
      kind: 'surviving-combat-win', civId: 'player', unitId: 'attacker', role: 'escort',
    }));
  });

  it('sinks (never captures) a pirate ship defeated in a decisive win — pirates have no civilizations[] entry (#541 second-pass review)', () => {
    // Same civ-corruption class as the civilian-capture fix: pirates track units in
    // state.pirates.factions, not state.civilizations. Prize-crew capture had the same
    // unconditional civilizations[newOwner] write as civilian capture did, just reached
    // via a different unit class — fighting pirate ships is a core, frequent interaction,
    // so this was readily reachable.
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player', health: 100 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'pirate_frigate', owner: 'pirate-1' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 8,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.civilizations['pirate-1']).toBeUndefined();
  });

  it('sinks (never captures) a carrier with based aircraft aboard, even in a decisive win (#541 second-pass review)', () => {
    // Mirrors the civilian-capture cargo exclusion (loaded transports still sink so the
    // existing cargo-cleanup cascade runs) — the prize-crew branch was missing the same
    // guard, which would have captured the carrier while leaving its based aircraft
    // still owned by the old civ, stranded aboard a ship they no longer control.
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player', health: 100 };
    state.units.defender = {
      ...fixtureValue(state.units.defender), type: 'carrier', owner: 'ai-1', cargoUnitIds: ['plane-1'],
    };
    state.units['plane-1'] = { ...createUnit('biplane', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'plane-1', transportId: 'defender' };
    owned(state.civilizations, 'ai-1').units = ['defender', 'plane-1'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 8,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.units['plane-1']).toBeUndefined();
  });

  it('sinks a naval military unit when the win is not decisive enough', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'ai-1' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 15,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(true);
    expect(applied.defenderCaptured).toBe(false);
  });

  it('sinks a naval military unit when the winner drops below 50% health, even with a decisive strength margin', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player', health: 40 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'galley', owner: 'ai-1' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 5, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 8,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(true);
    expect(applied.defenderCaptured).toBe(false);
  });

  it('never captures a beast_sea_serpent — it is destroyed like any other beast', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player' };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'beast_sea_serpent', owner: 'beasts' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 1,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
  });

  it('never captures a deep-sea-flotilla pirate flagship, even in a decisive win — it is destroyed like today', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'frigate', owner: 'player', health: 100 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'pirate_frigate', owner: 'pirate-1' };
    state.pirates = createEmptyPirateState();
    ownedPirates(state).factions['pirate-1'] = {
      id: 'pirate-1', name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding',
      maritimeStage: 3, notoriety: 2, shipIds: ['defender'],
      headquarters: { kind: 'deep-sea-flotilla', flagshipUnitId: 'defender', relocation: { planned: null, lastRelocatedRound: null } },
      tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
      transitionGuards: { emittedEventKeys: [] },
    } satisfies PirateFactionState;
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 8,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.pirates!.factions['pirate-1']).toBeUndefined();
  });

  it('captures a losing attacker naval military unit too (attacker-loses side), mirroring the defender side', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: 'galley', owner: 'player', health: 40 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'frigate', owner: 'ai-1', health: 100 };
    owned(state.civilizations, 'player').units = ['attacker'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 0,
      attackerSurvived: false, defenderSurvived: true,
      attackerStrength: 8, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.attackerDefeated).toBe(false);
    expect(applied.attackerCaptured).toBe(true);
    expect(fixtureValue(applied.state.units.attacker).owner).toBe('ai-1');
  });
});

/** #2345: General progress is still measured in the old XP (8 for a warrior kill), not the unit's XP. */
const warriorKillProgress = (reward: { surprise?: { experienceAwarded: number } | null }) =>
  Math.round((8 + (reward.surprise?.experienceAwarded ?? 0)) * 0.5);

describe('applyCombatOutcomeToState — Great General progress (#544 MR3)', () => {
  it('awards the victor civ a small fraction of the kill\'s own XP as General progress', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const reward = applied.rewards[0];
    expect(fixtureValue(reward).experienceAwarded).toBeGreaterThan(0);
    expect(fixtureValue(applied.state.civilizations.player).generalProgress).toEqual({
      points: warriorKillProgress(fixtureValue(reward)),
      generalsEarned: 0,
    });
  });

  it('adds a stronger-force-victory bonus when the defeated unit belonged to another major civ and was materially stronger', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 10, defenderStrength: 20, // defender (defeated) is 2x the victor's strength
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const reward = applied.rewards[0];
    const baseProgress = warriorKillProgress(fixtureValue(reward));
    expect(fixtureValue(applied.state.civilizations.player).generalProgress!.points).toBe(baseProgress + 20);
  });

  it('does NOT add the stronger-force-victory bonus when the margin is under the threshold', () => {
    const state = makeRewardState();
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 20, defenderStrength: 22, // only marginally stronger, under the 1.25x threshold
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const reward = applied.rewards[0];
    const baseProgress = warriorKillProgress(fixtureValue(reward));
    expect(fixtureValue(applied.state.civilizations.player).generalProgress!.points).toBe(baseProgress);
  });

  it('does NOT add the stronger-force-victory bonus for a barbarian kill, even when materially stronger', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), owner: 'barbarian' };
    delete (state.civilizations as any)['ai-1']; // barbarians are not a keyed civ
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false,
      attackerStrength: 10, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const reward = applied.rewards[0];
    const baseProgress = warriorKillProgress(fixtureValue(reward));
    expect(fixtureValue(applied.state.civilizations.player).generalProgress!.points).toBe(baseProgress);
  });

  it('accumulates onto existing General progress rather than overwriting it', () => {
    const state = makeRewardState();
    owned(state.civilizations, 'player').generalProgress = { points: 50, generalsEarned: 1 };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(fixtureValue(applied.state.civilizations.player).generalProgress!.points).toBeGreaterThan(50);
    expect(fixtureValue(applied.state.civilizations.player).generalProgress!.generalsEarned).toBe(1);
  });
});

describe('applyCombatOutcomeToState — Great General escort/transport/death rules (#544 MR3)', () => {
  it('destroys a co-located friendly General when its escort is destroyed in combat (no escape)', () => {
    const state = makeRewardState();
    const general = { ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses' };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [{ unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 1 }];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units['general-1']).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).units).not.toContain('general-1');
  });

  it('records diedTurn in generalHistory when an escorted General is destroyed', () => {
    const state = makeRewardState();
    state.turn = 7;
    const general = { ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses' };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [{ unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 1 }];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    // #544 MR4: recordGeneralDeaths now also writes outcome/endOfCareerLine/
    // heroicCommandsUsed alongside diedTurn -- see the dedicated MR4 test
    // below for those fields; this test just confirms diedTurn still lands.
    expect(fixtureValue(applied.state.civilizations['ai-1']).generalHistory![0]).toMatchObject(
      { unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 1, diedTurn: 7 },
    );
  });

  it('#544 MR4: a General killed in combat gets outcome, endOfCareerLine, and heroicCommandsUsed recorded', () => {
    const state = makeRewardState();
    state.turn = 7;
    const general = {
      ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()),
      id: 'general-1', generalDefinitionId: 'gen_ramesses', generalCommandChargesUsed: 1,
    };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [{ unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 1 }];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const entry = fixtureValue(applied.state.civilizations['ai-1']).generalHistory!.find(e => e.unitId === 'general-1')!;
    expect(entry.outcome).toBe('died');
    expect(entry.endOfCareerLine).toMatch(/ fell in battle\./);
    expect(entry.heroicCommandsUsed).toBe(1);
  });

  it('#887 MR1: a killed General gets a terminal `killed` career event appended (outcome stays "died")', () => {
    const state = makeRewardState();
    state.turn = 11;
    const general = { ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses' };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [
      { unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 2, careerEvents: [{ type: 'spawned', turn: 2 }] },
    ];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const entry = fixtureValue(applied.state.civilizations['ai-1']).generalHistory!.find(e => e.unitId === 'general-1')!;
    expect(entry.outcome).toBe('died');
    expect(entry.careerEvents).toEqual([
      { type: 'spawned', turn: 2 },
      { type: 'killed', turn: 11 },
    ]);
  });

  it('#888: a killed General backed by a generated identity records outcome + an endOfCareerLine naming it, and stays excluded from re-draw', () => {
    const state = makeRewardState();
    state.turn = 9;
    const genId = 'generated:egypt:2:c0ffee00';
    (state as any).generatedGenerals = {
      [genId]: {
        id: genId, name: 'Userhat of Waset', civTypeEligibility: ['egypt'], era: 2,
        descriptor: 'Troop Commander. An Egyptian field commander, risen through the ranks of the host.',
        portraitIcon: '☀️', origin: 'generated', commandRange: 2, commandCapacity: 3,
        abilityIds: ['rally', 'seize_the_moment', 'last_stand'], maxCommandCharges: 3, cooldownTurns: 10,
      },
    };
    const general = {
      ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()),
      id: 'general-1', generalDefinitionId: genId, generalCommandChargesUsed: 2,
    };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [{ unitId: 'general-1', generalDefinitionId: genId, spawnedTurn: 3 }];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const entry = fixtureValue(applied.state.civilizations['ai-1']).generalHistory!.find(e => e.unitId === 'general-1')!;
    expect(entry.outcome).toBe('died');
    expect(entry.endOfCareerLine).toContain('Userhat of Waset');
    expect(entry.heroicCommandsUsed).toBe(2);
    // registry entry is retained for #887-style history rendering
    expect(applied.state.generatedGenerals?.[genId]?.name).toBe('Userhat of Waset');
  });

  it('does NOT destroy a General at a different tile from the destroyed unit', () => {
    const state = makeRewardState();
    const general = { ...createUnit('great_general', 'ai-1', { q: 9, r: 9 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses' };
    state.units['general-1'] = general;
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units['general-1']).toEqual(general);
  });

  it('does NOT destroy an enemy-owned General co-located with the destroyed unit\'s tile', () => {
    const state = makeRewardState();
    // General belongs to a DIFFERENT civ than the destroyed defender -- should never happen
    // in practice (two civs' units can't share a tile), but the owner check must hold anyway.
    const general = { ...createUnit('great_general', 'player', { q: 1, r: 0 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses' };
    state.units['general-1'] = general;
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units['general-1']).toEqual(general);
  });

  it('a General loaded as cargo is destroyed automatically when its transport is destroyed (transport-cargo cascade)', () => {
    const state = makeRewardState();
    const general = { ...createUnit('great_general', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'general-1', generalDefinitionId: 'gen_ramesses', transportId: 'defender' };
    state.units['general-1'] = general;
    state.units.defender = { ...fixtureValue(state.units.defender), type: 'transport', cargoUnitIds: ['general-1'] };
    owned(state.civilizations, 'ai-1').units = ['defender', 'general-1'];
    owned(state.civilizations, 'ai-1').generalHistory = [{ unitId: 'general-1', generalDefinitionId: 'gen_ramesses', spawnedTurn: 1 }];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units['general-1']).toBeUndefined();
    expect(fixtureValue(applied.state.civilizations['ai-1']).generalHistory![0]!.diedTurn).toBe(state.turn);
  });
});

describe('prize-crew helpers', () => {
  it('meetsCaptureMargin requires both a decisive strength ratio and winner health >= 50', () => {
    expect(meetsCaptureMargin(8, 20, 60)).toBe(true);
    expect(meetsCaptureMargin(15, 20, 60)).toBe(false);
    expect(meetsCaptureMargin(8, 20, 40)).toBe(false);
  });

  it('isCapturableNavalMilitary is true for naval military types, false for naval civilian and beasts', () => {
    expect(isCapturableNavalMilitary('galley')).toBe(true);
    expect(isCapturableNavalMilitary('submarine')).toBe(true);
    expect(isCapturableNavalMilitary('transport')).toBe(false);
    expect(isCapturableNavalMilitary('beast_sea_serpent')).toBe(false);
    expect(isCapturableNavalMilitary('warrior')).toBe(false);
  });

  it('getCaptureNotificationLabel uses Age-of-Sail phrasing for early naval types and modern phrasing for later ones', () => {
    expect(getCaptureNotificationLabel('galley')).toMatch(/prize crew|boarded/i);
    expect(getCaptureNotificationLabel('submarine')).toMatch(/disabled|captured/i);
    expect(getCaptureNotificationLabel('worker')).toMatch(/captured/i);
  });
});

describe('capture kind classification (#657)', () => {
  const capturedDefeat = (): CombatResult => ({
    attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
    attackerSurvived: true, defenderSurvived: false,
    attackerStrength: 20, defenderStrength: 8,
    attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
  });

  function makeCapturedState(defenderType: UnitType, attackerType: UnitType = 'warrior'): WorkingState {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), type: attackerType, owner: 'player', health: 100 };
    state.units.defender = { ...fixtureValue(state.units.defender), type: defenderType, owner: 'ai-1' };
    owned(state.civilizations, 'ai-1').units = ['defender'];
    return state;
  }

  it('classifies captive civilians and both naval eras from one table', () => {
    for (const type of ['settler', 'worker', 'caravan', 'transport', 'scout'] as UnitType[]) {
      expect(getCaptureKind(type), type).toBe('civilian');
    }
    for (const type of ['galley', 'trireme', 'frigate', 'ironclad'] as UnitType[]) {
      expect(getCaptureKind(type), type).toBe('naval-boarding');
    }
    for (const type of ['destroyer', 'submarine', 'battleship', 'carrier'] as UnitType[]) {
      expect(getCaptureKind(type), type).toBe('naval-modern');
    }
  });

  it('is the single source shared by the audio cue and the notification label', () => {
    expect(getCaptureKind('galley')).toBe('naval-boarding');
    expect(getCaptureNotificationLabel('galley')).toMatch(/prize crew|boarded/i);
    expect(getCaptureKind('destroyer')).toBe('naval-modern');
    expect(getCaptureNotificationLabel('destroyer')).toMatch(/disabled|captured/i);
    expect(getCaptureKind('worker')).toBe('civilian');
    expect(getCaptureNotificationLabel('worker')).toMatch(/captured/i);
  });

  it('reports the confirmed civilian capture kind, and none on the other side', () => {
    const applied = applyCombatOutcomeToState(makeCapturedState('worker'), capturedDefeat(), 64);
    expect(applied.defenderCaptured).toBe(true);
    expect(applied.defenderCaptureKind).toBe('civilian');
    expect(applied.attackerCaptureKind).toBeUndefined();
  });

  it('reports the boarding kind for a captured Age-of-Sail hull', () => {
    const applied = applyCombatOutcomeToState(makeCapturedState('galley', 'frigate'), capturedDefeat(), 64);
    expect(applied.defenderCaptured).toBe(true);
    expect(applied.defenderCaptureKind).toBe('naval-boarding');
  });

  it('reports the modern kind for a captured modern warship', () => {
    const applied = applyCombatOutcomeToState(makeCapturedState('submarine', 'destroyer'), capturedDefeat(), 64);
    expect(applied.defenderCaptured).toBe(true);
    expect(applied.defenderCaptureKind).toBe('naval-modern');
  });

  it('reports no capture kind when a unit was destroyed, not captured', () => {
    const state = makeRewardState();
    const applied = applyCombatOutcomeToState(state, capturedDefeat(), 64);
    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderCaptureKind).toBeUndefined();
    expect(applied.attackerCaptureKind).toBeUndefined();
  });

  it('applies the same classification for a non-human actor: a barbarian destroys a civilian, so no kind', () => {
    const state = makeCapturedState('worker');
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'barbarian' };
    const applied = applyCombatOutcomeToState(state, capturedDefeat(), 64);
    expect(applied.defenderCaptured).toBe(false);
    expect(applied.defenderCaptureKind).toBeUndefined();
  });
});

describe('#889 — the Last Stand survival save is announced by the shared outcome', () => {
  function lethalHit(): CombatResult {
    return {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
  }
  function heldDefender() {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn, generalDefinitionId: 'gen_hannibal' },
    };
    return state;
  }

  it('emits general:last-stand-held once, naming the owner, the General and the unit\'s hex', () => {
    const bus = new EventBus();
    const seen: Array<{ civId: string; generalDefinitionId: string; unitId: string; coord: { q: number; r: number } }> = [];
    bus.on('general:last-stand-held', event => { seen.push(event); });
    const state = heldDefender();
    applyCombatOutcomeToState(state, lethalHit(), 64, bus);
    expect(seen).toEqual([{ civId: fixtureValue(state.units.defender).owner, generalDefinitionId: 'gen_hannibal', unitId: 'defender', coord: { q: 1, r: 0 } }]);
  });

  it('is silent when no bus is given (an AI lookahead is a hypothetical fight)', () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.on('general:last-stand-held', event => { seen.push(event); });
    applyCombatOutcomeToState(heldDefender(), lethalHit(), 64);
    expect(seen).toEqual([]);
  });

  it('is silent when no hold saved anything: an ordinary kill, and a hold on a unit that took no lethal blow', () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.on('general:last-stand-held', event => { seen.push(event); });
    applyCombatOutcomeToState(makeRewardState(), lethalHit(), 64, bus);
    const nonLethal: CombatResult = { ...lethalHit(), defenderDamage: 10, defenderSurvived: true };
    applyCombatOutcomeToState(heldDefender(), nonLethal, 64, bus);
    expect(seen).toEqual([]);
  });

  it('the one-time save is announced once: a second lethal blow on the consumed formation is a real death', () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.on('general:last-stand-held', event => { seen.push(event); });
    const first = applyCombatOutcomeToState(heldDefender(), lethalHit(), 64, bus);
    applyCombatOutcomeToState(first.state, lethalHit(), 65, bus);
    expect(seen).toHaveLength(1);
  });
});

describe('#544 MR7 — Last Stand lethal-save (contract §20, items 74-76)', () => {
  it('item 74: an unexpired lastStandHold saves the defender from an otherwise-lethal hit, leaving it at 1 HP', () => {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn },
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(false);
    expect(fixtureValue(applied.state.units.defender).health).toBe(1);
  });

  it('item 75: the hold is consumed after one save -- a second lethal hit on the same unit is not saved again', () => {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn },
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const firstHit = applyCombatOutcomeToState(state, result, 64);
    expect(fixtureValue(firstHit.state.units.defender).lastStandHold).toBeUndefined(); // consumed

    const secondHit = applyCombatOutcomeToState(firstHit.state, result, 65);

    expect(secondHit.defenderDefeated).toBe(true);
    expect(secondHit.state.units.defender).toBeUndefined();
  });

  it('item 75: the hold is consumed formation-wide -- a different unit sharing the same formationId is also no longer saved', () => {
    const state = makeRewardState();
    const held = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn },
    };
    const formationMate = {
      ...fixtureValue(state.units.defender),
      id: 'formation-mate',
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn },
    };
    state.units = { attacker: fixtureValue(state.units.attacker), defender: held, 'formation-mate': formationMate };
    const firstResult: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const afterFirst = applyCombatOutcomeToState(state, firstResult, 64);
    expect(afterFirst.state.units['formation-mate']!.lastStandHold).toBeUndefined(); // cleared formation-wide, not just on 'defender'

    const secondResult: CombatResult = {
      attackerId: 'attacker', defenderId: 'formation-mate', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const afterSecond = applyCombatOutcomeToState(afterFirst.state, secondResult, 65);

    expect(afterSecond.defenderDefeated).toBe(true);
    expect(afterSecond.state.units['formation-mate']).toBeUndefined();
  });

  it('item 76: the save applies uniformly regardless of caller, not just player-initiated attacks -- proven at the shared entry point stampede-system.ts:349 and every other environmental/scripted combat source call into', () => {
    // stampede-system.ts's processStampedeTurn resolves herd-vs-blocker
    // combat through this exact applyCombatOutcomeToState call
    // (stampede-system.ts:349-350) with no special-casing of the involved
    // units -- herd and blocker are read directly from state.units and
    // passed straight through, so a blocker with an unexpired lastStandHold
    // is saved the same way a player-combat defender is. This test proves
    // the save fires for a unit playing the "defender" role in a combat
    // whose "attacker" is a non-player-owned force (mirroring a stampede
    // herd's owner), rather than re-deriving the full herd-route/crisis-
    // force fixture stampede-system.test.ts would need to invoke
    // processStampedeTurn directly.
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), owner: 'beasts' };
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'formation-1', defenseBonusMultiplier: 1.15, expiresTurn: state.turn },
    };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.defenderDefeated).toBe(false);
    expect(fixtureValue(applied.state.units.defender).health).toBe(1);
  });
});

// #544 MR7 item 77 (contract §20: "does not protect explicit self-
// sacrifice/self-destruct costs") is currently vacuous: no self-destruct or
// self-sacrifice unit mechanic exists anywhere in this codebase (confirmed
// via repo-wide grep during MR7's audit), so there is no real scenario for
// checkLastStandHold's three call sites (combat-reward-system.ts:440, 550,
// 633) to need to distinguish "involuntary lethal" from "voluntary
// sacrifice" against. If a future mechanic adds such a cost, route it
// around checkLastStandHold rather than assuming this gap was an oversight.

describe('escort protection (civilian capture precondition)', () => {
  it("never selects an unescorted civilian's escort — the combat unit always defends the stack", () => {
    const civilian = { ...createUnit('worker', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'civilian' };
    const escort = { ...createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'escort' };
    const map = { width: 4, height: 4, wrapsHorizontally: false, rivers: [], tiles: {} };

    const defender = selectDefenderForAttack([civilian, escort], map);

    expect(defender?.id).toBe('escort');
  });

  it('selects the civilian only when it is alone on its tile', () => {
    const civilian = { ...createUnit('worker', 'ai-1', { q: 1, r: 0 }, mkC()), id: 'civilian' };
    const map = { width: 4, height: 4, wrapsHorizontally: false, rivers: [], tiles: {} };

    const defender = selectDefenderForAttack([civilian], map);

    expect(defender?.id).toBe('civilian');
  });
});

describe('#887 MR1 — combat career events (unit-saved, battle-influenced, city-defended)', () => {
  const activeHold = (generalDefinitionId?: string) => ({
    formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 3, generalDefinitionId,
  });
  const eventsFor = (s: GameState, civId: string, defId: string): readonly GeneralCareerEvent[] => {
    const entry = fixtureValue(s.civilizations[civId]).generalHistory?.find(e => e.generalDefinitionId === defId);
    return entry?.careerEvents ?? [];
  };
  const historyEntry = (unitId: string, generalDefinitionId: string): Draft<GeneralHistoryEntry> => ({
    unitId, generalDefinitionId, spawnedTurn: 1, careerEvents: [],
  });
  const LETHAL: CombatResult = {
    attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
    attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
    attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
  };
  const GLANCING: CombatResult = {
    attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 10,
    attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
    attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
  };

  it('records exactly one unit-saved for the issuing General when a Last Stand hold clamps an otherwise-lethal hit', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, LETHAL, 64);

    expect(fixtureValue(applied.state.units.defender).health).toBe(1);
    expect(eventsFor(applied.state, 'ai-1', 'gen_ramesses').filter(e => e.type === 'unit-saved')).toEqual([
      {
        type: 'unit-saved', turn: 3, via: 'last-stand', unitId: 'defender',
        unitType: 'warrior', remainingHp: 1, location: { q: 1, r: 0 },
      },
    ]);
  });

  it('records no unit-saved for a non-lethal protected hit, but still records the battle influence', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    const events = eventsFor(applied.state, 'ai-1', 'gen_ramesses');
    expect(events.filter(e => e.type === 'unit-saved')).toHaveLength(0);
    expect(events.filter(e => e.type === 'battle-influenced')).toHaveLength(1);
  });

  it('records one battle-influenced with reasons ["last-stand"] when a participant carries an active issuer hold', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), lastStandHold: activeHold('gen_sun_tzu') };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu').filter(e => e.type === 'battle-influenced')).toEqual([
      {
        type: 'battle-influenced', turn: 3, combatId: 'attacker:defender:3',
        reasons: ['last-stand'], location: { q: 1, r: 0 },
      },
    ]);
  });

  it('records reasons ["seize"] when a participant carries a same-turn Seize grant', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 3 } };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    const influenced = eventsFor(applied.state, 'player', 'gen_sun_tzu').filter(e => e.type === 'battle-influenced');
    expect(influenced).toHaveLength(1);
    expect(influenced[0]).toMatchObject({ reasons: ['seize'] });
  });

  it('#1807 — a spent Seize grant still attributes the battle: the reposition consumed the permission, not the marker', () => {
    const state = makeRewardState();
    // The defender repositioned on its granted budget earlier this turn, then was
    // attacked. The `.spent` write ends the attack permission; the marker itself
    // survives so the General keeps the "influenced (seize)" credit for this fight.
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      seizeGrantedBy: { generalDefinitionId: 'gen_ramesses', turn: 3, spent: true },
    };
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    const influenced = eventsFor(applied.state, 'ai-1', 'gen_ramesses').filter(e => e.type === 'battle-influenced');
    expect(influenced).toHaveLength(1);
    expect(influenced[0]).toMatchObject({ reasons: ['seize'] });
  });

  it('merges both reasons into one sorted battle-influenced when a participant carries an active hold and a Seize grant from the same General', () => {
    const state = makeRewardState();
    state.units.attacker = {
      ...fixtureValue(state.units.attacker),
      lastStandHold: activeHold('gen_sun_tzu'),
      seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 3 },
    };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    const influenced = eventsFor(applied.state, 'player', 'gen_sun_tzu').filter(e => e.type === 'battle-influenced');
    expect(influenced).toHaveLength(1);
    expect(influenced[0]).toMatchObject({ reasons: ['last-stand', 'seize'] });
  });

  it('gives no battle-influenced credit for a Seize grant from a prior turn', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 2 } };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu')).toEqual([]);
  });

  it('gives no battle-influenced credit for an expired Last Stand hold', () => {
    const state = makeRewardState();
    state.units.attacker = {
      ...fixtureValue(state.units.attacker),
      lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 2, generalDefinitionId: 'gen_sun_tzu' },
    };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu')).toEqual([]);
  });

  it('gives no career event to a General merely co-located with the fight but holding no hold or Seize grant (no proximity credit)', () => {
    const state = makeRewardState();
    state.units['general-1'] = {
      ...createUnit('great_general', 'player', { q: 0, r: 0 }, mkC()),
      id: 'general-1', generalDefinitionId: 'gen_sun_tzu',
    };
    owned(state.civilizations, 'player').units = ['attacker', 'general-1'];
    owned(state.civilizations, 'player').generalHistory = [historyEntry('general-1', 'gen_sun_tzu')];

    const applied = applyCombatOutcomeToState(state, LETHAL, 64);

    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu')).toEqual([]);
  });

  it('records city-defended for an influencing General when the defender holds an owned city tile, survives, and the attacker does not', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    state.cities['c1'] = {
      id: 'c1', name: 'Thebes', owner: 'ai-1', position: { q: 1, r: 0 },
    } as unknown as GameState['cities'][string];
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 10,
      attackerSurvived: false, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    const events = eventsFor(applied.state, 'ai-1', 'gen_ramesses');
    expect(events.filter(e => e.type === 'city-defended')).toEqual([
      { type: 'city-defended', turn: 3, cityId: 'c1', cityName: 'Thebes' },
    ]);
    expect(events.filter(e => e.type === 'battle-influenced')).toHaveLength(1);
  });

  it('records no city-defended when the attacker also survives the assault on the city tile', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    state.cities['c1'] = {
      id: 'c1', name: 'Thebes', owner: 'ai-1', position: { q: 1, r: 0 },
    } as unknown as GameState['cities'][string];
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    const events = eventsFor(applied.state, 'ai-1', 'gen_ramesses');
    expect(events.filter(e => e.type === 'city-defended')).toHaveLength(0);
    expect(events.filter(e => e.type === 'battle-influenced')).toHaveLength(1);
  });

  it('records no city-defended when the tile is a city the defender does not own', () => {
    const state = makeRewardState();
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    state.cities['c1'] = {
      id: 'c1', name: 'Thebes', owner: 'player', position: { q: 1, r: 0 },
    } as unknown as GameState['cities'][string];
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 10,
      attackerSurvived: false, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(eventsFor(applied.state, 'ai-1', 'gen_ramesses').filter(e => e.type === 'city-defended')).toHaveLength(0);
  });

  it('does not credit city-defended to an attacking civ General when its boosted attacker dies assaulting a city', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 3 } };
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    state.cities['c1'] = {
      id: 'c1', name: 'Thebes', owner: 'ai-1', position: { q: 1, r: 0 },
    } as unknown as GameState['cities'][string];
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('gen-a', 'gen_ramesses')];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 10,
      attackerSurvived: false, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(eventsFor(applied.state, 'ai-1', 'gen_ramesses').filter(e => e.type === 'city-defended')).toHaveLength(1);
    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu').filter(e => e.type === 'city-defended')).toHaveLength(0);
  });

  it('awards no kill rewards when a lethal hit is survived via Gene Therapy or Last Stand Hold, and awards them to a post-save sole survivor', () => {
    const savedByLastStand = makeRewardState();
    savedByLastStand.units.defender = { ...fixtureValue(savedByLastStand.units.defender), lastStandHold: activeHold('gen_ramesses') };
    const lethalToDefender: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 10, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const afterSave = applyCombatOutcomeToState(savedByLastStand, lethalToDefender, 64);
    expect(afterSave.defenderDefeated).toBe(false);
    expect(afterSave.rewards).toEqual([]);
    expect(fixtureValue(afterSave.state.units.attacker).experience).toBe(0);

    const savedByGeneTherapy = makeRewardState();
    savedByGeneTherapy.units.attacker = { ...fixtureValue(savedByGeneTherapy.units.attacker), geneTherapyReady: true };
    const mutualLethal: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 100, defenderDamage: 100,
      attackerSurvived: false, defenderSurvived: false, attackerStrength: 20, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const afterMutualSave = applyCombatOutcomeToState(savedByGeneTherapy, mutualLethal, 64);
    expect(afterMutualSave.attackerDefeated).toBe(false);
    expect(afterMutualSave.defenderDefeated).toBe(true);
    expect(afterMutualSave.rewards).toHaveLength(1);
    expect(fixtureValue(afterMutualSave.rewards[0]).recipientUnitId).toBe('attacker');
  });

  it('does not kill a Great General embarked aboard a transport when an unrelated unit on the same tile dies', () => {
    const state = makeRewardState();
    state.units.transport = {
      ...fixtureValue(state.units.defender),
      id: 'transport',
      type: 'transport',
      position: { q: 1, r: 0 },
      cargoUnitIds: ['embarked-gen'],
    };
    state.units['embarked-gen'] = {
      ...fixtureValue(state.units.defender),
      id: 'embarked-gen',
      type: 'great_general',
      position: { q: 1, r: 0 },
      transportId: 'transport',
      generalDefinitionId: 'gen_ramesses',
    };
    owned(state.civilizations, 'ai-1').units = ['defender', 'transport', 'embarked-gen'];
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 10, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 20,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };

    const applied = applyCombatOutcomeToState(state, result, 64);

    expect(applied.state.units.defender).toBeUndefined();
    expect(applied.state.units['embarked-gen']).toMatchObject({ id: 'embarked-gen', transportId: 'transport' });
    expect(applied.state.units.transport).toMatchObject({ id: 'transport', cargoUnitIds: ['embarked-gen'] });
  });

  it('credits two different Generals on opposite sides, each on their own civ ledger', () => {
    const state = makeRewardState();
    state.units.attacker = { ...fixtureValue(state.units.attacker), seizeGrantedBy: { generalDefinitionId: 'gen_sun_tzu', turn: 3 } };
    state.units.defender = { ...fixtureValue(state.units.defender), lastStandHold: activeHold('gen_ramesses') };
    owned(state.civilizations, 'player').generalHistory = [historyEntry('gen-p', 'gen_sun_tzu')];
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('gen-a', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, GLANCING, 64);

    expect(eventsFor(applied.state, 'player', 'gen_sun_tzu').filter(e => e.type === 'battle-influenced')).toEqual([
      { type: 'battle-influenced', turn: 3, combatId: 'attacker:defender:3', reasons: ['seize'], location: { q: 1, r: 0 } },
    ]);
    expect(eventsFor(applied.state, 'ai-1', 'gen_ramesses').filter(e => e.type === 'battle-influenced')).toEqual([
      { type: 'battle-influenced', turn: 3, combatId: 'attacker:defender:3', reasons: ['last-stand'], location: { q: 1, r: 0 } },
    ]);
  });

  it('still performs the lethal-save but records no attribution for a pre-#887 hold that carries no generalDefinitionId', () => {
    const state = makeRewardState();
    state.units.defender = {
      ...fixtureValue(state.units.defender),
      lastStandHold: { formationId: 'f1', defenseBonusMultiplier: 1.15, expiresTurn: 3 },
    };
    owned(state.civilizations, 'ai-1').generalHistory = [historyEntry('general-1', 'gen_ramesses')];

    const applied = applyCombatOutcomeToState(state, LETHAL, 64);

    expect(fixtureValue(applied.state.units.defender).health).toBe(1);
    expect(eventsFor(applied.state, 'ai-1', 'gen_ramesses')).toEqual([]);
  });
});

describe('beast slay is a consequence of the kill, not of the caller (#1014)', () => {
  // The contract used to be a comment on recordBeastSlain: "MUST be called from every path
  // that kills a beast". Only the player attack and one turn-manager path called it, so an AI
  // (or any other executor) that killed a beast left its lair `awake`, still naming a unit
  // that no longer exists, and paid no hoard. Every executor already funnels through
  // applyCombatOutcomeToState, so the consequence lives there.
  function beastFight(opts: { beastIsDefender: boolean }) {
    const state = createNewGame('rome', 'beast-slay-consequence', 'small', 'Beast Slay');
    const civIds = Object.keys(state.civilizations);
    const slayerCivId = civIds.find(id => id !== state.currentPlayer) ?? civIds[0]!;
    const hero = { ...createUnit('warrior', slayerCivId, { q: 11, r: 10 }, mkC()), id: 'hero-1', health: 100 };
    const beast = { ...createUnit('warrior', BEAST_OWNER, { q: 10, r: 10 }, mkC()), id: 'beast-1', type: 'beast_boar' as const, health: 1 };
    state.units = { [hero.id]: hero, [beast.id]: beast };
    owned(state.civilizations, slayerCivId).units = [hero.id];
    const lair: BeastLair = {
      id: 'lair-giant_boar', beastId: 'giant_boar', position: { q: 10, r: 10 },
      status: 'awake', strength: 0, unitIds: [beast.id],
    };
    state.beasts = { mode: 'wild', lairs: { [lair.id]: lair }, sightingsByCiv: {} };
    const attacker = opts.beastIsDefender ? hero : beast;
    const defender = opts.beastIsDefender ? beast : hero;
    const result: CombatResult = {
      attackerId: attacker.id, defenderId: defender.id,
      attackerDamage: opts.beastIsDefender ? 0 : 100, defenderDamage: opts.beastIsDefender ? 100 : 0,
      attackerSurvived: opts.beastIsDefender, defenderSurvived: !opts.beastIsDefender,
      attackerStrength: 30, defenderStrength: 10,
      attackerPosition: { ...attacker.position }, defenderPosition: { ...defender.position },
    };
    return { state, result, slayerCivId };
  }

  it('slays the lair when a NON-player executor kills the beast as the defender', () => {
    const { state, result, slayerCivId } = beastFight({ beastIsDefender: true });
    const goldBefore = fixtureValue(state.civilizations[slayerCivId]).gold;

    const applied = applyCombatOutcomeToState(state, result, 7);

    expect(applied.defenderDefeated).toBe(true);
    expect(applied.state.units['beast-1']).toBeUndefined();
    const lair = applied.state.beasts!.lairs['lair-giant_boar'];
    expect(fixtureValue(lair).status).toBe('slain');
    expect(fixtureValue(lair).unitIds).toEqual([]);
    expect(fixtureValue(lair).slainBy).toBe(slayerCivId);
    expect(applied.beastsSlain).toHaveLength(1);
    expect(applied.beastsSlain[0]).toMatchObject({ lairId: 'lair-giant_boar', slayerCivId });
    expect(fixtureValue(applied.state.civilizations[slayerCivId]).gold).toBeGreaterThan(goldBefore);
  });

  it('slays the lair when the beast dies on its own counterattack (it was the attacker)', () => {
    const { state, result, slayerCivId } = beastFight({ beastIsDefender: false });

    const applied = applyCombatOutcomeToState(state, result, 7);

    expect(applied.attackerDefeated).toBe(true);
    expect(fixtureValue(applied.state.beasts!.lairs['lair-giant_boar']).status).toBe('slain');
    expect(fixtureValue(applied.state.beasts!.lairs['lair-giant_boar']).slainBy).toBe(slayerCivId);
    expect(applied.beastsSlain).toHaveLength(1);
  });

  it('does nothing beast-related when the beast survives, or the defeated unit is not a beast', () => {
    const { state, result } = beastFight({ beastIsDefender: true });
    const survived = applyCombatOutcomeToState(state, { ...result, defenderSurvived: true, defenderDamage: 10 }, 7);
    expect(survived.beastsSlain).toEqual([]);
    expect(fixtureValue(survived.state.beasts!.lairs['lair-giant_boar']).status).toBe('awake');

    const noBeasts = { ...state, beasts: undefined };
    const plain = applyCombatOutcomeToState(noBeasts, result, 7);
    expect(plain.beastsSlain).toEqual([]);
  });

  it('announces beast:slain exactly once per slain lair when a bus is given (a real execution), and never for a simulation', () => {
    const { state, result, slayerCivId } = beastFight({ beastIsDefender: true });
    const heard: unknown[] = [];
    const bus = new EventBus();
    bus.on('beast:slain', payload => heard.push(payload));

    applyCombatOutcomeToState(state, result, 7, bus);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({ lairId: 'lair-giant_boar', beastId: 'giant_boar', slayerCivId, slayerUnitId: 'hero-1' });

    heard.length = 0;
    applyCombatOutcomeToState(state, result, 7); // AI lookahead: no bus
    expect(heard).toHaveLength(0);
  });

  it('is idempotent with a caller that still records the slay itself (nothing is paid twice)', async () => {
    const { recordBeastSlain } = await import('@/systems/beast-system');
    const { state, result, slayerCivId } = beastFight({ beastIsDefender: true });
    const applied = applyCombatOutcomeToState(state, result, 7);
    const goldAfterCombat = fixtureValue(applied.state.civilizations[slayerCivId]).gold;

    const again = recordBeastSlain(applied.state, state.units['beast-1']!, state.units['hero-1']!);

    expect(again.slain).toBeUndefined();
    expect(fixtureValue(again.state.civilizations[slayerCivId]).gold).toBe(goldAfterCombat);
  });

  it('sanitizes non-finite rewarded civ gold when applying combat gold rewards', () => {
    const state = makeRewardState();
    owned(state.civilizations, 'player').gold = Number.NaN;
    state.units.defender = { ...fixtureValue(state.units.defender), owner: 'barbarian' };
    const result: CombatResult = {
      attackerId: 'attacker', defenderId: 'defender', attackerDamage: 0, defenderDamage: 100,
      attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 10,
      attackerPosition: { q: 0, r: 0 }, defenderPosition: { q: 1, r: 0 },
    };
    const applied = applyCombatOutcomeToState(state, result, 64);
    expect(Number.isFinite(fixtureValue(applied.state.civilizations.player).gold)).toBe(true);
  });

  it('sanitizes non-finite victor health in calculateDefeatReward', async () => {
    const { calculateDefeatReward } = await import('@/systems/combat-reward-system');
    const victor = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, mkC()), health: Number.NaN };
    const defeated = createUnit('warrior', 'ai-1', { q: 1, r: 0 }, mkC());
    const reward = calculateDefeatReward({ victor, defeated, victorHealthAfterCombat: Number.NaN, seed: 1 });
    expect(Number.isFinite(reward.healthRestored)).toBe(true);
    expect(reward.healthRestored).toBe(0);
  });
});

import { emptyIdCounters } from '@/kernel/id-counters';
import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { assertAirBaseIntegrity, assertCargoReciprocity } from '../helpers/save-state-invariants';
import { isBasedAirUnit } from '@/domain/units/based-aircraft.queries';
import { describe, expect, it } from 'vitest';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { TRAINABLE_UNITS } from '@/domain/production/trainable-units.catalog';
import {
  baseNewAirUnit,
  canCompleteAirUnitProduction,
  getAirBaseCapacity,
  getAirBaseKind,
  getAirBaseRoster,
  getInterceptCoverage,
  getLegalAirMissionTargets,
  getLegalRebaseDestinations,
  rebaseAircraft,
  resolveAirBaseLoss,
  resolveAirStrike,
  resolvePatrolMission,
  resolveReconMission,
  selectInterceptor,
  startIntercept,
  AIR_MISSION_FAILURE_MESSAGES,
  getAirStrikeDenial,
  predictAirStrikeCityDamage,
} from '@/systems/air-operations-system';
import { expireNationalProjects, removeNationalProjectsHostedBy } from '@/systems/national-project-lapse';
import { resolveUnitCityBombardment } from '@/domain/combat/city-bombardment.commands';
import { isBombardmentSuppressingRegen } from '@/domain/combat/city-siege.queries';
import { syncCarrierBasedAircraft } from '@/domain/units/based-aircraft.commands';
import { calculateCombatStrengths } from '@/domain/combat/combat.queries';
import { buildCombatContextForDefender } from '@/domain/combat/combat-context.queries';
import { EventBus } from '@/kernel/event-bus';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { projectUnitForPlayer } from '@/domain/visibility/apparent-units.queries';
import type { GameState, Unit } from '@/core/types';
import { completeCivs } from '../helpers/complete-civs';
import { techsThrough } from '../helpers/midgame-boards';

describe('air-operation definitions', () => {
  it('gives every based aircraft its approved base, range, and mission contract', () => {
    expect((UNIT_DEFINITIONS.biplane as any).airOperation).toEqual({
      baseKinds: ['airfield', 'carrier'], operationalRange: 3, ferryRange: 6,
      missions: ['strike', 'intercept', 'rebase'], carrierEligible: true,
    });
    expect((UNIT_DEFINITIONS as any).wwii_fighter).toMatchObject({
      name: 'World War II Fighter', strength: 42, productionCost: 240,
      airOperation: {
        baseKinds: ['airfield', 'carrier'], operationalRange: 4, ferryRange: 8,
        missions: ['strike', 'intercept', 'rebase'], carrierEligible: true,
        interceptionStrengthMultiplier: 1.2,
      },
    });
    expect((UNIT_DEFINITIONS.attack_helicopter as any).airOperation).toMatchObject({
      baseKinds: ['helicopter_base'], operationalRange: 4, ferryRange: 8,
      missions: ['strike', 'rebase'], carrierEligible: false,
    });
    expect((UNIT_DEFINITIONS.jet_fighter as any).airOperation).toMatchObject({ operationalRange: 5, ferryRange: 10 });
    expect((UNIT_DEFINITIONS.bomber as any).airOperation).toMatchObject({ operationalRange: 6, ferryRange: 12 });
    expect((UNIT_DEFINITIONS.stealth_bomber as any).airOperation).toMatchObject({ operationalRange: 7, ferryRange: 14 });
  });

  it('keeps carrier eligibility identical to compatible carrier basing for every aircraft', () => {
    for (const definition of Object.values(UNIT_DEFINITIONS)) {
      const operation = definition.airOperation;
      if (!operation) continue;
      expect(operation.carrierEligible, definition.type).toBe(operation.baseKinds.includes('carrier'));
    }
  });

  it('adds the modern Recon Aircraft to the trainable roster at Jet Aviation', () => {
    expect((UNIT_DEFINITIONS as any).recon_aircraft).toMatchObject({
      domain: 'air', strength: 0,
      airOperation: {
        baseKinds: ['airfield'], operationalRange: 5, ferryRange: 10,
        missions: ['recon', 'rebase'], carrierEligible: false,
      },
    });
    expect(TRAINABLE_UNITS.find(unit => unit.type === ('recon_aircraft' as any))).toMatchObject({
      techRequired: 'jet-aviation',
    });
  });
});

describe('air bases', () => {
  const biplane: Unit = {
    id: 'air-1', type: 'biplane', owner: 'player', position: { q: 2, r: 2 },
    movementPointsLeft: 4, health: 100, experience: 0, hasMoved: false, hasActed: false,
    isResting: false, airBase: { kind: 'city', cityId: 'city-1' },
  };
  const state = {
    units: { 'air-1': biplane },
    cities: { 'city-1': { id: 'city-1', owner: 'player', position: { q: 2, r: 2 }, buildings: ['airfield'] } },
    builtNationalProjects: {},
    idCounters: emptyIdCounters(),
  } as unknown as GameState;

  it('derives the city roster and Airfield capacity from state', () => {
    expect(isBasedAirUnit(biplane)).toBe(true);
    expect(getAirBaseRoster(state, { kind: 'city', cityId: 'city-1' }).map(unit => unit.id)).toEqual(['air-1']);
    expect(getAirBaseCapacity(state, { kind: 'city', cityId: 'city-1' })).toBe(3);
    expect(getAirBaseCapacity({ ...state, builtNationalProjects: { 'player:air_force_command': { civId: 'player', cityId: 'city-1', eraBuilt: 9 } } }, { kind: 'city', cityId: 'city-1' })).toBe(4);
  });

  it('getAirBaseKind is exported for reuse (#543) and returns the building kind for a city base', () => {
    expect(getAirBaseKind(state, { kind: 'city', cityId: 'city-1' })).toBe('airfield');
    const noBaseState = { ...state, cities: { 'city-1': { ...state.cities['city-1'], buildings: [] } } } as unknown as GameState;
    expect(getAirBaseKind(noBaseState, { kind: 'city', cityId: 'city-1' })).toBeUndefined();
  });

  it('allows helicopter and stealth basing when a city also has an airfield', () => {
    const multiBaseState = {
      ...state,
      units: {},
      cities: {
        'city-1': {
          id: 'city-1',
          owner: 'player',
          position: { q: 2, r: 2 },
          buildings: ['airfield', 'helicopter_base', 'stealth_airbase'],
        },
      },
    } as unknown as GameState;
    expect(canCompleteAirUnitProduction(multiBaseState, 'city-1', 'attack_helicopter')).toEqual({
      ok: true,
      base: { kind: 'city', cityId: 'city-1' },
    });
    expect(canCompleteAirUnitProduction(multiBaseState, 'city-1', 'stealth_bomber')).toEqual({
      ok: true,
      base: { kind: 'city', cityId: 'city-1' },
    });
  });

  it('lands a newly trained aircraft in the producing city only when its compatible base has capacity', () => {
    const newAircraft = { ...biplane, id: 'air-2', airBase: undefined };

    expect(canCompleteAirUnitProduction(state, 'city-1', 'biplane')).toEqual({ ok: true, base: { kind: 'city', cityId: 'city-1' } });
    expect(baseNewAirUnit(state, 'city-1', newAircraft)).toMatchObject({
      ok: true,
      state: { units: { 'air-2': { airBase: { kind: 'city', cityId: 'city-1' }, position: { q: 2, r: 2 } } } },
    });
    const full = { ...state, units: { ...state.units, second: { ...biplane, id: 'second' }, third: { ...biplane, id: 'third' } } };
    expect(canCompleteAirUnitProduction(full, 'city-1', 'biplane')).toEqual({ ok: false, reason: 'base-full' });
  });

  it('refuses to assign a newly trained aircraft to a foreign city', () => {
    const result = baseNewAirUnit(state, 'city-1', { ...biplane, id: 'enemy-air', owner: 'enemy', airBase: undefined });
    expect(result).toMatchObject({ ok: false, reason: 'incompatible-base' });
    expect(result.state === state).toBe(true);
  });

  it('rebases a based aircraft to a compatible friendly base within ferry range', () => {
    const rebaseState = {
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      cities: {
        ...state.cities,
        'city-2': { id: 'city-2', owner: 'player', position: { q: 4, r: 2 }, buildings: ['airfield'] },
      },
    } as unknown as GameState;

    const acted = { ...rebaseState, units: { 'air-1': { ...biplane, hasActed: true } } };
    expect(getLegalRebaseDestinations(acted, 'air-1')).toEqual([]);
    expect(rebaseAircraft(acted, 'air-1', { kind: 'city', cityId: 'city-2' })).toMatchObject({ ok: false, reason: 'already-acted' });
    expect(getLegalRebaseDestinations(rebaseState, 'air-1')).toEqual([{ kind: 'city', cityId: 'city-2' }]);
    expect(rebaseAircraft(rebaseState, 'air-1', { kind: 'city', cityId: 'city-2' })).toMatchObject({
      ok: true,
      state: { units: { 'air-1': { airBase: { kind: 'city', cityId: 'city-2' }, hasActed: true } } },
    });
  });

  it('synchronizes each based aircraft with a moved carrier', () => {
    const carrierState = {
      ...state,
      units: {
        carrier: { ...biplane, id: 'carrier', type: 'carrier', position: { q: 6, r: 2 }, airBase: undefined },
        'air-1': { ...biplane, airBase: { kind: 'carrier', unitId: 'carrier' } },
      },
    } as unknown as GameState;

    expect(syncCarrierBasedAircraft(carrierState, 'carrier').units['air-1']?.position).toEqual({ q: 6, r: 2 });
  });

  it('getAirBaseCapacity returns 2 for a Carrier (baseline, must stay true after the carrierDeckCapacity refactor)', () => {
    const carrierState = {
      ...state,
      units: {
        carrier: { ...biplane, id: 'carrier', type: 'carrier', airBase: undefined },
      },
    } as unknown as GameState;

    expect(getAirBaseCapacity(carrierState, { kind: 'carrier', unitId: 'carrier' })).toBe(2);
  });

  it('getAirBaseCapacity returns 3 for a Supercarrier, and a 3rd aircraft can base there where it would fail at a 2-slot Carrier', () => {
    const makeFullDeckState = (hostType: 'carrier' | 'supercarrier') => ({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: {
        host: { ...biplane, id: 'host', type: hostType, airBase: undefined },
        'air-a': { ...biplane, id: 'air-a', airBase: { kind: 'carrier', unitId: 'host' } },
        'air-b': { ...biplane, id: 'air-b', airBase: { kind: 'carrier', unitId: 'host' } },
        incoming: { ...biplane, id: 'incoming', airBase: { kind: 'city', cityId: 'city-1' } },
      },
    }) as unknown as GameState;

    const supercarrierState = makeFullDeckState('supercarrier');
    const carrierState = makeFullDeckState('carrier');

    expect(getAirBaseCapacity(supercarrierState, { kind: 'carrier', unitId: 'host' })).toBe(3);
    expect(getAirBaseCapacity(carrierState, { kind: 'carrier', unitId: 'host' })).toBe(2);

    expect(getLegalRebaseDestinations(supercarrierState, 'incoming')).toContainEqual({ kind: 'carrier', unitId: 'host' });
    expect(getLegalRebaseDestinations(carrierState, 'incoming')).not.toContainEqual({ kind: 'carrier', unitId: 'host' });
  });

  it('spends a fighter to intercept and selects the strongest eligible defender deterministically', () => {
    const missionState = completeCivs({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: {
        'fighter-a': { ...biplane, id: 'fighter-a', type: 'jet_fighter', health: 80, airMission: 'intercept' },
        'fighter-b': { ...biplane, id: 'fighter-b', type: 'jet_fighter', health: 100, airMission: 'intercept' },
        incoming: { ...biplane, id: 'incoming', owner: 'enemy', position: { q: 4, r: 2 }, airBase: { kind: 'city', cityId: 'enemy-city' } },
      },
      cities: {
        ...state.cities,
        'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 4, r: 2 }, buildings: ['airfield'] },
      },
      civilizations: {
        player: { diplomacy: { atWarWith: ['enemy'] } },
        enemy: { diplomacy: { atWarWith: ['player'] } },
      },
    } as unknown as WorkingState);

    expect(startIntercept({ ...missionState, units: { ...missionState.units, 'fighter-a': { ...fixtureValue(missionState.units['fighter-a']), airMission: undefined } } }, 'fighter-a')).toMatchObject({
      ok: true,
      state: { units: { 'fighter-a': { airMission: 'intercept', hasActed: true } } },
    });
    expect(selectInterceptor(missionState, missionState.units.incoming!, { q: 4, r: 2 })?.id).toBe('fighter-b');
  });

  it('selects a World War II fighter when its interception bonus beats a stronger base-stat fighter', () => {
    const missionState = completeCivs({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: {
        wwii: { ...biplane, id: 'wwii', type: 'wwii_fighter', airMission: 'intercept' },
        jet: { ...biplane, id: 'jet', type: 'jet_fighter', airMission: 'intercept' },
        incoming: { ...biplane, id: 'incoming', owner: 'enemy', position: { q: 4, r: 2 }, airBase: { kind: 'city', cityId: 'enemy-city' } },
      },
      cities: {
        ...state.cities,
        'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 4, r: 2 }, buildings: ['airfield'] },
      },
      civilizations: {
        player: { diplomacy: { atWarWith: ['enemy'] } },
        enemy: { diplomacy: { atWarWith: ['player'] } },
      },
    } as unknown as WorkingState);

    expect(selectInterceptor(missionState, missionState.units.incoming!, { q: 4, r: 2 })?.id).toBe('wwii');
  });

  it('derives intercept coverage from the same operational range used by interception', () => {
    const missionState = {
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: { fighter: { ...biplane, id: 'fighter', type: 'jet_fighter' } },
    } as unknown as WorkingState;

    expect(getInterceptCoverage(missionState, 'fighter')).toContainEqual({ q: 7, r: 2 });
    expect(getInterceptCoverage({ ...missionState, units: { fighter: { ...fixtureValue(missionState.units.fighter), hasActed: true, airMission: 'intercept' } } }, 'fighter')).toContainEqual({ q: 7, r: 2 });
    expect(getInterceptCoverage({ ...missionState, units: { fighter: { ...fixtureValue(missionState.units.fighter), hasActed: true } } }, 'fighter')).toEqual([]);
  });

  it('clips intercept coverage to on-map bounds near the map edge', () => {
    const edgeState = {
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: { fighter: { ...biplane, id: 'fighter', type: 'jet_fighter', position: { q: 0, r: 0 } } },
    } as unknown as GameState;

    const coverage = getInterceptCoverage(edgeState, 'fighter');
    expect(coverage.length).toBeGreaterThan(0);
    expect(coverage.every(c => c.q >= 0 && c.q < 10 && c.r >= 0 && c.r < 10)).toBe(true);
  });

  it('clips recon and patrol legal mission targets to on-map bounds near the map edge', () => {
    const edgeState = {
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: {
        recon: { ...biplane, id: 'recon', type: 'recon_aircraft', position: { q: 0, r: 0 } },
        patrol: { ...biplane, id: 'patrol', type: 'maritime_patrol_aircraft', position: { q: 0, r: 0 } },
      },
    } as unknown as GameState;

    const reconTargets = getLegalAirMissionTargets(edgeState, 'recon', 'recon');
    expect(reconTargets.length).toBeGreaterThan(0);
    expect(reconTargets.every(c => c.q >= 0 && c.q < 10 && c.r >= 0 && c.r < 10)).toBe(true);

    const patrolTargets = getLegalAirMissionTargets(edgeState, 'patrol', 'patrol');
    expect(patrolTargets.length).toBeGreaterThan(0);
    expect(patrolTargets.every(c => c.q >= 0 && c.q < 10 && c.r >= 0 && c.r < 10)).toBe(true);
  });

  it('applies World War II Fighter’s typed bonus only to canonical interception', () => {
    const missionState = completeCivs({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        fighter: { ...biplane, id: 'fighter', type: 'wwii_fighter' as const },
        bomber: { ...biplane, id: 'bomber', type: 'bomber' as const, owner: 'enemy', position: { q: 4, r: 2 } },
      },
      civilizations: { player: { techState: { completed: [] } }, enemy: { techState: { completed: [] } } },
    } as unknown as WorkingState);
    const fighter = missionState.units.fighter!;
    const bomber = missionState.units.bomber!;

    const normal = calculateCombatStrengths(fighter, bomber, missionState.map,
      buildCombatContextForDefender(missionState, fighter, bomber));
    const intercept = calculateCombatStrengths(fighter, bomber, missionState.map,
      buildCombatContextForDefender(missionState, fighter, bomber, { isIntercepting: true }));

    expect(intercept.attackerStrength).toBeCloseTo(normal.attackerStrength * 1.2);
    expect(intercept.attackerModifierParts).toContainEqual({ label: 'Interception +20%', kind: 'mult' });
    expect(intercept.attackerModifierFacts).toContainEqual(expect.objectContaining({ key: 'fighter-interception', value: 1.2 }));
    expect(calculateCombatStrengths({ ...fighter, type: 'biplane' }, bomber, missionState.map,
      buildCombatContextForDefender(missionState, { ...fighter, type: 'biplane' }, bomber, { isIntercepting: true })).attackerStrength)
      .toBeCloseTo(calculateCombatStrengths({ ...fighter, type: 'biplane' }, bomber, missionState.map,
        buildCombatContextForDefender(missionState, { ...fighter, type: 'biplane' }, bomber)).attackerStrength);
  });

  it('reveals a recon center only for its owner until the next turn', () => {
    const recon = { ...biplane, id: 'recon', type: 'recon_aircraft' as const };
    const reconState = completeCivs({
      ...state,
      turn: 8,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: { recon },
      civilizations: { player: { visibility: { tiles: {} } } },
    } as unknown as GameState);

    expect(getLegalAirMissionTargets(reconState, 'recon', 'recon')).toContainEqual({ q: 4, r: 2 });
    expect(resolveReconMission(reconState, 'recon', { q: 4, r: 2 })).toMatchObject({
      ok: true,
      state: {
        units: { recon: { hasActed: true } },
        reconReveals: [{ ownerCivId: 'player', center: { q: 4, r: 2 }, range: 3, expiresAtTurn: 8 }],
      },
    });
  });

  function makePatrolAircraftFixture(): { state: GameState; unitId: string } {
    const patrol = { ...biplane, id: 'patrol', type: 'maritime_patrol_aircraft' as const };
    const patrolState = completeCivs({
      ...state,
      turn: 8,
      map: { width: 10, height: 10, wrapsHorizontally: false },
      units: { patrol },
      civilizations: { player: { visibility: { tiles: {} } } },
    } as unknown as GameState);
    return { state: patrolState, unitId: 'patrol' };
  }

  describe('resolvePatrolMission (#582)', () => {
    it('rejects an out-of-range or illegal center', () => {
      const { state: patrolState, unitId } = makePatrolAircraftFixture();
      const result = resolvePatrolMission(patrolState, unitId, { q: 99, r: 99 });
      expect(result.ok).toBe(false);
    });

    it('consumes the aircraft action and writes both a reconReveals and a patrolReveals entry with matching center/range', () => {
      const { state: patrolState, unitId } = makePatrolAircraftFixture();
      const targets = getLegalAirMissionTargets(patrolState, unitId, 'patrol');
      expect(targets.length).toBeGreaterThan(0);
      const center = targets[0]!;
      const result = resolvePatrolMission(patrolState, unitId, center);
      if (!result.ok) throw new Error('expected ok');
      const unit = result.state.units[unitId]!;
      expect(unit.hasActed).toBe(true);
      expect(unit.movementPointsLeft).toBe(0);
      const reconEntry = result.state.reconReveals?.find(r => r.ownerCivId === unit.owner && r.expiresAtTurn === patrolState.turn);
      const patrolEntry = result.state.patrolReveals?.find(r => r.ownerCivId === unit.owner && r.expiresAtTurn === patrolState.turn);
      expect(reconEntry!.center).toEqual(patrolEntry!.center);
      expect(reconEntry!.range).toBe(patrolEntry!.range);
    });
  });

  it('resolves a destroyed carrier by removing its sorted based-aircraft roster', () => {
    const carrierLossState = completeCivs({
      ...state,
      units: {
        carrier: { ...biplane, id: 'carrier', type: 'carrier', airBase: undefined },
        zulu: { ...biplane, id: 'zulu', airBase: { kind: 'carrier', unitId: 'carrier' } },
        alpha: { ...biplane, id: 'alpha', airBase: { kind: 'carrier', unitId: 'carrier' } },
      },
      civilizations: { player: { units: ['carrier', 'zulu', 'alpha'] } },
    } as unknown as GameState);

    const result = resolveAirBaseLoss(carrierLossState, { kind: 'carrier', unitId: 'carrier' }, { kind: 'carrier-destroyed' });

    expect(result.outcomes).toEqual([
      { aircraftId: 'alpha', outcome: 'destroyed' },
      { aircraftId: 'zulu', outcome: 'destroyed' },
    ]);
    expect(result.state.units.alpha).toBeUndefined();
    expect(result.state.civilizations.player!.units).toEqual(['carrier']);
    expect(fixtureValue(result.state.notificationLog?.player).map(entry => entry.message)).toEqual([
      'Biplane was destroyed when its air base was lost.',
      'Biplane was destroyed when its air base was lost.',
    ]);
  });

  it.each([true, false])('evacuates aircraft after facility loss even when hasActed=%s', hasActed => {
    const lossState = {
      ...state,
      units: { 'air-1': { ...biplane, hasActed } },
      map: { width: 10, height: 10, wrapsHorizontally: false },
      cities: {
        ...state.cities,
        reserve: { id: 'reserve', owner: 'player', position: { q: 4, r: 2 }, buildings: ['airfield'] },
      },
    } as unknown as GameState;

    const result = resolveAirBaseLoss(lossState, { kind: 'city', cityId: 'city-1' }, { kind: 'facility-removed' });

    expect(result.outcomes).toEqual([{ aircraftId: 'air-1', outcome: 'evacuated' }]);
    expect(result.state.units['air-1']).toMatchObject({ hasActed, airBase: { kind: 'city', cityId: 'reserve' }, position: { q: 4, r: 2 } });
    assertAirBaseIntegrity(result.state);
    assertCargoReciprocity(result.state);
  });

  describe('an airfield that loses its Air Force Command (#2310)', () => {
    const commandedAirfield = (reserve: boolean, eraBuilt = 2): GameState => completeCivs({
      ...state,
      turn: 5,
      map: { width: 10, height: 10, wrapsHorizontally: false, tiles: {} },
      units: Object.fromEntries(['a', 'b', 'c', 'd'].map(id => [id, { ...biplane, id, health: id === 'c' ? 40 : 100 }])),
      civilizations: { player: { cities: ['city-1', 'reserve'], units: ['a', 'b', 'c', 'd'], techState: { completed: techsThrough(5) } } },
      cities: {
        'city-1': { ...state.cities['city-1'], name: 'Nineveh', buildings: ['airfield'] },
        reserve: { id: 'reserve', name: 'Nimrud', owner: 'player', position: { q: 4, r: 2 }, buildings: reserve ? ['airfield', 'air_force_command'] : ['air_force_command'] },
      },
      builtNationalProjects: { 'player:air_force_command': { civId: 'player', cityId: 'reserve', eraBuilt } },
    } as unknown as GameState);
    const messages = (next: GameState) => (next.notificationLog?.player ?? []).map(entry => entry.message);

    it('moves the least fit aircraft to a base with room when the project ages out', () => {
      const before = commandedAirfield(true);
      assertAirBaseIntegrity(before);
      const { state: next } = expireNationalProjects(before);
      expect(next.units.c).toMatchObject({ airBase: { kind: 'city', cityId: 'reserve' }, position: { q: 4, r: 2 } });
      expect(getAirBaseRoster(next, { kind: 'city', cityId: 'city-1' }).map(unit => unit.id)).toEqual(['a', 'b', 'd']);
      expect(messages(next)).toEqual(['Biplane moved to another base: Nineveh now holds 3 aircraft.']);
      assertAirBaseIntegrity(next);
    });

    it('loses only that aircraft, and says so, when no base has room', () => {
      const { state: next } = expireNationalProjects(commandedAirfield(false));
      expect(Object.keys(next.units)).toEqual(['a', 'b', 'd']);
      expect(next.civilizations.player!.units).toEqual(['a', 'b', 'd']);
      expect(messages(next)).toEqual(['Biplane was lost: Nineveh now holds 3 aircraft and no other base had room.']);
      assertAirBaseIntegrity(next);
    });

    it('does the same when the city that hosts the project is lost', () => {
      const next = removeNationalProjectsHostedBy(commandedAirfield(false), 'reserve');
      expect(getAirBaseRoster(next, { kind: 'city', cityId: 'city-1' })).toHaveLength(3);
      assertAirBaseIntegrity(next);
    });

    it('leaves every aircraft alone while the project stands', () => {
      const before = commandedAirfield(true, 5);
      expect(expireNationalProjects(before).state).toBe(before);
    });
  });

  it('uses a deterministic one-third capture transition for based aircraft', () => {
    const captureState = completeCivs({
      ...state,
      gameId: 'capture-test', turn: 11,
      civilizations: { player: { units: ['air-1'] }, enemy: { units: [] } },
    } as unknown as GameState);

    const first = resolveAirBaseLoss(captureState, { kind: 'city', cityId: 'city-1' }, { kind: 'captured', victorId: 'enemy' });
    const second = resolveAirBaseLoss(captureState, { kind: 'city', cityId: 'city-1' }, { kind: 'captured', victorId: 'enemy' });

    expect(first).toEqual(second);
    expect(first.outcomes).toHaveLength(1);
    expect(['evacuated', 'destroyed', 'captured']).toContain(first.outcomes[0]!.outcome);
  });

  it('resolves one interceptor exchange before a single air strike target exchange', () => {
    const missionState = completeCivs({
      ...state,
      gameId: 'air-strike-test', turn: 9,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', position: { q: 2, r: 2 } },
        // Wounded, so the striker survives the interception and goes on to its own exchange (#2342).
        interceptor: { ...biplane, id: 'interceptor', type: 'jet_fighter', owner: 'enemy', health: 25, position: { q: 4, r: 2 }, airBase: { kind: 'city', cityId: 'enemy-city' }, airMission: 'intercept' },
        target: { ...biplane, id: 'target', type: 'warrior', owner: 'enemy', position: { q: 5, r: 2 }, airBase: undefined },
      },
      cities: { ...state.cities, 'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 4, r: 2 }, buildings: ['airfield'] } },
      civilizations: {
        player: { units: ['striker'], techState: { completed: [] }, diplomacy: { atWarWith: ['enemy'], events: [] } },
        enemy: { units: ['interceptor', 'target'], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], events: [] } },
      },
    } as unknown as WorkingState);

    const result = resolveAirStrike(missionState, 'striker', { q: 5, r: 2 });

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ interception: { interceptorId: 'interceptor' } });
    expect(result.state.units.striker?.hasActed).toBe(true);
    expect(result.state.units.interceptor?.interceptedTurn).toBe(9);
  });

  it('ignores embarked cargo when resolving air strike targets and targets the transport hull instead', () => {
    const missionState = completeCivs({
      ...state,
      gameId: 'air-cargo-test', turn: 9,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', position: { q: 2, r: 2 } },
        cargo: { ...biplane, id: 'cargo', type: 'warrior', owner: 'enemy', position: { q: 4, r: 2 }, airBase: undefined, transportId: 'hull' },
        hull: { ...biplane, id: 'hull', type: 'transport', owner: 'enemy', position: { q: 4, r: 2 }, airBase: undefined, cargoUnitIds: ['cargo'] },
      },
      cities: {
        ...state.cities,
        'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 8, r: 8 }, buildings: [] },
      },
      civilizations: {
        player: { cities: ['city-1'], units: ['striker'], techState: { completed: [] }, diplomacy: { atWarWith: ['enemy'], treaties: [], events: [] } },
        enemy: { cities: ['enemy-city'], units: ['cargo', 'hull'], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], treaties: [], events: [] } },
      },
    } as unknown as WorkingState);

    const result = resolveAirStrike(missionState, 'striker', { q: 4, r: 2 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.targetResult?.defenderId).toBe('hull');
  });

  it('resolves air strikes against hostile city-states instead of failing with missing-target', () => {
    const missionState = completeCivs({
      ...state,
      gameId: 'air-city-state-test', turn: 9,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', position: { q: 2, r: 2 } },
      },
      cities: {
        ...state.cities,
        'cs-city': {
          id: 'cs-city', name: 'Minor Port', owner: 'mc-1', position: { q: 4, r: 2 },
          population: 2, hp: 100, buildings: [], productionQueue: [], productionProgress: 0,
          ownedTiles: [], workedTiles: [], focus: 'balanced', maturity: 'city', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
        },
      },
      minorCivs: {
        'mc-1': { id: 'mc-1', diplomacy: { atWarWith: ['player'] } },
      },
      civilizations: {
        player: { units: ['striker'], techState: { completed: [] }, diplomacy: { atWarWith: ['mc-1'], events: [] } },
      },
    } as unknown as WorkingState);

    const result = resolveAirStrike(missionState, 'striker', { q: 4, r: 2 });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cityResult?.cityId).toBe('cs-city');
    expect(result.cityResult?.result.hpLost).toBeGreaterThan(0);
    expect(result.state.units.striker?.hasActed).toBe(true);
  });

  it('records a successful interception only after the interceptor survives and destroys the striker', () => {
    const missionState = completeCivs({
      ...state,
      gameId: 'air-interception-history', turn: 11,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', health: 1, position: { q: 2, r: 2 } },
        interceptor: { ...biplane, id: 'interceptor', type: 'jet_fighter', owner: 'enemy', position: { q: 4, r: 2 }, airBase: { kind: 'city', cityId: 'enemy-city' }, airMission: 'intercept' },
        target: { ...biplane, id: 'target', type: 'spy_scout', owner: 'enemy', position: { q: 5, r: 2 }, airBase: undefined },
      },
      cities: { ...state.cities, 'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 4, r: 2 }, buildings: ['airfield'] } },
      civilizations: {
        player: { isHuman: true, units: ['striker'], techState: { completed: [] }, visibility: { tiles: { '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'], events: [] } },
        enemy: { units: ['interceptor', 'target'], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], events: [] } },
      },
    } as unknown as WorkingState);

    const spy = createSpyFromUnit(createEspionageCivState(), 'target', 'enemy', 'spy_scout', 'air-interception-history');
    missionState.espionage = { enemy: setDisguise(spy.state, 'target', 'archer') };
    expect(projectUnitForPlayer(missionState.units.target!, missionState, 'player')?.type).toBe('archer');
    expect(getLegalAirMissionTargets(missionState, 'striker', 'strike')).toContainEqual({ q: 5, r: 2 });
    const result = resolveAirStrike(missionState, 'striker', { q: 5, r: 2 }, new EventBus());

    expect(result.state.units.striker).toBeUndefined();
    expect(result.state.units.target!.health).toBe(100);
    expect(result).not.toHaveProperty('spyIdentification');
    expect(result.state.legendaryWonderHistory?.militaryFacts).toContainEqual({
      id: 'interception:11:interceptor:striker', kind: 'successful-interception',
      civId: 'enemy', interceptorId: 'interceptor', turn: 11,
    });
  });

  it('offers visible hostile cities as strike targets and applies city siege damage', () => {
    const missionState = completeCivs({
      ...state,
      gameId: 'air-city-strike-test', turn: 9,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', position: { q: 2, r: 2 } },
      },
      cities: {
        ...state.cities,
        'enemy-city': { id: 'enemy-city', name: 'Enemy City', owner: 'enemy', position: { q: 5, r: 2 }, hp: 100, buildings: [] },
      },
      civilizations: {
        player: { units: ['striker'], cities: ['city-1'], techState: { completed: [] }, visibility: { tiles: { '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'], events: [] } },
        enemy: { units: [], cities: ['enemy-city'], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], events: [] } },
      },
    } as unknown as WorkingState);

    expect(getLegalAirMissionTargets(missionState, 'striker', 'strike')).toContainEqual({ q: 5, r: 2 });
    expect(resolveAirStrike(missionState, 'striker', { q: 5, r: 2 })).toMatchObject({
      ok: true,
      cityResult: { cityId: 'enemy-city', result: { outcome: 'damaged' } },
      state: { cities: { 'enemy-city': { hp: expect.any(Number) } }, units: { striker: { hasActed: true } } },
    });
    expect(resolveAirStrike(missionState, 'striker', { q: 5, r: 2 }).state.cities['enemy-city']!.hp).toBeLessThan(100);
  });

  it('#698 records only a successful air strike within six hexes of a camp', () => {
    const missionState = completeCivs({
      ...state,
      turn: 9,
      map: { width: 12, height: 12, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: { striker: { ...biplane, id: 'striker', position: { q: 2, r: 2 } } },
      cities: {
        'city-1': { id: 'city-1', owner: 'player', position: { q: 2, r: 2 }, buildings: ['airfield'] },
        'enemy-city': { id: 'enemy-city', owner: 'enemy', position: { q: 5, r: 2 }, buildings: [] },
      },
      civilizations: {
        player: { units: ['striker'], cities: ['city-1'], techState: { completed: [] }, visibility: { tiles: { '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'], events: [] } },
        enemy: { units: [], cities: ['enemy-city'], techState: { completed: [] }, diplomacy: { atWarWith: ['player'], events: [] } },
      },
      barbarianCamps: { 'camp-a': { id: 'camp-a', position: { q: 5, r: 5 }, strength: 5, spawnCooldown: 3 } },
    } as unknown as WorkingState);

    expect(resolveAirStrike(missionState, 'striker', { q: 5, r: 2 }).state.barbarianCampPressure)
      .toEqual({ 'camp-a': { airLastObservedTurn: 9 } });
  });

  it('lists only actual hostile, map-present aircraft strike targets for the mission UI', () => {
    const missionState = completeCivs({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {
        '2,2': {}, '5,2': {}, '6,2': {}, '9,2': {},
      } },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber' },
        valid: { ...biplane, id: 'valid', type: 'warrior', owner: 'enemy', position: { q: 5, r: 2 }, airBase: undefined },
        based: { ...biplane, id: 'based', owner: 'enemy', position: { q: 6, r: 2 }, airBase: { kind: 'city', cityId: 'enemy-city' } },
        fogged: { ...biplane, id: 'fogged', type: 'warrior', owner: 'enemy', position: { q: 4, r: 2 }, airBase: undefined },
        distant: { ...biplane, id: 'distant', type: 'warrior', owner: 'enemy', position: { q: 9, r: 2 }, airBase: undefined },
      },
      civilizations: { player: { visibility: { tiles: { '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'] } } },
    } as unknown as WorkingState);

    expect(getLegalAirMissionTargets(missionState, 'striker', 'strike')).toEqual([{ q: 5, r: 2 }]);
  });

  it('does not expose neutral aircraft or use neutral interceptors', () => {
    const missionState = completeCivs({
      ...state,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber' },
        neutral: { ...biplane, id: 'neutral', type: 'warrior', owner: 'neutral', position: { q: 4, r: 2 }, airBase: undefined },
        enemy: { ...biplane, id: 'enemy', type: 'warrior', owner: 'enemy', position: { q: 5, r: 2 }, airBase: undefined },
        neutralInterceptor: { ...biplane, id: 'neutral-interceptor', type: 'jet_fighter', owner: 'neutral', position: { q: 4, r: 2 }, airMission: 'intercept' },
      },
      civilizations: {
        player: { visibility: { tiles: { '4,2': 'visible', '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'] } },
        enemy: { visibility: { tiles: {} }, diplomacy: { atWarWith: ['player'] } },
        neutral: { visibility: { tiles: {} }, diplomacy: { atWarWith: [] } },
      },
    } as unknown as WorkingState);

    expect(getLegalAirMissionTargets(missionState, 'striker', 'strike')).toEqual([{ q: 5, r: 2 }]);
    expect(selectInterceptor(missionState, fixtureValue(missionState.units.striker), { q: 5, r: 2 })).toBeUndefined();
  });

  it('#1830: strikes a hostile city-state (minor civ) city and keeps prediction/execution parity', () => {
    const minorState = completeCivs({
      ...state,
      turn: 12,
      map: { width: 12, height: 12, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: {
        striker: { ...biplane, id: 'striker', type: 'bomber', position: { q: 2, r: 2 } },
      },
      cities: {
        'city-1': { id: 'city-1', owner: 'player', position: { q: 2, r: 2 }, buildings: ['airfield'] },
        'mc-city': { id: 'mc-city', owner: 'mc-sparta', name: 'Sparta', position: { q: 5, r: 2 }, population: 3, hp: 100, buildings: [] },
      },
      civilizations: {
        player: {
          units: ['striker'],
          cities: ['city-1'],
          techState: { completed: [] },
          visibility: { tiles: { '5,2': 'visible' } },
          diplomacy: { atWarWith: ['mc-sparta'], events: [] },
        },
      },
      minorCivs: {
        'mc-sparta': {
          id: 'mc-sparta',
          definitionId: 'sparta',
          cityId: 'mc-city',
          units: [],
          diplomacy: { atWarWith: ['player'], events: [], relationships: {} },
          isDestroyed: false,
        },
      },
    } as unknown as GameState);

    expect(getLegalAirMissionTargets(minorState, 'striker', 'strike')).toContainEqual({ q: 5, r: 2 });
    const predicted = resolveAirStrike(minorState, 'striker', { q: 5, r: 2 }, 'predict-unintercepted');
    expect(predicted.ok).toBe(true);
    if (!predicted.ok) throw new Error(predicted.reason);
    expect(predicted.cityResult?.result.hpLost).toBeGreaterThan(0);

    const executed = resolveAirStrike(minorState, 'striker', { q: 5, r: 2 });
    expect(executed.ok).toBe(true);
    if (!executed.ok) throw new Error(executed.reason);
    expect(executed.cityResult?.cityId).toBe('mc-city');
    expect(executed.cityResult?.result.hpLost).toBe(predicted.cityResult?.result.hpLost);
    expect(executed.state.cities['mc-city']!.hp).toBe(100 - executed.cityResult!.result.hpLost);
  });
});

describe('#2336 air strikes share the bombardment rules', () => {
  const bomber = (id: string): Unit => ({
    id, type: 'bomber', owner: 'player', position: { q: 2, r: 2 }, health: 100, movementPointsLeft: 6,
    hasMoved: false, hasActed: false, isResting: false, experience: 0,
    airBase: { kind: 'city', cityId: 'home' },
  }) as Unit;

  function strikeState(cityHp: number, units: Unit[] = [bomber('b1'), bomber('b2'), bomber('b3')]): GameState {
    return completeCivs({
      gameId: 'air-cap', turn: 30,
      map: { width: 10, height: 10, wrapsHorizontally: false, rivers: [], tiles: {} },
      units: Object.fromEntries(units.map(unit => [unit.id, unit])),
      cities: {
        home: { id: 'home', owner: 'player', position: { q: 2, r: 2 }, buildings: ['airfield'] },
        target: { id: 'target', name: 'Target', owner: 'enemy', position: { q: 5, r: 2 }, population: 3, hp: cityHp, buildings: [] },
      },
      civilizations: {
        player: { units: units.filter(u => u.owner === 'player').map(u => u.id), cities: ['home'], gold: 0, civType: 'generic', techState: { completed: [] }, visibility: { tiles: { '5,2': 'visible' } }, diplomacy: { atWarWith: ['enemy'], events: [] } },
        enemy: { units: [], cities: ['target'], gold: 100, civType: 'generic', techState: { completed: [] }, visibility: { tiles: {} }, diplomacy: { atWarWith: ['player'], events: [] } },
      },
    } as unknown as GameState);
  }

  const at = { q: 5, r: 2 };
  const strike = (state: GameState, id: string) => {
    const result = resolveAirStrike(state, id, at);
    if (!result.ok) throw new Error(result.reason);
    return result.state;
  };

  it("leaves an owner's last city standing after repeated strikes on every turn", () => {
    let state = strikeState(100);
    for (let turn = 30; turn < 50; turn++) {
      state = { ...state, turn, units: { b1: bomber('b1') } } as GameState;
      state = strike(state, 'b1');
      expect(state.cities.target!.hp).toBeGreaterThanOrEqual(1);
    }
    expect(state.cities.target!.hp).toBe(1);
  });

  it('shares the per-turn cap between aircraft, records it, and pauses repair', () => {
    const weak = (id: string) => ({ ...bomber(id), health: 25 });
    let state = strikeState(100, [weak('b1'), weak('b2')]);
    state = strike(state, 'b1');
    expect(state.cities.target!.hp).toBeGreaterThan(80);
    state = strike(state, 'b2');
    expect(state.cities.target!.hp).toBe(80);
    expect(state.cities.target!.bombardment).toEqual({ turn: 30, hpLostThisTurn: 20 });
    expect(isBombardmentSuppressingRegen(state.cities.target!, 31)).toBe(true);
  });

  it.each([['air first'], ['artillery first']])('caps aircraft plus artillery together (%s)', order => {
    const artillery = { ...bomber('gun'), type: 'artillery', position: { q: 4, r: 2 }, airBase: undefined } as Unit;
    let state = strikeState(100, [bomber('b1'), bomber('b2'), artillery]);
    const shell = (current: GameState) => {
      const result = resolveUnitCityBombardment(current, { attackerUnitId: 'gun', cityId: 'target', source: 'player' });
      return result.ok ? result.state : current;
    };
    if (order === 'artillery first') state = shell(state);
    for (const id of ['b1', 'b2']) {
      const result = resolveAirStrike(state, id, at);
      if (result.ok) state = result.state;
    }
    if (order === 'air first') state = shell(state);
    expect(state.cities.target!.hp).toBe(80);
  });

  it.each([100, 20, 1])('predicts exactly what happens to a city at %i HP', hp => {
    const state = strikeState(hp);
    const predicted = predictAirStrikeCityDamage(state, state.units.b1!, state.cities.target!);
    const executed = resolveAirStrike(state, 'b1', at);
    if (!executed.ok) throw new Error(executed.reason);
    expect(executed.cityResult!.result).toEqual(predicted);
    expect(executed.state.cities.target!.hp).toBe(hp - predicted.hpLost);
  });

  it('refuses a strike once the cap is used, without spending the aircraft', () => {
    const state = strike(strikeState(100), 'b1');
    expect(state.cities.target!.hp).toBe(80);
    expect(getAirStrikeDenial(state, 'b3', at)).toBe('city-bombardment-exhausted');
    expect(AIR_MISSION_FAILURE_MESSAGES['city-bombardment-exhausted'])
      .toBe('This city has taken all the bombardment it can this turn.');
    expect(getLegalAirMissionTargets(state, 'b3', 'strike')).toEqual([]);
    const refused = resolveAirStrike(state, 'b3', at);
    expect(refused).toMatchObject({ ok: false, reason: 'city-bombardment-exhausted' });
    expect(refused.state.units.b3!.hasActed).toBe(false);
    expect(predictAirStrikeCityDamage(state, state.units.b3!, state.cities.target!).hpLost).toBe(0);
  });

  it('rejects dead aircraft and dead or non-finite-health carriers in getLegalRebaseDestinations', () => {
    const base = strikeState(100, [
      { ...bomber('fighter'), type: 'jet_fighter' },
      { ...bomber('dead-carrier'), type: 'carrier', position: { q: 3, r: 2 }, airBase: undefined, health: 0 },
      { ...bomber('inf-carrier'), type: 'carrier', position: { q: 3, r: 3 }, airBase: undefined, health: Number.POSITIVE_INFINITY },
    ]);
    expect(getLegalRebaseDestinations(base, 'fighter')).toEqual([]);

    const deadFighter = { ...base, units: { ...base.units, fighter: { ...base.units.fighter!, health: 0 } } };
    expect(getLegalRebaseDestinations(deadFighter, 'fighter')).toEqual([]);
  });

  it('excludes dead or non-finite-health aircraft from getAirBaseRoster and getObservedAirStrikeUnit', async () => {
    const { getAirBaseRoster } = await import('@/domain/units/air-bases.queries');
    const { getObservedAirStrikeUnit } = await import('@/systems/air-operations-system');
    const base = strikeState(100, [
      bomber('live-b'),
      { ...bomber('dead-b'), health: 0 },
      { ...bomber('nan-b'), health: Number.NaN },
      { ...bomber('dead-enemy'), owner: 'ai-1', position: at, airBase: undefined, health: 0 },
    ]);
    expect(getAirBaseRoster(base, { kind: 'city', cityId: 'home' }).map(u => u.id)).toEqual(['live-b']);
    expect(getObservedAirStrikeUnit(base, base.units['live-b']!, base.units['dead-enemy']!)).toBeUndefined();
  });

  it('returns no legal air mission targets for dead, non-finite-health, or eliminated-civ aircraft', () => {
    const base = strikeState(100, [
      { ...bomber('dead-recon'), health: 0 },
      { ...bomber('nan-recon'), health: Number.NaN },
      bomber('elim-recon'),
    ]);
    expect(getLegalAirMissionTargets(base, 'dead-recon', 'recon')).toEqual([]);
    expect(getLegalAirMissionTargets(base, 'nan-recon', 'recon')).toEqual([]);
    const elimState = {
      ...base,
      civilizations: {
        ...base.civilizations,
        player: { ...base.civilizations.player!, isEliminated: true },
      },
    };
    expect(getLegalAirMissionTargets(elimState, 'elim-recon', 'recon')).toEqual([]);
  });

  it('denies air strikes for dead/eliminated strikers and reports zero capacity for dead carriers', async () => {
    const { getAirBaseCapacity } = await import('@/domain/units/air-bases.queries');
    const base = strikeState(100, [
      { ...bomber('dead-striker'), health: 0 },
      { ...bomber('dead-carrier'), type: 'carrier', position: { q: 3, r: 2 }, airBase: undefined, health: 0 },
    ]);
    expect(getAirStrikeDenial(base, 'dead-striker', at)).toBe('ineligible-strike');
    expect(getAirBaseCapacity(base, { kind: 'carrier', unitId: 'dead-carrier' })).toBe(0);
  });
});

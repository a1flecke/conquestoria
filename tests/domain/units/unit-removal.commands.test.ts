import type { WorkingState } from '@/core/working-state';
import { owned, ownedFirst, withOwnedState } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it, vi } from 'vitest';
import type { AIStrategicPlan, MajorCivPlanPortfolio } from '@/core/types/ai';
import { createNewGame } from '@/engine/setup/game-state';
import { announced, EventBus } from '@/kernel/event-bus';
import type { GameState, Unit } from '@/core/types';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { foundCityInState } from '@/systems/city-founding-system';
import { releaseCapturedUnitCommitments, removeUnits, removeUnitsFromSlice } from '@/domain/units/unit-removal.commands';
import { createEspionageCivState, createSpyFromUnit } from '@/systems/espionage-system';
import { SAVE_STATE_INVARIANTS } from '../../helpers/save-state-invariants';
import { createEmptyPirateState, type PirateFactionState } from '@/core/pirate-state';

const counters = (start: number) => ({ nextUnitId: start, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function fixture(seed: string): { state: WorkingState; civId: string; at: Unit['position'] } {
  const state = createNewGame(undefined, seed, 'small');
  const civId = state.currentPlayer;
  const anchor = Object.values(state.units).find(unit => unit.owner === civId)!;
  return { state, civId, at: anchor.position };
}

function add(state: WorkingState, unit: Unit): Unit {
  state.units[unit.id] = unit;
  if (state.civilizations[unit.owner]) owned(state.civilizations, unit.owner).units.push(unit.id);
  else if (state.minorCivs[unit.owner]) owned(state.minorCivs, unit.owner).units.push(unit.id);
  return unit;
}

function expectAllInvariants(state: GameState): void {
  for (const { check } of SAVE_STATE_INVARIANTS) check(state);
}

describe('removeUnits (#1198) — the one unit-removal transition', () => {
  it('takes a killed unit out of the AI plan that held it, before that AI next plans (#2312)', () => {
    const { state, civId, at } = fixture('scrub-ai-plans');
    const soldier = add(state, createUnit('warrior', civId, at, state.idCounters));
    const raider = add(state, createUnit('warrior', 'barbarian', at, state.idCounters));
    const plan: AIStrategicPlan = {
      id: 'plan', actorId: civId, objective: 'defend', target: { kind: 'region', id: 'home', anchor: at },
      theaterId: 'home', phase: 'advancing', reasonCodes: [], commitment: 1, createdTurn: 1, reconsiderAfterTurn: 2,
      expiresAfterTurn: 3, lastProgressTurn: 1, requiredRoles: {}, assignedUnitIds: [soldier.id],
    };
    state.opponentAI = {
      ...state.opponentAI!,
      majorCivs: { [civId]: {
        primaryPlan: plan, secondaryPlans: [plan], defensePlansByCityId: { home: plan },
        upgradeRoutesByUnitId: { [soldier.id]: { cityId: 'home', createdTurn: 1, expiresAfterTurn: 3 } },
      } as unknown as MajorCivPlanPortfolio },
      barbarianHomeCampByUnitId: { [raider.id]: 'camp' },
    };

    const after = removeUnits(state, [soldier.id, raider.id], { reason: 'destroyed' }).state;

    const portfolio = after.opponentAI!.majorCivs[civId]!;
    expect([portfolio.primaryPlan, ...portfolio.secondaryPlans!, portfolio.defensePlansByCityId.home]
      .map(entry => entry!.assignedUnitIds)).toEqual([[], [], []]);
    expect(portfolio.upgradeRoutesByUnitId).toEqual({});
    expect(after.opponentAI!.barbarianHomeCampByUnitId).toEqual({});
    expectAllInvariants(after);
  });

  it('drops the fleet record with a destroyed corsair hunt ship', () => {
    const { state, civId, at } = fixture('destroy-hunt-ship');
    const ship = add(state, createUnit('trireme', 'pirate', at, state.idCounters));
    state.pirateFleets = {
      hunt: { id: 'hunt', unitId: ship.id, targetCivId: civId, targetCityId: 'port',
        landmassId: 'continent-1', era: 5, plunderCooldown: 0 },
    };
    const capture = releaseCapturedUnitCommitments(state, [ship.id]).slice;
    expect(capture.units[ship.id]).toBe(ship);
    expect(capture.pirateFleets).toEqual({});
    const after = removeUnits(state, [ship.id], { reason: 'destroyed' }).state;
    expect(state.pirateFleets.hunt?.unitId).toBe(ship.id);
    expect(after.units[ship.id]).toBeUndefined();
    expect(after.pirateFleets).toEqual({});
  });

  it('removes the unit and scrubs the owner roster without touching the input', () => {
    const { state, civId, at } = fixture('removal-basic');
    const unit = add(state, { ...createUnit('warrior', civId, at, counters(500)), id: 'u-basic' });

    const { state: next, removed } = removeUnits(state, [unit.id], { reason: 'destroyed' });

    expect(next.units[unit.id]).toBeUndefined();
    expect(fixtureValue(next.civilizations[civId]).units).not.toContain(unit.id);
    expect(removed.map(entry => entry.id)).toEqual([unit.id]);
    expect(state.units[unit.id]).toEqual(unit);
    expect(fixtureValue(state.civilizations[civId]).units).toContain(unit.id);
    expectAllInvariants(next);
  });

  it('returns the same state object when nothing named exists', () => {
    const { state } = fixture('removal-noop');
    const result = removeUnits(state, ['no-such-unit'], { reason: 'destroyed' });
    expect(result.state).toBe(state);
    expect(result.removed).toEqual([]);
  });

  it('scrubs a MINOR civ garrison roster (#996)', () => {
    const { state, at } = fixture('removal-minor');
    const mc = ownedFirst(state.minorCivs);
    const unit = add(state, { ...createUnit('warrior', mc.id, at, counters(510)), id: 'u-minor' });
    expect(fixtureValue(mc).units).toContain(unit.id);

    const { state: next } = removeUnits(state, [unit.id], { reason: 'destroyed' });

    expect(fixtureValue(next.minorCivs[fixtureValue(mc).id]).units).not.toContain(unit.id);
    expectAllInvariants(next);
  });

  it('keeps a rosterless owner rosterless (barbarian)', () => {
    const { state, at } = fixture('removal-barbarian');
    const unit = add(state, { ...createUnit('warrior', 'barbarian', at, counters(520)), id: 'u-barb' });

    const { state: next } = removeUnits(state, [unit.id], { reason: 'destroyed' });

    expect(next.units[unit.id]).toBeUndefined();
    expect(next.civilizations.barbarian).toBeUndefined();
    expect(Object.keys(next.civilizations)).toEqual(Object.keys(state.civilizations));
  });

  it('removes an embarked unit from its SURVIVING transport manifest', () => {
    const { state, civId } = fixture('removal-embarked');
    // A transport floats: put it (and the cargo aboard it) on an empty coast tile.
    const at = Object.values(state.map.tiles).find(tile => tile.terrain === 'coast'
      && !Object.values(state.units).some(unit => unit.position.q === tile.coord.q && unit.position.r === tile.coord.r))!.coord;
    const transport = add(state, { ...createUnit('transport', civId, at, counters(530)), id: 't-1', cargoUnitIds: ['c-1', 'c-2'] });
    const cargo1 = add(state, { ...createUnit('warrior', civId, at, counters(531)), id: 'c-1', transportId: transport.id });
    add(state, { ...createUnit('warrior', civId, at, counters(532)), id: 'c-2', transportId: transport.id });

    const { state: next } = removeUnits(state, [cargo1.id], { reason: 'destroyed' });

    expect(next.units[transport.id]!.cargoUnitIds).toEqual(['c-2']);
    expectAllInvariants(next);
  });

  it('removing a transport takes its cargo, whichever side of the link names it', () => {
    const { state, civId, at } = fixture('removal-transport');
    const transport = add(state, { ...createUnit('transport', civId, at, counters(540)), id: 't-2', cargoUnitIds: ['listed'] });
    add(state, { ...createUnit('warrior', civId, at, counters(541)), id: 'listed' });
    add(state, { ...createUnit('warrior', civId, at, counters(542)), id: 'linked', transportId: transport.id });

    const { state: next, removed } = removeUnits(state, [transport.id], { reason: 'destroyed' });

    expect(removed.map(entry => entry.id)).toEqual(['linked', 'listed', 't-2']);
    for (const id of ['t-2', 'listed', 'linked']) {
      expect(next.units[id]).toBeUndefined();
      expect(fixtureValue(next.civilizations[civId]).units).not.toContain(id);
    }
  });

  it('removing a carrier takes its based aircraft; a city-based aircraft is untouched', () => {
    const founded = fixture('removal-carrier');
    const { civId } = founded;
    const settler = Object.values(founded.state.units).find(unit => unit.owner === civId && unit.type === 'settler')!;
    const { state, cityId } = withOwnedState(foundCityInState(founded.state, settler.id, new EventBus()));
    const city = state.cities[cityId]!;
    state.cities[cityId] = { ...city, buildings: [...city.buildings, 'airfield'] };
    const at = city.position;
    const carrier = add(state, { ...createUnit('carrier', civId, at, counters(550)), id: 'carrier-1' });
    add(state, { ...createUnit('biplane', civId, at, counters(551)), id: 'jet-ship', airBase: { kind: 'carrier', unitId: carrier.id } });
    add(state, { ...createUnit('biplane', civId, at, counters(552)), id: 'jet-city', airBase: { kind: 'city', cityId } });

    const { state: next } = removeUnits(state, [carrier.id], { reason: 'destroyed' });

    expect(next.units['jet-ship']).toBeUndefined();
    expect(next.units['jet-city']).toEqual(state.units['jet-city']);
    expect(fixtureValue(next.civilizations[civId]).units).not.toContain('jet-ship');
    expectAllInvariants(next);
  });

  it('closes over a cascade several levels deep without removing anything twice', () => {
    const { state, civId, at } = fixture('removal-deep');
    const outer = add(state, { ...createUnit('transport', civId, at, counters(560)), id: 'outer', cargoUnitIds: ['carrier-cargo'] });
    add(state, { ...createUnit('carrier', civId, at, counters(561)), id: 'carrier-cargo', transportId: outer.id });
    add(state, { ...createUnit('biplane', civId, at, counters(562)), id: 'jet-deep', airBase: { kind: 'carrier', unitId: 'carrier-cargo' } });

    const { state: next, removed } = removeUnits(state, [outer.id, 'jet-deep', outer.id], { reason: 'destroyed' });

    expect(removed.map(entry => entry.id)).toEqual(['carrier-cargo', 'jet-deep', 'outer']);
    expectAllInvariants(next);
  });

  it('does not depend on the order the ids are named', () => {
    const { state, civId, at } = fixture('removal-order');
    add(state, { ...createUnit('warrior', civId, at, counters(570)), id: 'o-a' });
    add(state, { ...createUnit('warrior', civId, at, counters(571)), id: 'o-b' });
    add(state, { ...createUnit('warrior', civId, at, counters(572)), id: 'o-c' });

    const forward = removeUnits(state, ['o-a', 'o-b', 'o-c'], { reason: 'destroyed' });
    const backward = removeUnits(state, ['o-c', 'o-b', 'o-a'], { reason: 'destroyed' });

    expect(backward.state).toEqual(forward.state);
    expect(backward.removed).toEqual(forward.removed);
  });

  describe('spy records', () => {
    function withSpy(seed: string) {
      const { state, civId, at } = fixture(seed);
      const spyUnit = add(state, { ...createUnit('spy_scout', civId, at, counters(580)), id: 'spy-1' });
      const created = createSpyFromUnit({ ...createEspionageCivState(), maxSpies: 1 }, spyUnit.id, civId, 'spy_scout', `${seed}-spy`);
      state.espionage = { [civId]: created.state };
      return { state, civId, spyUnit };
    }

    it('a killed spy ends its espionage record', () => {
      const { state, civId, spyUnit } = withSpy('removal-spy-killed');
      const { state: next } = removeUnits(state, [spyUnit.id], { reason: 'destroyed' });
      expect(next.espionage?.[civId]?.spies[spyUnit.id]).toBeUndefined();
    });

    it('a spy that goes off-map by design (consumed) keeps its record', () => {
      const { state, civId, spyUnit } = withSpy('removal-spy-consumed');
      const { state: next } = removeUnits(state, [spyUnit.id], { reason: 'consumed' });
      expect(next.units[spyUnit.id]).toBeUndefined();
      expect(fixtureValue(next.civilizations[civId]).units).not.toContain(spyUnit.id);
      expect(Object.keys(next.espionage?.[civId]?.spies ?? {})).toContain(spyUnit.id);
    });
  });

  describe('caravan trade routes', () => {
    function withCaravan(seed: string) {
      const { state, civId, at } = fixture(seed);
      state.marketplace = {
        tradeRoutes: [
          { id: 'route-1', fromCityId: 'city-a', toCityId: 'city-b', goldPerTrip: 5, turnsPerTrip: 3 },
          { id: 'route-2', fromCityId: 'city-c', toCityId: 'city-d', goldPerTrip: 5, turnsPerTrip: 3 },
        ],
      };
      const caravan = add(state, { ...createUnit('caravan', civId, at, counters(590)), id: 'caravan-1', committedToRouteId: 'route-1' });
      return { state, caravan };
    }

    it('ends the route its runner was running and announces it from the returned data', () => {
      const { state, caravan } = withCaravan('removal-caravan');
      const bus = new EventBus();
      const ended = vi.fn();
      bus.on('trade:route-ended', ended);

      const { state: next, endedRoutes } = announced(bus, removeUnits(state, [caravan.id], { reason: 'destroyed' }));

      expect(next.marketplace!.tradeRoutes.map(route => route.id)).toEqual(['route-2']);
      expect(endedRoutes).toEqual([{ routeId: 'route-1', fromCityId: 'city-a', toCityId: 'city-b', reason: 'unit-died' }]);
      expect(ended).toHaveBeenCalledTimes(1);
      expect(ended).toHaveBeenCalledWith(endedRoutes[0]);
    });

    it.each([
      ['disbanded', 'unit-disbanded'],
      ['trips-exhausted', 'trips-exhausted'],
      ['eliminated', 'unit-died'],
    ] as const)('closes the route with the right reason for %s', (reason, expected) => {
      const { state, caravan } = withCaravan(`removal-caravan-${reason}`);
      expect(fixtureValue(removeUnits(state, [caravan.id], { reason }).endedRoutes[0]).reason).toBe(expected);
    });

    it('is silent without a bus (lookahead) but still ends the route in state', () => {
      const { state, caravan } = withCaravan('removal-caravan-silent');
      const { state: next } = removeUnits(state, [caravan.id], { reason: 'destroyed' });
      expect(next.marketplace!.tradeRoutes.map(route => route.id)).toEqual(['route-2']);
    });
  });

  // #1985: a pirate raid on a ship that sank kept naming it until the fleet's next turn; a reload ends such a raid,
  // so a reloaded game held a different world from a live one at the end of every round a raid's target was sunk.
  describe('pirate raids', () => {
    function raid(state: WorkingState, factionId: PirateFactionState['id'], targetUnitId: string, targetCivId: string): void {
      const faction: PirateFactionState = {
        id: factionId, name: 'The Red Wake', spawnedRound: 1, behavior: 'raiding', maritimeStage: 1, notoriety: 2,
        shipIds: ['leader'], headquarters: { kind: 'coastal-enclave', position: { q: 0, r: 0 }, integrity: 100, maxIntegrity: 100 },
        tributeByCiv: {}, demandByCiv: {}, contract: null, transitionGuards: { emittedEventKeys: [] },
        intent: { kind: 'raid', targetCivId, targetUnitId, plannedRound: state.turn, mode: 'engage', leaderUnitId: 'leader' },
      };
      state.pirates = { ...createEmptyPirateState(), factions: { ...(state.pirates?.factions ?? {}), [factionId]: faction } };
    }

    it('ends a raid whose target ship is removed, and leaves a raid on another ship alone', () => {
      const { state, civId, at } = fixture('removal-pirate-raid');
      const sunk = add(state, { ...createUnit('galley', civId, at, counters(900)), id: 'sunk-ship' });
      const afloat = add(state, { ...createUnit('galley', civId, at, counters(901)), id: 'afloat-ship' });
      raid(state, 'pirate-1', sunk.id, civId);
      raid(state, 'pirate-2', afloat.id, civId);

      const intentBefore = structuredClone(state.pirates!.factions['pirate-1']!.intent!);
      const next = removeUnits(state, [sunk.id], { reason: 'destroyed' }).state;

      expect(next.pirates!.factions['pirate-1']!.intent).toBeNull();
      expect(next.pirates!.factions['pirate-2']!.intent).toEqual(state.pirates!.factions['pirate-2']!.intent);
      expect(state.pirates!.factions['pirate-1']!.intent).toEqual(intentBefore);
    });
  });

  describe('slices', () => {
    it('works on a partial slice and does not invent absent tables', () => {
      const unit = { ...createUnit('warrior', 'player', { q: 0, r: 0 }, counters(600)), id: 'slice-unit' };
      const slice = { units: { [unit.id]: unit }, civilizations: { player: { units: [unit.id] } } } as unknown as Parameters<typeof removeUnitsFromSlice>[0];

      const { slice: next } = removeUnitsFromSlice(slice, [unit.id], 'destroyed');

      expect(next.units).toEqual({});
      expect(fixtureValue(next.civilizations.player).units).toEqual([]);
      expect('minorCivs' in next).toBe(true);
      expect(next.minorCivs).toBeUndefined();
      expect('espionage' in next).toBe(false);
      expect('marketplace' in next).toBe(false);
    });
  });

  describe('releaseCapturedUnitCommitments — every owner-issued commitment ends with the old owner', () => {
    it('releases a captured unit\'s route, work task and standing order without touching the input', () => {
      const { state, civId } = fixture('release-commitments');
      const worker = add(state, { ...createUnit('worker', civId, { q: 0, r: 0 }, counters(700)), id: 'u-captured' });
      state.units[worker.id] = {
        ...worker,
        committedToRouteId: 'route-9',
        routeDirection: 'outbound',
        workerTask: { action: 'farm', coord: { q: 0, r: 0 } },
        automation: { mode: 'journey', destination: { q: 5, r: 5 } },
      };
      const before = structuredClone(state);

      const release = releaseCapturedUnitCommitments(state, [worker.id]);

      const releasedUnit = release.slice.units[worker.id];
      expect(fixtureValue(releasedUnit).committedToRouteId).toBeUndefined();
      expect(fixtureValue(releasedUnit).routeDirection).toBeUndefined();
      expect(fixtureValue(releasedUnit).workerTask).toBeUndefined();
      expect(fixtureValue(releasedUnit).automation).toBeUndefined();
      // The captured unit itself survives, on its (new) owner's terms — this release never removes.
      expect(release.slice.units[worker.id]?.id).toBe(worker.id);
      expect(release.removed).toEqual([]);
      expect(release.endedRoutes).toEqual([]);
      expect(state).toEqual(before);
    });

    it('is an identity no-op for a unit with no commitments', () => {
      const { state, civId } = fixture('release-no-commitments');
      const unit = add(state, { ...createUnit('worker', civId, { q: 0, r: 0 }, counters(710)), id: 'u-free' });

      const release = releaseCapturedUnitCommitments(state, [unit.id]);

      expect(release.slice).toBe(state);
      expect(release.removed).toEqual([]);
      expect(release.endedRoutes).toEqual([]);
    });
  });
});

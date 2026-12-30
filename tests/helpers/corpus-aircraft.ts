import { workingStateOf, type WorkingState } from '@/core/working-state';
import { owned } from './owned-state';
import { expect } from 'vitest';
import type { AirBaseRef, GameState, Unit } from '@/core/types';
import { isMajorCivOwner } from '@/kernel/owner-kind';
import { buildAirStrikeForecastView } from '@/application/view-models/air-strike-forecast-projection';
import { getAirBasePosition, isSameAirBase } from '@/domain/units/air-bases.queries';
import {
  baseNewAirUnit, getAirBaseKind, getAirStrikeDenial, getLegalAirMissionTargets,
  getLegalRebaseDestinations, rebaseAircraft, resolveAirStrike, resolvePatrolMission,
  resolveInterceptStance, resolveReconMission, startIntercept, type AirOperationResult, type AirStrikeResult,
} from '@/systems/air-operations-system';
import { declareMajorWar } from '@/domain/diplomacy/diplomacy.commands';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { buildSpawnPlacementIndex, isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';
import { fixtureValue } from './fixture-value';
import { assertAirBaseIntegrity, assertCargoReciprocity } from './save-state-invariants';
import { setTileVisibility } from './viewer-knowledge-fixtures';

// Equip one airfield on a campaign map. Keep existing stacks and terrain,
// including the shoreline that decides whether a carrier is available.
export function aircraftVariant(snapshot: GameState): GameState {
  const majors = Object.values(snapshot.civilizations).filter(c => isMajorCivOwner(c.id) && !c.isEliminated);
  const cities = Object.values(snapshot.cities).filter(c => majors.some(m => m.id === c.owner)
    && !getAirBaseKind(snapshot, { kind: 'city', cityId: c.id }));
  const home = cities.find(c => cities.some(other => other.owner === c.owner && other !== c
    && mapDistance(snapshot.map, c.position, other.position) <= UNIT_DEFINITIONS.jet_fighter.airOperation!.ferryRange)) ?? cities[0];
  const rival = majors.find(c => c.id !== home?.owner);
  if (!home || !rival) return snapshot;
  let state = workingStateOf(declareMajorWar(structuredClone(snapshot), home.owner, rival.id).state);
  for (const city of cities) {
    if (city.owner === home.owner) owned(state.cities, city.id).buildings.push('airfield');
  }
  for (const type of ['jet_fighter', 'recon_aircraft', 'maritime_patrol_aircraft'] as const) {
    const unit = createUnit(type, home.owner, home.position, state.idCounters);
    const based = baseNewAirUnit(state, home.id, unit);
    if (!based.ok) throw new Error(type + ': ' + based.reason);
    state = workingStateOf(based.state);
    owned(state.civilizations, home.owner).units.push(unit.id);
  }
  const area = mapHexesInRange(state.map, home.position, UNIT_DEFINITIONS.jet_fighter.airOperation!.operationalRange);
  for (const [unitType, ownerId] of [['carrier', home.owner], ['warrior', rival.id]] as const) {
    const index = buildSpawnPlacementIndex(state, ownerId);
    const coord = area.find(p => isLegalSpawnTile(state, { unitType, ownerId, stacking: 'empty-only' }, p, index));
    if (!coord) continue;
    const unit = createUnit(unitType, ownerId, coord, state.idCounters);
    state.units[unit.id] = unit;
    owned(state.civilizations, ownerId).units.push(unit.id);
    setTileVisibility(state, home.owner, coord, 'visible');
  }
  return state;
}

function aircraft(state: GameState, actorId: string) {
  return Object.values(state.units).filter(u => u.owner === actorId && u.airBase && UNIT_DEFINITIONS[u.type].airOperation);
}

function order(state: GameState, unit: Unit, action: string, target: string, offered: boolean,
  fly: (s: GameState) => AirOperationResult | AirStrikeResult, verify: (s: WorkingState) => void): CorpusProbe {
  return {
    action, label: [unit.owner, unit.id, action, target].join(' '), offered,
    execute() {
      const result = fly(state);
      if (!result.ok) {
        expect(result.state === state).toBe(true);
        return result;
      }
      const next = workingStateOf(deepFreeze(result.state));
      if (action !== 'strike' || next.units[unit.id]) {
        expect(next.units[unit.id]).toMatchObject({ owner: unit.owner, hasActed: true, movementPointsLeft: 0 });
        expect(getLegalRebaseDestinations(next, unit.id)).toEqual([]);
      }
      verify(next);
      const repeat = fly(next);
      expect(repeat.ok).toBe(false);
      expect(repeat.state === next).toBe(true);
      return result;
    },
  };
}

export const airStrike: CorpusActionFamily = {
  family: 'Air strike',
  probes(state, actorId) {
    const probes: CorpusProbe[] = [];
    for (const unit of aircraft(state, actorId)) {
      const id = unit.id;
      const targets = getLegalAirMissionTargets(state, id, 'strike');
      const offered = new Set(targets.map(hexKey));
      const positions = [...targets, ...Object.values(state.units).map(u => u.position), ...Object.values(state.cities).map(c => c.position)];
      for (const [key, target] of new Map(positions.map(p => [hexKey(p), p]))) {
        probes.push(order(state, unit, 'strike', key, offered.has(key), s => {
          const denial = getAirStrikeDenial(s, id, target);
          const forecast = buildAirStrikeForecastView({ state: s, viewerId: actorId, unitId: id, target, ownerName: 'Unknown' });
          expect(forecast.ok).toBe(denial === null);
          const result = resolveAirStrike(s, id, target);
          expect(result.ok ? null : result.reason).toBe(denial);
          if (result.ok) expect(result.interception || result.targetResult || result.cityResult).toBeTruthy();
          return result;
        }, next => expect(getLegalAirMissionTargets(next, id, 'strike')).toEqual([])));
      }
    }
    return probes;
  },
};

export const airSupport: CorpusActionFamily = {
  family: 'Air recon / patrol / intercept stance / rebase',
  probes(state, actorId) {
    const probes: CorpusProbe[] = [];
    const bases: AirBaseRef[] = [
      ...Object.keys(state.cities).map(cityId => ({ kind: 'city' as const, cityId })),
      ...Object.values(state.units).filter(u => UNIT_DEFINITIONS[u.type].carrierDeckCapacity)
        .map(u => ({ kind: 'carrier' as const, unitId: u.id })),
    ];
    for (const unit of aircraft(state, actorId)) {
      const id = unit.id;
      const def = fixtureValue(UNIT_DEFINITIONS[unit.type].airOperation);
      probes.push(order(state, unit, 'intercept', '', resolveInterceptStance(state, id).ok,
        s => startIntercept(s, id), next => expect(next.units[id]?.airMission).toBe('intercept')));
      const destinations = getLegalRebaseDestinations(state, id);
      for (const base of bases) {
        probes.push(order(state, unit, 'rebase', JSON.stringify(base), destinations.some(d => isSameAirBase(d, base)),
          s => rebaseAircraft(s, id, base), next => {
            expect(next.units[id]).toMatchObject({ airBase: base, position: getAirBasePosition(state, base) });
            assertAirBaseIntegrity(next);
            assertCargoReciprocity(next);
          }));
      }
      for (const mission of ['recon', 'patrol'] as const) {
        const fly = mission === 'recon' ? resolveReconMission : resolvePatrolMission;
        const listed = getLegalAirMissionTargets(state, id, mission);
        const keys = new Set(listed.map(hexKey));
        const area = def.missions.includes(mission) ? mapHexesInRange(state.map, unit.position, def.operationalRange + 1) : [unit.position];
        for (const [key, center] of new Map([...listed, ...area].map(p => [hexKey(p), p]))) {
          probes.push(order(state, unit, mission, key, keys.has(key), s => fly(s, id, center), next => {
            expect(mapDistance(state.map, center, unit.position)).toBeLessThanOrEqual(def.operationalRange);
            const reveal = { ownerCivId: actorId, center, expiresAtTurn: state.turn };
            expect(next.reconReveals?.at(-1)).toMatchObject(reveal);
            if (mission === 'patrol') expect(next.patrolReveals?.at(-1)).toMatchObject(reveal);
          }));
        }
      }
    }
    return probes;
  },
};

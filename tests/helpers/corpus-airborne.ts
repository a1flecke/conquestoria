import { workingStateOf } from '@/core/working-state';
import { owned, ownedAll } from './owned-state';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import {
  canAirAssault, canParadrop, executeAirAssault, executeParadrop,
  getAirAssaultLaunchState, getAirAssaultTargets, getParadropLaunchState, getParadropTargets,
} from '@/systems/airborne-system';
import { getAirBaseKind } from '@/systems/air-operations-system';
import { isVisible } from '@/domain/visibility/visibility-map.queries';
import { hexKey, mapDistance, mapHexesInRange } from '@/kernel/hex-utils';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { UNIT_DEFINITIONS } from '@/domain/roster/unit-definitions.catalog';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { isLegalSpawnTile } from '@/domain/units/spawn-placement.queries';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';
import { fixtureValue } from './fixture-value';

// The campaigns end before flight. Equip one existing city per living seat,
// keeping real stacks, terrain, borders and visibility. Separate snapshots
// keep the two base types and their aircraft rosters independent.
export function airborneVariant(snapshot: GameState, building: 'airfield' | 'helicopter_base'): GameState {
  const state = workingStateOf(snapshot);
  const unitType = building === 'airfield' ? 'paratrooper' : 'infantry';
  for (const civ of ownedAll(state.civilizations)) {
    if (civ.isEliminated) continue;
    const city = civ.cities.map(id => state.cities[id]).find(c => c && c.owner === civ.id
      && !getAirBaseKind(state, { kind: 'city', cityId: c.id })
      && isLegalSpawnTile(state, { ownerId: civ.id, unitType, stacking: 'same-owner' }, c.position));
    if (!city) continue;
    owned(state.cities, city.id).buildings.push(building);
    const passenger = createUnit(unitType, civ.id, city.position, state.idCounters);
    state.units[passenger.id] = passenger;
    civ.units.push(passenger.id);
    if (building === 'helicopter_base') {
      const heli = createUnit('attack_helicopter', civ.id, city.position, state.idCounters);
      state.units[heli.id] = { ...heli, airBase: { kind: 'city', cityId: city.id } };
      civ.units.push(heli.id);
    }
  }
  return state;
}

function airborneFamily(family: 'Paradrop' | 'Air assault'): CorpusActionFamily {
  const drop = family === 'Paradrop';
  const targets = drop ? getParadropTargets : getAirAssaultTargets;
  const check = drop ? canParadrop : canAirAssault;
  const execute = drop ? executeParadrop : executeAirAssault;
  return {
    family,
    probes(state, actorId) {
      const probes: CorpusProbe[] = [];
      for (const unit of Object.values(state.units)) {
        if (unit.owner !== actorId) continue;
        const definition = UNIT_DEFINITIONS[unit.type];
        if (drop ? !definition.paradrop : !definition.airAssaultPassengerEligible) continue;
        const id = unit.id;
        const assault = drop ? undefined : getAirAssaultLaunchState(state, id);
        const launch = assault ?? getParadropLaunchState(state, id);
        const helicopter = assault?.ok ? fixtureValue(state.units[assault.helicopterId]) : undefined;
        const range = helicopter ? UNIT_DEFINITIONS[helicopter.type].airOperation!.operationalRange : definition.paradrop?.range ?? 0;
        const listed = targets(state, id);
        const offered = new Set(listed.map(hexKey));
        // Include every displayed tile, every omitted tile within range and the first ring beyond.
        const candidates = launch.ok ? mapHexesInRange(state.map, unit.position, range + 1) : [unit.position];
        const unique = new Map([...candidates, ...listed].map(coord => [hexKey(coord), coord]));
        for (const [key, coord] of unique) {
          probes.push({
            label: actorId + ' ' + id + ' to ' + key,
            offered: offered.has(key),
            execute() {
              const preview = check(state, id, coord);
              const result = execute(state, id, coord);
              expect(preview.ok).toBe(offered.has(key));
              if (!result.ok) {
                expect(result.state === state).toBe(true);
                expect(preview).toEqual({ ok: false, reason: result.reason });
                if (!launch.ok) expect(result.reason).toBe(launch.reason);
                return result;
              }
              expect(launch.ok).toBe(true);
              expect(mapDistance(state.map, unit.position, coord)).toBeLessThanOrEqual(range);
              expect(isVisible(fixtureValue(state.civilizations[actorId]).visibility, coord)).toBe(true);
              const next = deepFreeze(result.state);
              const spent = { hasActed: true, hasMoved: true, movementPointsLeft: 0 };
              if (next.units[id]) {
                expect(next.units[id]).toMatchObject({ ...spent, position: coord, owner: actorId });
                expect(execute(next, id, unit.position)).toMatchObject({ ok: false, reason: 'already-acted' });
              } else expect(result.flak || result.interception).toBeTruthy();
              if (helicopter) {
                expect(result).toMatchObject({ helicopterId: helicopter.id });
                expect(next.units[helicopter.id]).toMatchObject({ ...spent, position: helicopter.position, owner: actorId });
              }
              return result;
            },
          });
        }
      }
      return probes;
    },
  };
}

export const paradrop = airborneFamily('Paradrop');
export const airAssault = airborneFamily('Air assault');

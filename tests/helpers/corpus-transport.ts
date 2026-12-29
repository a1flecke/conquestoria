import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { hexKey, mapNeighbors } from '@/kernel/hex-utils';
import { resetUnitTurn } from '@/domain/units/unit-reset.turn';
import { completeUnitProduction } from '@/systems/unit-production-completion';
import { findCityUnitSpawnTile } from '@/domain/units/spawn-placement.queries';
import {
  canLoadUnitOntoTransport,
  canUnloadUnitFromTransport,
  getTransportCargo,
  getUnloadDestinations,
  isNavalTransportUnit,
} from '@/domain/units/transport.queries';
import { loadUnitOntoTransport, unloadUnitFromTransport } from '@/domain/units/transport.commands';
import type { CorpusActionFamily, CorpusProbe } from './corpus-action-families';

// Completion, independent of queue eligibility: test land and sea placement at every city.
export const productionCompletion: CorpusActionFamily = {
  family: 'Production completion',
  probes: (state, ownerId) => Object.values(state.cities).filter(city => city.owner === ownerId).flatMap(city =>
    (['warrior', 'transport'] as const).map(unitType => {
      const tile = findCityUnitSpawnTile(state, { ownerId, unitType, stacking: 'same-owner' }, city.position);
      return {
        label: ownerId + ' completes ' + unitType + ' at ' + city.id,
        offered: !!tile,
        execute() {
          const result = completeUnitProduction(state, { civId: ownerId, cityId: city.id, unitType });
          if (result.ok) expect(result.unit.position).toEqual(tile);
          else expect(result.reason).toBe('no-legal-city-spawn-tile');
          return result;
        },
      };
    })),
};

// The AI rarely builds transports by round 160. Complete a hull and passenger at an existing
// coastal city, board through the real executor, then refresh the passenger for the next turn.
export function* transportVariants(state: GameState): Generator<GameState> {
  for (const city of Object.values(state.cities)) {
    const civId = city.owner;
    if (!state.civilizations[civId] || state.civilizations[civId]?.isEliminated) continue;
    const hull = completeUnitProduction(state, { civId, cityId: city.id, unitType: 'transport' });
    if (!hull.ok) continue;
    const passenger = completeUnitProduction(hull.state, { civId, cityId: city.id, unitType: 'warrior' });
    if (!passenger.ok) continue;
    const id = passenger.unit.id;
    const loaded = loadUnitOntoTransport(passenger.state, id, hull.unit.id);
    if (!loaded.ok) throw new Error(city.id + ' boarding: ' + loaded.reason);
    yield passenger.state;
    yield loaded.state;
    const cargo = loaded.state.units[id];
    if (!cargo) throw new Error('Passenger disappeared while boarding');
    yield { ...loaded.state, units: { ...loaded.state.units, [id]: resetUnitTurn(cargo) } };
    return;
  }
}

export const transport: CorpusActionFamily = {
  family: 'Transport load / unload',
  probes(state, actorId) {
    const probes: CorpusProbe[] = [];
    const units = Object.values(state.units).filter(u => u.owner === actorId);
    for (const hull of units.filter(isNavalTransportUnit)) {
      for (const unit of units) {
        if (unit.id === hull.id || unit.airBase) continue;
        const check = canLoadUnitOntoTransport(state, unit.id, hull.id);
        probes.push({
          action: 'load', label: actorId + ' loads ' + unit.id + ' onto ' + hull.id, offered: check.ok,
          execute() {
            const result = loadUnitOntoTransport(state, unit.id, hull.id);
            if (!result.ok) {
              expect(result.state).toBe(state);
              expect(check).toMatchObject({ ok: false, reason: result.reason });
            } else expect(result.state.units[unit.id]?.transportId).toBe(hull.id);
            return result;
          },
        });
      }
      for (const cargo of getTransportCargo(state, hull.id)) {
        const listed = getUnloadDestinations(state, hull.id, cargo.id);
        const offered = new Set(listed.map(hexKey));
        const candidates = [...mapNeighbors(state.map, hull.position), ...listed];
        for (const [key, to] of new Map(candidates.map(coord => [hexKey(coord), coord]))) {
          probes.push({
            action: 'unload', label: actorId + ' unloads ' + cargo.id + ' from ' + hull.id + ' to ' + key,
            offered: offered.has(key),
            execute() {
              const check = canUnloadUnitFromTransport(state, hull.id, cargo.id, to);
              expect(check.ok).toBe(offered.has(key));
              const result = unloadUnitFromTransport(state, hull.id, cargo.id, to);
              if (!result.ok) {
                expect(result.state).toBe(state);
                expect(check).toMatchObject({ ok: false, reason: result.reason });
              } else {
                expect(result.state.units[cargo.id]?.position).toEqual(to);
                expect(result.state.units[cargo.id]?.transportId).toBeUndefined();
              }
              return result;
            },
          });
        }
      }
    }
    return probes;
  },
};

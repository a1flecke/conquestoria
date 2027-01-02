import { fc } from '@fast-check/vitest';
import { expect } from 'vitest';
import type { GameState } from '@/core/types';
import { calculateCivEconomy } from '@/domain/economy/economy.queries';
import { getGovernanceLoad } from '@/domain/governance/governance-capacity.queries';
import { getUnrestPressureBreakdown } from '@/domain/governance/faction-pressure.queries';
import { mapDistance, mapHexesInRange, mapNeighbors } from '@/kernel/hex-utils';
import { canInspectCityForViewer, canInspectUnitForViewer } from '@/domain/visibility/viewer-intel.queries';
import { buildEventChainConclusionMomentItem } from '@/systems/event-chain-presentation';
import { assertSimulationEquivalent } from './deterministic-state';

// Transform the data and the keys of indexes, including composite owner:project keys.
// Keep map lookup keys canonical when changing the representative of an axial point.
function transform(value: unknown, names: Map<string, string>, shift: number): unknown {
  const rename = (s: string) => s.replace(/[^:|,]+/g, part => names.get(part) ?? part);
  if (typeof value === 'string') return names.size ? rename(value) : value;
  if (Array.isArray(value)) return value.map(item => transform(item, names, shift));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    result[names.size ? rename(key) : key] = transform(field, names, shift);
  }
  if (shift && typeof result.q === 'number' && typeof result.r === 'number') result.q += shift;
  return result;
}

function outcomes(state: GameState, id: string) {
  return {
    economy: calculateCivEconomy(state, id),
    load: getGovernanceLoad(state, id),
    pressure: state.civilizations[id]!.cities.map(city => getUnrestPressureBreakdown(city, state)),
    cities: Object.keys(state.cities).filter(city => canInspectCityForViewer(state, id, city)),
    units: Object.keys(state.units).filter(unit => canInspectUnitForViewer(state, id, unit)),
  };
}

export function checkCorpusProperties(state: GameState, seed: number): void {
  const ids = Object.keys(state.civilizations);
  const expected = ids.map(id => outcomes(state, id));
  const before = structuredClone(state);
  const order = fc.shuffledSubarray(ids, { minLength: ids.length, maxLength: ids.length });
  fc.assert(fc.property(order, permutation => {
    const names = new Map(permutation.map((id, i) => [id, 'renamed-' + i]));
    const renamed = transform(state, names, 0) as GameState;
    const other: GameState = { ...renamed, civilizations: Object.fromEntries(Object.entries(renamed.civilizations).reverse()) };
    expect(other.civilizations[state.currentPlayer]).toBeUndefined();
    expect(ids.map(id => outcomes(other, names.get(id)!))).toEqual(transform(expected, names, 0));
  }), { seed, numRuns: 2, examples: [[[ids[0]!, ...ids.slice(1).reverse()]]] });

  if (state.map.wrapsHorizontally) {
    const positions = [...Object.values(state.cities), ...Object.values(state.units)].map(entity => entity.position);
    const anchor = positions[0]!;
    expect(positions.length).toBeGreaterThan(1);
    fc.assert(fc.property(fc.integer({ min: 1, max: 4 }), fc.boolean(), (laps, west) => {
      const shift = (west ? -laps : laps) * state.map.width;
      const translated = transform(state, new Map(), shift) as GameState;
      for (const id of ids) expect(getGovernanceLoad(translated, id)).toEqual(getGovernanceLoad(state, id));
      for (const point of positions) {
        const alias = { q: point.q + shift, r: point.r };
        expect(mapDistance(state.map, alias, anchor)).toBe(mapDistance(state.map, point, anchor));
        expect(mapNeighbors(state.map, alias)).toEqual(mapNeighbors(state.map, point));
        expect(mapHexesInRange(state.map, alias, 2)).toEqual(mapHexesInRange(state.map, point, 2));
      }
    }), { seed, numRuns: 2, examples: [[1, false], [2, true]] });
  }

  const config = state.hotSeat;
  if (config) {
    const humans = config.players.filter(p => p.isHuman).map(p => p.slotId);
    expect(humans.length).toBeGreaterThan(1);
    fc.assert(fc.property(fc.integer({ min: 1, max: humans.length - 1 }), offset => {
      for (const [index, owner] of humans.entries()) {
        const viewer = humans[(index + offset) % humans.length]!;
        const swapped = { ...state, currentPlayer: viewer, hotSeat: { ...config, players: [...config.players].reverse() } };
        expect(ids.map(id => outcomes(swapped, id))).toEqual(expected);
        const event = { chainId: 'chain', kind: 'financial-panic' as const, civId: owner, outcome: 'resolved' as const,
          priorChoices: [{ stageId: 'onset', optionId: 'bailout', turn: state.turn, actorCivId: owner }] };
        expect(buildEventChainConclusionMomentItem({ ...state, currentPlayer: owner }, event)?.civId).toBe(owner);
        expect(buildEventChainConclusionMomentItem(swapped, event)).toBeNull();
      }
    }), { seed, numRuns: 1 });
  }
  assertSimulationEquivalent(state, before, 'corpus projection mutated its input');
}

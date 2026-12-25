import { describe, it, expect } from 'vitest';
import { IDLE_REST_BELOW_HEALTH, planIdleRests, restWoundedIdleUnits, type IdleRestWorld } from '@/engine/ai/ai-idle-rest';
import type { GameState, Unit } from '@/core/types';

type WorldUnit = IdleRestWorld['units'][string];

/**
 * #1934: a wounded unit outside every plan was never offered a rest (only the tactical planner, which sees plan units,
 * could rest one), so it kept exploring at no heal outside its territory. It rests while badly wounded instead.
 */
function world(units: Record<string, Partial<WorldUnit>>): IdleRestWorld {
  return {
    civilizations: { 'civ-1': { units: Object.keys(units) } },
    cities: { 'city-1': { owner: 'civ-1', position: { q: 0, r: 0 } } },
    units: Object.fromEntries(Object.entries(units).map(([id, unit]) => [id, {
      type: 'warrior', owner: 'civ-1', position: { q: 5, r: 5 }, health: IDLE_REST_BELOW_HEALTH - 10,
      hasActed: false, landSupply: { state: 'full', hostileUnsupportedTurns: 0, suppliedTurnsSinceRecovery: 0 },
      ...unit,
    } as WorldUnit])),
  };
}

describe('planIdleRests (#1934)', () => {
  it('rests a badly wounded land unit that no plan, guard post or journey owns', () => {
    expect(planIdleRests(world({ hurt: {} }), 'civ-1', new Set())).toEqual(['hurt']);
  });

  it('rests a wounded explorer too: its standing order would walk it on at no heal', () => {
    const automation: WorldUnit['automation'] = { mode: 'auto-explore', startedTurn: 1, lastTargets: [] };
    expect(planIdleRests(world({ explorer: { automation } }), 'civ-1', new Set())).toEqual(['explorer']);
  });

  it('leaves a unit at or above the threshold to keep exploring', () => {
    expect(planIdleRests(world({ fit: { health: IDLE_REST_BELOW_HEALTH } }), 'civ-1', new Set())).toEqual([]);
  });

  it('never rests a unit a plan, guard post or journey owns', () => {
    expect(planIdleRests(world({ planned: {} }), 'civ-1', new Set(['planned']))).toEqual([]);
  });

  it('skips a unit in its own city, which heals it more than resting would', () => {
    expect(planIdleRests(world({ garrison: { position: { q: 0, r: 0 } } }), 'civ-1', new Set())).toEqual([]);
  });

  it('skips a unit whose supply denies recovery, since the rest would heal nothing', () => {
    const landSupply: WorldUnit['landSupply'] = { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 };
    expect(planIdleRests(world({ cutOff: { landSupply } }), 'civ-1', new Set())).toEqual([]);
  });

  it('leaves civilians to the systems that own their turn (workers, caravans, settlers)', () => {
    expect(planIdleRests(world({ worker: { type: 'worker' }, settler: { type: 'settler' } }), 'civ-1', new Set())).toEqual([]);
  });

  it('skips a unit that has acted, ships, aircraft, cargo and journeys', () => {
    const journey: WorldUnit['automation'] = { mode: 'journey', destination: { q: 0, r: 0 } };
    expect(planIdleRests(world({
      acted: { hasActed: true },
      ship: { type: 'galley' },
      based: { airBase: { kind: 'city', cityId: 'city-1' } },
      cargo: { transportId: 'ship' },
      walking: { automation: journey },
    }), 'civ-1', new Set())).toEqual([]);
  });
});

describe('restWoundedIdleUnits (#1934)', () => {
  it('rests the planned units and clears an explorer\'s standing order so it stays to heal', () => {
    const automation: Unit['automation'] = { mode: 'auto-explore', startedTurn: 1, lastTargets: [] };
    const units = world({ explorer: { automation } }).units as unknown as Record<string, Unit>;
    const state = {
      civilizations: { 'civ-1': { units: ['explorer'] } },
      cities: { 'city-1': { owner: 'civ-1', position: { q: 0, r: 0 } } },
      units: { explorer: { ...units.explorer, id: 'explorer', movementPointsLeft: 0 } },
    } as unknown as GameState;
    const result = restWoundedIdleUnits(state, 'civ-1', new Set());
    expect([...result.restedUnitIds]).toEqual(['explorer']);
    expect(result.state.units.explorer).toMatchObject({ isResting: true, hasActed: true, movementPointsLeft: 0 });
    expect(result.state.units.explorer!.automation).toBeUndefined();
    expect(state.units.explorer!.automation).toEqual(automation);
  });

  it('returns the same state when nothing needs a rest', () => {
    const state = { civilizations: { 'civ-1': { units: [] } }, cities: {}, units: {} } as unknown as GameState;
    expect(restWoundedIdleUnits(state, 'civ-1', new Set()).state).toBe(state);
  });
});

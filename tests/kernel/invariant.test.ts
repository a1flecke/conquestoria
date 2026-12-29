import { owned } from '../helpers/owned-state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertNever,
  clearRecordedInvariantViolations,
  getRecordedInvariantViolations,
  invariant,
  InvariantError,
  installInvariantThrowDefault,
  setInvariantThrowOverride,
  setInvariantViolationSink,
} from '@/kernel/invariant';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { executeValidatedUnitMove } from '@/domain/units/movement.commands';
import { resolveUnitMoveIntent } from '@/domain/units/movement-validation.queries';
import { removeUnits } from '@/domain/units/unit-removal.commands';
import { hexKey } from '@/kernel/hex-utils';

afterEach(() => {
  installInvariantThrowDefault(true);
  setInvariantThrowOverride(null);
  setInvariantViolationSink(null);
  clearRecordedInvariantViolations();
});

describe('invariant() and assertNever() (#1994)', () => {
  it('passes silently when condition holds', () => {
    invariant(true, 'should not throw');
    invariant(1, 'truthy number');
    expect(getRecordedInvariantViolations()).toEqual([]);
  });

  it('throws InvariantError with message and context in dev/test mode', () => {
    expect(() => invariant(false, 'broken contract', { unitId: 'u-1' })).toThrow(InvariantError);
    try {
      invariant(false, 'broken contract', { unitId: 'u-1' });
    } catch (err) {
      expect(err).toBeInstanceOf(InvariantError);
      expect((err as InvariantError).message).toBe('broken contract');
      expect((err as InvariantError).context).toEqual({ unitId: 'u-1' });
    }
  });

  it('throws by default under Node, and follows the default the composition root installs', () => {
    expect(() => invariant(false, 'node default')).toThrow(InvariantError);

    installInvariantThrowDefault(false);
    const breakInProduction = (): void => invariant(false, 'production browser build');
    breakInProduction();
    expect(getRecordedInvariantViolations()).toEqual([{ message: 'production browser build' }]);

    installInvariantThrowDefault(true);
    expect(() => invariant(false, 'dev browser build')).toThrow(InvariantError);
  });

  it('records to bounded buffer and notifies sink without throwing in production mode', () => {
    setInvariantThrowOverride(false);
    const sink = vi.fn();
    setInvariantViolationSink(sink);

    const breakInProduction = (): void => invariant(false, 'prod violation', { turn: 7 });
    breakInProduction();
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith({ message: 'prod violation', context: { turn: 7 } });
    expect(getRecordedInvariantViolations()).toEqual([{ message: 'prod violation', context: { turn: 7 } }]);

    for (let i = 0; i < 80; i++) {
      invariant(false, `overflow-${i}`);
    }
    expect(getRecordedInvariantViolations().length).toBe(64);
    expect(getRecordedInvariantViolations().at(-1)?.message).toBe('overflow-79');
  });

  it('assertNever throws InvariantError if reached at runtime', () => {
    const unexpected = 'unexpected-variant' as never;
    expect(() => assertNever(unexpected)).toThrow(InvariantError);
    expect(() => assertNever(unexpected, 'custom message')).toThrow('custom message');
  });

  it('executeValidatedUnitMove postcondition throws when owner roster omits the moved unit', () => {
    const state = createNewGame('rome', 'invariant-move', 'small', 'Invariant Move');
    const player = owned(state.civilizations, 'player');
    const tileCoords = Object.values(state.map.tiles)
      .filter(t => t.terrain === 'grassland' || t.terrain === 'plains')
      .map(t => t.coord);
    const from = tileCoords.find(c => {
      const neighbor = state.map.tiles[hexKey({ q: c.q + 1, r: c.r })];
      return neighbor && (neighbor.terrain === 'grassland' || neighbor.terrain === 'plains');
    })!;
    const to = { q: from.q + 1, r: from.r };

    const unit = createUnit('warrior', 'player', from, state.idCounters);
    state.units[unit.id] = unit;
    player.units = [...player.units, unit.id];

    const validated = resolveUnitMoveIntent(state, unit.id, to, { actor: 'player', civId: 'player' });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    // Healthy move satisfies all postconditions.
    const okResult = executeValidatedUnitMove(state, validated.command);
    expect(okResult.ok).toBe(true);

    // Corrupting the moved unit with a dangling cargo reference trips the postcondition immediately.
    const corrupted = {
      ...state,
      units: {
        ...state.units,
        [unit.id]: { ...unit, cargoUnitIds: ['missing-cargo-unit'] },
      },
    };
    expect(() => executeValidatedUnitMove(corrupted, validated.command)).toThrow(InvariantError);
  });

  it('removeUnits satisfies postconditions with zero dangling cargo or roster references', () => {
    const state = createNewGame('rome', 'invariant-remove', 'small', 'Invariant Remove');
    const player = owned(state.civilizations, 'player');
    const coord = Object.values(state.map.tiles)[0]!.coord;
    const unit = createUnit('warrior', 'player', coord, state.idCounters);
    state.units[unit.id] = unit;
    player.units = [...player.units, unit.id];

    const removed = removeUnits(state, [unit.id], { reason: 'disbanded' });
    expect(removed.removed.map(u => u.id)).toEqual([unit.id]);
    expect(removed.state.units[unit.id]).toBeUndefined();
    expect(removed.state.civilizations.player!.units).not.toContain(unit.id);
  });
});

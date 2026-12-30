import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameState, UnitType } from '@/core/types';
import type { LastSeenTilePresentation } from '@/domain/visibility/visibility.types';
import { buildViewerMilitaryIntel, estimatePerceivedCivStrength } from '@/domain/diplomacy/diplomatic-strength.queries';
import { hexKey } from '@/kernel/hex-utils';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { owned } from '../helpers/owned-state';

// #1334: the shared diplomatic strength is a function of what the viewer legitimately knows. Hidden enemy military
// must not move it; a unit the viewer can see (or remembers inside the decay window) must.
const VIEWER = 'ai-1';
const TARGET = 'player';
const SEEN = { q: 8, r: 4 };
const HIDDEN = { q: 12, r: 4 };

function makeState(): WorkingState {
  const state = createNewGame(undefined, 'diplomatic-strength-privacy', 'small');
  state.turn = 10;
  owned(state.civilizations, VIEWER).knownCivilizations = [TARGET];
  owned(owned(state.civilizations, VIEWER), 'visibility').tiles = {};
  owned(owned(state.civilizations, VIEWER), 'visibility').lastSeen = {};
  return state;
}

function addUnit(state: WorkingState, type: UnitType, position: { q: number; r: number }, id: string) {
  const unit = createUnit(type, TARGET, position, state.idCounters);
  unit.id = id;
  state.units[id] = unit;
  owned(state.civilizations, TARGET).units.push(id);
  return unit;
}

function snapshot(state: GameState, observedTurn: number, units: Draft<LastSeenTilePresentation>['units']): Draft<LastSeenTilePresentation> {
  const tile = state.map.tiles[hexKey(SEEN)];
  return {
    coord: { ...SEEN },
    terrain: fixtureValue(tile).terrain,
    elevation: fixtureValue(tile).elevation,
    resource: fixtureValue(tile).resource,
    improvement: fixtureValue(tile).improvement,
    improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
    owner: fixtureValue(tile).owner,
    hasRiver: fixtureValue(tile).hasRiver,
    wonder: fixtureValue(tile).wonder,
    observedTurn,
    source: 'observed',
    units,
  };
}

const estimate = (state: GameState) =>
  estimatePerceivedCivStrength(buildViewerMilitaryIntel(state, VIEWER), TARGET, 5);

describe('shared diplomatic strength is viewer-safe (#1334)', () => {
  it('is unknown, not zero, when the viewer has met a civilization it has never seen fight', () => {
    const state = makeState();
    const result = estimate(state);
    expect(result.hasUsableObservation).toBe(false);
    expect(result.exactVisible).toBe(0);
    expect(result.uncertaintyUpper).toBeGreaterThan(0);
  });

  it('ignores hidden enemy units entirely (differential)', () => {
    const base = makeState();
    const withHidden = makeState();
    addUnit(withHidden, 'tank', HIDDEN, 'hidden-tank');
    addUnit(withHidden, 'tank', HIDDEN, 'hidden-tank-2');
    owned(owned(withHidden.civilizations, VIEWER), 'visibility').tiles[hexKey(HIDDEN)] = 'fog';
    expect(estimate(withHidden)).toEqual(estimate(base));
  });

  it('ignores a hidden production change or a hidden treasury (differential)', () => {
    const base = makeState();
    const changed = makeState();
    owned(changed.civilizations, TARGET).gold = 99999;
    owned(owned(changed.civilizations, TARGET), 'techState').completed = ['cyber-warfare', 'jet-aviation'];
    expect(estimate(changed)).toEqual(estimate(base));
  });

  it('counts a unit the viewer currently sees', () => {
    const base = makeState();
    const seen = makeState();
    const unit = addUnit(seen, 'swordsman', SEEN, 'seen-swordsman');
    owned(owned(seen.civilizations, VIEWER), 'visibility').tiles[hexKey(unit.position)] = 'visible';
    const before = estimate(base);
    const after = estimate(seen);
    expect(after.hasUsableObservation).toBe(true);
    expect(after.exactVisible).toBeGreaterThan(0);
    expect(after.uncertaintyUpper).toBeGreaterThan(before.uncertaintyUpper);
  });

  it('counts a remembered unit inside the decay window and drops it after', () => {
    const fresh = makeState();
    owned(owned(fresh.civilizations, VIEWER), 'visibility').tiles[hexKey(SEEN)] = 'fog';
    owned(owned(fresh.civilizations, VIEWER), 'visibility').lastSeen![hexKey(SEEN)] = snapshot(fresh, fresh.turn - 2, [
      { id: 'remembered-tank', type: 'tank', owner: TARGET, healthBand: 'healthy' },
    ]);
    expect(estimate(fresh).hasUsableObservation).toBe(true);
    expect(estimate(fresh).remembered).toBeGreaterThan(0);

    const stale = makeState();
    owned(owned(stale.civilizations, VIEWER), 'visibility').tiles[hexKey(SEEN)] = 'fog';
    owned(owned(stale.civilizations, VIEWER), 'visibility').lastSeen![hexKey(SEEN)] = snapshot(stale, stale.turn - 6, [
      { id: 'remembered-tank', type: 'tank', owner: TARGET, healthBand: 'healthy' },
    ]);
    const result = estimate(stale);
    expect(result.hasUsableObservation).toBe(false);
    expect(result.remembered).toBe(0);
  });

  it('does not count a civilian or a spy seen next to the border as military', () => {
    const state = makeState();
    const worker = addUnit(state, 'worker', SEEN, 'seen-worker');
    owned(owned(state.civilizations, VIEWER), 'visibility').tiles[hexKey(worker.position)] = 'visible';
    expect(estimate(state).hasUsableObservation).toBe(false);
  });

  it('uses the viewer\'s own authoritative units for its own strength', () => {
    const state = makeState();
    const intel = buildViewerMilitaryIntel(state, VIEWER);
    const own = estimatePerceivedCivStrength(intel, VIEWER, 5);
    expect(own.hasUsableObservation).toBe(fixtureValue(state.civilizations[VIEWER]).units.length > 0
      && fixtureValue(state.civilizations[VIEWER]).units.some(id => fixtureValue(state.units[id]).type === 'warrior'));
    expect(own.uncertaintyLower).toBe(own.uncertaintyUpper);
  });
});

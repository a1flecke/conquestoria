import type { WorkingState } from '@/core/working-state';
import type { Draft } from '@/kernel/immutability';
import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import {
  buildCombatPresentation,
  buildCombatSpyIdentifications,
  buildMovePresentationByViewer,
  getCombatPresentationForViewer,
  getEventVisibleViewerIds,
} from '@/domain/visibility/viewer-events.view';
import { createEspionageCivState, createSpyFromUnit, setDisguise } from '@/systems/espionage-system';
import { projectUnitForPlayer } from '@/domain/visibility/apparent-units.queries';
import { isUnitConcealedFrom } from '@/domain/visibility/concealment.queries';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { hexKey } from '@/kernel/hex-utils';
import type { GameState, HexCoord, Unit, UnitType } from '@/core/types';

const HOT_SEAT_CONFIG = {
  playerCount: 2,
  mapSize: 'medium' as const,
  players: [
    { slotId: 'p1', name: 'Alice', civType: 'france', isHuman: true },
    { slotId: 'p2', name: 'Bob', civType: 'zulu', isHuman: true },
  ],
};

function setTerrain(state: GameState, position: HexCoord, terrain: 'ocean' | 'plains'): void {
  fixtureValue(owned(state, 'map').tiles[hexKey(position)]).terrain = terrain;
}

function placeUnit(state: WorkingState, civId: string, type: UnitType, position: HexCoord): Draft<Unit> {
  const unit = createUnit(type, civId, position, state.idCounters);
  state.units[unit.id] = unit;
  owned(state.civilizations, civId).units.push(unit.id);
  return unit;
}

describe('viewer event presentation', () => {
  it('identifies a spy only if the opponent lacked its true type and it survives with its original owner', () => {
    const before = createHotSeatGame(HOT_SEAT_CONFIG, 'combat-identification');
    const attacker = placeUnit(before, 'p1', 'warrior', { q: 2, r: 2 });
    const spy = placeUnit(before, 'p2', 'spy_scout', { q: 3, r: 2 });
    const record = createSpyFromUnit(createEspionageCivState(), spy.id, spy.owner, spy.type, 'combat-identification');
    before.espionage = { p2: setDisguise(record.state, spy.id, 'archer') };
    expect(projectUnitForPlayer(spy, before, 'p1')?.type).toBe('archer');
    const after = structuredClone(before);
    owned(after.units, spy.id).health = 1;
    expect(buildCombatSpyIdentifications(before, after, attacker, spy)).toEqual({ defenderIdentified: true });

    owned(after.units, spy.id).owner = attacker.owner;
    expect(buildCombatSpyIdentifications(before, after, attacker, spy)).toBeUndefined();
    delete after.units[spy.id];
    expect(buildCombatSpyIdentifications(before, after, attacker, spy)).toBeUndefined();

    after.units[spy.id] = { ...spy, health: 50 };
    placeUnit(before, 'p1', 'spy_scout', { q: 2, r: 3 });
    expect(projectUnitForPlayer(spy, before, 'p1')?.type).toBe('spy_scout');
    expect(buildCombatSpyIdentifications(before, after, attacker, spy)).toBeUndefined();
  });

  it('captures only event-time contiguous visible movement segments', () => {
    const state = createNewGame(undefined, 'viewer-segments', 'small');
    const unit = Object.values(state.units).find(candidate => candidate.owner !== 'player')!;
    const path = [
      { q: 0, r: 0 },
      { q: 1, r: 0 },
      { q: 2, r: 0 },
      { q: 3, r: 0 },
      { q: 4, r: 0 },
    ];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = {
      '0,0': 'visible',
      '1,0': 'visible',
      '2,0': 'fog',
      '3,0': 'visible',
      '4,0': 'visible',
    };

    const presentation = buildMovePresentationByViewer(state, unit, path);

    expect(fixtureValue(presentation.player).visibleSegments).toEqual([
      [{ q: 0, r: 0 }, { q: 1, r: 0 }],
      [{ q: 3, r: 0 }, { q: 4, r: 0 }],
    ]);
  });

  it('omits a viewer with no event-time visible segment even if fog changes later', () => {
    const state = createNewGame(undefined, 'viewer-hidden', 'small');
    const unit = Object.values(state.units).find(candidate => candidate.owner !== 'player')!;
    const path = [{ q: 0, r: 0 }, { q: 1, r: 0 }];
    owned(owned(state.civilizations, 'player'), 'visibility').tiles = { '0,0': 'fog', '1,0': 'fog' };
    const presentation = buildMovePresentationByViewer(state, unit, path);
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['0,0'] = 'visible';
    owned(owned(state.civilizations, 'player'), 'visibility').tiles['1,0'] = 'visible';

    expect(presentation.player).toBeUndefined();
  });
});

describe('hot-seat submarine visibility isolation (#542)', () => {
  function hotSeatStateWithThirdCivSubmarine(): { state: WorkingState; sub: Draft<Unit> } {
    const state = createHotSeatGame(HOT_SEAT_CONFIG, 'hot-seat-submarine-vis');
    // Third civ: the submarine's owner, hostile-adjacent to both human seats -- hot-seat
    // configs only ever create the explicitly listed human players, so this is added
    // directly, mirroring the pattern used elsewhere for a synthetic extra civ in tests.
    state.civilizations['ai-1'] = {
      ...structuredClone(fixtureValue(state.civilizations.p1)),
      id: 'ai-1',
      isHuman: false,
      units: [],
      cities: [],
    };
    setTerrain(state, { q: 0, r: 0 }, 'ocean');
    setTerrain(state, { q: 1, r: 0 }, 'ocean');
    const sub = placeUnit(state, 'ai-1', 'submarine', { q: 0, r: 0 });
    return { state, sub };
  }

  it('civ A (with a detector) sees the submarine that civ B (no detector) cannot', () => {
    const { state, sub } = hotSeatStateWithThirdCivSubmarine();
    placeUnit(state, 'p1', 'galley', { q: 1, r: 0 });
    // p2 has no unit anywhere near the submarine.

    expect(isUnitConcealedFrom(state, sub, 'p1')).toBe(false);
    expect(isUnitConcealedFrom(state, sub, 'p2')).toBe(true);
  });

  it('switching state.currentPlayer between seats does not leak detection from one seat to the other', () => {
    const { state, sub } = hotSeatStateWithThirdCivSubmarine();
    placeUnit(state, 'p1', 'galley', { q: 1, r: 0 });

    state.currentPlayer = 'p1';
    expect(isUnitConcealedFrom(state, sub, state.currentPlayer)).toBe(false);

    state.currentPlayer = 'p2';
    expect(isUnitConcealedFrom(state, sub, state.currentPlayer)).toBe(true);
  });

  it('revealedThisTurn is symmetric: a civ with fog visibility sees the reveal even without its own detector or the attack', () => {
    const { state, sub } = hotSeatStateWithThirdCivSubmarine();
    sub.revealedThisTurn = true;
    // p2 has no detector unit at all, but does have ordinary fog visibility of the tile
    // (e.g. from a scout that has since moved away) -- the reveal is a GameState fact,
    // not scoped to whichever civ "caused" it.
    owned(owned(state.civilizations, 'p2'), 'visibility').tiles[hexKey(sub.position)] = 'visible';

    expect(isUnitConcealedFrom(state, sub, 'p2')).toBe(false);
  });

  it('buildCombatPresentation is visible to both human seats when a revealed submarine is the attacker', () => {
    const { state, sub } = hotSeatStateWithThirdCivSubmarine();
    sub.revealedThisTurn = true;
    const defender = placeUnit(state, 'p1', 'galley', { q: 1, r: 0 });
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles[hexKey(sub.position)] = 'visible';
    owned(owned(state.civilizations, 'p2'), 'visibility').tiles[hexKey(sub.position)] = 'visible';

    const presentation = buildCombatPresentation(
      state,
      {
        attackerId: sub.id, defenderId: defender.id, attackerDamage: 0, defenderDamage: 20,
        attackerSurvived: true, defenderSurvived: true, attackerStrength: 20, defenderStrength: 20,
        attackerPosition: sub.position, defenderPosition: defender.position,
      },
      sub,
      defender,
    );

    expect(presentation.visibleToViewerIds).toContain('p1');
    expect(presentation.visibleToViewerIds).toContain('p2');
  });
});

describe('event-time observation filtering (#2470 / M3.3)', () => {
  it('distinguishes visible origin, endpoint, and segments and projects disguised spies', () => {
    const state = createHotSeatGame(HOT_SEAT_CONFIG, 'm33-move-origin-endpoint');
    const spy = placeUnit(state, 'p2', 'spy_scout', { q: 0, r: 0 });
    const record = createSpyFromUnit(createEspionageCivState(), spy.id, spy.owner, spy.type, 'm33-spy');
    state.espionage = { p2: setDisguise(record.state, spy.id, 'archer') };

    const path = [{ q: 0, r: 0 }, { q: 1, r: 0 }, { q: 2, r: 0 }, { q: 3, r: 0 }];
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = {
      '0,0': 'fog',
      '1,0': 'visible',
      '2,0': 'visible',
      '3,0': 'fog',
    };

    const presentation = buildMovePresentationByViewer(state, spy, path);
    expect(presentation.p1).toBeDefined();
    expect(presentation.p1!.originVisible).toBe(false);
    expect(presentation.p1!.endpointVisible).toBe(false);
    expect(presentation.p1!.visibleSegments).toEqual([[{ q: 1, r: 0 }, { q: 2, r: 0 }]]);
    // Disguised spy is projected as apparent archer, never raw spy_scout
    expect(presentation.p1!.unit.type).toBe('archer');
    expect(presentation.p2!.originVisible).toBe(true);
    expect(presentation.p2!.endpointVisible).toBe(true);
    expect(presentation.p2!.unit.type).toBe('spy_scout');
  });

  it('captures immutable per-participant combat snapshots and suppresses unseen participants', () => {
    const state = createHotSeatGame(HOT_SEAT_CONFIG, 'm33-combat-snapshots');
    state.civilizations['ai-1'] = {
      ...structuredClone(fixtureValue(state.civilizations.p1)),
      id: 'ai-1',
      isHuman: false,
      units: [],
      cities: [],
    };
    const attacker = placeUnit(state, 'ai-1', 'catapult', { q: 1, r: 0 });
    const defender = placeUnit(state, 'p2', 'rifleman', { q: 3, r: 0 });

    // p1 can see the defender tile only, not the fogged attacker tile.
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = {
      '1,0': 'fog',
      '3,0': 'visible',
    };
    // p2 sees its own defender, not the fogged attacker tile.
    owned(owned(state.civilizations, 'p2'), 'visibility').tiles = {
      '1,0': 'fog',
      '3,0': 'visible',
    };

    const presentation = buildCombatPresentation(
      state,
      {
        attackerId: attacker.id, defenderId: defender.id, attackerDamage: 0, defenderDamage: 100,
        attackerSurvived: true, defenderSurvived: false, attackerStrength: 30, defenderStrength: 10,
        attackerPosition: attacker.position, defenderPosition: defender.position,
      },
      attacker,
      defender,
    );

    // Mutate fog AFTER event time: snapshots must remain immutable!
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '1,0': 'visible', '3,0': 'fog' };

    const p1View = getCombatPresentationForViewer(presentation, 'p1');
    expect(p1View).not.toBeNull();
    expect(p1View!.attackerVisible).toBe(false);
    expect(p1View!.attacker).toEqual({ visible: false, unit: null, type: null, ownerId: null, position: null });
    expect(p1View!.defenderVisible).toBe(true);
    expect(p1View!.defender.type).toBe('rifleman');
    expect(p1View!.defender.ownerId).toBe('p2');
    expect(p1View!.defender.position).toEqual({ q: 3, r: 0 });

    // Observer / unknown viewer gets null
    expect(getCombatPresentationForViewer(presentation, 'observer')).toBeNull();
    expect(getCombatPresentationForViewer(presentation, '')).toBeNull();
  });

  it('getEventVisibleViewerIds excludes eliminated and non-human viewers', () => {
    const state = createHotSeatGame(HOT_SEAT_CONFIG, 'm33-event-viewers');
    const target = placeUnit(state, 'p2', 'warrior', { q: 2, r: 0 });
    owned(owned(state.civilizations, 'p1'), 'visibility').tiles = { '2,0': 'visible' };
    expect(getEventVisibleViewerIds(state, target, target.position)).toEqual(['p1', 'p2']);

    owned(state.civilizations, 'p1').isEliminated = true;
    expect(getEventVisibleViewerIds(state, target, target.position)).toEqual(['p2']);
  });
});

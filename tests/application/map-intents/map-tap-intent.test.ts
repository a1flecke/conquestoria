import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/engine/setup/game-state';
import type { GameMap, GameState } from '@/core/types';
import { foundCity } from '@/domain/cities/city-founding.commands';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { createEmptyPirateState } from '@/core/pirate-state';
import { NO_LAND_UNIT_WATER_RECOVERY } from '@/domain/units/water-recovery.queries';
import type { PendingMapIntent, SelectionSnapshot } from '@/application/ports';
import { resolveMapTapIntent } from '@/application/map-intents/map-tap-intent';
import { handleSelectedUnitMovementBlocker } from '@/application/map-intents/selected-unit-movement-feedback';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { hexKey } from '@/kernel/hex-utils';
import { explainerState } from '../../systems/helpers/movement-explainer-fixture';
import { owned, ownedDiplomacy, ownedPirates } from '../../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeFixture(): WorkingState {
  const state = createNewGame(undefined, 'tap-intent', 'small');
  state.currentPlayer = 'player';
  return state;
}

function makeVisible(state: GameState, coord: { q: number; r: number }) {
  owned(owned(state.civilizations, 'player'), 'visibility').tiles[`${coord.q},${coord.r}`] = 'visible';
}

function snapshot(overrides: Partial<SelectionSnapshot> = {}): SelectionSnapshot {
  return {
    selectedUnitId: null,
    movementRange: [],
    attackRange: [],
    pendingIntent: { kind: 'none' },
    waterRecovery: NO_LAND_UNIT_WATER_RECOVERY,
    ...overrides,
  };
}

function placePlayerUnit(state: WorkingState, id: string, overrides: Partial<GameState['units'][string]> = {}) {
  const template = Object.values(state.units).find(u => u.owner === 'player' && u.type === 'warrior');
  if (!template) throw new Error('missing player warrior template');
  state.units[id] = { ...template, id, owner: 'player', position: { q: 0, r: 0 }, ...overrides };
  if (!owned(state.civilizations, 'player').units.includes(id)) owned(state.civilizations, 'player').units.push(id);
  return state.units[id];
}

function placeEnemyUnit(state: WorkingState, id: string, owner: string, overrides: Partial<GameState['units'][string]> = {}) {
  const template = Object.values(state.units).find(u => u.type === 'warrior') ?? createUnit('warrior', owner, { q: 5, r: 5 }, mkC());
  state.units[id] = { ...template, id, owner, position: { q: 1, r: 0 }, ...overrides };
  if (state.civilizations[owner] && !state.civilizations[owner].units.includes(id)) {
    owned(state.civilizations, owner).units.push(id);
  }
  return state.units[id];
}

describe('resolveMapTapIntent', () => {
  // ── Pending-intent precedence: a pending intent consumes the tap before ──
  // ── anything else runs, matching handleHexTap's fixed precedence order. ──
  describe('pending intents', () => {
    it('ignores every tap while a city-capture choice is pending', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'city-capture', choice: { cityId: 'x', occupiedPopulation: 1, razeGold: 1 } as never };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'ignore' });
    });

    it('resolves a pending journey to the tapped coord', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'journey', unitId: 'unit-1' };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 2, r: 2 }, false);

      expect(intent).toEqual({ kind: 'resolve-pending', pending, coord: { q: 2, r: 2 } });
    });

    it('resolves a pending air mission to the tapped coord', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'air-mission', unitId: 'unit-1', mission: 'strike' };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 2, r: 2 }, false);

      expect(intent).toEqual({ kind: 'resolve-pending', pending, coord: { q: 2, r: 2 } });
    });

    it('resolves a pending paradrop to the tapped coord (#543)', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'paradrop', unitId: 'unit-1' };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 2, r: 2 }, false);

      expect(intent).toEqual({ kind: 'resolve-pending', pending, coord: { q: 2, r: 2 } });
    });

    it('resolves a pending unload when the tap is inside the legal range', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'unload', transportId: 't1', cargoUnitId: 'c1', range: [{ q: 2, r: 2 }] };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 2, r: 2 }, false);

      expect(intent).toEqual({ kind: 'resolve-pending', pending, coord: { q: 2, r: 2 } });
    });

    it('mis-taps a pending unload when the tap is outside the legal range', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'unload', transportId: 't1', cargoUnitId: 'c1', range: [{ q: 2, r: 2 }] };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 9, r: 9 }, false);

      expect(intent).toEqual({ kind: 'mistap', pending });
    });

    it('#544 MR4: resolves a pending Last Stand target when the tap is inside the precomputed range', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'last-stand-target', unitId: 'gen-1', range: [{ q: 1, r: 0 }] };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 1, r: 0 }, false);

      expect(intent).toEqual({ kind: 'resolve-pending', pending, coord: { q: 1, r: 0 } });
    });

    it('#544 MR4: mis-taps a pending Last Stand target when the tap is outside the precomputed range', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'last-stand-target', unitId: 'gen-1', range: [{ q: 1, r: 0 }] };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending }), { q: 9, r: 9 }, false);

      expect(intent).toEqual({ kind: 'mistap', pending });
    });

    it('journey and air-mission take precedence over animation-lock and every other check', () => {
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'journey', unitId: 'unit-1' };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending, selectedUnitId: 'unit-1' }), { q: 2, r: 2 }, true);

      expect(intent.kind).toBe('resolve-pending');
    });

    it('swallows a tap under a pending unload while the selected unit is mid-animation, instead of resolving the unload', () => {
      // handleHexTap checks isUnitAnimationLocked before ever reading the
      // pending-unload intent (unlike journey/air-mission, which are checked
      // before the animation-lock check) -- an ordering this test locks in
      // after an earlier draft of resolveMapTapIntent got it backwards.
      const state = makeFixture();
      const pending: PendingMapIntent = { kind: 'unload', transportId: 't1', cargoUnitId: 'c1', range: [{ q: 2, r: 2 }] };

      const intent = resolveMapTapIntent(state, snapshot({ pendingIntent: pending, selectedUnitId: 't1' }), { q: 2, r: 2 }, true);

      expect(intent).toEqual({ kind: 'animation-locked' });
    });
  });

  // ── No unit selected: pirate HQ selection, enemy info, own unit/city, ──
  // ── wonder atlas, or a plain deselect. ──
  describe('no unit selected', () => {
    it('opens a pirate faction panel when tapping a known pirate headquarters', () => {
      const state = makeFixture();
      state.pirates = createEmptyPirateState();
      ownedPirates(state).factions['faction-1'] = {
        id: 'faction-1', name: 'Test Pirates', spawnedRound: 1, behavior: 'raiding', maritimeStage: 1,
        notoriety: 1, shipIds: [],
        headquarters: { kind: 'coastal-enclave', position: { q: 4, r: 4 }, integrity: 40, maxIntegrity: 100 },
        tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
        transitionGuards: { emittedEventKeys: [] },
      } as never;
      ownedPirates(state).intelByCiv.player = {
        'faction-1': {
          factionId: 'faction-1', level: 'sighted', discoveredRound: 1, lastUpdatedRound: 1,
          lastKnownHeadquarters: { kind: 'coastal-enclave', position: { q: 4, r: 4 }, observedRound: 1 },
        } as never,
      };

      const intent = resolveMapTapIntent(state, snapshot(), { q: 4, r: 4 }, false);

      expect(intent).toEqual({ kind: 'open-pirate-faction', factionId: 'faction-1' });
    });

    it('selects a friendly unit tapped directly', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 3, r: 3 } });

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'select-unit', unitId: 'unit-1' });
    });

    it('opens a stack picker for multiple friendly units on one hex', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 3, r: 3 } });
      placePlayerUnit(state, 'unit-2', { position: { q: 3, r: 3 } });

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'open-stack-picker', coord: { q: 3, r: 3 }, unitIds: ['unit-1', 'unit-2'] });
    });

    it('shows enemy unit info when tapping a hostile unit with nothing selected', () => {
      const state = makeFixture();
      placeEnemyUnit(state, 'enemy-1', 'ai-1', { position: { q: 3, r: 3 } });
      makeVisible(state, { q: 3, r: 3 });

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'enemy-unit-info', unitId: 'enemy-1' });
    });

    it('opens the owning player city panel when tapping an owned city', () => {
      const state = makeFixture();
      state.cities.home = { ...foundCity('player', { q: 3, r: 3 }, state.map, mkC()), id: 'home', owner: 'player', position: { q: 3, r: 3 } };
      owned(state.civilizations, 'player').cities.push('home');

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'open-city', cityId: 'home' });
    });

    it('opens the wonder atlas when tapping a discovered natural wonder', () => {
      const state = makeFixture();
      const key = '3,3';
      owned(state, 'map').tiles[key] = { ...draftOf(fixtureValue(state.map.tiles[key])), wonder: 'great-falls' };
      state.wonderDiscoverers = { 'great-falls': ['player'] };
      makeVisible(state, { q: 3, r: 3 });

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'open-wonder-atlas', wonderId: 'great-falls', coord: { q: 3, r: 3 } });
    });

    it('deselects on a tap that matches nothing', () => {
      const state = makeFixture();

      const intent = resolveMapTapIntent(state, snapshot(), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'deselect' });
    });
  });

  // ── A unit is selected: animation lock, blockers, and the ──
  // ── move/attack/assault/confirm-war family via resolveSelectedUnitTapIntent. ──
  describe('unit selected', () => {
    it('swallows the tap while the selected unit is mid-animation', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1');

      const intent = resolveMapTapIntent(state, snapshot({ selectedUnitId: 'unit-1' }), { q: 3, r: 3 }, true);

      expect(intent).toEqual({ kind: 'animation-locked' });
    });

    it('blocks re-selecting a committed caravan when the tapped hex is out of range', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { committedToRouteId: 'route-1' });

      const intent = resolveMapTapIntent(state, snapshot({ selectedUnitId: 'unit-1' }), { q: 3, r: 3 }, false);

      expect(intent).toEqual({ kind: 'blocked-caravan-committed', unitId: 'unit-1' });
    });

    it('reports a movement blocker for an unreachable out-of-range tap', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });

      const intent = resolveMapTapIntent(state, snapshot({ selectedUnitId: 'unit-1' }), { q: 3, r: 3 }, false);

      expect(intent.kind).toBe('blocked-movement');
    });

    it('opens a combat preview when tapping an attackable enemy in attack range', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      placeEnemyUnit(state, 'enemy-1', 'ai-1', { position: { q: 1, r: 0 } });
      makeVisible(state, { q: 1, r: 0 });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', attackRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'combat-preview', attackerId: 'unit-1', defenderId: 'enemy-1', targetCoord: { q: 1, r: 0 } });
    });

    it('blocks the attack preview instead of previewing when the naval gate disallows the attacker', () => {
      // A second, amphibious-assault-aware naval-gate check that handleHexTap
      // runs specifically inside the attack-preview branch (distinct from the
      // earlier blocked-naval-gate check above, which only fires for a tap
      // that isn't a legal move/attack target at all). An earlier draft of
      // resolveMapTapIntent omitted this second check entirely.
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 }, type: 'warrior' });
      placeEnemyUnit(state, 'sea-serpent-1', 'beasts', { position: { q: 1, r: 0 }, type: 'beast_sea_serpent' as never });
      makeVisible(state, { q: 1, r: 0 });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', attackRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({
        kind: 'blocked-naval-gate', unitId: 'unit-1',
        reason: 'Only ships and ranged units can fight the Sea Serpent.',
      });
    });

    it('does nothing when the selected unit no longer exists (a true no-op, not a deselect)', () => {
      // handleHexTap's real branch here is a bare `return;` -- distinct from
      // the deselect-and-tap-SFX fallback this function uses for an
      // unremarkable empty-hex tap. An earlier draft of resolveMapTapIntent
      // conflated the two.
      const state = makeFixture();

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'gone', movementRange: [{ q: 1, r: 1 }] }),
        { q: 1, r: 1 },
        false,
      );

      expect(intent).toEqual({ kind: 'ignore' });
    });

    it('moves the selected unit to a reachable empty hex', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 1 }] }),
        { q: 1, r: 1 },
        false,
      );

      expect(intent).toEqual({ kind: 'move', unitId: 'unit-1', coord: { q: 1, r: 1 } });
    });

    it('previews a city assault when resolveSelectedUnitTapIntent returns assault-city', () => {
      const state = makeFixture();
      const unit = placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      state.cities.enemyCity = { ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()), id: 'enemyCity', owner: 'ai-1', position: { q: 1, r: 0 } };
      owned(state.civilizations, 'ai-1').cities.push('enemyCity');
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      const profile = unit.type;
      void profile;

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'assault-preview', attackerId: 'unit-1', cityId: 'enemyCity', embarkedAssault: false });
    });

    // #845: an undefended barbarian camp previously had no dedicated intent at all -- a tap
    // resolved as an ordinary 'move' and the unit walked onto it. This proves the tap now
    // routes to a dedicated preview, and that a non-adjacent camp correctly stays a plain
    // 'blocked-movement' rather than a silent move/deselect.
    it('previews a camp assault when resolveSelectedUnitTapIntent returns assault-camp', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: { q: 1, r: 0 }, strength: 10, spawnCooldown: 3 };

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'assault-camp-preview', attackerId: 'unit-1', campId: 'camp-1' });
    });

    it('reports a clear barbarian-camp blocker when tapping a non-adjacent undefended camp', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      const campCoord = { q: 2, r: 0 };
      state.barbarianCamps['camp-1'] = { id: 'camp-1', position: campCoord, strength: 10, spawnCooldown: 3 };
      // #1025 MR4: the tap explainer now redacts an unexplored destination. A camp you can
      // see is explored — make that explicit so the specific message survives.
      makeVisible(state, campCoord);

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        campCoord,
        false,
      );

      expect(intent).toEqual({
        kind: 'blocked-movement',
        unitId: 'unit-1',
        reason: { code: 'barbarian-camp', message: 'Move adjacent, then attack to destroy the camp.' },
      });
    });

    // #843: a non-adjacent undefended enemy city is correctly excluded from movementRange by
    // buildSelectedUnitHighlights post-fix (see selected-unit-highlights.test.ts), so tapping
    // it falls into this !canMove && !canAttack branch. It must resolve to a clear
    // 'blocked-movement' with the 'foreign-city' reason -- not a silent 'deselect', and not a
    // 'move' that would then fail downstream at execution.
    it('reports a clear foreign-city blocker when tapping a non-adjacent undefended enemy city', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      const cityCoord = { q: 2, r: 0 };
      state.cities.enemyCity = { ...foundCity('ai-1', cityCoord, state.map, mkC()), id: 'enemyCity', owner: 'ai-1', position: cityCoord };
      owned(state.civilizations, 'ai-1').cities.push('enemyCity');
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
      makeVisible(state, cityCoord);

      const intent = resolveMapTapIntent(
        state,
        // Deliberately does NOT include the city coordinate -- matching the corrected,
        // adjacency-gated output of buildSelectedUnitHighlights for a non-adjacent city.
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        cityCoord,
        false,
      );

      expect(intent).toEqual({
        kind: 'blocked-movement',
        unitId: 'unit-1',
        reason: { code: 'foreign-city', message: 'Move adjacent, then use the city assault action.' },
      });
    });

    // #965: a pirate coastal-enclave anchors on land but has no land assault action --
    // buildSelectedUnitHighlights now excludes it from movementRange even when the unit is
    // adjacent, so tapping it with a land unit selected must resolve to a clear
    // 'blocked-movement' explaining the enclave is a naval target, never a silent 'move'
    // that walks the unit onto the structure (the reported bug).
    it('reports a clear pirate-enclave blocker when a land unit taps the enclave anchor', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      const anchor = { q: 1, r: 0 };
      state.pirates = createEmptyPirateState();
      ownedPirates(state).factions['pirate-1'] = {
        id: 'pirate-1', name: 'The Salt Reavers', spawnedRound: 1, behavior: 'raiding',
        maritimeStage: 2, notoriety: 2, shipIds: [],
        headquarters: { kind: 'coastal-enclave', position: anchor, integrity: 100, maxIntegrity: 100 },
        tributeByCiv: {}, demandByCiv: {}, contract: null, intent: null,
        transitionGuards: { emittedEventKeys: [] },
      };
      makeVisible(state, anchor);

      const intent = resolveMapTapIntent(
        state,
        // Enclave anchor is intentionally NOT in movementRange, matching the corrected
        // buildSelectedUnitHighlights output for a land unit next to an enclave.
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 0, r: 1 }] }),
        anchor,
        false,
      );

      expect(intent).toEqual({
        kind: 'blocked-movement',
        unitId: 'unit-1',
        reason: {
          code: 'pirate-enclave',
          message: 'This pirate stronghold can only be destroyed by a warship attacking from an adjacent sea tile.',
        },
      });
    });

    it('asks for war confirmation when resolveSelectedUnitTapIntent returns confirm-war-city', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      state.cities.enemyCity = { ...foundCity('ai-1', { q: 1, r: 0 }, state.map, mkC()), id: 'enemyCity', owner: 'ai-1', position: { q: 1, r: 0 } };
      owned(state.civilizations, 'ai-1').cities.push('enemyCity');
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'confirm-war-city', attackerId: 'unit-1', cityId: 'enemyCity', defenderId: 'ai-1' });
    });

    it('asks for war confirmation when resolveSelectedUnitTapIntent returns confirm-war-minor-civ', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      state.cities['mc-city'] = { ...foundCity('mc-warriors', { q: 1, r: 0 }, state.map, mkC()), id: 'mc-city', owner: 'mc-warriors', position: { q: 1, r: 0 } };
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'confirm-war-minor-civ', attackerId: 'unit-1', cityId: 'mc-city', minorCivId: 'mc-warriors' });
    });

    it('assaults a minor civ directly when already at war with it', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      state.cities['mc-city'] = { ...foundCity('mc-warriors', { q: 1, r: 0 }, state.map, mkC()), id: 'mc-city', owner: 'mc-warriors', position: { q: 1, r: 0 } };
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['mc-warriors'];

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 0 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'assault-minor-civ', attackerId: 'unit-1', coord: { q: 1, r: 0 }, cityId: 'mc-city', minorCivId: 'mc-warriors' });
    });

    it('reports worker-busy instead of moving a unit still finishing an improvement', () => {
      const state = makeFixture();
      owned(state, 'map').tiles['0,0'] = { ...draftOf(fixtureValue(state.map.tiles['0,0'])), roadTurnsLeft: 2 };
      placePlayerUnit(state, 'unit-1', {
        position: { q: 0, r: 0 },
        type: 'worker',
        workerTask: { action: 'build_road', coord: { q: 0, r: 0 } },
      } as never);

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 1 }] }),
        { q: 1, r: 1 },
        false,
      );

      expect(intent).toEqual({ kind: 'worker-busy', unitId: 'unit-1', coord: { q: 1, r: 1 } });
    });

    it('re-selects a friendly stack instead of moving when the tapped hex has no move/attack range match', () => {
      const state = makeFixture();
      placePlayerUnit(state, 'unit-1', { position: { q: 0, r: 0 } });
      placePlayerUnit(state, 'unit-2', { position: { q: 5, r: 5 } });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'unit-1', movementRange: [{ q: 1, r: 1 }] }),
        { q: 5, r: 5 },
        false,
      );

      expect(intent).toEqual({ kind: 'select-unit', unitId: 'unit-2' });
    });

    it('boards an adjacent friendly transport when tapped with a selected land unit (#1941)', () => {
      const state = makeFixture();
      owned(state, 'map').tiles['1,0'] = { ...draftOf(fixtureValue(state.map.tiles['1,0'])), terrain: 'coast' };
      placePlayerUnit(state, 'land-1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'ship-1', { type: 'transport', position: { q: 1, r: 0 }, movementPointsLeft: 3 });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'land-1', movementRange: [{ q: 0, r: 1 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'board-transport', unitId: 'land-1', transportId: 'ship-1' });
    });

    it('falls back to selecting the adjacent transport when it is full (#1941)', () => {
      const state = makeFixture();
      owned(state, 'map').tiles['1,0'] = { ...draftOf(fixtureValue(state.map.tiles['1,0'])), terrain: 'coast' };
      placePlayerUnit(state, 'land-1', { type: 'warrior', position: { q: 0, r: 0 }, movementPointsLeft: 2 });
      placePlayerUnit(state, 'cargo-1', { type: 'cavalry', position: { q: 1, r: 0 }, transportId: 'ship-1' });
      placePlayerUnit(state, 'ship-1', { type: 'transport', position: { q: 1, r: 0 }, cargoUnitIds: ['cargo-1'] });

      const intent = resolveMapTapIntent(
        state,
        snapshot({ selectedUnitId: 'land-1', movementRange: [{ q: 0, r: 1 }] }),
        { q: 1, r: 0 },
        false,
      );

      expect(intent).toEqual({ kind: 'select-unit', unitId: 'ship-1' });
    });
  });
});

// #974: the bombard action's player path. These guard the routing decisions that let a
// player choose between fighting a garrison and shelling the walls.
describe('#974 city bombardment routing', () => {
  function cityScenario(attackerType: string, attackerPos: { q: number; r: number }, options: { atWar?: boolean; garrison?: boolean } = {}) {
    const state = makeFixture();
    const cityCoord = { q: 2, r: 0 };
    placePlayerUnit(state, 'atk', { position: attackerPos, type: attackerType as never, movementPointsLeft: 3 });
    state.cities.enemyCity = { ...foundCity('ai-1', cityCoord, state.map, mkC()), id: 'enemyCity', owner: 'ai-1', position: cityCoord };
    owned(state.civilizations, 'ai-1').cities.push('enemyCity');
    if (options.atWar !== false) {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = ['ai-1'];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = ['player'];
    } else {
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];
    }
    if (options.garrison) placeEnemyUnit(state, 'guard', 'ai-1', { position: cityCoord });
    makeVisible(state, cityCoord);
    return { state, cityCoord };
  }

  it('routes a ranged unit in range to the city-action preview, not a blocked move', () => {
    const { state, cityCoord } = cityScenario('catapult', { q: 1, r: 0 });

    const intent = resolveMapTapIntent(
      state,
      snapshot({ selectedUnitId: 'atk', movementRange: [], attackRange: [cityCoord] }),
      cityCoord,
      false,
    );

    expect(intent).toMatchObject({ kind: 'assault-preview', attackerId: 'atk', cityId: 'enemyCity' });
  });

  // Previously a garrisoned city fell into the unit-combat preview, so shelling the walls
  // was simply not offered. The city preview now presents both choices.
  it('routes a GARRISONED city to the city-action preview, not straight to unit combat', () => {
    const { state, cityCoord } = cityScenario('catapult', { q: 1, r: 0 }, { garrison: true });

    const intent = resolveMapTapIntent(
      state,
      snapshot({ selectedUnitId: 'atk', movementRange: [], attackRange: [cityCoord] }),
      cityCoord,
      false,
    );

    expect(intent).toMatchObject({ kind: 'assault-preview', cityId: 'enemyCity' });
  });

  // Bombarding must never be a quieter way to start a war than storming.
  it('still asks for war confirmation before any city action against a neutral civ', () => {
    const { state, cityCoord } = cityScenario('catapult', { q: 1, r: 0 }, { atWar: false });

    const intent = resolveMapTapIntent(
      state,
      snapshot({ selectedUnitId: 'atk', movementRange: [cityCoord], attackRange: [] }),
      cityCoord,
      false,
    );

    expect(intent).toMatchObject({ kind: 'confirm-war-city', cityId: 'enemyCity' });
  });
});

describe('#1025 MR4 — tap explainer derives from the resolver', () => {
  function zocTapFixture(): { state: GameState; moverId: string } {
    const tiles: Draft<GameMap['tiles']> = {};
    for (let q = 0; q < 6; q++) for (let r = 0; r < 3; r++) {
      tiles[hexKey({ q, r })] = {
        coord: { q, r }, terrain: 'grassland', elevation: 'lowland', resource: null,
        improvement: 'none', owner: null, improvementTurnsLeft: 0, hasRiver: false, hasRoad: false, wonder: null,
      };
    }
    const map: Draft<GameMap> = { width: 6, height: 3, wrapsHorizontally: false, tiles, rivers: [] };
    const c = { nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 };
    const mover = createUnit('warrior', 'civ-a', { q: 0, r: 0 }, c);
    mover.movementPointsLeft = 4;
    const enemy = createUnit('warrior', 'civ-b', { q: 2, r: 1 }, c);
    const state = explainerState(mover, map, { extraUnits: [enemy] });
    // ZoC only applies between HOSTILE owners.
    owned(state.civilizations, 'civ-a').diplomacy = { ...createDiplomacyState(['civ-a', 'civ-b'], 'civ-a'), atWarWith: ['civ-b'] };
    owned(state.civilizations, 'civ-b').diplomacy = { ...createDiplomacyState(['civ-a', 'civ-b'], 'civ-b'), atWarWith: ['civ-a'] };
    return { state, moverId: mover.id };
  }

  function snapshotFor(moverId: string): SelectionSnapshot {
    return {
      selectedUnitId: moverId,
      movementRange: [],
      attackRange: [],
      pendingIntent: { kind: 'none' },
      waterRecovery: NO_LAND_UNIT_WATER_RECOVERY,
    } as unknown as SelectionSnapshot;
  }

  it('a tap past an enemy zone of control explains instead of deselecting', () => {
    const { state, moverId } = zocTapFixture();
    const intent = resolveMapTapIntent(state, snapshotFor(moverId), { q: 3, r: 0 }, false);
    expect(intent.kind).toBe('blocked-movement');
    if (intent.kind !== 'blocked-movement') return;
    expect(intent.reason.code).toBe('zone-of-control');
  });

  it('an unexplored destination is redacted in the tap path', () => {
    const { state, moverId } = zocTapFixture();
    owned(owned(state.civilizations, 'civ-a'), 'visibility').tiles = {};
    const intent = resolveMapTapIntent(state, snapshotFor(moverId), { q: 3, r: 0 }, false);
    expect(intent.kind).toBe('blocked-movement');
    if (intent.kind !== 'blocked-movement') return;
    expect(intent.reason).toEqual({ code: 'unexplored', message: 'Too far away to spot.' });
  });

  it('a zone-of-control refusal warns and plays the error cue', () => {
    const { state, moverId } = zocTapFixture();
    const messages: Array<{ message: string; type: string }> = [];
    let errors = 0;
    const handled = handleSelectedUnitMovementBlocker(
      state, moverId, { q: 3, r: 0 }, NO_LAND_UNIT_WATER_RECOVERY,
      {
        showNotification: (message, type) => messages.push({ message, type }),
        reselectUnit: () => {},
        playError: () => { errors += 1; },
      },
    );
    expect(handled).toBe(true);
    expect(messages[0]!.type).toBe('warning');
    expect(errors).toBe(1);
  });
});

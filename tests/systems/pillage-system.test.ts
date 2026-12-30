import type { WorkingState } from '@/core/working-state';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { createUnit } from '@/domain/units';
import {
  applyPillageToState,
  canPillageTile,
  getPillageGoldReward,
  getPlayerPillageOffer,
  GOLD_PER_PILLAGE_BUILD_TURN,
  isPillageWarSatisfied,
  PILLAGE_BLOCKER_MESSAGES,
} from '@/domain/logistics/pillage.commands';
import type { GameState, HexTile } from '@/core/types';
import { owned, ownedDiplomacy } from '../helpers/owned-state';

const mkC = () => ({ nextUnitId: 1, nextCityId: 1, nextCampId: 1, nextQuestId: 1 });

function makeTile(overrides: Partial<HexTile> = {}): HexTile {
  return {
    coord: { q: 1, r: 0 },
    terrain: 'plains',
    elevation: 'lowland',
    resource: null,
    improvement: 'farm',
    owner: 'ai-1',
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
    hasRoad: false,
    ...overrides,
  };
}

function makePillageState(tileOverrides: Partial<HexTile> = {}): WorkingState {
  const unit = { ...createUnit('warrior', 'player', { q: 1, r: 0 }, mkC()), id: 'raider' };
  const tile = makeTile(tileOverrides);
  return {
    turn: 5,
    era: 1,
    currentPlayer: 'player',
    gameOver: false,
    winner: null,
    map: { width: 4, height: 4, wrapsHorizontally: false, rivers: [], tiles: { '1,0': tile } },
    units: { raider: unit },
    cities: {},
    civilizations: {
      player: {
        id: 'player', name: 'Player', color: '#fff', isHuman: true, civType: 'rome',
        cities: [], units: ['raider'],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 10,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: ['ai-1'], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 1 } },
      },
      'ai-1': {
        id: 'ai-1', name: 'AI', color: '#d94a4a', isHuman: false, civType: 'egypt',
        cities: [], units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0,
        visibility: { tiles: {} },
        score: 0,
        diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: ['player'], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 1 } },
      },
    },
  } as unknown as WorkingState;
}

describe('pillage-system', () => {
  describe('getPillageGoldReward', () => {
    it('derives gold from IMPROVEMENT_BUILD_TURNS, not a hand-authored table', () => {
      expect(getPillageGoldReward('farm')).toBe(4 * GOLD_PER_PILLAGE_BUILD_TURN);
      expect(getPillageGoldReward('oil_well')).toBe(5 * GOLD_PER_PILLAGE_BUILD_TURN);
      expect(getPillageGoldReward('fort')).toBe(5 * GOLD_PER_PILLAGE_BUILD_TURN);
    });

    it('awards real gold for a pillaged resource outpost, not zero (#541 second-pass review)', () => {
      // resource_outpost's IMPROVEMENT_BUILD_TURNS is a short Expedition build (it's not
      // worker-built) — a naive lookup would price it cheaply despite it being the
      // most impactful thing on the map to burn (it denies a strategic resource).
      expect(getPillageGoldReward('resource_outpost')).toBeGreaterThan(0);
      expect(getPillageGoldReward('resource_outpost')).toBe(5 * GOLD_PER_PILLAGE_BUILD_TURN);
    });
  });

  describe('canPillageTile', () => {
    it('is true for an enemy tile with a finished improvement', () => {
      expect(canPillageTile(makeTile({ owner: 'ai-1' }), 'player')).toBe(true);
    });

    it("is false when the tile is owned by the pillaging unit's own civ", () => {
      expect(canPillageTile(makeTile({ owner: 'player' }), 'player')).toBe(false);
    });

    it('is true for a null-owner (unclaimed) tile with a finished improvement', () => {
      expect(canPillageTile(makeTile({ owner: null }), 'player')).toBe(true);
    });

    it('is false when the improvement is mid-construction and there is no road', () => {
      expect(canPillageTile(makeTile({ improvementTurnsLeft: 2, hasRoad: false }), 'player')).toBe(false);
    });

    it('is true for a road-only tile with no finished improvement', () => {
      expect(canPillageTile(makeTile({ improvement: 'none', improvementTurnsLeft: 0, hasRoad: true }), 'player')).toBe(true);
    });

    it('is false for a missing tile', () => {
      expect(canPillageTile(undefined, 'player')).toBe(false);
    });
  });

  it('refuses a new war requirement under a confirmation issued during war', () => {
    type Execute = Extract<ReturnType<typeof getPlayerPillageOffer>, { ok: true }>['execute'];
    expectTypeOf<[GameState, string]>().not.toExtend<Parameters<Execute>>();

    const state = makePillageState();
    const offer = getPlayerPillageOffer(state, 'raider');
    if (!offer.ok) throw new Error(offer.reason);
    expect(offer.requiresWar).toBe(false);

    ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
    ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];

    expect(offer.getWarTarget(state)).toEqual({ ok: false, reason: 'confirmation-changed' });
    const result = offer.execute(state);
    expect(result).toMatchObject({ ok: false, reason: 'confirmation-changed', events: [] });
    expect(result.state).toBe(state);
  });

  describe('applyPillageToState', () => {
    it('clears the improvement, awards gold, and heals the unit', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      const result = applyPillageToState(state, 'raider');

      expect(result.ok).toBe(true);
      expect(result.goldAwarded).toBe(4 * GOLD_PER_PILLAGE_BUILD_TURN);
      expect(result.improvementPillaged).toBe('farm');
      expect(fixtureValue(result.state.map.tiles['1,0']).improvement).toBe('none');
      expect(fixtureValue(result.state.map.tiles['1,0']).improvementTurnsLeft).toBe(0);
      expect(fixtureValue(result.state.civilizations.player).gold).toBe(10 + 4 * GOLD_PER_PILLAGE_BUILD_TURN);
      expect(fixtureValue(result.state.units.raider).health).toBe(100);
      expect(fixtureValue(result.state.units.raider).hasActed).toBe(true);
      expect(fixtureValue(result.state.units.raider).movementPointsLeft).toBe(0);
    });

    it('also clears a road present on the same tile, in the same action', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1', hasRoad: true });
      const result = applyPillageToState(state, 'raider');

      expect(result.roadPillaged).toBe(true);
      expect(fixtureValue(result.state.map.tiles['1,0']).hasRoad).toBe(false);
    });

    it('caps healing at 100', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      state.units.raider = { ...fixtureValue(state.units.raider), health: 90 };
      const result = applyPillageToState(state, 'raider');
      expect(fixtureValue(result.state.units.raider).health).toBe(100);
    });

    it('refuses to pillage a self-owned tile', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'player' });
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('own-tile');
      expect(result.state).toBe(state);
    });

    it("reports 'missing-tile', not the misleading 'own-tile', when the unit's tile doesn't exist (#541 second-pass review)", () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      owned(state, 'map').tiles = {};
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('missing-tile');
    });

    it('refuses to pillage a mid-construction improvement with no road', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1', improvementTurnsLeft: 2 });
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('nothing-to-pillage');
    });

    it('refuses to act twice — hasActed blocks a second pillage', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      state.units.raider = { ...fixtureValue(state.units.raider), hasActed: true };
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('already-acted');
    });

    it.each([{ transportId: 'ship' }, { airBase: { kind: 'city', cityId: 'base' } }])('rejects units carried off the map %j', carried => {
      const state = makePillageState({ owner: null });
      Object.assign(fixtureValue(state.units.raider), carried);
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.state).toBe(state);
    });

    it('refuses to pillage with a non-combat unit (0 strength)', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      const worker = { ...createUnit('worker', 'player', { q: 1, r: 0 }, mkC()), id: 'raider' };
      state.units = { raider: worker };
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no-strength');
    });

    it('awards zero gold for a road-only tile (no finished improvement)', () => {
      const state = makePillageState({ improvement: 'none', owner: 'ai-1', hasRoad: true });
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(true);
      expect(result.goldAwarded).toBe(0);
      expect(result.improvementPillaged).toBeNull();
      expect(fixtureValue(result.state.map.tiles['1,0']).hasRoad).toBe(false);
    });

    it('clears improvementOwner and roadOwner when pillaged and rejects eliminated major civ owners', () => {
      const base = makePillageState({ improvement: 'farm', owner: 'ai-1', hasRoad: true });
      const state = {
        ...base,
        map: {
          ...base.map,
          tiles: {
            ...base.map.tiles,
            '1,0': {
              ...fixtureValue(base.map.tiles['1,0']),
              improvementOwner: 'ai-1',
              roadOwner: 'ai-1',
            },
          },
        },
      };
      const pillaged = applyPillageToState(state, 'raider');
      expect(pillaged.ok).toBe(true);
      expect(fixtureValue(pillaged.state.map.tiles['1,0']).improvementOwner).toBeUndefined();
      expect(fixtureValue(pillaged.state.map.tiles['1,0']).roadOwner).toBeUndefined();

      owned(base.civilizations, 'player').isEliminated = true;
      expect(applyPillageToState(base, 'raider')).toMatchObject({ ok: false, reason: 'missing-unit', state: base });
    });

    it('rejects dead (health <= 0) units without resurrecting them via pillage heal', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      state.units.raider = { ...fixtureValue(state.units.raider), health: 0 };
      const result = applyPillageToState(state, 'raider');
      expect(result).toMatchObject({ ok: false, reason: 'missing-unit', state });
      expect(fixtureValue(result.state.units.raider).health).toBe(0);
    });
  });

  // #657: the shared mutation is the one place that knows a pillage actually
  // happened, so the confirmed outcome is announced from here for player, AI
  // and barbarians alike. A canceled or rejected pillage never announces one.
  describe('pillage:resolved (#657)', () => {
    it('returns exactly one confirmed event for an improvement pillage', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });

      expect(applyPillageToState(state, 'raider').events).toEqual([{
        type: 'pillage:resolved',
        data: { coord: { q: 1, r: 0 }, improvement: 'farm', roadPillaged: false, pillagerOwnerId: 'player' },
      }]);
    });

    it('reports a road-only pillage with a null improvement', () => {
      const state = makePillageState({ improvement: 'none', owner: 'ai-1', hasRoad: true });

      expect(applyPillageToState(state, 'raider').events).toEqual([{
        type: 'pillage:resolved',
        data: { coord: { q: 1, r: 0 }, improvement: null, roadPillaged: true, pillagerOwnerId: 'player' },
      }]);
    });

    it('returns no event when the pillage is rejected', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'player' });

      expect(applyPillageToState(state, 'raider')).toMatchObject({ ok: false, events: [] });
    });

    it('returns no event when a unit has already acted', () => {
      const state = makePillageState({ improvement: 'farm', owner: 'ai-1' });
      state.units.raider = { ...fixtureValue(state.units.raider), hasActed: true };

      expect(applyPillageToState(state, 'raider').events).toEqual([]);
    });
  });

  describe('pillaging needs a war with the owner of the land (#1755)', () => {
    function atPeace(tileOwner: string | null): WorkingState {
      const state = makePillageState({ owner: tileOwner });
      ownedDiplomacy(owned(state.civilizations, 'player')).atWarWith = [];
      ownedDiplomacy(owned(state.civilizations, 'ai-1')).atWarWith = [];
      return state;
    }

    it('refuses to burn a peaceful civilization\'s land and changes nothing', () => {
      const state = atPeace('ai-1');
      const result = applyPillageToState(state, 'raider');
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('not-at-war');
      expect(result.state).toBe(state);
      expect(fixtureValue(state.map.tiles['1,0']).improvement).toBe('farm');
      expect(PILLAGE_BLOCKER_MESSAGES['not-at-war']).toMatch(/at war/);
    });

    it('allows the same pillage once the two are at war', () => {
      expect(applyPillageToState(makePillageState({ owner: 'ai-1' }), 'raider').ok).toBe(true);
    });

    it('treats a city-state like a civilization: war first, then pillage', () => {
      const peaceful = atPeace('mc-sparta');
      expect(applyPillageToState(peaceful, 'raider').reason).toBe('not-at-war');
      const atWar = atPeace('mc-sparta');
      ownedDiplomacy(owned(atWar.civilizations, 'player')).atWarWith = ['mc-sparta'];
      expect(applyPillageToState(atWar, 'raider').ok).toBe(true);

      const minorSideWar = atPeace('mc-sparta');
      minorSideWar.minorCivs = {
        'mc-sparta': {
          id: 'mc-sparta',
          diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: ['player'], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        },
      } as unknown as WorkingState['minorCivs'];
      expect(isPillageWarSatisfied(minorSideWar, 'player', 'mc-sparta')).toBe(true);
    });

    it('lets anyone burn land nobody holds or a world actor holds', () => {
      expect(applyPillageToState(atPeace(null), 'raider').ok).toBe(true);
      expect(applyPillageToState(atPeace('barbarian'), 'raider').ok).toBe(true);
      expect(applyPillageToState(atPeace('pirate-1'), 'raider').ok).toBe(true);
    });

    it('lets a world actor without a civilization pillage anyone\'s land', () => {
      const state = atPeace('ai-1');
      state.units.raider = { ...fixtureValue(state.units.raider), owner: 'barbarian' };
      expect(isPillageWarSatisfied(state, 'barbarian', 'ai-1')).toBe(true);
      expect(applyPillageToState(state, 'raider').ok).toBe(true);
    });

    it('a vassal\'s war state is the same read: no war, no pillage', () => {
      const state = atPeace('ai-1');
      ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.overlord = 'ai-1';
      expect(applyPillageToState(state, 'raider').reason).toBe('not-at-war');
    });

    it('allows pillaging tiles left behind by eliminated major civs or destroyed minor civs', () => {
      const deadMajor = atPeace('ai-1');
      owned(deadMajor.civilizations, 'ai-1').isEliminated = true;
      expect(isPillageWarSatisfied(deadMajor, 'player', 'ai-1')).toBe(true);
      expect(applyPillageToState(deadMajor, 'raider').ok).toBe(true);

      const deadMinor = atPeace('mc-sparta');
      deadMinor.minorCivs = {
        'mc-sparta': {
          id: 'mc-sparta',
          isDestroyed: true,
          diplomacy: { relationships: {}, treaties: [], events: [], atWarWith: [], treacheryScore: 0, vassalage: { overlord: null, vassals: [], protectionScore: 100, protectionTimers: [], peakCities: 0, peakMilitary: 0 } },
        },
      } as unknown as WorkingState['minorCivs'];
      expect(isPillageWarSatisfied(deadMinor, 'player', 'mc-sparta')).toBe(true);
      expect(applyPillageToState(deadMinor, 'raider').ok).toBe(true);
    });

    it('rejects pillaging by a unit with non-finite health and sanitizes non-finite pillager gold', () => {
      const nanHealthState = makePillageState({ owner: 'ai-1' });
      nanHealthState.units.raider = { ...fixtureValue(nanHealthState.units.raider), health: Number.NaN };
      expect(applyPillageToState(nanHealthState, 'raider')).toMatchObject({ ok: false, reason: 'missing-unit' });

      const nanGoldState = makePillageState({ owner: 'ai-1' });
      owned(nanGoldState.civilizations, 'player').gold = Number.NaN;
      const result = applyPillageToState(nanGoldState, 'raider');
      expect(result.ok).toBe(true);
      expect(fixtureValue(result.state.civilizations.player).gold).toBe(result.goldAwarded);
      expect(Number.isFinite(fixtureValue(result.state.units.raider).health)).toBe(true);
    });
  });
});

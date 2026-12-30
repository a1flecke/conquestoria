import type { WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/kernel/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, it, expect } from 'vitest';
import { EventBus, published } from '@/kernel/event-bus';
import { handleCityLeftCiv, processCrisisTurn } from '@/systems/crisis-system';
import { removeDestroyedCity } from '@/systems/city-removal-records';
import { migrateLegacyPirateFleets } from '@/engine/persistence/pirate-state-normalization';
import { createDiplomacyState } from '@/domain/diplomacy/diplomacy-state.commands';
import { processPiratesForCompletedRound } from '@/systems/pirate-system';
import { recordHuntKillerIfApplicable } from '@/systems/hunt-crisis-linkage';
import { getOwnHuntFoeUnitIds } from '@/engine/ai/ai-hostility';
import { getCrisisDispatchCandidates } from '@/engine/ai/ai-crisis-response';
import { findHuntFoeNameForUnit } from '@/adapters/ui/selected-unit-info-helpers';
import { hexKey } from '@/kernel/hex-utils';
import { hexesInRange, hexDistance } from '@/kernel/deterministic-hex-plane';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { TECH_TREE } from '@/domain/research/tech-definitions.catalog';
import { getOwnHuntFoeUnitIds } from '@/engine/ai/ai-hostility';
import { recordHuntKillerIfApplicable } from '@/systems/hunt-crisis-linkage';
import { getUnitCombatStrength } from '@/systems/combat-defense-strength';
import { findHuntFoeNameForUnit } from '@/adapters/ui/selected-unit-info-helpers';
import { assertNoIllegalBlockingOccupancy } from '../helpers/save-state-invariants';
import type { ActiveCrisis, City, GameState, HexCoord, HexTile, OpponentChallenge } from '@/core/types';
import { owned } from '../helpers/owned-state';

const CITY_POS: HexCoord = { q: 0, r: 0 };
const LANDMASS = 'landmass-1';

function makeTile(coord: HexCoord, overrides: Partial<HexTile> = {}): Draft<HexTile> {
  return draftOf({
    coord,
    terrain: 'grassland',
    elevation: 'lowland',
    resource: null,
    improvement: 'none',
    owner: null,
    improvementTurnsLeft: 0,
    hasRiver: false,
    wonder: null,
    regionKey: LANDMASS,
    ...overrides,
  });
}

function makeHuntFixture({
  turn = 40,
  era = 4,
  challenge = 'standard' as OpponentChallenge,
  flavorId = 'beast-awakening',
  stage = 'active' as ActiveCrisis['stage'],
  turnsInStage = 0,
  huntEntityId,
  foeName,
  lastHuntKillerCivId,
  includeBarbarianCamp = false,
  includePirateFleet = false,
}: {
  turn?: number;
  era?: number;
  challenge?: OpponentChallenge;
  flavorId?: string;
  stage?: ActiveCrisis['stage'];
  turnsInStage?: number;
  huntEntityId?: string;
  foeName?: string;
  lastHuntKillerCivId?: string;
  includeBarbarianCamp?: boolean;
  includePirateFleet?: boolean;
} = {}): { state: WorkingState; crisisId: string } {
  const civId = 'p1';
  const city: City = {
    id: 'c1', name: 'c1', owner: civId, position: CITY_POS,
    population: 5, food: 0, foodNeeded: 20, buildings: [], productionQueue: [],
    productionProgress: 0, ownedTiles: [CITY_POS], workedTiles: [],
    focus: 'balanced', maturity: 'outpost', unrestLevel: 0, unrestTurns: 0, spyUnrestBonus: 0,
  };

  const tiles: Draft<Record<string, HexTile>> = {};
  // Territory: owned out to distance 2. Distance 3-5 west (forest, unowned) is the
  // beast-awakening spawn ring. Distance 6+ east is ocean (with a coastal fringe at 5-6)
  // for the corsair-armada spawn ring, far enough from the city to satisfy the pirate
  // spawner's own >=5-tiles-from-any-city rule.
  for (const coord of hexesInRange(CITY_POS, 12)) {
    const key = hexKey(coord);
    const dist = hexDistance(coord, CITY_POS);
    if (dist === 0) {
      tiles[key] = makeTile(coord, { owner: civId });
    } else if (dist <= 2) {
      tiles[key] = makeTile(coord, { owner: civId });
    } else if (coord.q < 0 && dist <= 6) {
      tiles[key] = makeTile(coord, { terrain: 'forest' });
    } else if (coord.q >= 0 && dist >= 6) {
      tiles[key] = makeTile(coord, { terrain: 'ocean', regionKey: undefined });
    } else {
      tiles[key] = makeTile(coord);
    }
  }

  const crisisId = 'crisis-1';
  const crisis: ActiveCrisis = {
    id: crisisId, flavorId, archetype: 'hunt', targetCivId: civId,
    cityIds: ['c1'], tileKeys: [], startedTurn: turn - turnsInStage, stage, turnsInStage,
    ...(huntEntityId ? { huntEntityId } : {}),
    ...(foeName ? { foeName } : {}),
    ...(lastHuntKillerCivId ? { lastHuntKillerCivId } : {}),
  };

  // A corsair armada only targets a civ of era 4+ (its `eraBand`), whose fleet is an ocean-going
  // trireme; give the target that era so the spawned hull can float on the open-ocean ring.
  const targetTechs = flavorId === 'corsair-armada'
    ? TECH_TREE.filter(tech => tech.era <= era && tech.countsForEraAdvancement !== false).map(tech => tech.id)
    : [];

  const state: WorkingState = {
    turn, era, currentPlayer: civId, gameOver: false, winner: null,
    map: { width: 40, height: 40, tiles, wrapsHorizontally: false, rivers: [] },
    units: {},
    cities: { c1: city },
    civilizations: {
      [civId]: {
        id: civId, name: 'Player', color: '#4a90d9', isHuman: true, civType: 'egypt',
        cities: ['c1'], units: [],
        techState: { completed: targetTechs, currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 500, visibility: { tiles: {} }, score: 0,
        diplomacy: createDiplomacyState([civId, 'killer'], civId),
        challenge,
      },
      killer: {
        id: 'killer', name: 'Killer', color: '#c2410c', isHuman: false, civType: 'rome',
        cities: [], units: [],
        techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
        gold: 0, visibility: { tiles: {} }, score: 0,
        diplomacy: createDiplomacyState([civId, 'killer'], 'killer'),
      },
    },
    barbarianCamps: includeBarbarianCamp
      ? { 'camp-1': { id: 'camp-1', position: { q: -8, r: 8 }, strength: 5, spawnCooldown: 0, banditLordName: 'Old Lord' } }
      : {},
    minorCivs: {},
    tutorial: { active: false, currentStep: 'complete', completedSteps: [] },
    settings: {
      mapSize: 'small', soundEnabled: false, musicEnabled: false, musicVolume: 0, sfxVolume: 0,
      tutorialEnabled: false, advisorsEnabled: {} as any, councilTalkLevel: 'normal',
    },
    tribalVillages: {}, discoveredWonders: {}, wonderDiscoverers: {},
    embargoes: [], defensiveLeagues: [],
    idCounters: { nextUnitId: 1, nextCityId: 1, nextCampId: 2, nextQuestId: 1 },
    beasts: { mode: 'wild', lairs: {}, sightingsByCiv: {} },
    activeCrises: { [crisisId]: crisis },
    ...(includePirateFleet ? { pirateFleets: {} } : {}),
  } as WorkingState;

  return { state, crisisId };
}

describe('hunt crisis — spawn orchestration (MR3)', () => {
  it('beast-awakening: spawns a beast unit 3-5 tiles from the city, outside its territory, and transitions to menacing', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    const next = processCrisisTurn(state).state;
    const crisis = next.activeCrises![crisisId];
    expect(fixtureValue(crisis).stage).toBe('menacing');
    expect(fixtureValue(crisis).foeName).toMatch(/\S/);

    const beast = next.units[fixtureValue(crisis).huntEntityId!];
    expect(fixtureValue(beast).owner).toBe(BEAST_OWNER);
    const dist = hexDistance(fixtureValue(beast).position, CITY_POS);
    expect(dist).toBeGreaterThanOrEqual(3);
    expect(dist).toBeLessThanOrEqual(5);
    expect(fixtureValue(next.map.tiles[hexKey(fixtureValue(beast).position)]).owner).not.toBe('p1');
  });

  it('beast-awakening: never spawns on a tile occupied by another unit', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    // Occupy every tile in the legal ring except one, forcing a specific deterministic pick.
    let occupied = 0;
    const units: WorkingState['units'] = {};
    for (const coord of hexesInRange(CITY_POS, 5)) {
      const dist = hexDistance(coord, CITY_POS);
      if (dist < 3 || dist > 5) continue;
      const tile = state.map.tiles[hexKey(coord)];
      if (tile?.terrain !== 'forest') continue;
      occupied += 1;
      if (occupied <= 5) {
        const id = `blocker-${occupied}`;
        units[id] = {
          id, type: 'warrior', owner: 'killer', position: coord, health: 100,
          movementPointsLeft: 1, experience: 0,
        } as GameState['units'][string];
      }
    }
    const blockedState: GameState = { ...state, units };
    const next = processCrisisTurn(blockedState).state;
    const crisis = next.activeCrises![crisisId];
    const beast = next.units[fixtureValue(crisis).huntEntityId!];
    for (const blocker of Object.values(units)) {
      expect(hexKey(blocker.position)).not.toBe(hexKey(fixtureValue(beast).position));
    }
  });

  it('beast-awakening: never spawns on a barbarian camp, which blocks a beast like any other foreign owner', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    // A camp on every tile of the spawn ring a beast could otherwise use.
    const barbarianCamps: WorkingState['barbarianCamps'] = {};
    for (const coord of hexesInRange(CITY_POS, 5)) {
      const dist = hexDistance(coord, CITY_POS);
      if (dist < 3 || dist > 5) continue;
      const tile = state.map.tiles[hexKey(coord)];
      if (!tile || tile.owner !== null || tile.terrain === 'ocean') continue;
      const id = `camp-${hexKey(coord)}`;
      barbarianCamps[id] = { id, position: coord, strength: 1, spawnCooldown: 4 };
    }
    const campState: GameState = { ...state, barbarianCamps };

    const next = processCrisisTurn(campState).state;

    // No camp-free wilderness is left in the ring, so the hunt is abandoned rather than placed on a camp.
    expect(next.activeCrises?.[crisisId]).toBeUndefined();
    assertNoIllegalBlockingOccupancy(next);
  });

  it('beast-awakening: never spawns inside a rival civ\'s territory (would otherwise let the rival kill it before the target player gets a turn)', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    // Claim every tile in the entire 3-5 spawn ring for a rival civ — with the old
    // "only exclude the target's own territory" rule this would all still be legal
    // (it's not the target's land), but a hunt should never spawn on ANY claimed land.
    const rivalClaimed: Draft<GameState['map']['tiles']> = { ...owned(state, 'map').tiles };
    for (const coord of hexesInRange(CITY_POS, 5)) {
      const dist = hexDistance(coord, CITY_POS);
      if (dist < 3 || dist > 5) continue;
      const key = hexKey(coord);
      const tile = rivalClaimed[key];
      if (tile && tile.terrain !== 'ocean') {
        rivalClaimed[key] = { ...tile, owner: 'rival' };
      }
    }
    const rivalState: GameState = { ...state, map: { ...state.map, tiles: rivalClaimed } };
    const next = processCrisisTurn(rivalState).state;
    // No unowned land left in the ring -> abandoned, not spawned onto rival territory.
    expect(next.activeCrises?.[crisisId]).toBeUndefined();
  });

  it('is deterministic for a fixed seed: same turn/state produces the same spawn position and beast', () => {
    const { state } = makeHuntFixture({ flavorId: 'beast-awakening' });
    const a = processCrisisTurn(state).state;
    const b = processCrisisTurn(state).state;
    const crisisA = a.activeCrises!['crisis-1'];
    const crisisB = b.activeCrises!['crisis-1'];
    expect(fixtureValue(crisisA).foeName).toBe(fixtureValue(crisisB).foeName);
    expect(fixtureValue(a.units[fixtureValue(crisisA).huntEntityId!]).position).toEqual(fixtureValue(b.units[fixtureValue(crisisB).huntEntityId!]).position);
  });

  it('bandit-uprising: spawns a barbarian camp with a named lord and transitions to menacing', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'bandit-uprising' });
    const next = processCrisisTurn(state).state;
    const crisis = next.activeCrises![crisisId];
    expect(fixtureValue(crisis).stage).toBe('menacing');
    expect(fixtureValue(crisis).foeName).toMatch(/\S/);
    expect(fixtureValue(next.barbarianCamps[fixtureValue(crisis).huntEntityId!]).banditLordName).toBe(fixtureValue(crisis).foeName);
  });

  it('corsair-armada: spawns a real raiding pirate faction with named captain and era-appropriate hulls', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'corsair-armada', includePirateFleet: true });
    const next = processCrisisTurn(state).state;
    const crisis = fixtureValue(next.activeCrises![crisisId]);
    expect(crisis.stage).toBe('menacing');
    expect(crisis.foeName).toMatch(/\S/);
    const faction = fixtureValue(next.pirates?.factions[crisis.huntEntityId!]);
    expect(faction.behavior).toBe('raiding');
    expect(faction.headquarters.kind).toBe('deep-sea-flotilla');
    expect(faction.name).toBe(crisis.foeName);
    expect(faction.shipIds.length).toBeGreaterThanOrEqual(2);
    for (const shipId of faction.shipIds) {
      expect(next.units[shipId]?.owner).toBe(faction.id);
    }
    expect(Object.keys(next.pirateFleets ?? {})).toHaveLength(0);
  });

  it('corsair-armada: moves and raids through processPiratesForCompletedRound instead of sitting idle', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'corsair-armada', includePirateFleet: true });
    // Connect c1 at (0,0) to the ocean ring via a coastal channel so c1 is a real coastal city.
    for (let q = 1; q <= 5; q++) {
      owned(state.map, 'tiles')[hexKey({ q, r: 0 })] = makeTile({ q, r: 0 }, { terrain: 'coast', regionKey: undefined });
    }
    const spawned = processCrisisTurn(state).state;
    const crisis = fixtureValue(spawned.activeCrises![crisisId]);
    const faction = fixtureValue(spawned.pirates?.factions[crisis.huntEntityId!]);
    const beforePositions = new Map(
      faction.shipIds.map(id => [id, hexKey(fixtureValue(spawned.units[id]).position)]),
    );

    const afterRound = processPiratesForCompletedRound(spawned, new EventBus()).state;
    const movedAny = faction.shipIds.some(id => {
      const unit = afterRound.units[id];
      return unit !== undefined && hexKey(unit.position) !== beforePositions.get(id);
    });
    expect(movedAny).toBe(true);
  });

  it('corsair-armada: scales maritime stage to the target civ rather than the world leader', () => {
    const { state: era3State, crisisId: era3Id } = makeHuntFixture({
      flavorId: 'corsair-armada', era: 3, includePirateFleet: true,
    });
    // Give the rival civ every tech through Era 13 (including amphibious-warfare / stage 5)
    // — must not inflate p1's Era 3 armada beyond Stage 3.
    owned(era3State.civilizations, 'killer').techState.completed = TECH_TREE.map(t => t.id);
    const era3Next = processCrisisTurn(era3State).state;
    const era3Faction = fixtureValue(era3Next.pirates?.factions[fixtureValue(era3Next.activeCrises![era3Id]).huntEntityId!]);
    expect(era3Faction.maritimeStage).toBe(3);

    const { state: era4State, crisisId: era4Id } = makeHuntFixture({
      flavorId: 'corsair-armada', era: 4, includePirateFleet: true,
    });
    owned(era4State.civilizations, 'killer').techState.completed = TECH_TREE.map(t => t.id);
    const era4Next = processCrisisTurn(era4State).state;
    const era4Faction = fixtureValue(era4Next.pirates?.factions[fixtureValue(era4Next.activeCrises![era4Id]).huntEntityId!]);
    expect(era4Faction.maritimeStage).toBe(4);
  });

  it('corsair-armada: wires all armada ships to AI hostility, AI dispatch, UI labels, and killer credit', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'corsair-armada', includePirateFleet: true });
    const spawned = processCrisisTurn(state).state;
    const crisis = fixtureValue(spawned.activeCrises![crisisId]);
    const faction = fixtureValue(spawned.pirates?.factions[crisis.huntEntityId!]);

    const hostileIds = getOwnHuntFoeUnitIds(spawned, 'p1');
    for (const shipId of faction.shipIds) {
      expect(hostileIds.has(shipId)).toBe(true);
      expect(findHuntFoeNameForUnit(spawned, shipId)).toBe(crisis.foeName);
    }

    // Make the armada ships visible to p1 so AI dispatch picks them up.
    const visibleState: GameState = {
      ...spawned,
      civilizations: {
        ...spawned.civilizations,
        p1: {
          ...fixtureValue(spawned.civilizations.p1),
          visibility: {
            tiles: Object.fromEntries(
              faction.shipIds.map(id => [hexKey(fixtureValue(spawned.units[id]).position), 'visible' as const]),
            ),
          },
        },
      },
    };
    const dispatch = getCrisisDispatchCandidates(visibleState, 'p1');
    expect(dispatch.some(c => c.kind === 'hunt-foe' && c.sourceId === crisisId)).toBe(true);

    // Defeating the flagship records killer credit even after the faction is removed from state.pirates.
    const flagshipId = faction.headquarters.kind === 'deep-sea-flotilla'
      ? faction.headquarters.flagshipUnitId
      : faction.shipIds[0]!;
    const withoutFaction: GameState = {
      ...spawned,
      pirates: { ...spawned.pirates!, factions: {} },
    };
    const credited = recordHuntKillerIfApplicable(withoutFaction, flagshipId, faction.id, 'killer');
    expect(credited.activeCrises?.[crisisId]?.lastHuntKillerCivId).toBe('killer');
  });

  it('corsair-armada: never spawns the fleet onto another owner\'s ship', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'corsair-armada', includePirateFleet: true });
    // Every water tile the spawner may use (ocean touching the landmass, >= 5 from the city)…
    const spawnWater = Object.values(state.map.tiles)
      .filter(tile => tile.terrain === 'ocean'
        && hexDistance(tile.coord, CITY_POS) >= 5
        && hexesInRange(tile.coord, 1).some(nb => state.map.tiles[hexKey(nb)]?.regionKey === LANDMASS))
      .map(tile => tile.coord)
      .sort((a, b) => hexKey(a).localeCompare(hexKey(b)));
    expect(spawnWater.length).toBeGreaterThan(2);
    // …holds one of the player's ships, except one.
    const [free, ...taken] = spawnWater;
    taken.forEach((coord, index) => {
      const id = `ship-${index}`;
      state.units[id] = {
        id, type: 'trireme', owner: 'p1', position: coord, movementPointsLeft: 0, health: 100,
        experience: 0, hasMoved: false, hasActed: false, isResting: false, cargoUnitIds: [],
      } as GameState['units'][string];
      owned(state.civilizations, 'p1').units.push(id);
    });

    const next = processCrisisTurn(state).state;

    const faction = fixtureValue(next.pirates?.factions[fixtureValue(next.activeCrises![crisisId]).huntEntityId!]);
    const flagshipId = faction.headquarters.kind === 'deep-sea-flotilla'
      ? faction.headquarters.flagshipUnitId
      : faction.shipIds[0]!;
    expect(fixtureValue(next.units[flagshipId]).position).toEqual(free);
    assertNoIllegalBlockingOccupancy(next);
  });

  // lh-standard-medium: the hunted city was taken, the hunt ended, and its ship lay there until a load made a pirate
  // faction of it, so a reloaded game played on differently (#2310).
  it.each([
    ['lost', (hunted: GameState) => handleCityLeftCiv(hunted, 'c1').state],
    ['destroyed', (hunted: GameState) => removeDestroyedCity(hunted, 'c1')],
  ])('corsair-armada: the fleet sails off when its hunt ends because the city was %s', (_fate, loseCity) => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'corsair-armada', includePirateFleet: true });
    const hunted = processCrisisTurn(state).state;
    const factionId = fixtureValue(hunted.activeCrises![crisisId]).huntEntityId!;
    const faction = fixtureValue(hunted.pirates?.factions[factionId]);

    const next = loseCity(hunted);

    expect(next.activeCrises?.[crisisId]).toBeUndefined();
    expect(next.pirates?.factions[factionId]).toBeUndefined();
    for (const shipId of faction.shipIds) {
      expect(next.units[shipId]).toBeUndefined();
    }
    expect(migrateLegacyPirateFleets(next)).toBe(next);
  });

  it('corsair-armada: still tracks and resolves legacy pirateFleets saves', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'corsair-armada', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'fleet-legacy-1', foeName: 'Old Captain',
    });
    const shipCoord: HexCoord = { q: 6, r: 0 };
    state.units['legacy-ship-1'] = {
      id: 'legacy-ship-1', type: 'trireme', owner: 'pirate', position: shipCoord,
      movementPointsLeft: 0, health: 100, experience: 0, hasMoved: false, hasActed: false,
      isResting: false, cargoUnitIds: [],
    } as GameState['units'][string];
    state.pirateFleets = {
      'fleet-legacy-1': {
        id: 'fleet-legacy-1', unitId: 'legacy-ship-1', targetCivId: 'p1', targetCityId: 'c1',
        landmassId: LANDMASS, era: 4, plunderCooldown: 0,
      },
    };
    const stillActive = processCrisisTurn(state).state;
    expect(stillActive.activeCrises?.[crisisId]?.stage).toBe('menacing');

    const { 'legacy-ship-1': _sunk, ...remainingUnits } = stillActive.units;
    const resolved = processCrisisTurn({ ...stillActive, units: remainingUnits }).state;
    expect(resolved.activeCrises?.[crisisId]).toBeUndefined();
  });

  it('abandons the hunt when the target city no longer exists', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    const { c1: _removed, ...rest } = state.cities;
    const cityless: GameState = { ...state, cities: rest };
    const next = processCrisisTurn(cityless).state;
    expect(next.activeCrises?.[crisisId]).toBeUndefined();
  });
});

describe('hunt crisis — resolution, feast, escalation (MR3)', () => {
  it('resolves "hunted" once the spawned entity is gone, crediting the recorded killer with a feast', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    // Entity already absent from state.units — simulates it having been slain this turn.
    const next = processCrisisTurn(state).state;
    expect(next.activeCrises?.[crisisId]).toBeUndefined();
    expect(fixtureValue(next.civilizations.killer).feastUntilTurn).toBe(state.turn + 5);
  });

  it('removes the ephemeral beast lair once the hunt resolves, so map trophy markers do not accumulate forever across many hunts', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening' });
    const spawned = processCrisisTurn(state).state;
    const crisis = spawned.activeCrises![crisisId];
    const lairId = `hunt-lair-${crisisId}`;
    expect(Object.keys(spawned.beasts!.lairs)).toContain(lairId);

    // Simulate the beast being slain: remove its unit (as recordBeastSlain's caller
    // would after combat), leaving the lair's bookkeeping otherwise untouched.
    const { [fixtureValue(crisis).huntEntityId!]: _removedUnit, ...remainingUnits } = spawned.units;
    const slainState: GameState = { ...spawned, units: remainingUnits };
    const resolved = processCrisisTurn(slainState).state;

    expect(resolved.activeCrises?.[crisisId]).toBeUndefined();
    expect(resolved.beasts!.lairs[lairId]).toBeUndefined();
  });

});

describe('hunt crisis — ally reward (#526 MR6 Task 6.2)', () => {
  it('third-civ kill: moves both relationship sides by +15 and emits crisis:foe-hunted-by-ally once', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    owned(state, 'settings').aiCrisisInteractions = 'benign';
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:foe-hunted-by-ally', event => events.push(event));

    const next = published(bus, processCrisisTurn(state));

    expect(fixtureValue(next.civilizations.p1).diplomacy.relationships.killer).toBe(15);
    expect(fixtureValue(next.civilizations.killer).diplomacy.relationships.p1).toBe(15);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ crisisId, killerCivId: 'killer', targetCivId: 'p1', foeName: 'Test Beast' });
  });

  it('grants +4 to a witness civ that has met both the killer and the target', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    owned(state, 'settings').aiCrisisInteractions = 'benign';
    state.civilizations.witness = {
      id: 'witness', name: 'Witness', color: '#888888', isHuman: false, civType: 'generic',
      cities: [], units: [],
      techState: { completed: [], currentResearch: null, researchProgress: 0, researchQueue: [], trackPriorities: {} as any },
      gold: 0, visibility: { tiles: {} }, score: 0,
      diplomacy: createDiplomacyState(['p1', 'killer', 'witness'], 'witness'),
      knownCivilizations: ['p1', 'killer'],
    } as GameState['civilizations'][string];
    void crisisId;

    const next = processCrisisTurn(state).state;

    expect(fixtureValue(next.civilizations.killer).diplomacy.relationships.witness).toBe(4);
    expect(fixtureValue(next.civilizations.witness).diplomacy.relationships.killer).toBe(4);
  });

  it('self-kill (target civ kills its own foe): no reputation change, no event', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'p1',
    });
    owned(state, 'settings').aiCrisisInteractions = 'benign';
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:foe-hunted-by-ally', event => events.push(event));
    void crisisId;

    const next = published(bus, processCrisisTurn(state));

    expect(fixtureValue(next.civilizations.p1).diplomacy.relationships.killer ?? 0).toBe(0);
    expect(events).toHaveLength(0);
  });

  it('AI killer of an AI target: same deltas apply (no humanity special-casing)', () => {
    const { state } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    owned(state.civilizations, 'p1').isHuman = false;
    owned(state, 'settings').aiCrisisInteractions = 'benign';

    const next = processCrisisTurn(state).state;

    expect(fixtureValue(next.civilizations.p1).diplomacy.relationships.killer).toBe(15);
    expect(fixtureValue(next.civilizations.killer).diplomacy.relationships.p1).toBe(15);
  });

  it('produces no reputation change or event when aiCrisisInteractions is explicitly off', () => {
    const { state } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    owned(state, 'settings').aiCrisisInteractions = 'off';
    const bus = new EventBus();
    const events: unknown[] = [];
    bus.on('crisis:foe-hunted-by-ally', event => events.push(event));

    const next = published(bus, processCrisisTurn(state));

    expect(fixtureValue(next.civilizations.p1).diplomacy.relationships.killer ?? 0).toBe(0);
    expect(events).toHaveLength(0);
  });

  it('applies the reputation reward by default now that aiCrisisInteractions defaults to "benign" (#526 MR6 Task 6.4 rollout)', () => {
    const { state } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast', lastHuntKillerCivId: 'killer',
    });
    const next = processCrisisTurn(state).state;
    expect(fixtureValue(next.civilizations.p1).diplomacy.relationships.killer).toBe(15);
  });
});

describe('hunt crisis — resolution, feast, escalation (MR3, continued)', () => {
  it('falls back to the target civ for the feast when no killer was ever attributed', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1,
      huntEntityId: 'unit-99', foeName: 'Test Beast',
    });
    const next = processCrisisTurn(state).state;
    expect(next.activeCrises?.[crisisId]).toBeUndefined();
    expect(fixtureValue(next.civilizations.p1).feastUntilTurn).toBe(state.turn + 5);
  });

  it('stays menacing (not resolved) while the spawned beast is still alive', () => {
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1, huntEntityId: 'unit-alive',
    });
    const alive: GameState = {
      ...state,
      units: {
        'unit-alive': {
          id: 'unit-alive', type: 'beast_boar', owner: BEAST_OWNER, position: { q: -4, r: 0 },
          health: 100, movementPointsLeft: 1, experience: 0,
        } as GameState['units'][string],
      },
    };
    const next = processCrisisTurn(alive).state;
    expect(fixtureValue(next.activeCrises![crisisId]).stage).toBe('menacing');
  });

  it('escalates menacing -> assaulting only on veteran, after 5 turns', () => {
    const aliveUnits = (): GameState['units'] => ({
      'unit-alive': {
        id: 'unit-alive', type: 'beast_boar', owner: BEAST_OWNER, position: { q: -4, r: 0 },
        health: 100, movementPointsLeft: 1, experience: 0,
      } as GameState['units'][string],
    });

    const veteran = makeHuntFixture({
      flavorId: 'beast-awakening', challenge: 'veteran', stage: 'menacing', turnsInStage: 5, huntEntityId: 'unit-alive',
    });
    const veteranState: GameState = { ...veteran.state, units: aliveUnits() };
    const veteranNext = processCrisisTurn(veteranState).state;
    expect(fixtureValue(veteranNext.activeCrises![veteran.crisisId]).stage).toBe('assaulting');

    const standard = makeHuntFixture({
      flavorId: 'beast-awakening', challenge: 'standard', stage: 'menacing', turnsInStage: 5, huntEntityId: 'unit-alive',
    });
    const standardState: GameState = { ...standard.state, units: aliveUnits() };
    const standardNext = processCrisisTurn(standardState).state;
    expect(fixtureValue(standardNext.activeCrises![standard.crisisId]).stage).toBe('menacing');
  });

  it('does not attribute hunt kills to unknown or eliminated civilizations', async () => {
    const { recordHuntKillerIfApplicable, recordHuntCampKillerIfApplicable } = await import('@/systems/hunt-crisis-linkage');
    const { state, crisisId } = makeHuntFixture({
      flavorId: 'beast-awakening', stage: 'menacing', turnsInStage: 1, huntEntityId: 'unit-hunt',
    });
    const eliminatedKillerState: GameState = {
      ...state,
      civilizations: {
        ...state.civilizations,
        killer: { ...fixtureValue(state.civilizations.killer), isEliminated: true },
      },
    };
    expect(recordHuntKillerIfApplicable(eliminatedKillerState, 'unit-hunt', 'beasts', 'killer').activeCrises?.[crisisId]?.lastHuntKillerCivId).toBeUndefined();
    expect(recordHuntKillerIfApplicable(state, 'unit-hunt', 'beasts', 'barbarian').activeCrises?.[crisisId]?.lastHuntKillerCivId).toBeUndefined();
    expect(recordHuntCampKillerIfApplicable(eliminatedKillerState, 'unit-hunt', 'killer').activeCrises?.[crisisId]?.lastHuntKillerCivId).toBeUndefined();
  });
});

describe('#2333 F2: hunt crisis species, pack, Dragon exclusion, and era scaling', () => {
  function techsThroughEra(era: number): string[] {
    return TECH_TREE
      .filter(tech => tech.era <= era && tech.countsForEraAdvancement !== false)
      .map(tech => tech.id);
  }

  function addOceanRingNearCity(state: WorkingState): void {
    const tiles = owned(state.map, 'tiles');
    for (const coord of hexesInRange(CITY_POS, 5)) {
      const dist = hexDistance(coord, CITY_POS);
      if (dist >= 3 && dist <= 5 && coord.q > 0) {
        tiles[hexKey(coord)] = makeTile(coord, { terrain: 'ocean', regionKey: undefined });
      }
    }
  }

  it('kraken-sighting always spawns sea_serpent across seeds and eras (B5)', () => {
    for (const era of [5, 12] as const) {
      for (const turn of [40, 41, 42, 43, 44, 45]) {
        const { state, crisisId } = makeHuntFixture({ flavorId: 'kraken-sighting', era, turn });
        addOceanRingNearCity(state);
        owned(state.civilizations.p1, 'techState').completed = techsThroughEra(era);

        const next = processCrisisTurn(state).state;
        const crisis = fixtureValue(next.activeCrises?.[crisisId]);
        const beast = fixtureValue(next.units[fixtureValue(crisis.huntEntityId)]);
        expect(beast.type, `era ${era} turn ${turn}`).toBe('beast_sea_serpent');
        expect(next.beasts?.lairs[`hunt-lair-${crisisId}`]?.beastId).toBe('sea_serpent');
      }
    }
  });

  it('dire-pack spawns a 3-wolf pack wired to crisis lifecycle, AI hostility, kill credit, and UI labels (B5)', () => {
    const { state, crisisId } = makeHuntFixture({ flavorId: 'dire-pack', era: 3, turn: 40 });
    owned(state.civilizations.p1, 'techState').completed = techsThroughEra(3);

    const spawned = processCrisisTurn(state).state;
    const crisis = fixtureValue(spawned.activeCrises?.[crisisId]);
    const lair = fixtureValue(spawned.beasts?.lairs[`hunt-lair-${crisisId}`]);

    expect(lair.beastId).toBe('dire_wolf');
    expect(lair.unitIds).toHaveLength(3);
    for (const unitId of lair.unitIds) {
      const wolf = fixtureValue(spawned.units[unitId]);
      expect(wolf.type).toBe('beast_wolf');
      expect(wolf.owner).toBe(BEAST_OWNER);
      expect(findHuntFoeNameForUnit(spawned, unitId)).toBe(crisis.foeName);
    }

    // AI hostility includes every wolf in the pack, not just the leader.
    const hostileIds = getOwnHuntFoeUnitIds(spawned, 'p1');
    for (const unitId of lair.unitIds) {
      expect(hostileIds.has(unitId)).toBe(true);
    }

    // Killing only the leader wolf leaves the crisis active while packmates live.
    const [leaderId, secondId, thirdId] = lair.unitIds;
    const { [fixtureValue(leaderId)]: _deadLeader, ...afterFirstKillUnits } = spawned.units;
    const afterFirstKill = processCrisisTurn({ ...spawned, units: afterFirstKillUnits }).state;
    expect(afterFirstKill.activeCrises?.[crisisId]?.stage).toBe('menacing');

    // Killing the last wolf (not the original leader) credits its killer and resolves the crisis.
    const credited = recordHuntKillerIfApplicable(afterFirstKill, fixtureValue(thirdId), BEAST_OWNER, 'killer');
    expect(credited.activeCrises?.[crisisId]?.lastHuntKillerCivId).toBe('killer');
    const {
      [fixtureValue(secondId)]: _deadSecond,
      [fixtureValue(thirdId)]: _deadThird,
      ...afterPackSlainUnits
    } = credited.units;
    const resolved = processCrisisTurn({ ...credited, units: afterPackSlainUnits }).state;
    expect(resolved.activeCrises?.[crisisId]).toBeUndefined();
    expect(resolved.beasts?.lairs[`hunt-lair-${crisisId}`]).toBeUndefined();
  });

  it('beast-awakening never spawns ancient_dragon or naval beasts, and avoids Tier-1 boars in Era 4+ (B6)', () => {
    for (const era of [4, 6] as const) {
      for (const turn of [40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51]) {
        const { state, crisisId } = makeHuntFixture({ flavorId: 'beast-awakening', era, turn });
        owned(state.civilizations.p1, 'techState').completed = techsThroughEra(era);

        const next = processCrisisTurn(state).state;
        const crisis = fixtureValue(next.activeCrises?.[crisisId]);
        const beast = fixtureValue(next.units[fixtureValue(crisis.huntEntityId)]);
        expect(beast.type, `era ${era} turn ${turn}`).not.toBe('beast_dragon');
        expect(beast.type, `era ${era} turn ${turn}`).not.toBe('beast_sea_serpent');
        expect(beast.type, `era ${era} turn ${turn}`).not.toBe('beast_boar');
        expect(beast.type, `era ${era} turn ${turn}`).not.toBe('beast_wolf');
      }
    }
  });

  it('scales hunt foe strength to the target civ era rather than the world leader era (B6)', () => {
    // Era-12 target civ facing Kraken Sighting gets a scaled sea_serpent far stronger than base 38.
    const lateFixture = makeHuntFixture({ flavorId: 'kraken-sighting', era: 12, turn: 80 });
    addOceanRingNearCity(lateFixture.state);
    owned(lateFixture.state.civilizations.p1, 'techState').completed = techsThroughEra(12);
    const lateNext = processCrisisTurn(lateFixture.state).state;
    const lateCrisis = fixtureValue(lateNext.activeCrises?.[lateFixture.crisisId]);
    const lateKraken = fixtureValue(lateNext.units[fixtureValue(lateCrisis.huntEntityId)]);
    expect(getUnitCombatStrength(lateKraken)).toBeGreaterThanOrEqual(66);

    // Behind target civ (Era 3) in an Era-12 world gets a beast scaled to Era 3, not Era 12.
    const behindFixture = makeHuntFixture({ flavorId: 'beast-awakening', era: 12, turn: 80 });
    owned(behindFixture.state.civilizations.p1, 'techState').completed = techsThroughEra(3);
    owned(behindFixture.state.civilizations.killer, 'techState').completed = techsThroughEra(12);
    const behindNext = processCrisisTurn(behindFixture.state).state;
    const behindCrisis = fixtureValue(behindNext.activeCrises?.[behindFixture.crisisId]);
    const behindBeast = fixtureValue(behindNext.units[fixtureValue(behindCrisis.huntEntityId)]);
    expect(getUnitCombatStrength(behindBeast)).toBeLessThanOrEqual(44);
  });
});

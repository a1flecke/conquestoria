import { workingStateOf, type WorkingState } from '@/core/working-state';
import { draftOf, type Draft } from '@/core/types/immutability';
import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createNewGame } from '@/core/game-state';
import type { GameState, LastSeenTilePresentation, ResourceType, UnitType } from '@/core/types';
import {
  buildMajorCivKnownCities,
  buildMajorCivPerceivedUnits,
  buildMajorCivPerception,
  refreshMajorCivIntel,
} from '@/ai/ai-perception';
import { getVisibility } from '@/systems/fog-of-war';
import { RESOURCE_DEFINITIONS } from '@/systems/resource-definitions';
import { getTrustedLastSeenSnapshots } from '@/systems/viewer-military-intel';
import { getUnitUnlockTech } from '@/systems/tech-unlock-index';
import { TECH_TREE } from '@/systems/tech-definitions';
import { TRAINABLE_UNITS } from '@/systems/city-system';
import { buildDiplomaticStrengthEstimates, estimatePerceivedCivStrength } from '@/systems/diplomatic-strength';
import { hexKey } from '@/systems/hex-utils';
import { createUnit } from '@/systems/unit-lifecycle';
import { foundCity } from '@/systems/city-lifecycle';
import {
  createEspionageCivState,
  createSpyFromUnit,
  setDisguise,
} from '@/systems/espionage-system';
import { owned } from '../helpers/owned-state';

const ACTOR = 'ai-1';
const RIVAL = 'player';
const OBSERVED = { q: 8, r: 4 };

function makeSnapshot(
  state: GameState,
  overrides: Partial<Draft<LastSeenTilePresentation>> = {},
): Draft<LastSeenTilePresentation> {
  const tile = state.map.tiles[hexKey(OBSERVED)];
  return {
    coord: { ...OBSERVED },
    terrain: fixtureValue(tile).terrain,
    elevation: fixtureValue(tile).elevation,
    resource: fixtureValue(tile).resource,
    improvement: fixtureValue(tile).improvement,
    improvementTurnsLeft: fixtureValue(tile).improvementTurnsLeft,
    owner: fixtureValue(tile).owner,
    hasRiver: fixtureValue(tile).hasRiver,
    wonder: fixtureValue(tile).wonder,
    observedTurn: state.turn - 2,
    source: 'observed',
    ...overrides,
  };
}

function makePerceptionState(): WorkingState {
  const state = createNewGame(undefined, 'ai-perception', 'small');
  state.turn = 10;
  owned(state.civilizations, ACTOR).knownCivilizations = [RIVAL];
  owned(owned(state.civilizations, ACTOR), 'visibility').tiles = {};
  owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen = {};
  owned(owned(state.civilizations, RIVAL), 'techState').completed = [];
  return state;
}

function addRivalUnit(state: WorkingState, type: UnitType, position = OBSERVED) {
  const unit = createUnit(type, RIVAL, position, state.idCounters);
  unit.id = `${RIVAL}-${type}`;
  state.units[unit.id] = unit;
  if (!fixtureValue(state.civilizations[RIVAL]).units.includes(unit.id)) {
    owned(state.civilizations, RIVAL).units.push(unit.id);
  }
  return unit;
}

/**
 * #1604 — `requiredEraForUnit` used `TECH_TREE.find(tech => tech.unlocksUnits?.includes(type))`, one 400-entry scan
 * per observed unit type per contacted civilization, twice. The accessor it now calls is a memoized reverse index;
 * this pins it to the expression it replaced for every trainable unit type.
 */
describe('unit unlock era lookup (#1604)', () => {
  it('matches the linear scan it replaced, first match included', () => {
    for (const unit of TRAINABLE_UNITS) {
      const scanned = TECH_TREE.find(tech => tech.unlocksUnits?.includes(unit.type));
      expect(getUnitUnlockTech(unit.type)?.id, unit.type).toBe(scanned?.id);
    }
  });

  it('returns undefined for a type no technology unlocks', () => {
    // `beast_wolf` is spawned by `beast-system.ts`, never unlocked by a technology (see `.claude/rules/game-systems.md`).
    expect(getUnitUnlockTech('beast_wolf')).toBeUndefined();
  });
});

describe('major-civilization perception', () => {
  it.each([false, true])('remembers the newest sighting regardless of tile insertion order (reversed %s)', reverse => {
    const state = makePerceptionState();
    const tank = addRivalUnit(state, 'tank', { q: 15, r: 4 });
    const positions = [OBSERVED, { q: 9, r: 4 }];
    const sightings = positions.map((coord, i) => makeSnapshot(state, {
      coord, observedTurn: 7 + i, units: [{ ...tank, healthBand: i ? 'damaged' : 'healthy' }],
    }));
    for (const sighting of reverse ? sightings.reverse() : sightings) {
      const key = hexKey(sighting.coord);
      owned(owned(state.civilizations, ACTOR), 'visibility').tiles[key] = 'fog';
      owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![key] = draftOf(sighting);
    }
    const project = () => buildMajorCivPerception(state, ACTOR).units.filter(u => u.id === tank.id);
    expect(project()).toMatchObject([{ position: positions[1], lastSeenTurn: 8, healthBand: 'damaged' }]);
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(tank.position)] = 'visible';
    expect(project()).toMatchObject([{ position: tank.position, confidence: 'visible' }]);
    tank.owner = ACTOR;
    expect(project()).toEqual([]);
  });
  it('does not expose live hidden coordinates through a remembered target', () => {
    const state = makePerceptionState();
    const tank = addRivalUnit(state, 'tank', { q: 12, r: 4 });
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = makeSnapshot(state, {
      units: [{
        id: tank.id,
        type: 'tank',
        owner: RIVAL,
        healthBand: 'healthy',
      }],
    });

    const facts = buildMajorCivPerception(state, ACTOR);
    const remembered = facts.units.find(unit => unit.id === tank.id);

    expect(remembered).toMatchObject({
      confidence: 'remembered',
      position: OBSERVED,
      lastSeenTurn: 8,
    });
    expect(remembered?.position).not.toEqual(tank.position);
  });

  it('omits unmet civilizations even when their live state exists', () => {
    const state = makePerceptionState();
    owned(state.civilizations, ACTOR).knownCivilizations = [];
    addRivalUnit(state, 'tank');

    const facts = buildMajorCivPerception(state, ACTOR);

    expect(facts.knownCivIds).not.toContain(RIVAL);
    expect(facts.units.some(unit => unit.owner === RIVAL)).toBe(false);
    expect(facts.knownCities.some(city => city.owner === RIVAL)).toBe(false);
  });

  it('uses sight and trusted memory for city-state targets', () => {
    const state = makePerceptionState();
    const minor = owned(state.minorCivs, fixtureValue(Object.values(state.minorCivs).find(entry => !entry.isDestroyed)).id);
    const city = owned(state.cities, minor.cityId);
    const guard = createUnit('warrior', minor.id, fixtureValue(city).position, state.idCounters);
    state.units[guard.id] = guard;
    minor.units.push(guard.id);
    const key = hexKey(fixtureValue(city).position);
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const target = () => buildMajorCivPerception(state, ACTOR).cityStateIntel.cities.find(entry => entry.id === fixtureValue(city).id);

    expect(target()).toBeUndefined();
    visibility.tiles[key] = 'visible';
    expect(target()).toMatchObject({ owner: minor.id, position: fixtureValue(city).position, confidence: 'visible' });
    const observed = buildMajorCivPerception(state, ACTOR);
    expect(observed.cityStateIntel.units).toContainEqual(expect.objectContaining({ id: guard.id, confidence: 'visible' }));
    expect(observed.knownCities.some(entry => entry.id === fixtureValue(city).id)).toBe(false);

    visibility.tiles[key] = 'fog';
    expect(target()).toBeUndefined();
    fixtureValue(city).buildings.push('walls');
    visibility.lastSeen![key] = makeSnapshot(state, {
      coord: fixtureValue(city).position,
      city: { id: fixtureValue(city).id, owner: minor.id, name: fixtureValue(city).name, population: fixtureValue(city).population, defense: 'open', hpBand: 'healthy' },
    });
    expect(target()).toMatchObject({ confidence: 'remembered', defense: 'open' });
  });

  it('perceives visible always-hostile world units without diplomatic contact', () => {
    const state = makePerceptionState();
    const barbarian = createUnit('warrior', 'barbarian', OBSERVED, state.idCounters);
    barbarian.id = 'visible-barbarian';
    state.units[barbarian.id] = barbarian;
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'visible';

    const facts = buildMajorCivPerception(state, ACTOR);

    expect(facts.units).toContainEqual(expect.objectContaining({
      id: barbarian.id,
      owner: 'barbarian',
      confidence: 'visible',
    }));
  });

  it('represents contacted but unlocated rivals as rumors without exact coordinates', () => {
    const state = makePerceptionState();

    const facts = buildMajorCivPerception(state, ACTOR);
    const rumor = facts.knownCities.find(city => city.owner === RIVAL);

    expect(rumor).toMatchObject({
      owner: RIVAL,
      position: null,
      confidence: 'rumored',
      observedTurn: null,
    });
    expect(rumor?.id).not.toBe(fixtureValue(state.civilizations[RIVAL]).cities[0]);
  });

  it('retains a charted major city after its military details and garrison sighting expire', () => {
    const state = makePerceptionState();
    const guard = addRivalUnit(state, 'tank');
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const key = hexKey(OBSERVED);
    visibility.tiles[key] = 'fog';
    visibility.lastSeen![key] = makeSnapshot(state, {
      observedTurn: state.turn - 7,
      city: { id: 'charted-harbor', owner: RIVAL, name: 'Harbor', population: 4, defense: 'fortified', hpBand: 'damaged' },
      units: [{ id: guard.id, owner: RIVAL, type: guard.type, healthBand: 'healthy' }],
    });

    const perception = buildMajorCivPerception(state, ACTOR);

    expect(perception.knownCities.find(city => city.id === 'charted-harbor')).toEqual({
      id: 'charted-harbor', owner: RIVAL, position: OBSERVED,
      confidence: 'remembered', observedTurn: state.turn - 7,
    });
    expect(perception.units.some(unit => unit.id === guard.id)).toBe(false);

    visibility.tiles[key] = 'visible';
    expect(buildMajorCivPerception(state, ACTOR).knownCities.some(city => city.id === 'charted-harbor')).toBe(false);
  });

  it('expires remembered units after six rounds and ignores untrusted legacy snapshots', () => {
    const state = makePerceptionState();
    const tank = addRivalUnit(state, 'tank', { q: 12, r: 4 });
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = makeSnapshot(state, {
      observedTurn: state.turn - 7,
      units: [{ id: tank.id, type: tank.type, owner: RIVAL, healthBand: 'healthy' }],
    });
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen!['7,4'] = makeSnapshot(state, {
      coord: { q: 7, r: 4 },
      observedTurn: undefined,
      source: 'legacy-reconstructed',
      units: [{ id: 'legacy-unit', type: 'warrior', owner: RIVAL, healthBand: 'healthy' }],
    });

    const facts = buildMajorCivPerception(state, ACTOR);

    expect(facts.units.find(unit => unit.id === tank.id)).toBeUndefined();
    expect(facts.units.find(unit => unit.id === 'legacy-unit')).toBeUndefined();
  });

  it('does not treat a snapshot attached to an unexplored tile as earned memory', () => {
    const state = makePerceptionState();
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'unexplored';
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = makeSnapshot(state, {
      units: [{
        id: 'unearned-tank',
        type: 'tank',
        owner: RIVAL,
        healthBand: 'healthy',
      }],
    });

    const facts = buildMajorCivPerception(state, ACTOR);

    expect(facts.units.find(unit => unit.id === 'unearned-tank')).toBeUndefined();
  });

  it('ignores malformed remembered-unit data from an untrusted save', () => {
    const state = makePerceptionState();
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    const snapshot = makeSnapshot(state);
    (snapshot as unknown as { units: unknown }).units = {
      id: 'not-an-array',
    };
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = draftOf(snapshot);

    expect(() => buildMajorCivPerception(state, ACTOR)).not.toThrow();
    expect(buildMajorCivPerception(state, ACTOR).units).toEqual([]);
  });

  it('keeps only structurally valid remembered units from save data', () => {
    const state = makePerceptionState();
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    const snapshot = makeSnapshot(state);
    (snapshot as unknown as { units: unknown }).units = [
      null,
      { id: 7, owner: RIVAL, type: 'tank', healthBand: 'healthy' },
      { id: 'bad-type', owner: RIVAL, type: 'teleporter', healthBand: 'healthy' },
      { id: 'bad-health', owner: RIVAL, type: 'tank', healthBand: 'fine' },
      { id: 'valid', owner: RIVAL, type: 'tank', healthBand: 'damaged' },
    ];
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = draftOf(snapshot);

    expect(buildMajorCivPerception(state, ACTOR).units).toEqual([
      expect.objectContaining({ id: 'valid', type: 'tank', healthBand: 'damaged' }),
    ]);
  });

  it('keeps own cities and units exact while returning defensive copies', () => {
    const state = makePerceptionState();
    const templateCity = Object.values(state.cities)[0];
    const ownCity = draftOf(fixtureValue(templateCity));
    ownCity.id = 'ai-perception-city';
    ownCity.owner = ACTOR;
    state.cities[ownCity.id] = ownCity;
    owned(state.civilizations, ACTOR).cities.push(ownCity.id);

    const facts = buildMajorCivPerception(state, ACTOR);
    const ownUnit = facts.ownUnits[0];

    expect(ownUnit).toBeDefined();
    expect(ownUnit).not.toBe(state.units[fixtureValue(ownUnit).id]);
    expect(facts.ownCities[0]).toEqual(ownCity);
    expect(facts.ownCities[0]).not.toBe(ownCity);
  });

  it('rejects stale cross-owner IDs from the actor roster', () => {
    const state = makePerceptionState();
    const rivalUnit = addRivalUnit(state, 'tank');
    owned(state.civilizations, ACTOR).units.push(rivalUnit.id);

    const facts = buildMajorCivPerception(state, ACTOR);

    expect(facts.ownUnits.some(unit => unit.id === rivalUnit.id)).toBe(false);
  });

  it('does not count a live hidden tank as exact military strength', () => {
    const state = makePerceptionState();
    addRivalUnit(state, 'tank', { q: 12, r: 4 });

    const perception = buildMajorCivPerception(state, ACTOR);
    const strength = estimatePerceivedCivStrength(perception, RIVAL, state.era);

    expect(strength.exactVisible).toBe(0);
    expect(strength.remembered).toBe(0);
    expect(strength.uncertaintyUpper).toBeGreaterThan(0);
  });

  it('uses the viewer-facing disguise for a currently visible spy', () => {
    const state = makePerceptionState();
    const spyUnit = addRivalUnit(state, 'spy_scout');
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(spyUnit.position)] = 'visible';
    const created = createSpyFromUnit(
      createEspionageCivState(),
      spyUnit.id,
      RIVAL,
      'spy_scout',
      'perception-disguise',
    );
    state.espionage = {
      [RIVAL]: setDisguise(created.state, spyUnit.id, 'warrior'),
    };

    const perceived = buildMajorCivPerception(state, ACTOR)
      .units.find(unit => unit.id === spyUnit.id);

    expect(perceived).toMatchObject({ owner: RIVAL, type: 'warrior' });
    expect(perceived?.type).not.toBe('spy_scout');
  });

  it('counts every visible combat role symmetrically instead of filtering rivals to warriors', () => {
    const state = makePerceptionState();
    const tank = addRivalUnit(state, 'tank');
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(tank.position)] = 'visible';
    const perception = buildMajorCivPerception(state, ACTOR);

    const estimates = buildDiplomaticStrengthEstimates(perception, state.era);

    expect(fixtureValue(estimates.others[RIVAL]).exactVisible).toBeGreaterThan(40);
    expect(estimates.self.midpoint).toBeGreaterThanOrEqual(0);
  });

  it('infers capabilities from observed units without exposing hidden technology', () => {
    const state = makePerceptionState();
    state.era = 8;
    owned(owned(state.civilizations, RIVAL), 'techState').completed = ['cyber-warfare', 'jet-aviation'];
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = makeSnapshot(state, {
      units: [{
        id: 'observed-rifle',
        type: 'rifleman',
        owner: RIVAL,
        healthBand: 'healthy',
      }],
    });
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';

    const capabilities = buildMajorCivPerception(state, ACTOR)
      .knownOpponentCapabilities[RIVAL];

    expect(fixtureValue(capabilities).observedUnitTypes).toEqual(['rifleman']);
    expect(fixtureValue(capabilities).inferredEraMin).toBeGreaterThan(1);
    expect(fixtureValue(capabilities).inferredEraMax).toBe(8);
    expect(JSON.stringify(capabilities)).not.toContain('cyber-warfare');
    expect(JSON.stringify(capabilities)).not.toContain('jet-aviation');
  });

  it('never reports an inferred maximum era below observed capability', () => {
    const state = makePerceptionState();
    state.era = 1;
    owned(owned(state.civilizations, ACTOR), 'visibility').lastSeen![hexKey(OBSERVED)] = makeSnapshot(state, {
      units: [{
        id: 'observed-jet',
        type: 'jet_fighter',
        owner: RIVAL,
        healthBand: 'healthy',
      }],
    });
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';

    const capabilities = buildMajorCivPerception(state, ACTOR)
      .knownOpponentCapabilities[RIVAL];

    expect(fixtureValue(capabilities).inferredEraMax).toBeGreaterThanOrEqual(fixtureValue(capabilities).inferredEraMin);
  });

  it('refreshes intel immutably and preserves a last-known position after sight is lost', () => {
    const state = makePerceptionState();
    const tank = addRivalUnit(state, 'tank');
    owned(owned(state.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'visible';

    const refreshed = workingStateOf(refreshMajorCivIntel(state, ACTOR));
    expect(fixtureValue(state.civilizations[ACTOR]).visibility.lastSeen?.[hexKey(OBSERVED)]).toBeUndefined();

    refreshed.turn += 1;
    owned(owned(refreshed.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    owned(refreshed.units, tank.id).position = { q: 12, r: 4 };
    const remembered = buildMajorCivPerception(refreshed, ACTOR)
      .units.find(unit => unit.id === tank.id);

    expect(remembered).toMatchObject({
      position: OBSERVED,
      confidence: 'remembered',
      lastSeenTurn: 10,
    });
  });

  /**
   * #1934: the submarine check asks only for the units the civ knows of. The units-only builder must return exactly
   * the full perception's `units`: met rivals, hostile world units, remembered sightings, and never a city-state
   * unit, which the full perception collects for its city-state intel and then filters out.
   */
  it('builds exactly the full perception units without the rest of the perception', () => {
    const state = makePerceptionState();
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const tank = addRivalUnit(state, 'tank');
    visibility.tiles[hexKey(OBSERVED)] = 'visible';
    const remembered = workingStateOf(refreshMajorCivIntel(state, ACTOR));
    remembered.turn += 1;
    owned(owned(remembered.civilizations, ACTOR), 'visibility').tiles[hexKey(OBSERVED)] = 'fog';
    owned(remembered.units, tank.id).position = { q: 12, r: 4 };
    const archer = createUnit('archer', RIVAL, { q: 3, r: 3 }, remembered.idCounters);
    archer.id = `${RIVAL}-archer`;
    remembered.units[archer.id] = archer;
    owned(remembered.civilizations, RIVAL).units.push(archer.id);
    owned(owned(remembered.civilizations, ACTOR), 'visibility').tiles[hexKey(archer.position)] = 'visible';
    const barbarian = createUnit('warrior', 'barbarian', { q: 5, r: 6 }, remembered.idCounters);
    barbarian.id = 'visible-barbarian';
    remembered.units[barbarian.id] = barbarian;
    owned(owned(remembered.civilizations, ACTOR), 'visibility').tiles[hexKey(barbarian.position)] = 'visible';
    const minor = owned(remembered.minorCivs, fixtureValue(Object.values(remembered.minorCivs).find(entry => !entry.isDestroyed)).id);
    const city = remembered.cities[minor.cityId];
    const guard = createUnit('warrior', minor.id, fixtureValue(city).position, remembered.idCounters);
    remembered.units[guard.id] = guard;
    minor.units.push(guard.id);
    owned(owned(remembered.civilizations, ACTOR), 'visibility').tiles[hexKey(fixtureValue(city).position)] = 'visible';

    const full = buildMajorCivPerception(remembered, ACTOR);
    expect(full.cityStateIntel.units.map(unit => unit.id)).toContain(guard.id);
    expect(full.units.map(unit => unit.id)).toEqual(
      expect.arrayContaining([tank.id, archer.id, barbarian.id]),
    );
    expect(buildMajorCivPerceivedUnits(remembered, ACTOR)).toEqual(full.units);
    expect(() => buildMajorCivPerceivedUnits(remembered, 'nobody')).toThrow();
  });
});

/**
 * #1934: the verbatim resource pass `buildMajorCivPerception` used before it indexed remembered positions: a
 * `findIndex` over every remembered resource for each visible resource tile, then a sort on `hexKey(position)`.
 */
function referenceKnownResources(state: GameState, actorId: string) {
  const actor = state.civilizations[actorId]!;
  const knownTypes = new Set<string>(RESOURCE_DEFINITIONS.map(definition => definition.id));
  const remembered = new Map<string, ReturnType<typeof buildMajorCivPerception>['knownResources'][number]>();
  for (const { key, snapshot } of getTrustedLastSeenSnapshots(state, actorId)) {
    if (snapshot.resource !== null && knownTypes.has(snapshot.resource)) {
      remembered.set(key, {
        resource: snapshot.resource as ResourceType,
        position: { q: snapshot.coord.q, r: snapshot.coord.r },
        owner: snapshot.owner,
        confidence: 'remembered',
        observedTurn: snapshot.observedTurn,
      });
    }
  }
  const known = [...remembered.values()];
  for (const [key, tile] of Object.entries(state.map.tiles)) {
    if (tile.resource === null || !knownTypes.has(tile.resource) || getVisibility(actor.visibility, tile.coord) !== 'visible') {
      continue;
    }
    const visible = {
      resource: tile.resource as ResourceType,
      position: { q: tile.coord.q, r: tile.coord.r },
      owner: tile.owner,
      confidence: 'visible' as const,
      observedTurn: state.turn,
    };
    const index = known.findIndex(resource => hexKey(resource.position) === key);
    if (index >= 0) known[index] = visible;
    else known.push(visible);
  }
  known.sort((left, right) => hexKey(left.position).localeCompare(hexKey(right.position)));
  return known;
}

describe('perception parts built on their own (#1934)', () => {
  it('knows the same resources as the scan it replaced: remembered, visible, and remembered then seen again', () => {
    const state = makePerceptionState();
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const resourceKeys = Object.keys(state.map.tiles).filter(key => state.map.tiles[key]!.resource !== null).slice(0, 8);
    expect(resourceKeys.length).toBe(8);
    resourceKeys.forEach((key, index) => {
      const tile = state.map.tiles[key]!;
      // Even tiles are visible now; tiles 1-4 also hold a trusted memory (2 and 4 are visible and remembered).
      visibility.tiles[key] = index % 2 === 0 ? 'visible' : 'fog';
      if (index >= 1 && index <= 4) {
        visibility.lastSeen![key] = {
          coord: { ...tile.coord },
          terrain: tile.terrain,
          elevation: tile.elevation,
          resource: tile.resource,
          improvement: tile.improvement,
          improvementTurnsLeft: tile.improvementTurnsLeft,
          owner: tile.owner,
          hasRiver: tile.hasRiver,
          wonder: tile.wonder,
          observedTurn: state.turn - 3,
          source: 'observed',
        };
      }
    });

    const known = buildMajorCivPerception(state, ACTOR).knownResources;

    expect(known.map(resource => resource.confidence)).toEqual(expect.arrayContaining(['visible', 'remembered']));
    expect(known).toEqual(referenceKnownResources(state, ACTOR));
  });

  it('replaces a remembered resource exactly as the scan did when a tile key and its coordinate disagree', () => {
    // Well-formed state never pairs a visible tile with a trusted memory (memories are only trusted on fog), so the
    // scan's replacement only runs for a tile whose map key names another hex than its own coordinate.
    const state = makePerceptionState();
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const [remembered, seen, alsoSeen] = Object.keys(state.map.tiles)
      .filter(key => state.map.tiles[key]!.resource !== null).slice(0, 3);
    const rememberedTile = state.map.tiles[remembered!]!;
    visibility.tiles[remembered!] = 'fog';
    visibility.lastSeen![remembered!] = {
      coord: { ...rememberedTile.coord },
      terrain: rememberedTile.terrain,
      elevation: rememberedTile.elevation,
      resource: rememberedTile.resource,
      improvement: rememberedTile.improvement,
      improvementTurnsLeft: rememberedTile.improvementTurnsLeft,
      owner: rememberedTile.owner,
      hasRiver: rememberedTile.hasRiver,
      wonder: rememberedTile.wonder,
      observedTurn: state.turn - 1,
      source: 'observed',
    };
    visibility.tiles[seen!] = 'visible';
    visibility.tiles[alsoSeen!] = 'visible';
    // The remembered hex's map entry now claims the coordinate of a visible hex.
    owned(state, 'map').tiles[remembered!] = { ...draftOf(rememberedTile), coord: { ...state.map.tiles[seen!]!.coord } };

    const known = buildMajorCivPerception(state, ACTOR).knownResources;

    expect(known.some(resource => resource.confidence === 'remembered')).toBe(false);
    expect(known).toEqual(referenceKnownResources(state, ACTOR));
  });

  it('builds exactly the full perception known cities without the rest of the perception', () => {
    const state = makePerceptionState();
    const visibility = owned(owned(state.civilizations, ACTOR), 'visibility');
    const rivalCapital = foundCity(RIVAL, { q: 12, r: 4 }, state.map, state.idCounters);
    state.cities[rivalCapital.id] = rivalCapital;
    owned(state.civilizations, RIVAL).cities.push(rivalCapital.id);
    visibility.tiles[hexKey(rivalCapital.position)] = 'visible';
    const minor = Object.values(state.minorCivs).find(entry => !entry.isDestroyed)!;
    visibility.tiles[hexKey(state.cities[minor.cityId]!.position)] = 'visible';
    const seen = refreshMajorCivIntel(state, ACTOR);

    const full = buildMajorCivPerception(seen, ACTOR);

    expect(full.knownCities.length).toBeGreaterThan(0);
    expect(full.cityStateIntel.cities.length).toBeGreaterThan(0);
    expect(buildMajorCivKnownCities(seen, ACTOR)).toEqual(full.knownCities);
    expect(() => buildMajorCivKnownCities(seen, 'nobody')).toThrow();
  });
});

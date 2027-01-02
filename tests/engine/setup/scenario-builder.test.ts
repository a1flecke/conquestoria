import { owned } from '../../helpers/owned-state';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { buildScenario } from '@/engine/setup/scenario-builder';
import { buildDevScenario } from '@/engine/setup/dev-scenario-builder';
import { ScenarioError, type ScenarioDefinition, type ScenarioStep } from '@/engine/setup/scenario-types';
import { hexKey } from '@/kernel/hex-utils';
import { getBlockingMapEntityAt } from '@/domain/units/movement-legality.queries';
import { getFreightCourseForViewer } from '@/application/view-models/tile-presentation';
import type { GameState } from '@/core/types';
import { EventBus } from '@/kernel/event-bus';
import { applyCapitalOffer, getCapitalComparison } from '@/engine/setup/scenario-steps/freight-capital';
import { SCENARIOS } from '@/engine/setup/scenarios';
import { getEntitledTradeDestinations } from '@/domain/economy/commerce-projection.queries';
import { establishTradeRoute } from '@/domain/economy/trade-route-contract.queries';
import { getCoastStudySite, type FreightCoast } from '@/engine/setup/scenario-steps/freight-study-sites';
import { processTurn } from '@/engine/turn/turn-manager';
import { normalizeLoadedState } from '@/engine/persistence/save-state-normalization';
import { simTimeout } from '../../helpers/sim-timeout';

// playthroughId is deliberately unique per build (see GameState field docs in
// core/types.ts -- it disambiguates separate playthroughs sharing the same
// seed for save-slot bookkeeping) and so must stay excluded here. gameId is
// no longer excluded: it's now a pure function of the seed string, so two
// buildScenario calls with the same seed must produce the same gameId too --
// asserted directly below as a determinism regression, not just tolerated.
function withoutPlaythroughId(state: ReturnType<typeof buildScenario>) {
  const { playthroughId, ...rest } = state;
  return rest;
}

const soloBase: ScenarioDefinition['base'] = {
  kind: 'solo',
  config: { civType: 'generic', mapSize: 'small', opponentCount: 1, gameTitle: 'Determinism Check' },
};

describe('authored scenario starts (#2332 S3)', () => {
  const city = { q: 4, r: 4 };
  const defender = { q: 5, r: 4 };
  const rival = { q: 16, r: 10 };
  const definition: ScenarioDefinition = {
    name: 'authored-start',
    description: 'A city defended by a scout faces a rival settler across the map.',
    seed: 'authored-start',
    base: soloBase,
    steps: [
      { kind: 'clear-starting-units' },
      { kind: 'terrain-region', min: city, max: { q: 5, r: 5 }, terrain: 'plains' },
      { kind: 'terrain', position: rival, terrain: 'plains' },
      { kind: 'city', civId: 'player', position: city },
      { kind: 'unit', civId: 'player', type: 'scout', position: defender },
      { kind: 'unit', civId: 'ai-1', type: 'settler', position: rival },
    ],
  };

  it('replaces starting units and their map knowledge with the deterministic authored position', () => {
    const generated = buildScenario({ ...definition, steps: [] });
    const state = buildScenario(definition);
    const player = fixtureValue(state.civilizations.player);
    const opponent = fixtureValue(state.civilizations['ai-1']);
    expect([...player.units, ...opponent.units].map(id => state.units[id])).toEqual([
      expect.objectContaining({ owner: 'player', type: 'scout', position: defender }),
      expect.objectContaining({ owner: 'ai-1', type: 'settler', position: rival }),
    ]);
    expect(player.units).toHaveLength(1);
    expect(opponent.units).toHaveLength(1);
    for (const civ of Object.values(generated.civilizations)) {
      expect(civ.units.every(id => !state.units[id])).toBe(true);
    }
    expect(player.cities.map(id => state.cities[id])).toEqual([expect.objectContaining({ owner: 'player', position: city })]);
    for (const key of ['4,4', '5,4', '4,5', '5,5']) {
      expect(state.map.tiles[key]?.terrain).toBe('plains');
    }
    expect(player.visibility.tiles[hexKey(city)]).toBe('visible');
    expect(player.visibility.tiles[hexKey(rival)]).toBeUndefined();
    expect(opponent.visibility.tiles[hexKey(city)]).toBeUndefined();
    expect(Object.keys(fixtureValue(generated.civilizations.player).visibility.tiles)
      .some(key => player.visibility.tiles[key] === undefined)).toBe(true);
    expect(withoutPlaythroughId(buildScenario(definition))).toEqual(withoutPlaythroughId(state));
  });

  it('rejects an invalid region and a later terrain edit that strands an authored unit', () => {
    const invalidRegion: ScenarioStep = {
      kind: 'terrain-region', min: city, max: { q: 99999, r: 99999 }, terrain: 'plains',
    };
    expect(() => buildScenario({ ...definition, steps: [...definition.steps, invalidRegion] }))
      .toThrow('Invalid terrain region');
    const flood: ScenarioStep = { kind: 'terrain', position: defender, terrain: 'ocean' };
    expect(() => buildScenario({ ...definition, steps: [...definition.steps, flood] }))
      .toThrow(/step 7 \(terrain\).*Illegal authored unit placement at 5,4/);
  });

  it('reports the city-state spacing violation before a later step can fail', () => {
    const tooClose = { q: 6, r: 5 };
    expect(() => buildScenario({
      ...definition,
      steps: [
        { kind: 'clear-starting-units' },
        { kind: 'terrain', position: tooClose, terrain: 'plains' },
        { kind: 'city', civId: 'player', position: tooClose },
        { kind: 'unit', civId: 'later-error', type: 'scout', position: defender },
      ],
    })).toThrow(/step 3 \(city\).*6,5.*too close to Zanzibar \(distance 1\)/);
  });

  it('rejects terrain edits that invalidate a generated city-state', () => {
    const generated = buildScenario({ ...definition, steps: [] });
    const cityState = fixtureValue(Object.values(generated.cities).find(candidate => candidate.name === 'Zanzibar'));
    expect(() => buildScenario({
      ...definition,
      steps: [
        { kind: 'clear-starting-units' },
        { kind: 'terrain', position: cityState.position, terrain: 'ocean' },
      ],
    })).toThrow(/step 2 \(terrain\).*Zanzibar's city centre/);
  });
});

describe('buildScenario', () => {
  it.each([
    { coast: '01', currentRounds: undefined, openRounds: 17, gate: '23,10' },
    { coast: '08', currentRounds: 18, openRounds: 17, gate: '22,18' },
  ] as const)('surveys coast $coast before assigning the trader', ({ coast, currentRounds, openRounds, gate }) => {
    const name = `freight-coast-${coast}`;
    const site = getCoastStudySite(coast satisfies FreightCoast);
    const definition = SCENARIOS[name];
    expect(definition, 'the named coast is playable through the scenario loader').toBeDefined();
    const state = buildDevScenario(fixtureValue(definition));
    const viewer = state.currentPlayer;
    const project = state.freightProject!;
    const trader = Object.values(state.units).find(unit => unit.owner === viewer && unit.type === 'naval_trader')!;
    const home = state.cities[project.homeCityId]!;
    expect(home.productionQueue).toEqual([]);
    expect(trader.committedToRouteId).toBeUndefined();
    expect(fixtureValue(state.civilizations[viewer]).cities.length).toBeGreaterThan(1);
    const options = { originCityId: home.id };
    const destinations = () => getEntitledTradeDestinations(state, viewer, trader.id, options);
    const comparison = getCapitalComparison(state, viewer, site);
    expect(comparison).toMatchObject({ openRounds, passageKnown: true, passageOpened: false });
    expect(comparison?.currentRounds).toBe(currentRounds);
    const supplier = Object.values(state.cities).find(city => city.name === comparison?.coalSupplierName)!;
    expect(destinations().find(row => row.cityId === supplier.id)?.eligible).toBe(currentRounds !== undefined);
    const fog = structuredClone(state);
    delete owned(owned(fog.civilizations, viewer), 'visibility').tiles[gate];
    expect(getCapitalComparison(fog, viewer, site)?.passage).toBeUndefined();
    const offer = comparison!.passage!;
    const bus = new EventBus();
    const opened = applyCapitalOffer(state, viewer, offer, bus, site);
    if (!opened.ok) throw new Error(opened.message);
    expect(fixtureValue(opened.state.map.tiles[gate]).freightPassage?.open).toBe(true);
    expect(fixtureValue(opened.state.civilizations[viewer]).gold).toBe(fixtureValue(state.civilizations[viewer]).gold - offer.cost);
    expect(fixtureValue(opened.state.cities[home.id]).productionQueue).toEqual(home.productionQueue);
    expect(applyCapitalOffer(opened.state, viewer, offer, bus, site).ok).toBe(false);
    expect(getEntitledTradeDestinations(opened.state, viewer, trader.id, options)
      .find(row => row.cityId === supplier.id)?.eligible).toBe(true);
    const route = establishTradeRoute(opened.state, {
      ...options, actingCivId: viewer, caravanUnitId: trader.id, toCityId: supplier.id,
      procurement: { orders: [{ goodId: project.goodId, targetQuantity: 10, maxUnitPrice: 100 }] },
    });
    if (!route.ok) throw new Error(route.reason);
    if (name === 'freight-coast-01') expect(getFreightCourseForViewer(route.state, viewer)?.points.map(hexKey)).toContain(gate);
    expect(route.state.gameOver).toBe(false);
    if (coast !== '01') return;
    let live: GameState = normalizeLoadedState(route.state);
    for (let round = 1; round <= openRounds; round++) {
      live = processTurn(live, bus);
      expect(live.units[trader.id]?.committedToRouteId, `trade remains active on turn ${live.turn}`).toBe(route.route.id);
    }
    expect(live.freightProject?.firstDelivery).toEqual({ round: live.turn - 1, quantity: 5, supplierCityId: supplier.id });
    expect(live.freightProject?.firstFueledRound).toBeUndefined();
    live = processTurn(live, bus);
    expect(live.freightProject?.firstFueledRound).toBe(live.turn - 1);
  }, simTimeout(2500));

  it('shows why a moved Naval Trader blocks the first passage offer and how to find it', () => {
    const state = buildDevScenario(SCENARIOS['freight-coast-01']!);
    const site = getCoastStudySite('01');
    const viewer = state.currentPlayer;
    expect(getCapitalComparison(state, viewer, site)?.passage).toBeDefined();
    owned(state.units, site.trader).hasActed = true;
    const comparison = getCapitalComparison(state, viewer, site);
    expect(comparison?.freeGold).toBeGreaterThan(site.passageCost);
    expect(comparison?.passage).toBeUndefined();
    expect(comparison?.passageBlocker).toBe('unit-unavailable');
    expect(comparison?.traderPosition).toEqual(fixtureValue(state.units[site.trader]).position);
  });

  it('charts the coast detour for a naval route with no coal order', () => {
    const state = buildDevScenario(SCENARIOS['freight-coast-08']!);
    const site = getCoastStudySite('08');
    const viewer = state.currentPlayer;
    const result = establishTradeRoute(state, {
      actingCivId: viewer, caravanUnitId: site.trader, originCityId: site.west, toCityId: site.supplier,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.route.procurement).toBeUndefined();
    const course = getFreightCourseForViewer(result.state, viewer);
    expect(course?.routeId).toBe(result.route.id);
    expect(course?.points.length).toBeGreaterThan(2);
    expect(course?.points.map(hexKey)).not.toContain(hexKey(site.passage));
  });

  it.each(['freight-strait-a', 'freight-strait-b'])('charts the known coal course on %s', name => {
    const state = buildDevScenario(SCENARIOS[name]!);
    const viewer = state.currentPlayer;
    const closed = getFreightCourseForViewer(state, viewer)?.points.map(hexKey);
    const offer = getCapitalComparison(state, viewer)?.passage;
    expect(closed?.length).toBeGreaterThan(0);
    expect(closed).not.toContain('4,5');
    expect(offer).toBeDefined();
    const opened = applyCapitalOffer(state, viewer, offer!, new EventBus());
    if (!opened.ok) throw new Error(opened.message);
    const marked = getFreightCourseForViewer(opened.state, viewer)?.points.map(hexKey);
    expect(marked).toContain('4,5');
    expect(marked?.length).toBeLessThan(closed!.length);
    expect(getFreightCourseForViewer(opened.state, 'ai-1')).toBeUndefined();
  });

  it('is deterministic for a given seed (excluding playthroughId)', () => {
    const definition: ScenarioDefinition = {
      name: 'determinism-check',
      description: 'test only',
      seed: 'scenario-determinism-check',
      base: soloBase,
      steps: [],
    };
    const first = buildScenario(definition);
    const second = buildScenario(definition);
    expect(withoutPlaythroughId(first)).toEqual(withoutPlaythroughId(second));
    expect(first.gameId).toBe(second.gameId);
  });

  it('derives everything not named in base/steps from createNewGame', () => {
    const definition: ScenarioDefinition = {
      name: 'base-only',
      description: 'test only',
      seed: 'scenario-base-only',
      base: soloBase,
      steps: [],
    };
    const state = buildScenario(definition);
    expect(Object.keys(state.civilizations)).toEqual(['player', 'ai-1']);
    expect(fixtureValue(state.civilizations.player).units.length).toBeGreaterThan(0);
    expect(state.map.tiles).toBeDefined();
  });
});

describe('unit step', () => {
  it('places a canonical unit via createUnit, then layers overrides on top', () => {
    const definition: ScenarioDefinition = {
      name: 'unit-step-check',
      description: 'test only',
      seed: 'scenario-unit-step-check',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
        { kind: 'unit', civId: 'player', type: 'scout', position: { q: 0, r: 0 }, overrides: { health: 40 } },
      ],
    };
    const state = buildScenario(definition);
    const scout = Object.values(state.units).find(u => u.type === 'scout' && u.owner === 'player');
    expect(scout).toBeDefined();
    expect(scout!.movementPointsLeft).toBe(3); // UNIT_DEFINITIONS.scout.movementPoints -- proves createUnit ran
    expect(scout!.health).toBe(40); // proves the override layered on top
    expect(fixtureValue(state.civilizations.player).units).toContain(scout!.id);
  });

  it('works identically for an AI-owned civId', () => {
    const definition: ScenarioDefinition = {
      name: 'unit-step-ai-check',
      description: 'test only',
      seed: 'scenario-unit-step-ai-check',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
        { kind: 'unit', civId: 'ai-1', type: 'warrior', position: { q: 0, r: 0 } },
      ],
    };
    const state = buildScenario(definition);
    const warrior = Object.values(state.units).find(u => u.type === 'warrior' && u.owner === 'ai-1');
    expect(warrior).toBeDefined();
    expect(fixtureValue(state.civilizations['ai-1']).units).toContain(warrior!.id);
  });

  it('throws ScenarioError on an invalid coordinate', () => {
    const definition: ScenarioDefinition = {
      name: 'unit-step-bad-coord',
      description: 'test only',
      seed: 'scenario-unit-step-bad-coord',
      base: soloBase,
      steps: [{ kind: 'unit', civId: 'player', type: 'scout', position: { q: 99999, r: 99999 } }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });

  it('throws ScenarioError on an unknown civId', () => {
    const definition: ScenarioDefinition = {
      name: 'unit-step-bad-civ',
      description: 'test only',
      seed: 'scenario-unit-step-bad-civ',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
        { kind: 'unit', civId: 'nonexistent', type: 'scout', position: { q: 0, r: 0 } },
      ],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });

  it('rejects placing a unit on an already-occupied tile unless unsafe: true', () => {
    // A tile this seed leaves empty, found rather than assumed: where the base game puts its own units is not
    // this test's business, and a fixed coordinate broke when start placement changed (#1692).
    const seed = 'scenario-unit-step-occupied';
    const base = buildScenario({ name: 'unit-step-occupied-base', description: 'test only', seed, base: soloBase, steps: [] });
    const occupied = new Set(Object.values(base.units).map(unit => `${unit.position.q},${unit.position.r}`));
    const free = Object.values(base.map.tiles).find(tile => !occupied.has(`${tile.coord.q},${tile.coord.r}`))!.coord;
    const stepsBase: ScenarioStep[] = [
      { kind: 'terrain', position: free, terrain: 'plains' },
      { kind: 'unit', civId: 'player', type: 'scout', position: free },
      { kind: 'unit', civId: 'ai-1', type: 'warrior', position: free },
    ];
    const blocked: ScenarioDefinition = {
      name: 'unit-step-occupied', description: 'test only', seed,
      base: soloBase, steps: stepsBase,
    };
    expect(() => buildScenario(blocked)).toThrow(ScenarioError);

    const allowed: ScenarioDefinition = {
      ...blocked,
      name: 'unit-step-occupied-unsafe',
      steps: [...stepsBase.slice(0, 2), { ...stepsBase[2], unsafe: true } as ScenarioStep],
    };
    expect(() => buildScenario(allowed)).not.toThrow();
  });
});

describe('city step', () => {
  it('founds a canonical city via foundCity and claims nearby territory', () => {
    const definition: ScenarioDefinition = {
      name: 'city-step-check',
      description: 'test only',
      seed: 'scenario-city-step-check',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
        { kind: 'terrain', position: { q: 1, r: 0 }, terrain: 'plains' },
        { kind: 'city', civId: 'ai-1', position: { q: 2, r: 0 } },
      ],
    };
    const state = buildScenario(definition);
    const city = Object.values(state.cities).find(c => hexKey(c.position) === hexKey({ q: 2, r: 0 }));
    expect(city).toBeDefined();
    expect(city!.owner).toBe('ai-1');
    expect(city!.name.length).toBeGreaterThan(0); // proves foundCity's naming ran, not a hand literal
    expect(fixtureValue(state.civilizations['ai-1']).cities).toContain(city!.id);
    // city has no garrison unit
    expect(Object.values(state.units).some(u => hexKey(u.position) === hexKey(city!.position))).toBe(false);
    expect(fixtureValue(state.map.tiles[hexKey({ q: 1, r: 0 })]).owner).toBe('ai-1'); // territory recalculated
  });

  it('rejects founding on an already-occupied tile unless unsafe: true', () => {
    const steps: ScenarioStep[] = [
      { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
      { kind: 'city', civId: 'ai-1', position: { q: 2, r: 0 } },
      { kind: 'city', civId: 'player', position: { q: 2, r: 0 } },
    ];
    const blocked: ScenarioDefinition = {
      name: 'city-step-occupied', description: 'test only', seed: 'scenario-city-step-occupied',
      base: soloBase, steps,
    };
    expect(() => buildScenario(blocked)).toThrow(ScenarioError);
  });

  it('throws ScenarioError on an invalid coordinate', () => {
    const definition: ScenarioDefinition = {
      name: 'city-step-bad-coord',
      description: 'test only',
      seed: 'scenario-city-step-bad-coord',
      base: soloBase,
      steps: [{ kind: 'city', civId: 'ai-1', position: { q: 99999, r: 99999 } }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });

  it('throws ScenarioError on an unknown civId', () => {
    const definition: ScenarioDefinition = {
      name: 'city-step-bad-civ',
      description: 'test only',
      seed: 'scenario-city-step-bad-civ',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 2, r: 0 }, terrain: 'plains' },
        { kind: 'city', civId: 'nonexistent', position: { q: 2, r: 0 } },
      ],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });
});

describe('camp step', () => {
  it('places a barbarian camp that getBlockingMapEntityAt recognizes', () => {
    const definition: ScenarioDefinition = {
      name: 'camp-step-check',
      description: 'test only',
      seed: 'scenario-camp-step-check',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 5, r: 5 }, terrain: 'plains' },
        { kind: 'terrain', position: { q: 6, r: 5 }, terrain: 'plains' },
        { kind: 'unit', civId: 'player', type: 'warrior', position: { q: 5, r: 5 } },
        { kind: 'camp', position: { q: 6, r: 5 } },
      ],
    };
    const state = buildScenario(definition);
    const camp = Object.values(state.barbarianCamps).find(c => hexKey(c.position) === hexKey({ q: 6, r: 5 }));
    expect(camp).toBeDefined();
    const mover = Object.values(state.units).find(u => u.owner === 'player');
    const blocking = getBlockingMapEntityAt(state, mover!, { q: 6, r: 5 });
    expect(blocking).toEqual({ reason: 'barbarian-camp', entityId: camp!.id });
  });

  it('throws ScenarioError on an invalid coordinate', () => {
    const definition: ScenarioDefinition = {
      name: 'camp-step-bad-coord',
      description: 'test only',
      seed: 'scenario-camp-step-bad-coord',
      base: soloBase,
      steps: [{ kind: 'camp', position: { q: 99999, r: 99999 } }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });

  it('rejects placing a camp on an already-occupied tile unless unsafe: true', () => {
    const stepsBase: ScenarioStep[] = [
      { kind: 'terrain', position: { q: 6, r: 5 }, terrain: 'plains' },
      { kind: 'camp', position: { q: 6, r: 5 } },
      { kind: 'camp', position: { q: 6, r: 5 } },
    ];
    const blocked: ScenarioDefinition = {
      name: 'camp-step-occupied', description: 'test only', seed: 'scenario-camp-step-occupied',
      base: soloBase, steps: stepsBase,
    };
    expect(() => buildScenario(blocked)).toThrow(ScenarioError);

    const allowed: ScenarioDefinition = {
      ...blocked,
      name: 'camp-step-occupied-unsafe',
      steps: [...stepsBase.slice(0, 2), { ...stepsBase[2], unsafe: true } as ScenarioStep],
    };
    expect(() => buildScenario(allowed)).not.toThrow();
    const camps = buildScenario(allowed).barbarianCamps;
    // createNewGame also seeds its own base camps elsewhere on the map, so
    // this counts only camps at the contested tile, not the total.
    const campsAtTile = Object.values(camps).filter(c => hexKey(c.position) === hexKey({ q: 6, r: 5 }));
    expect(campsAtTile.length).toBe(2); // both camps coexist on the same tile
  });
});

describe('tech step', () => {
  it('marks the named techs completed for the civ', () => {
    const definition: ScenarioDefinition = {
      name: 'tech-step-check',
      description: 'test only',
      seed: 'scenario-tech-step-check',
      base: soloBase,
      steps: [{ kind: 'tech', civId: 'player', techIds: ['pottery', 'bronze-working'] }],
    };
    const state = buildScenario(definition);
    expect(fixtureValue(state.civilizations.player).techState.completed).toEqual(
      expect.arrayContaining(['pottery', 'bronze-working']),
    );
  });

  it('throws ScenarioError on an unknown tech id', () => {
    const definition: ScenarioDefinition = {
      name: 'tech-step-bad-id',
      description: 'test only',
      seed: 'scenario-tech-step-bad-id',
      base: soloBase,
      steps: [{ kind: 'tech', civId: 'player', techIds: ['not-a-real-tech'] }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });
});

describe('diplomacy step', () => {
  it('declares war bilaterally', () => {
    const definition: ScenarioDefinition = {
      name: 'diplomacy-step-check',
      description: 'test only',
      seed: 'scenario-diplomacy-step-check',
      base: soloBase,
      steps: [{ kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' }],
    };
    const state = buildScenario(definition);
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).toContain('ai-1');
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.atWarWith).toContain('player');
  });

  it('makes peace bilaterally after a war step', () => {
    const definition: ScenarioDefinition = {
      name: 'diplomacy-step-peace-check',
      description: 'test only',
      seed: 'scenario-diplomacy-step-peace-check',
      base: soloBase,
      steps: [
        { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'war' },
        { kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'peace' },
      ],
    };
    const state = buildScenario(definition);
    expect(fixtureValue(state.civilizations.player).diplomacy.atWarWith).not.toContain('ai-1');
    expect(fixtureValue(state.civilizations['ai-1']).diplomacy.atWarWith).not.toContain('player');
  });

  it('signs an alliance treaty bilaterally', () => {
    const definition: ScenarioDefinition = {
      name: 'diplomacy-step-alliance-check',
      description: 'test only',
      seed: 'scenario-diplomacy-step-alliance-check',
      base: soloBase,
      steps: [{ kind: 'diplomacy', civA: 'player', civB: 'ai-1', status: 'alliance' }],
    };
    const state = buildScenario(definition);
    const playerTreaty = fixtureValue(state.civilizations.player).diplomacy.treaties.find(
      t => t.type === 'alliance' && t.civA === 'player' && t.civB === 'ai-1',
    );
    const aiTreaty = fixtureValue(state.civilizations['ai-1']).diplomacy.treaties.find(
      t => t.type === 'alliance' && t.civA === 'ai-1' && t.civB === 'player',
    );
    expect(playerTreaty).toBeDefined();
    expect(aiTreaty).toBeDefined();
  });

  it('throws ScenarioError on an unknown civId', () => {
    const definition: ScenarioDefinition = {
      name: 'diplomacy-step-bad-civ',
      description: 'test only',
      seed: 'scenario-diplomacy-step-bad-civ',
      base: soloBase,
      steps: [{ kind: 'diplomacy', civA: 'player', civB: 'nonexistent', status: 'war' }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });
});

describe('gold step', () => {
  it('adds gold to the civ', () => {
    const definition: ScenarioDefinition = {
      name: 'gold-step-check',
      description: 'test only',
      seed: 'scenario-gold-step-check',
      base: soloBase,
      steps: [{ kind: 'gold', civId: 'player', amount: 250 }],
    };
    const state = buildScenario(definition);
    expect(fixtureValue(state.civilizations.player).gold).toBe(250);
  });

  it('throws ScenarioError on an unknown civId', () => {
    const definition: ScenarioDefinition = {
      name: 'gold-step-bad-civ',
      description: 'test only',
      seed: 'scenario-gold-step-bad-civ',
      base: soloBase,
      steps: [{ kind: 'gold', civId: 'nonexistent', amount: 100 }],
    };
    expect(() => buildScenario(definition)).toThrow(ScenarioError);
  });
});

describe('hot-seat base', () => {
  it('builds a hot-seat state with correct per-slot visibility', () => {
    const definition: ScenarioDefinition = {
      name: 'hot-seat-check',
      description: 'test only',
      seed: 'scenario-hot-seat-check',
      base: {
        kind: 'hotSeat',
        config: {
          playerCount: 2,
          mapSize: 'small',
          players: [
            { name: 'Alice', slotId: 'player-1', civType: 'generic', isHuman: true },
            { name: 'Bob', slotId: 'player-2', civType: 'generic', isHuman: true },
          ],
        },
      },
      steps: [
        { kind: 'terrain', position: { q: 0, r: 0 }, terrain: 'plains' },
        { kind: 'unit', civId: 'player-1', type: 'scout', position: { q: 0, r: 0 } },
      ],
    };
    const state = buildScenario(definition);
    expect(state.hotSeat).toBeDefined();
    const scout = Object.values(state.units).find(u => u.type === 'scout' && u.owner === 'player-1');
    expect(scout).toBeDefined();
    expect(fixtureValue(state.civilizations['player-1']).visibility.tiles[hexKey({ q: 0, r: 0 })]).toBe('visible');
  });
});

describe('buildDevScenario (#2332 S2)', () => {
  it('delegates generic steps to the shared production builder with identical output', () => {
    const definition: ScenarioDefinition = {
      name: 'shared-engine-parity',
      description: 'Verify dev builder delegates core steps identically to buildScenario.',
      seed: 'scenario-shared-engine-parity',
      base: soloBase,
      steps: [
        { kind: 'terrain', position: { q: 2, r: 2 }, terrain: 'plains' },
        { kind: 'unit', civId: 'player', type: 'scout', position: { q: 2, r: 2 } },
        { kind: 'gold', civId: 'player', amount: 250 },
      ],
    };

    const prodState = buildScenario(definition);
    const devState = buildDevScenario(definition);

    expect(withoutPlaythroughId(devState)).toEqual(withoutPlaythroughId(prodState));
  });

  it('builds dev-only freight scenarios through buildDevScenario', () => {
    const state = buildDevScenario(fixtureValue(SCENARIOS['freight-strait-a']));
    expect(state.freightProject?.homeCityId).toBe('strait-west');
  });
});

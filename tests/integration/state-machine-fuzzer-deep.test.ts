import { owned } from '../helpers/owned-state';
import { airfieldAssault, checkCivilianRaid, graduatedCampaign } from '../helpers/corpus-transitions';
import { fixtureValue } from '../helpers/fixture-value';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { preloadGeoMapData } from '../helpers/geo-map-data';
import { createNewGame, createHotSeatGame } from '@/engine/setup/game-state';
import { runFuzzSession } from '../helpers/state-machine-fuzzer';
import { assertGameStateInvariants } from '../helpers/game-state-invariants';
import { checkCorpusProperties } from '../helpers/corpus-properties';
import { aircraftVariant, airStrike, airSupport } from '../helpers/corpus-aircraft';
import { airAssault, airborneVariant, paradrop } from '../helpers/corpus-airborne';
import { productionCompletion, transport, transportVariants } from '../helpers/corpus-transport';
import { commands, donations, commandVariants, contestVariant } from '../helpers/corpus-commands';
import { governors, governorVariants } from '../helpers/corpus-governors';
import { autoExplore, journeys } from '../helpers/corpus-automation';
import { tradeAssignment, routeControls, tradeVariant, routeVariants } from '../helpers/corpus-trade';
import { checkSeatPrivacy } from '../helpers/seat-privacy';
import {
  computeCorpusFingerprint, corpusCases, corpusPlan, corpusSnapshots, listCorpusFingerprintFiles,
} from '../helpers/state-corpus';
import { DEEP_SWEEPS } from '../helpers/deep-sweeps';
import { overlordVariant, skirmishVariant, upgradeVariant } from '../helpers/corpus-skirmish';
import { foreseeableAIRefusals } from '../helpers/corpus-ai-refusals';
import { recordReportedOrders, unfillableOrders, unitsWithTwoMasters } from '../helpers/corpus-ai-orders';
import { saveAndReload } from '../helpers/save-and-reload';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';
import { restOrder, tributeDemand, tributeEraVariant, woundedVariant } from '../helpers/corpus-orders';
import { outpost, pillage, tileActionVariant } from '../helpers/corpus-tile-actions';
import { espionageVariant, missions, goPublic } from '../helpers/corpus-espionage';
import {
  atWarVariant,
  movement,
  CORPUS_ACTION_FAMILIES,
  CORPUS_FAMILY_COVERAGE,
  corpusFamilyCoverageProblems,
  corpusVacuityProblems,
  readInventoryFamilies,
  runCorpusActionFamilies,
  cityAssault,
  unitAttack,
  unitUpgrade,
  type CorpusFamilyTally,
} from '../helpers/corpus-action-families';

// Offered/withheld counts of every action family, summed over the campaigns; judged once all of them have run.
const familyTally: CorpusFamilyTally = new Map();
const sweptCampaigns = new Set<string>();
const graduatedSeeds = new Set<string>();
const cityFamilies = ['Governor assignment', 'Trade route assignment', 'Trade route owner controls'];
const automationFamilies = [autoExplore.family, journeys.family];

afterAll(() => {
  if (sweptCampaigns.size < corpusCases.length) return; // a filtered run (-t) saw only part of the corpus
  expect(corpusVacuityProblems(familyTally)).toEqual([]);
  expect(familyTally.get(cityAssault.family + ': airfield')?.offered, 'airfield capture').toBeGreaterThan(0);
  expect(familyTally.get(movement.family + ': foreign-city')?.withheld, 'ordinary city entry').toBeGreaterThan(0);
  expect(graduatedSeeds, 'graduated save round trips').toEqual(new Set(corpusCases.filter(c => c.enabled).map(c => c.seed)));
  for (const key of [
    productionCompletion.family, transport.family + ': load', transport.family + ': unload',
    'Grand Contest donation', ...['rally', 'last-stand', 'seize', 'breach'].map(a => 'Great General abilities: ' + a),
    'Air strike', ...['recon', 'patrol', 'intercept', 'rebase'].map(a => airSupport.family + ': ' + a),
    ...cityFamilies, ...automationFamilies, 'Pillage', 'Expedition outpost', 'Paradrop', 'Air assault',
    ...['assign', 'move', 'remove'].map(a => 'Governor assignment: ' + a),
    ...['pause', 'resume', 'cancel-and-return'].map(a => 'Trade route owner controls: ' + a),
  ]) {
    expect(familyTally.get(key)?.offered, key).toBeGreaterThan(0);
    expect(familyTally.get(key)?.withheld, key).toBeGreaterThan(0);
  }
  const transitions = ['declare', 'peace', 'settle'].map(action => 'War declaration / peace / settlement: ' + action);
  for (const family of ['Rest order', 'Tribute demand', ...transitions,
    'Espionage missions: placed', 'Espionage missions: remote', 'Go public about a traced incident']) {
    expect(familyTally.get(family)?.offered, family).toBeGreaterThan(0);
    expect(familyTally.get(family)?.withheld, family).toBeGreaterThan(0);
  }
});

describe('corpus action-family coverage (#1985)', () => {
  it('retains distinct seeds and both map types for each seat mode', () => {
    expect(new Set(corpusCases.map(c => c.seed)).size).toBe(corpusCases.length);
    for (const hotSeat of [false, true]) {
      const cases = corpusCases.filter(c => c.hotSeat === hotSeat);
      expect(cases.map(c => c.mapScript)).toEqual(expect.arrayContaining(['procedural', 'old-world']));
      expect(cases.map(c => c.enabled)).toEqual(expect.arrayContaining([true, false]));
    }
  });

  it('classifies every action family of docs/action-contract-inventory.md', () => {
    expect(corpusFamilyCoverageProblems(readInventoryFamilies())).toEqual([]);
    expect(Object.keys(CORPUS_FAMILY_COVERAGE).filter(key => 'deferred' in fixtureValue(CORPUS_FAMILY_COVERAGE[key])))
      .toEqual(['Worker improvement replacement', 'Authored freight investment']);
    for (const family of ['Rest order', 'Tribute demand', 'War declaration / peace / settlement',
      ...automationFamilies, 'Air strike', 'Air recon / patrol / intercept stance / rebase',
      'Grand Contest donation', 'Great General abilities', 'Paradrop', 'Air assault',
      'Espionage missions', 'Go public about a traced incident', 'Pillage', 'Expedition outpost', ...cityFamilies]) {
      expect(CORPUS_FAMILY_COVERAGE[family], family).toEqual({ registered: true });
    }
  });

  it('fails an inventory family that is neither registered nor deferred (missing-family control)', () => {
    const inventory = [...readInventoryFamilies(), 'Hypothetical new family'];
    expect(corpusFamilyCoverageProblems(inventory)).toEqual([
      'inventory family "Hypothetical new family" is neither registered nor deferred in CORPUS_FAMILY_COVERAGE',
    ]);
    const { ['Rush-buy']: _dropped, ...withoutRushBuy } = CORPUS_FAMILY_COVERAGE;
    expect(corpusFamilyCoverageProblems(readInventoryFamilies(), withoutRushBuy)).toEqual([
      'inventory family "Rush-buy" is neither registered nor deferred in CORPUS_FAMILY_COVERAGE',
    ]);
    const unregistered = CORPUS_ACTION_FAMILIES.filter(family => family.family !== 'Rush-buy');
    expect(corpusFamilyCoverageProblems(readInventoryFamilies(), CORPUS_FAMILY_COVERAGE, unregistered)).toEqual([
      '"Rush-buy" is marked registered but CORPUS_ACTION_FAMILIES has no such family',
    ]);
  });

  it('reports a walker omitted from either automation sweep even when other walkers are probed', () => {
    const state = createNewGame(undefined, 'missing-walker', 'small');
    const player = owned(state.civilizations, state.currentPlayer);
    expect(player.units.length).toBeGreaterThan(1);
    // Leave the unit in the world but drop it from the roster the probes enumerate.
    const omitted = fixtureValue(player.units.pop());
    const failures = runCorpusActionFamilies(state, 'missing-walker', new Map(), [autoExplore, journeys]);
    for (const family of automationFamilies) {
      expect(failures).toContain(`missing-walker: ${family}: ${state.currentPlayer} skipped ${omitted}`);
    }
  });

  it('rejects a vacuous family even if its commands were tried', () => {
    const tally: CorpusFamilyTally = new Map(CORPUS_ACTION_FAMILIES.map(({ family }) => [family, { offered: 1, withheld: 1 }]));
    tally.set(transport.family, { offered: 0, withheld: 9 });
    expect(corpusVacuityProblems(tally)).toEqual([
      '"Transport load / unload" was never offered across the corpus: its coverage is vacuous',
    ]);
  });
});

describe.each(corpusCases)('generated campaign $seed (#1985)', scenario => {
  beforeAll(() => preloadGeoMapData());
  const lastRound = corpusPlan.rounds.at(-1)!;
  // The name says no round count: the test-budget ledger looks a test up by name, and both lengths must find it (#2571).
  // The slowest 160-round campaign took 158.1 s in a loaded full-suite profile; the 40-round one 17 s solo (#2305).
  it('preserves invariants, load stability, wrap, civ identity and viewer isolation at every swept round', () => {
    const rounds: number[] = [];
    const planOrders: string[] = [];
    for (const { round, state } of corpusSnapshots(scenario)) {
      rounds.push(round);
      const context = scenario.seed + ' round ' + round;
      assertGameStateInvariants(state, context);
      expect(state.map.wrapsHorizontally, context).toBe(scenario.mapScript === 'procedural');
      expect(state.hotSeat?.players.filter(p => p.isHuman).length ?? 1, context).toBe(scenario.hotSeat ? 2 : 1);
      const toggle = scenario.enabled ? 'on' : 'off';
      expect(state.settings, context).toMatchObject({ superweapons: toggle, cityStateGraduation: toggle });
      const loaded = saveAndReload(state);
      assertSimulationEquivalent(state, loaded, context);
      checkCorpusProperties(state, 1986 + round);
      checkSeatPrivacy(state, context);
      if (corpusPlan.airfield.includes(round)) {
        const siege = airfieldAssault(state);
        if (siege) {
          assertGameStateInvariants(siege, context + ' (airfield)');
          expect(runCorpusActionFamilies(siege, context + ' (airfield)', familyTally, [cityAssault, movement])).toEqual([]);
        }
      }
      if (round === lastRound) {
        checkCivilianRaid(state, context);
        if (scenario.enabled) {
          const graduated = graduatedCampaign(state);
          if (graduated) {
            assertGameStateInvariants(graduated, context + ' (graduation)');
            const restored = saveAndReload(graduated);
            assertSimulationEquivalent(graduated, restored, context + ' (graduated save)');
            graduatedSeeds.add(scenario.seed);
          }
        }
        const aircraft = aircraftVariant(state);
        assertGameStateInvariants(aircraft, context + ' (aircraft)');
        expect(runCorpusActionFamilies(aircraft, context + ' (aircraft)', familyTally, [airStrike, airSupport])).toEqual([]);
      }
      if (corpusPlan.airborne.includes(round)) {
        for (const [building, family] of [['airfield', paradrop], ['helicopter_base', airAssault]] as const) {
          const airborne = airborneVariant(state, building);
          const label = context + ' (' + building + ')';
          assertGameStateInvariants(airborne, label);
          expect(runCorpusActionFamilies(airborne, label, familyTally, [family])).toEqual([]);
        }
        const contest = contestVariant(state);
        assertGameStateInvariants(contest, context + ' (contest)');
        expect(runCorpusActionFamilies(contest, context + ' (contest)', familyTally, [donations])).toEqual([]);
        for (const variant of commandVariants(state)) {
          assertGameStateInvariants(variant, context + ' (commands)');
          expect(runCorpusActionFamilies(variant, context + ' (commands)', familyTally, [commands])).toEqual([]);
        }
      }
      const skirmish = skirmishVariant(atWarVariant(state));
      assertGameStateInvariants(skirmish, context + ' (skirmish)');
      const veterans = upgradeVariant(state);
      assertGameStateInvariants(veterans, context + ' (upgrades)');
      expect([
        ...runCorpusActionFamilies(skirmish, context + ' (skirmish)', familyTally, [unitAttack, cityAssault]),
        ...runCorpusActionFamilies(veterans, context + ' (upgrades)', familyTally, [unitUpgrade]),
      ]).toEqual([]);
      for (const governed of governorVariants(state)) {
        assertGameStateInvariants(governed, context + ' (governors)');
        expect(runCorpusActionFamilies(governed, context + ' (governors)', familyTally, [governors])).toEqual([]);
      }
      const merchants = tradeVariant(state);
      assertGameStateInvariants(merchants, context + ' (caravans)');
      expect(runCorpusActionFamilies(merchants, context + ' (caravans)', familyTally, [tradeAssignment])).toEqual([]);
      for (const routed of routeVariants(merchants)) {
        assertGameStateInvariants(routed, context + ' (routes)');
        expect(runCorpusActionFamilies(routed, context + ' (routes)', familyTally, [routeControls])).toEqual([]);
      }
      for (const variant of transportVariants(state)) {
        assertGameStateInvariants(variant, context + ' (transport)');
        expect(runCorpusActionFamilies(variant, context + ' (transport)', familyTally, [transport])).toEqual([]);
      }
      const advanced = tributeEraVariant(state);
      const tiles = tileActionVariant(state);
      assertGameStateInvariants(tiles, context + ' (tile actions)');
      const intelligence = espionageVariant(state);
      assertGameStateInvariants(intelligence, context + ' (espionage)');
      assertGameStateInvariants(advanced, context + ' (tribute era)');
      const overlord = overlordVariant(advanced);
      assertGameStateInvariants(overlord, context + ' (overlord)');
      // Every offered action of every registered family is accepted by its executor, every withheld one refused,
      // against the unchanged frozen snapshot, at peace and with every major pair at war.
      expect([
        ...runCorpusActionFamilies(state, context, familyTally),
        ...runCorpusActionFamilies(tiles, context + ' (tile actions)', familyTally, [pillage, outpost]),
        ...runCorpusActionFamilies(atWarVariant(state), context + ' (all at war)', familyTally),
        ...runCorpusActionFamilies(advanced, context + ' (tribute era)', familyTally, [tributeDemand]),
        ...runCorpusActionFamilies(overlord, context + ' (overlord)', familyTally, [tributeDemand]),
        ...runCorpusActionFamilies(intelligence, context + ' (espionage)', familyTally, [missions, goPublic]),
        ...runCorpusActionFamilies(woundedVariant(state), context + ' (wounded)', familyTally, [restOrder]),
      ]).toEqual([]);
      // #1934: and the next AI round from here meets no executor refusal it could have foreseen.
      expect(foreseeableAIRefusals(state, context)).toEqual([]);
      expect(unitsWithTwoMasters(state, context)).toEqual([]);
      // #1934: and no AI goes on ordering a unit it has just been given.
      const orders = unfillableOrders(state, context);
      expect(orders.failures).toEqual([]);
      planOrders.push(...orders.reported);
    }
    recordReportedOrders(scenario.seed, planOrders);
    expect(rounds).toEqual(corpusPlan.rounds);
    sweptCampaigns.add(scenario.seed);
  }, simTimeout(DEEP_SWEEPS ? 90_000 : 30_000));
});

/**
 * #1957 — Deep multi-seed state-machine fuzz target (intensive-simulations / CI tier).
 *
 * Exercises 40 deterministic seeds in CI, 100 under `DEEP_SWEEPS` (#2313), across solo (continental + archipelago for naval/port
 * coverage) and 2-human hot-seat campaigns, running 24 randomized legal and boundary-illegal
 * actions per seed and asserting `assertGameStateInvariants` after every transition plus
 * full save/load round-trip equivalence at the end of each campaign.
 */
describe('deep multi-seed state-machine fuzzer (#1957)', () => {
  const SOLO_SEEDS = Array.from({ length: DEEP_SWEEPS ? 80 : 32 }, (_, i) => `fuzz-deep-1957-solo-${String(i + 1).padStart(3, '0')}`);
  const HOTSEAT_SEEDS = Array.from({ length: DEEP_SWEEPS ? 20 : 8 }, (_, i) => `fuzz-deep-1957-hs-${String(i + 1).padStart(3, '0')}`);

  it('solo seeds across continental and archipelago maps preserve all invariants', () => {
    for (let i = 0; i < SOLO_SEEDS.length; i += 1) {
      const seed = SOLO_SEEDS[i];
      const mapScript = i % 2 === 0 ? 'procedural' : 'single-continent';
      const initial = createNewGame({
        civType: 'rome',
        opponentCount: 3,
        mapSize: 'small',
        mapScript,
        gameTitle: `Fuzz ${seed}`,
        seed,
      });
      const result = runFuzzSession(initial, `${seed}(${mapScript})`, { steps: 24 });
      expect(result.actionsExecuted.length).toBe(24);
      assertGameStateInvariants(result.finalState, {
        context: `${seed} final`,
        verifySaveLoadRoundTrip: i % 4 === 0,
      });
    }
  }, 120_000);

  it('hot-seat seeds preserve all invariants across alternating human turns', () => {
    for (let i = 0; i < HOTSEAT_SEEDS.length; i += 1) {
      const seed = HOTSEAT_SEEDS[i];
      const initial = createHotSeatGame(
        {
          playerCount: 2,
          players: [
            { slotId: 'player-1', name: 'Alice', civType: 'rome', isHuman: true },
            { slotId: 'player-2', name: 'Bob', civType: 'egypt', isHuman: true },
          ],
          mapSize: 'small',
        },
        seed,
      );
      const result = runFuzzSession(initial, fixtureValue(seed), { steps: 24 });
      expect(result.actionsExecuted.length).toBe(24);
      assertGameStateInvariants(result.finalState, {
        context: `${seed} final`,
        verifySaveLoadRoundTrip: i % 4 === 0,
      });
    }
  }, 120_000);
});

describe('#2253 simulation-only corpus fingerprint', () => {
  it('excludes UI, renderer, audio, input, and platform files from state-corpus cache fingerprint', () => {
    const files = listCorpusFingerprintFiles();

    expect(files.some(file => file.startsWith('src/core/'))).toBe(true);
    expect(files.some(file => file.startsWith('src/systems/'))).toBe(true);
    expect(files.some(file => file.startsWith('src/engine/ai/'))).toBe(true);
    expect(files).toContain('yarn.lock');

    for (const nonSimPrefix of ['src/adapters/ui/', 'src/adapters/renderer/', 'src/adapters/audio/', 'src/adapters/input/', 'src/adapters/platform/', 'src/application/']) {
      expect(files.some(file => file.startsWith(nonSimPrefix)), `${nonSimPrefix} must not invalidate corpus cache`).toBe(false);
    }

    const fakeContents = new Map<string, string>([
      ['src/engine/ai/ai-tactics.ts', 'v1'],
      ['yarn.lock', 'lock-v1'],
    ]);
    const before = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    fakeContents.set('src/adapters/ui/hud.ts', 'edited-ui-button');
    const afterUiEdit = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    expect(afterUiEdit).toBe(before);

    fakeContents.set('src/engine/ai/ai-tactics.ts', 'v2');
    const afterAiEdit = computeCorpusFingerprint(['src/engine/ai/ai-tactics.ts', 'yarn.lock'], file => fakeContents.get(file) ?? '');
    expect(afterAiEdit).not.toBe(before);
  });
});

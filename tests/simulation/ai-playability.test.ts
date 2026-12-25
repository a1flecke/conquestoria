import { workingStateOf, type WorkingState } from '@/core/working-state';
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { captureAIUsage, emptyUsage, inventory, refusedByHiddenUnit, usageFailures } from './ai-action-usage';
import { campaignUsage, campaignUsageFailures } from './ai-usage-policy';
import type { GameState, OpponentChallenge } from '@/core/types';
import { hexKey, mapHexesInRange } from '@/kernel/hex-utils';
import { findPath } from '@/systems/unit-pathfinding';
import { declareWarGoal } from '@/systems/war-goal-system';
import { TECH_TREE } from '@/systems/tech-definitions';
import { hexRing } from '@/kernel/deterministic-hex-plane';
import { createUnit } from '@/systems/unit-lifecycle';
import { foundCity } from '@/systems/city-lifecycle';
import { createNewGame } from '@/engine/setup/game-state';
import { declareMajorWar } from '@/systems/diplomacy-war';
import { createSpyFromUnit } from '@/systems/espionage-system';
import {
  runAICampaign,
  simulateAIRounds,
  simulateLateEraAIRounds,
  type AISimulationOptions,
} from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';
import { owned, ownedDiplomacy, ownedFirst } from '../helpers/owned-state';

/**
 * #1693: hand the campaign an AI spy that is already in a mission-ready position.
 * Nothing here fabricates an event — the only thing seeded is state the AI could
 * have reached on its own, so the counters still come from the real AI turn.
 */
function seedMissionReadyAiSpy(state: WorkingState): GameState {
  const spyOwner = Object.values(state.civilizations)
    .filter(civ => !civ.isHuman)
    .map(civ => civ.id)
    .sort()[0]!;
  const spyCiv = owned(state.civilizations, spyOwner);
  const target = Object.values(state.cities)
    .filter(city => city.owner !== spyOwner)
    .sort((left, right) => left.id.localeCompare(right.id))[0]!;
  owned(spyCiv, 'techState').completed = [
    ...new Set([...spyCiv.techState.completed, 'espionage-scouting', 'espionage-informants']),
  ];
  const created = createSpyFromUnit(
    state.espionage![spyOwner]!, 'unit-1693-spy', spyOwner, 'spy_agent', 'seed-1693-campaign',
  );
  state.espionage![spyOwner] = {
    ...created.state,
    spies: {
      ...created.state.spies,
      'unit-1693-spy': {
        ...created.state.spies['unit-1693-spy']!,
        status: 'stationed',
        targetCivId: target.owner,
        targetCityId: target.id,
      },
    },
  };
  return state;
}

const SHORT_SCENARIOS: AISimulationOptions[] = [
  {
    seed: 'playability-a',
    challenge: 'explorer',
    turns: 30,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['aggressive', 'diplomatic'],
  },
  {
    seed: 'playability-b',
    challenge: 'standard',
    turns: 30,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['expansionist', 'trader'],
  },
  {
    seed: 'playability-c',
    challenge: 'veteran',
    turns: 30,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['aggressive', 'expansionist'],
  },
  {
    seed: 'playability-d',
    challenge: 'explorer',
    turns: 30,
    mapSize: 'small',
    humanCount: 1,
    aiCount: 2,
    personalitySet: ['diplomatic', 'trader'],
  },
  {
    seed: 'playability-e',
    challenge: 'standard',
    turns: 30,
    mapSize: 'small',
    humanCount: 2,
    aiCount: 1,
    personalitySet: ['aggressive'],
  },
  {
    seed: 'playability-f',
    challenge: 'veteran',
    turns: 30,
    mapSize: 'small',
    humanCount: 2,
    aiCount: 1,
    personalitySet: ['trader'],
  },
];

function extendedScenarios(): AISimulationOptions[] {
  const challenges: OpponentChallenge[] = ['explorer', 'standard', 'veteran'];
  return Array.from({ length: 30 }, (_, index) => ({
    seed: `playability-extended-${String(index + 1).padStart(2, '0')}`,
    challenge: challenges[index % challenges.length]!,
    turns: 60,
    mapSize: index < 12 ? 'small' : index < 24 ? 'medium' : 'large',
    humanCount: index < 24 ? 1 : 3,
    aiCount: index < 24 ? 2 : 1,
    personalitySet: [
      ['aggressive', 'diplomatic', 'expansionist', 'trader'][index % 4]!,
      ['trader', 'expansionist', 'diplomatic', 'aggressive'][index % 4]!,
    ].slice(0, index < 24 ? 2 : 1) as AISimulationOptions['personalitySet'],
  }));
}

describe('purposeful AI playability simulation', () => {
  const matrix = campaignUsage(process.env.AI_SIM_EXTENDED === '1' ? 'extended' : 'short');
  function measured<T>(seed: string, run: () => T) {
    const { result, usage } = captureAIUsage(run);
    matrix.record(seed, usage);
    return result;
  }
  afterAll(() => { expect(matrix.failures(scenarios.length + 4)).toEqual([]); });

  it('spends Rally on a wounded army through a real AI round', () => {
    const seed = 'rally-opportunity-1989';
    let woundedId = '';
    const { result, usage } = captureAIUsage(() => runAICampaign({
      seed, challenge: 'veteran', turns: 1, mapSize: 'small', humanCount: 1, aiCount: 2,
      personalitySet: ['diplomatic', 'trader'],
      prepareState(state) {
        const civ = owned(state.civilizations, 'ai-1');
        const warrior = ownedFirst(state.units, unit => unit.owner === civ.id && unit.type === 'warrior');
        expect(warrior).toBeDefined();
        woundedId = warrior.id;
        warrior.health = 40;
        warrior.landSupply = { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 };
        const general = createUnit('great_general', civ.id, warrior.position, state.idCounters);
        general.generalDefinitionId = 'gen_hannibal';
        state.units[general.id] = general;
        civ.units.push(general.id);
        return state;
      },
    }));
    matrix.record(seed, usage);
    expect(usage.rally).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(result.finalState.units[woundedId]!.health).toBeGreaterThan(40);
  });

  // #1934: before any plan forms, a wounded unit belongs to no plan, so only the idle-unit rest can heal it.
  it('rests a badly wounded unit that no plan owns through a real AI round', () => {
    const seed = 'idle-rest-opportunity-1934';
    let woundedId = '';
    const { result, usage } = captureAIUsage(() => runAICampaign({
      seed, challenge: 'veteran', turns: 1, mapSize: 'small', humanCount: 1, aiCount: 2,
      personalitySet: ['diplomatic', 'trader'],
      prepareState(state) {
        const warrior = ownedFirst(state.units, unit => unit.owner === 'ai-1' && unit.type === 'warrior');
        expect(warrior).toBeDefined();
        // Off the tile the capital is founded on: in a friendly city it heals more than a rest would.
        const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
        const field = hexRing(warrior.position, 2).find(coord => {
          const terrain = state.map.tiles[hexKey(coord)]?.terrain;
          return terrain === 'grassland' || terrain === 'plains';
        });
        expect(field).toBeDefined();
        expect(occupied.has(hexKey(field!))).toBe(false);
        woundedId = warrior.id;
        warrior.position = field!;
        warrior.health = 40;
        return state;
      },
    }));
    matrix.record(seed, usage);
    expect(usage.rest).toEqual({ attempts: 1, successes: 1, denials: 0 });
    // A rest heals HEAL_RESTING; walking on outside its own territory would have healed nothing.
    expect(result.finalState.units[woundedId]!.health).toBe(55);
  });

  // #1934: an intercept needs a fighter at war beside an enemy it can see, which a short campaign reaches only by luck.
  // A change to where expansion starts moved the Era 9 campaign's only sighting away, so the usage floor lost its one
  // intercept. This round seeds that opportunity and nothing else; the stance itself comes from the real AI turn.
  it('stands a fighter on intercept against an enemy bomber it can see through a real AI round', () => {
    const seed = 'intercept-opportunity-1934';
    let fighterId = '';
    const { result, usage } = captureAIUsage(() => runAICampaign({
      seed, challenge: 'veteran', turns: 1, mapSize: 'small', humanCount: 1, aiCount: 2,
      personalitySet: ['aggressive', 'trader'],
      prepareState(initial) {
        let state = workingStateOf(declareMajorWar(initial, 'ai-1', 'player'));
        const civ = owned(state.civilizations, 'ai-1');
        const base = Object.values(state.cities)
          .filter(city => city.owner === civ.id)
          .sort((left, right) => left.id.localeCompare(right.id))
          .at(0)!;
        expect(base).toBeDefined();
        owned(state.cities, base.id).buildings.push('airfield');
        const fighter = createUnit('jet_fighter', civ.id, base.position, state.idCounters);
        fighter.airBase = { kind: 'city', cityId: base.id };
        state.units[fighter.id] = fighter;
        civ.units.push(fighter.id);
        fighterId = fighter.id;

        const enemy = owned(state.civilizations, 'player');
        const enemyAt = hexRing(base.position, 5).find(coord => {
          const terrain = state.map.tiles[hexKey(coord)]?.terrain;
          return terrain === 'grassland' || terrain === 'plains';
        });
        expect(enemyAt).toBeDefined();
        const enemyBase = foundCity(enemy.id, enemyAt!, state.map, state.idCounters);
        enemyBase.buildings = [...enemyBase.buildings, 'airfield'];
        state.cities[enemyBase.id] = enemyBase;
        enemy.cities.push(enemyBase.id);
        const bomber = createUnit('bomber', enemy.id, enemyBase.position, state.idCounters);
        bomber.airBase = { kind: 'city', cityId: enemyBase.id };
        state.units[bomber.id] = bomber;
        enemy.units.push(bomber.id);
        owned(civ, 'visibility').tiles[hexKey(enemyBase.position)] = 'visible';
        return state;
      },
    }));
    matrix.record(seed, usage);
    expect(usage.intercept.successes).toBeGreaterThan(0);
    expect(result.finalState.units[fighterId]?.airMission).toBe('intercept');
  });

  // #1934: a trade route needs an idle trader, which an AI trains only while a city waits on a material a partner could
  // sell. The long matrix met that once, in one campaign, and an unrelated change moved it away. This round seeds an idle
  // caravan and a second city to send it to; the route itself comes from the real AI turn.
  it('sends an idle caravan on a trade route through a real AI round', () => {
    const seed = 'trade-route-opportunity-1934';
    let caravanId = '';
    const { result, usage } = captureAIUsage(() => runAICampaign({
      seed, challenge: 'veteran', turns: 1, mapSize: 'small', humanCount: 1, aiCount: 2,
      personalitySet: ['trader', 'diplomatic'],
      prepareState(state) {
        const civ = owned(state.civilizations, 'ai-1');
        const capital = Object.values(state.cities)
          .filter(city => city.owner === civ.id)
          .sort((left, right) => left.id.localeCompare(right.id))
          .at(0)!;
        expect(capital).toBeDefined();
        const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
        const site = hexRing(capital.position, 5).find(coord => {
          const terrain = state.map.tiles[hexKey(coord)]?.terrain;
          return (terrain === 'grassland' || terrain === 'plains') && !occupied.has(hexKey(coord))
            && findPath(capital.position, coord, state.map) !== null;
        });
        expect(site).toBeDefined();
        const second = foundCity(civ.id, site!, state.map, state.idCounters);
        state.cities[second.id] = second;
        civ.cities.push(second.id);
        for (const coord of mapHexesInRange(state.map, capital.position, 8)) {
          owned(civ, 'visibility').tiles[hexKey(coord)] ??= 'fog';
        }
        const caravan = createUnit('caravan', civ.id, capital.position, state.idCounters);
        state.units[caravan.id] = caravan;
        civ.units.push(caravan.id);
        caravanId = caravan.id;
        return state;
      },
    }));
    matrix.record(seed, usage);
    expect(usage.route.successes).toBeGreaterThan(0);
    expect(result.finalState.units[caravanId]?.committedToRouteId).toBeDefined();
  });

  // #1934: a vassalage settlement needs a war fought for vassalage and a two-to-one lead over the rival, which the long
  // matrix met once, in one campaign. This round seeds that war and that lead; the offer comes from the real AI turn.
  it('offers a vassalage settlement from a decisive lead through a real AI round', () => {
    const seed = 'vassalage-settlement-opportunity-1934';
    const { usage } = captureAIUsage(() => runAICampaign({
      seed, challenge: 'veteran', turns: 1, mapSize: 'small', humanCount: 1, aiCount: 2,
      personalitySet: ['aggressive', 'diplomatic'],
      prepareState(initial) {
        let state = workingStateOf(declareMajorWar(initial, 'ai-1', 'ai-2'));
        state = workingStateOf(declareWarGoal(state, 'ai-1', 'ai-2', 'force_vassalage', undefined, state.turn));
        expect(state.civilizations['ai-1']!.diplomacy.warGoals?.['ai-2']?.kind).toBe('force_vassalage');
        const civ = owned(state.civilizations, 'ai-1');
        const rival = owned(state.civilizations, 'ai-2');
        const capital = Object.values(state.cities)
          .filter(city => city.owner === civ.id)
          .sort((left, right) => left.id.localeCompare(right.id))
          .at(0)!;
        expect(capital).toBeDefined();
        for (const coord of hexRing(capital.position, 1)) {
          const tank = createUnit('tank', civ.id, coord, state.idCounters);
          state.units[tank.id] = tank;
          civ.units.push(tank.id);
        }
        // A tank stands beside the rival's warrior, so the lead is measured against a rival the AI actually sees.
        const warrior = rival.units.map(unitId => state.units[unitId]).find(unit => unit?.type === 'warrior');
        expect(warrior).toBeDefined();
        const occupied = new Set(Object.values(state.units).map(unit => hexKey(unit.position)));
        const beside = hexRing(warrior!.position, 1).find(coord => {
          const terrain = state.map.tiles[hexKey(coord)]?.terrain;
          return (terrain === 'grassland' || terrain === 'plains') && !occupied.has(hexKey(coord));
        });
        expect(beside).toBeDefined();
        const scout = createUnit('tank', civ.id, beside!, state.idCounters);
        state.units[scout.id] = scout;
        civ.units.push(scout.id);
        // Vassalage is open to a rival that has met this civ, reached era 2 and lost more than half its peak army:
        // the beaten-down rival a real war leaves behind.
        civ.knownCivilizations = [...new Set([...(civ.knownCivilizations ?? []), rival.id])];
        rival.knownCivilizations = [...new Set([...(rival.knownCivilizations ?? []), civ.id])];
        owned(rival, 'techState').completed = [...new Set([
          ...rival.techState.completed,
          ...TECH_TREE.filter(tech => tech.era <= 2).map(tech => tech.id),
        ])];
        Object.assign(ownedDiplomacy(rival).vassalage, { peakCities: 2, peakMilitary: 4 });
        return state;
      },
    }));
    matrix.record(seed, usage);
    expect(usage.settlement.successes).toBeGreaterThan(0);
  });

  it('covers every inventory row with an AI executor', () => {
    const families = readFileSync('docs/action-contract-inventory.md', 'utf8')
      .split('## Inventory')[1]!.split('\n')
      .filter(line => line.startsWith('| '))
      .map(line => line.split('|').map(cell => cell.trim()))
      .filter(cells => cells[3] !== 'AI executor' && !cells[3]!.startsWith('—'))
      .map(cells => cells[1]!.split(' (')[0]);
    expect(families.sort()).toEqual(Object.keys(inventory).sort());
  });

  it('detects removed callers, stale exceptions and denials even outside the usage floor', () => {
    const totals = emptyUsage();
    totals.reorder = { attempts: 100, successes: 99, denials: 1, hidden: 1, reasons: { occupied: 1 } };
    expect(usageFailures(totals, [])).toEqual([]);
    totals.reorder = { attempts: 100, successes: 98, denials: 2, hidden: 2, reasons: { occupied: 2 } };
    expect(campaignUsageFailures('short', totals)).toEqual(expect.arrayContaining([
      'move: zero uses in 0 attempts', 'reorder: remove stale exception #1934',
      'reorder: 2/100 denied by a unit the AI could not see (occupied 2)',
    ]));
  });

  it('allows no refusal the AI could have foreseen, however large the sample (#1934)', () => {
    const totals = emptyUsage();
    totals.move = { attempts: 10_000, successes: 9_999, denials: 1, reasons: { 'insufficient-movement': 1 } };
    expect(usageFailures(totals, [])).toEqual(['move: 1/10000 denied for a reason the AI could see (insufficient-movement 1)']);
  });

  it('tells a refusal by a unit the mover could not see from one it could (#1934)', () => {
    const state = createNewGame({ civType: 'rome', opponentCount: 1, mapSize: 'small', seed: 'hidden-refusal', gameTitle: 'hidden-refusal' });
    const tile = Object.values(state.map.tiles).find(candidate => candidate.terrain === 'grassland')!.coord;
    state.units.blocker = { ...state.units[state.civilizations.player!.units[0]!]!, id: 'blocker', owner: 'player', position: tile };
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(tile)] = 'fog';
    expect(refusedByHiddenUnit(state, 'ai-1', [tile])).toBe(true);
    owned(owned(state.civilizations, 'ai-1'), 'visibility').tiles[hexKey(tile)] = 'visible';
    expect(refusedByHiddenUnit(state, 'ai-1', [tile])).toBe(false);
    expect(refusedByHiddenUnit(state, 'player', [tile])).toBe(false);
  });
  const scenarios = process.env.AI_SIM_EXTENDED === '1'
    ? extendedScenarios()
    : SHORT_SCENARIOS;

  it.each(scenarios)(
    '$seed completes bounded production rounds without violating strategic invariants',
    options => {
      const metrics = measured(options.seed, () => simulateAIRounds(options));

      expect(metrics.turns).toBe(options.turns);
      expect(metrics.maxObjectiveCandidatesPerActor).toBeLessThanOrEqual(12);
      expect(metrics.maxPathQueriesPerActor).toBeLessThanOrEqual(24);
      // #1934: no order the executor refuses is issued again in the same place.
      expect(metrics.repeatedJourneyRefusals).toEqual([]);
      expect(metrics.roundDurationsMs).toHaveLength(options.turns);
      expect(metrics.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(Object.values(metrics.maxIndependentThreatsByHuman))
        .toHaveLength(options.humanCount);

      console.info(JSON.stringify({
        scenario: options.seed,
        challenge: options.challenge,
        mapSize: options.mapSize,
        captures: metrics.cityCaptures,
        campsResolved: metrics.campsResolved,
        pirateRaids: metrics.pirateRaids,
        planProgress: metrics.planProgressTransitions,
        warningLead: metrics.visibleWarningLeadRounds,
        modernShare: metrics.modernUnitShareByCiv,
        maxThreats: metrics.maxIndependentThreatsByHuman,
        elapsedMs: Math.round(metrics.elapsedMs),
      }));
    },
    120_000,
  );

  it('never submits a policy the empire lacks capacity for (#1989, turn 52)', () => {
    const { usage } = captureAIUsage(() => simulateAIRounds({ ...extendedScenarios()[0]!, turns: 52 }));
    expect(usage.policy.successes).toBeGreaterThan(0);
    expect(usage.policy.denials).toBe(0);
  }, 120_000);

  it('keeps a viable modern mixed force in the deterministic Era 9 fixture', () => {
    const metrics = measured('playability-era-9', () => simulateLateEraAIRounds({
      seed: 'playability-era-9',
      challenge: 'standard',
      turns: 20,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['aggressive', 'trader'],
    }));

    for (const share of Object.values(metrics.modernUnitShareByCiv)) {
      expect(share).toBeGreaterThanOrEqual(0.6);
    }
    for (const era of Object.values(metrics.eraByCiv)) {
      expect(era).toBeGreaterThanOrEqual(9);
    }
  }, 120_000);

  // #1693: `spyMissionsStarted` is derived from `espionage:mission-started` — it is not a
  // second, end-of-round derivation. This drives one real AI turn whose only non-default
  // input is a mission-ready spy, so a zero here means the instrumentation missed a start
  // that actually happened.
  it('records an actual AI mission start in the campaign counters (#1693)', () => {
    const samples: CampaignRoundSample[] = [];
    const result = measured('mission-metrics-1693', () => runAICampaign({
      seed: 'mission-metrics-1693',
      challenge: 'explorer',
      turns: 1,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['diplomatic', 'trader'],
      observe: sample => samples.push(sample),
      prepareState: seedMissionReadyAiSpy,
    }));

    const spyOwner = Object.values(result.finalState.civilizations)
      .filter(civ => !civ.isHuman)
      .map(civ => civ.id)
      .sort()[0]!;
    const mission = result.finalState.espionage![spyOwner]!.spies['unit-1693-spy']!.currentMission;
    expect(mission).not.toBeNull();

    expect(samples).toHaveLength(1);
    expect(samples[0]!.espionageEventCounts?.['mission-started']).toBe(1);
    const civSample = samples[0]!.civs.find(civ => civ.civId === spyOwner)!;
    expect(civSample.spyMissionsStarted).toBe(1);
    expect(civSample.spyMissionsStartedByType).toEqual({ [mission!.type]: 1 });
  }, 60_000);
});

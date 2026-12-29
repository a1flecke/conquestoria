import type { WorkingState } from '@/core/working-state';
import { afterAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { captureAIUsage, emptyUsage, inventory, refusedByHiddenUnit, usageFailures } from './ai-action-usage';
import { AI_ACTION_FAMILIES, campaignUsage, campaignUsageFailures } from './ai-usage-policy';
import type { GameState, OpponentChallenge } from '@/core/types';
import { hexKey } from '@/kernel/hex-utils';
import { declareWarGoal } from '@/systems/war-goal-system';
import { createNewGame } from '@/engine/setup/game-state';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { createSpyFromUnit } from '@/systems/espionage-system';
import {
  runAICampaign,
  type AISimulationOptions,
} from './ai-playability-fixture';
import type { CampaignRoundSample } from './campaign-sample';
import { scoreAIQuality } from './ai-quality-scorecard';
import { embarked, piece, scene, surveyed } from '../engine/ai/puzzles/puzzle-harness';
import { besieged, caughtSpy, ironForSale, seceded } from '../engine/ai/puzzles/strategy-boards';
import { createMicroBoard } from '../helpers/micro-board';
import { techsThrough } from '../helpers/midgame-boards';
import { owned, ownedAll, ownedDiplomacy, ownedFirst } from '../helpers/owned-state';
import { simTimeout } from '../helpers/sim-timeout';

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
        ...created.spy,
        status: 'stationed',
        targetCivId: target.owner,
        targetCityId: target.id,
      },
    },
  };
  return state;
}

/**
 * #2305: the two end-to-end smokes of default CI are this hot-seat campaign and the Era 9 campaign below. Every other
 * action family is given its own MicroBoard opportunity. The thirty-campaign matrix runs with AI_SIM_EXTENDED=1.
 */
const SHORT_SCENARIOS: AISimulationOptions[] = [
  {
    seed: 'playability-e',
    challenge: 'standard',
    turns: 20,
    mapSize: 'small',
    humanCount: 2,
    aiCount: 1,
    personalitySet: ['aggressive'],
  },
];

/** Every seed the usage matrix records beside its scenarios; the floor is checked only when all of them ran. */
const SEEDED = [
  'rally-opportunity-1989', 'idle-rest-opportunity-1934', 'intercept-opportunity-1934', 'trade-route-opportunity-1934',
  'vassalage-settlement-opportunity-1934', 'war-opportunity-2305', 'playability-era-9', 'mission-metrics-1693',
  'air-assault-opportunity-2308', 'breach-opportunity-2308', 'recon-opportunity-2308', 'patrol-opportunity-2308',
  'publish-opportunity-2309', 'procurement-opportunity-2309', 'reabsorb-opportunity-2309', 'reorder-opportunity-2309',
] as const;

/** One AI round on a MicroBoard, with the AI's use of every action recorded. */
function aiRound(board: GameState) {
  const { result, usage } = captureAIUsage(() => processNonHumanMajorRound(board, new EventBus()).state);
  return { after: result, usage };
}

const at = (q: number, r: number) => ({ q, r });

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
  afterAll(() => { expect(matrix.failures(scenarios.length + SEEDED.length)).toEqual([]); });

  it('spends Rally on a wounded army through a real AI round', () => {
    const board = createMicroBoard({
      civs: { 'ai-1': { cities: [at(7, 7)], units: [['warrior', at(5, 5)], ['great_general', at(5, 5)]] } },
    });
    const warrior = ownedFirst(board.units, unit => unit.owner === 'ai-1' && unit.type === 'warrior');
    warrior.health = 40;
    warrior.landSupply = { state: 'severe', hostileUnsupportedTurns: 5, suppliedTurnsSinceRecovery: 0 };
    ownedFirst(board.units, unit => unit.type === 'great_general').generalDefinitionId = 'gen_hannibal';
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[0], usage);
    expect(usage.rally).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(after.units[warrior.id]!.health).toBeGreaterThan(40);
  });

  // #1934: before any plan forms, a wounded unit belongs to no plan, so only the idle-unit rest can heal it.
  it('rests a badly wounded unit that no plan owns through a real AI round', () => {
    // Near the capital, so supplied, but not in it: in a friendly city a unit heals more than a rest would.
    const board = createMicroBoard({
      civs: { 'ai-1': { cities: [at(7, 7)], units: [['warrior', at(7, 5)], ['warrior', at(7, 7)]] } },
    });
    const warrior = ownedFirst(board.units, unit => unit.owner === 'ai-1' && unit.position.r === 5);
    warrior.health = 40;
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[1], usage);
    expect(usage.rest).toEqual({ attempts: 1, successes: 1, denials: 0 });
    // A rest heals HEAL_RESTING; walking on outside its own territory would have healed nothing.
    expect(processTurn(after, new EventBus()).units[warrior.id]!.health).toBe(55);
  });

  // #1934: an intercept needs a fighter at war beside an enemy it can see, which a short campaign reaches only by luck.
  it('stands a fighter on intercept against an enemy bomber it can see through a real AI round', () => {
    const board = createMicroBoard({
      width: 12, height: 12,
      civs: {
        player: { cities: [at(8, 4)], units: [['bomber', at(8, 4)]] },
        'ai-1': { cities: [at(3, 4)], units: [['jet_fighter', at(3, 4)]], atWarWith: ['player'] },
      },
    });
    for (const city of ownedAll(board.cities)) city.buildings.push('airfield');
    for (const unit of ownedAll(board.units)) {
      const base = Object.values(board.cities).find(city => city.owner === unit.owner)!;
      unit.airBase = { kind: 'city', cityId: base.id };
    }
    const enemyBase = Object.values(board.cities).find(city => city.owner === 'player')!;
    owned(owned(board.civilizations, 'ai-1'), 'visibility').tiles[hexKey(enemyBase.position)] = 'visible';
    const fighter = ownedFirst(board.units, unit => unit.type === 'jet_fighter');
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[2], usage);
    expect(usage.intercept.successes).toBeGreaterThan(0);
    expect(after.units[fighter.id]?.airMission).toBe('intercept');
  });

  // #1934: a trade route needs an idle trader, which an AI trains only while a city waits on a material a partner could
  // sell. This board seeds an idle caravan and a second city to send it to; the route comes from the real AI turn.
  it('sends an idle caravan on a trade route through a real AI round', () => {
    const board = createMicroBoard({
      civs: { 'ai-1': { cities: [at(7, 7), at(7, 2)], units: [['caravan', at(7, 7)]] } },
    });
    const seen = owned(owned(board.civilizations, 'ai-1'), 'visibility').tiles;
    for (const key of Object.keys(board.map.tiles)) seen[key] ??= 'fog';
    const caravan = ownedFirst(board.units, unit => unit.type === 'caravan');
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[3], usage);
    expect(usage.route.successes).toBeGreaterThan(0);
    expect(after.units[caravan.id]?.committedToRouteId).toBeDefined();
  });

  // #1934: a vassalage settlement needs a war fought for vassalage and a two-to-one lead over the rival.
  it('offers a vassalage settlement from a decisive lead through a real AI round', () => {
    const board = createMicroBoard({
      width: 12, height: 12, turn: 40,
      civs: {
        'ai-1': {
          cities: [at(2, 2)],
          units: [['tank', at(3, 2)], ['tank', at(2, 3)], ['tank', at(1, 3)], ['tank', at(6, 6)]],
          atWarWith: ['ai-2'],
        },
        // The beaten-down rival a real war leaves behind: era 2 and less than half its peak army.
        'ai-2': { cities: [at(8, 8)], units: [['warrior', at(7, 6)]], atWarWith: ['ai-1'], techs: techsThrough(2) },
      },
    });
    Object.assign(ownedDiplomacy(owned(board.civilizations, 'ai-2')).vassalage, { peakCities: 2, peakMilitary: 4 });
    const state = declareWarGoal(board, 'ai-1', 'ai-2', 'force_vassalage', undefined, board.turn);
    expect(state.civilizations['ai-1']!.diplomacy.warGoals?.['ai-2']?.kind).toBe('force_vassalage');
    const { usage } = aiRound(state);
    matrix.record(SEEDED[4], usage);
    expect(usage.settlement.successes).toBeGreaterThan(0);
  });

  it('goes to war on an almost undefended neighbour through a real AI round', () => {
    const board = createMicroBoard({
      width: 12, height: 12, turn: 40,
      civs: {
        player: { cities: [at(2, 5)], units: [['warrior', at(2, 5)]] },
        'ai-1': {
          cities: [at(7, 5)],
          units: [['swordsman', at(4, 5)], ['swordsman', at(4, 4)], ['swordsman', at(4, 6)], ['swordsman', at(7, 5)]],
        },
      },
    });
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[5], usage);
    expect(usage.war.successes).toBeGreaterThan(0);
    expect(after.civilizations['ai-1']!.diplomacy.atWarWith).toContain('player');
  });

  // #2308: a helicopter or a scout aircraft at the front, a general before a walled city and a patrol over a convoy each
  // need pieces that a short campaign never brings together.
  /** The AI's city on `board` with `building`, and `aircraft` based in it. */
  function based(board: WorkingState, building: string, aircraft: string): WorkingState {
    const home = ownedFirst(board.cities, city => city.owner === 'ai-1');
    home.buildings.push(building);
    owned(board.units, aircraft).airBase = { kind: 'city', cityId: home.id };
    return board;
  }

  it('flies soldiers over the water to the city its army besieges through a real AI round', () => {
    const board = based(scene({
      width: 10, height: 12, tiles: Object.fromEntries(Array.from({ length: 10 }, (_, q) => [`${q},6`, { terrain: 'coast' as const }])),
      player: { cities: [at(5, 1)], atWarWith: ['ai-1'] }, ai: { cities: [at(5, 8)] },
      pieces: [
        piece('lift', 'attack_helicopter', 'ai-1', at(5, 8)), piece('troops', 'infantry', 'ai-1', at(5, 8)),
        piece('siege', 'infantry', 'ai-1', at(5, 3)), piece('guard', 'rifleman', 'player', at(5, 1)),
      ],
    }), 'helicopter_base', 'lift');
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[8], usage);
    expect(usage.airAssault).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(after.units['troops']!.position.r).toBeLessThan(6);
  });

  it('has a general breach the walls its army stands at through a real AI round', () => {
    const board = scene({
      player: { cities: [at(5, 5)], atWarWith: ['ai-1'] }, ai: { cities: [at(8, 5)] },
      pieces: [
        piece('gun', 'catapult', 'ai-1', at(7, 5)), piece('soldier', 'swordsman', 'ai-1', at(6, 5)),
        piece('general', 'great_general', 'ai-1', at(6, 5)), piece('guard', 'warrior', 'player', at(5, 5)),
      ],
    });
    ownedFirst(board.cities, city => city.owner === 'player').buildings.push('walls');
    owned(board.units, 'general').generalDefinitionId = 'gen_mehmed';
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[9], usage);
    expect(usage.breach).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(Object.values(after.cities).some(city => city.breach !== undefined)).toBe(true);
  });

  it('scouts an enemy city out of view from the air through a real AI round', () => {
    const city = at(5, 2);
    const seen = surveyed(scene({
      player: { cities: [city], atWarWith: ['ai-1'] }, ai: { cities: [at(5, 7)] }, pieces: [piece('scout', 'recon_aircraft', 'ai-1', at(5, 7))],
    }), 'ai-1');
    const board = based(surveyed(seen, 'ai-1', [hexKey(city)]), 'airfield', 'scout');
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[10], usage);
    expect(usage.recon).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(after.civilizations['ai-1']!.visibility.tiles[hexKey(city)]).toBe('visible');
  });

  it('flies a patrol over its soldiers at sea through a real AI round', () => {
    const board = based(embarked(surveyed(scene({
      width: 14, height: 11,
      tiles: Object.fromEntries([4, 5, 6, 7, 8, 9].flatMap(q => Array.from({ length: 11 }, (_, r) => [`${q},${r}`, { terrain: 'coast' as const }]))),
      player: { cities: [at(12, 5)], atWarWith: ['ai-1'] }, ai: { cities: [at(2, 5)] },
      pieces: [
        piece('patrol', 'maritime_patrol_aircraft', 'ai-1', at(2, 5)), piece('boat', 'troop_transport', 'ai-1', at(5, 5)),
        piece('one', 'infantry', 'ai-1', at(3, 5)), piece('two', 'infantry', 'ai-1', at(3, 4)),
      ],
    }), 'ai-1'), 'boat', ['one', 'two']), 'airfield', 'patrol');
    const { after, usage } = aiRound(board);
    matrix.record(SEEDED[11], usage);
    expect(usage.patrol).toEqual({ attempts: 1, successes: 1, denials: 0 });
    expect(after.patrolReveals).toContainEqual(expect.objectContaining({ ownerCivId: 'ai-1', center: at(5, 5) }));
  });

  it.each([
    { family: 'publish', seed: SEEDED[12], act: 'goes public about who struck it', board: caughtSpy },
    { family: 'procurement', seed: SEEDED[13], act: 'sets terms to buy a material on its trade route', board: ironForSale },
    { family: 'reabsorb', seed: SEEDED[14], act: 'buys back a city that seceded', board: () => seceded(80, 1000) },
    { family: 'reorder', seed: SEEDED[15], act: 'puts a defender before a library', board: () => besieged('library') },
  ] as const)('$act through a real AI round ($family)', ({ family, seed, board }) => {
    const { usage } = aiRound(board());
    matrix.record(seed, usage);
    expect(usage[family]).toEqual({ attempts: 1, successes: 1, denials: 0 });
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
    expect(campaignUsageFailures('short', totals, { reorder: '#1934' })).toEqual(expect.arrayContaining([
      'move: zero uses in 0 attempts', 'reorder: remove stale exception #1934',
      'reorder: 2/100 denied by a unit the AI could not see (occupied 2)',
    ]));
  });

  it('waits for fighters only in the long campaigns, and still counts the action as part of the AI (#2596)', () => {
    const zero = 'intercept: zero uses in 0 attempts';
    expect(campaignUsageFailures('long', emptyUsage())).not.toContain(zero);
    expect(campaignUsageFailures('long', emptyUsage())).toContain('strike: zero uses in 0 attempts');
    expect(campaignUsageFailures('short', emptyUsage())).toContain(zero);
    expect(campaignUsageFailures('extended', emptyUsage())).toContain(zero);
    expect(AI_ACTION_FAMILIES).toContain('intercept');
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
      const samples: CampaignRoundSample[] = [];
      const metrics = measured(options.seed, () => runAICampaign({ ...options, observe: sample => samples.push(sample) }).metrics);

      expect(scoreAIQuality(samples).categories['research-stall'].mistakes).toBe(0);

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
    simTimeout(2_000),
  );

  it('never submits a policy the empire lacks capacity for (#1989)', () => {
    // Twelve cities and no administration: every policy the empire might want is over its capacity.
    const cities = [1, 5, 9].flatMap(q => [1, 5, 9, 13].map(r => at(q, r)));
    const board = createMicroBoard({ width: 16, height: 16, turn: 52, civs: { 'ai-1': { cities, units: [], gold: 500 } } });
    const { usage } = aiRound(board);
    expect(usage.policy).toEqual({ attempts: 0, successes: 0, denials: 0 });
  });

  it('keeps a viable modern mixed force in the deterministic Era 9 fixture', () => {
    const samples: CampaignRoundSample[] = [];
    const metrics = measured('playability-era-9', () => runAICampaign({
      lateEra: true,
      observe: sample => samples.push(sample),
      seed: 'playability-era-9',
      challenge: 'standard',
      turns: 20,
      mapSize: 'small',
      humanCount: 1,
      aiCount: 2,
      personalitySet: ['aggressive', 'trader'],
    }).metrics);

    expect(metrics.repeatedJourneyRefusals).toEqual([]);
    expect(scoreAIQuality(samples).categories['research-stall'].mistakes).toBe(0);
    for (const share of Object.values(metrics.modernUnitShareByCiv)) {
      expect(share).toBeGreaterThanOrEqual(0.6);
    }
    for (const era of Object.values(metrics.eraByCiv)) {
      expect(era).toBeGreaterThanOrEqual(9);
    }
  }, simTimeout(8_000));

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

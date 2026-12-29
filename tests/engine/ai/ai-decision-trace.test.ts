import type { GameState } from '@/core/types';
import { shortOf } from '../../helpers/force-demand';
import { fixtureValue } from '../../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createAIDecisionTrace, createProductionTraces, type AIDecisionTrace } from '@/engine/ai/ai-decision-trace';
import { because, type AITerms } from '@/engine/ai/ai-decision-why';
import { processNonHumanMajorRound } from '@/engine/ai/ai-round-scheduler';
import { processTurn } from '@/engine/turn/turn-manager';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { createUnit } from '@/domain/units/unit-creation.commands';
import { BEAST_OWNER } from '@/kernel/owner-kind';
import { hexKey } from '@/kernel/hex-utils';
import {
  diagnoseComputerPlayerRoundStalls,
  formatComputerPlayerAttribution,
} from '../../helpers/computer-player-attribution';
import { owned } from '../../helpers/owned-state';

const reasonFor = (terms: AITerms) => because(terms, 'points');

/** A round of a campaign that has begun in earnest: plans are held, cities build, and neighbours have met. */
function playedRounds(rounds: number): { traces: readonly AIDecisionTrace[]; wars: string[] } {
  let state: GameState = createNewGame({ civType: 'rome', mapSize: 'small', opponentCount: 3, gameTitle: 'why', seed: 'why-2310' });
  const traces: AIDecisionTrace[] = [];
  const wars: string[] = [];
  const bus = new EventBus();
  bus.on('diplomacy:war-declared', ({ attackerId, defenderId }) => { wars.push(`${attackerId}:declare_war:${defenderId}`); });
  for (let round = 0; round < rounds; round += 1) {
    const result = processNonHumanMajorRound(state, bus);
    traces.push(...result.traces);
    state = processTurn(result.state, bus);
  }
  return { traces, wars };
}

describe('AI decision traces', () => {
  it('keeps only the top twelve candidates in deterministic score order', () => {
    const trace = createAIDecisionTrace({
      actorId: 'ai-1',
      turn: 12,
      decision: 'objective',
      selectedId: 'candidate-14',
      why: reasonFor({ 'what the target is worth': 14 }),
      candidates: Array.from({ length: 15 }, (_, index) => ({
        id: `candidate-${index}`,
        score: index,
        eligible: index % 2 === 0,
        reasonCodes: [],
      })),
    });

    expect(trace.candidates).toHaveLength(12);
    expect(fixtureValue(trace.candidates[0]).id).toBe('candidate-14');
    expect(trace.candidates.at(-1)?.id).toBe('candidate-3');
    expect(trace.why?.text).toBe('+14 points: what the target is worth +14');
  });

  it('defensively copies transient trace candidates', () => {
    const candidates = [{
      id: 'candidate',
      score: 10,
      eligible: true,
      reasonCodes: ['nearby'],
    }];
    const trace = createAIDecisionTrace({
      actorId: 'ai-1',
      turn: 12,
      decision: 'objective',
      selectedId: 'candidate',
      why: null,
      candidates,
    });
    fixtureValue(candidates[0]).reasonCodes.push('mutated');

    expect(fixtureValue(trace.candidates[0]).reasonCodes).toEqual(['nearby']);
  });

  it('names the two largest reasons, for or against, and their sum', () => {
    expect(because({ 'the blow': 4.13, 'the way there': -0.4, 'danger afterwards': -0.92 })).toEqual({
      gain: 4.13 - 0.4 - 0.92,
      unit: 'PTE',
      drivers: [{ what: 'the blow', worth: 4.13 }, { what: 'danger afterwards', worth: -0.92 }],
      text: '+2.8 PTE: the blow +4.1, danger afterwards -0.9',
    });
    expect(because({}).text).toBe('+0.0 PTE: nothing better to do +0.0');
  });

  it('traces each thing put in a queue with every source of the demand it fills (#2250)', () => {
    const [warrior, granary] = createProductionTraces('ai-1', 18, [
      {
        cityId: 'city-a',
        itemId: 'warrior',
        kind: 'unit',
        fulfilledRole: 'frontline',
        cause: { kind: 'demand', shortfallBySource: shortOf(['crisis-response-readiness', 'home-guard']) },
        score: 212,
        why: reasonFor({ 'a city in danger': 212 }),
        trigger: 'empty-queue',
      },
      {
        cityId: 'city-b',
        itemId: 'granary',
        kind: 'building',
        score: 14,
        why: reasonFor({ 'what it yields': 14 }),
        trigger: 'purchase-refill',
      },
    ]);

    expect(warrior).toMatchObject({
      decision: 'production',
      selectedId: 'city-a:warrior',
      why: { gain: 212, unit: 'points' },
      candidates: [{
        id: 'city-a:warrior',
        score: 212,
        eligible: true,
        reasonCodes: ['empty-queue', 'role:frontline', 'crisis-response-readiness', 'home-guard'],
      }],
    });
    expect(granary?.selectedId).toBe('city-b:granary');
  });

  it('says why for everything the AI chooses in a campaign (#2310)', () => {
    const { traces, wars } = playedRounds(45);

    const chosen = traces.filter(trace => trace.selectedId !== null);
    const mute = chosen.filter(({ why }) => !why || why.drivers.length === 0 || why.drivers.length > 2
      || why.drivers.some(({ what, worth }) => what === '' || !Number.isFinite(worth)) || !why.text.includes(why.drivers[0]?.what ?? '?')
      || !Number.isFinite(why.gain));
    expect(mute).toEqual([]);
    expect(traces.filter(trace => trace.selectedId === null && trace.why !== null)).toEqual([]);
    // Every kind the AI decides was there to be asked.
    expect([...new Set(chosen.map(({ decision }) => decision))].sort())
      .toEqual(['diplomacy', 'intent', 'objective', 'plan', 'production', 'tactical']);
    const declared = new Set(traces.map(({ actorId, selectedId }) => `${actorId}:${selectedId ?? ''}`));
    expect(wars.filter(war => !declared.has(war))).toEqual([]);
  }, 60_000);

  it('diagnoses an awakened beast stalled behind a single mountain obstacle inside its leash (#2250)', () => {
    const state = createNewGame({
      civType: 'rome',
      mapSize: 'small',
      opponentCount: 1,
      gameTitle: 'beast-stall-attribution',
      seed: 'beast-stall-2250',
      settingsOverrides: { beastsMode: 'wild' },
    });
    const center = { q: 6, r: 6 };
    const blocker = { q: 7, r: 6 };
    const intruderAt = { q: 8, r: 6 };
    for (const [id, u] of Object.entries(state.units)) {
      if (Math.abs(u.position.q - center.q) <= 4 && Math.abs(u.position.r - center.r) <= 4) {
        state.units[id] = { ...u, position: { q: 1, r: 1 } };
      }
    }
    const mapTiles = owned(state, 'map').tiles;
    for (const dq of [-2, -1, 0, 1, 2, 3]) {
      for (const dr of [-2, -1, 0, 1, 2]) {
        const tile = mapTiles[hexKey({ q: center.q + dq, r: center.r + dr })];
        if (tile) tile.terrain = 'plains';
      }
    }
    const mountainTile = mapTiles[hexKey(blocker)];
    if (mountainTile) mountainTile.terrain = 'mountain';
    const secondBlocker = mapTiles[hexKey({ q: 7, r: 5 })];
    if (secondBlocker) secondBlocker.terrain = 'mountain';

    const beast = createUnit('beast_boar', BEAST_OWNER, center, state.idCounters);
    state.units[beast.id] = beast;
    state.beasts = {
      mode: 'wild',
      lairs: {
        'lair-giant_boar': {
          id: 'lair-giant_boar',
          beastId: 'giant_boar',
          position: center,
          status: 'awake',
          awakenedTurn: 1,
          strength: 1,
          unitIds: [beast.id],
        },
      },
      sightingsByCiv: {},
      pendingHoardChoices: [],
    };
    const intruder = createUnit('warrior', 'player', intruderAt, state.idCounters);
    state.units[intruder.id] = intruder;
    owned(state.civilizations, 'player').units.push(intruder.id);

    const after = structuredClone(state);
    const stalls = diagnoseComputerPlayerRoundStalls(state, after);
    const wurmStall = stalls.find(s => s.unitId === beast.id);
    expect(wurmStall).toBeDefined();
    expect(wurmStall?.actorKind).toBe('beast');
    expect(wurmStall?.stallReason).toBe('greedy-step-blocked-by-obstacle');
    const summary = formatComputerPlayerAttribution({
      enqueued: [],
      unitCountsByDemandSource: {},
      purchased: [],
      executorRefusals: [],
      stalls,
    });
    expect(summary).toContain('Stalls: 1');
  });
});

import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { createAIDecisionTrace, createAIProductionAttributionTrace } from '@/ai/ai-decision-trace';
import { createNewGame } from '@/core/game-state';
import { EventBus } from '@/core/event-bus';
import { beastsPhase } from '@/core/round-phases/beasts';
import { createRoundPhaseContext } from '@/core/round-phases/types';
import { createUnit } from '@/systems/unit-lifecycle';
import { BEAST_OWNER } from '@/systems/beast-system';
import { hexKey } from '@/systems/hex-utils';
import {
  diagnoseComputerPlayerRoundStalls,
  formatComputerPlayerAttribution,
} from '../helpers/computer-player-attribution';
import { owned } from '../helpers/owned-state';

describe('AI decision traces', () => {
  it('keeps only the top twelve candidates in deterministic score order', () => {
    const trace = createAIDecisionTrace({
      actorId: 'ai-1',
      turn: 12,
      decision: 'objective',
      selectedId: 'candidate-14',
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
      candidates,
    });
    fixtureValue(candidates[0]).reasonCodes.push('mutated');

    expect(fixtureValue(trace.candidates[0]).reasonCodes).toEqual(['nearby']);
  });

  it('builds a deterministic production attribution trace carrying demandSourceIds (#2250)', () => {
    const trace = createAIProductionAttributionTrace('ai-1', 18, [
      {
        cityId: 'city-a',
        itemId: 'warrior',
        kind: 'unit',
        fulfilledRole: 'frontline',
        demandSourceIds: ['crisis-response-readiness', 'home-guard'],
        score: 212,
        trigger: 'empty-queue',
      },
      {
        cityId: 'city-b',
        itemId: 'granary',
        kind: 'building',
        demandSourceIds: [],
        score: 14,
        trigger: 'purchase-refill',
      },
    ]);

    expect(trace.decision).toBe('production');
    expect(trace.selectedId).toBe('city-a:warrior');
    expect(fixtureValue(trace.candidates[0])).toEqual({
      id: 'city-a:warrior',
      score: 212,
      eligible: true,
      reasonCodes: ['empty-queue', 'role:frontline', 'crisis-response-readiness', 'home-guard'],
    });
  });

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
    fixtureValue(state.civilizations.player).units.push(intruder.id);

    const bus = new EventBus();
    const after = beastsPhase.run(
      structuredClone(state),
      createRoundPhaseContext(state, bus, { ownsInput: true }),
    );
    const stalls = diagnoseComputerPlayerRoundStalls(state, after);
    const wurmStall = stalls.find(s => s.unitId === beast.id);
    expect(wurmStall).toBeDefined();
    expect(wurmStall?.actorKind).toBe('beast');
    expect(wurmStall?.stallReason).toBe('greedy-step-blocked-by-obstacle');
    const summary = formatComputerPlayerAttribution({
      productionChoices: [],
      rushPurchases: [],
      unitCountsByDemandSource: {},
      executorRefusals: [],
      stalls,
    });
    expect(summary).toContain('Stalls: 1');
  });
});

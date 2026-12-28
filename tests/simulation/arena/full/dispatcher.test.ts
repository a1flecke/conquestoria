import { describe, expect, it } from 'vitest';
import { assertSimulationEquivalent } from '../../../helpers/deterministic-state';
import { simTimeout } from '../../../helpers/sim-timeout';
import { runAICampaign } from '../../ai-playability-fixture';
import { arenaRoundOptions, assignArenaSeats } from '../../arena-match';
import { CURRENT_AI } from '../frozen-ai';
import { ARENA_MATRIX } from '../full-arena';

describe('AI arena dispatcher (#1934)', () => {
  it('routing every civ through the arena dispatcher with the current AI changes nothing', () => {
    const base = {
      seed: 'arena-mirror', challenge: 'standard' as const, turns: 12, mapSize: 'medium' as const,
      humanCount: 1, aiCount: 3, personalitySet: ARENA_MATRIX[0]!.personalities, aiPlaysHumanSeats: true,
    };
    let seats: Record<string, 'current' | 'baseline'> = {};
    const plain = runAICampaign(base);
    const routed = runAICampaign({
      ...base,
      prepareState: state => {
        seats = assignArenaSeats(Object.keys(state.civilizations), false);
        return state;
      },
      majorRoundOptions: arenaRoundOptions(() => seats, { current: CURRENT_AI, baseline: CURRENT_AI }),
    });
    expect(Object.values(seats)).toContain('baseline');
    assertSimulationEquivalent(routed.finalState, plain.finalState, 'arena dispatcher');
  }, simTimeout(30_000));
});

import { describe, expect, it } from 'vitest';
import { firstSimulationDivergence } from '../../helpers/deterministic-state';
import { runScenario, scenarioBySeed, SCENARIO_TIMEOUT_MS } from './campaign-scenarios';

/**
 * #1005 — short checks of the campaign options. The full-length determinism and save/reload checks compare against a
 * matrix campaign, so they sit beside it in `matrix/lh-explorer-small.test.ts` and `matrix/lh-late-era-hotseat.test.ts`.
 */

describe('long-horizon determinism', () => {
  it(
    'stopOnGameOver is inert on a campaign that never ends early',
    () => {
      // Guards the campaign-only option: with no victory, the loop, its
      // per-round invariants, and the final state must be identical whether
      // stopOnGameOver is set or not.
      const scenario = { ...scenarioBySeed('lh-explorer-small'), turns: 15 };
      const withFlag = runScenario({ ...scenario, stopOnGameOver: true });
      const withoutFlag = runScenario({ ...scenario, stopOnGameOver: false });

      expect(withFlag.termination.reason).toBe('turn-cap');
      expect(withFlag.termination.roundsCompleted).toBe(15);
      expect(firstSimulationDivergence(withFlag.finalState, withoutFlag.finalState)).toBeNull();
    },
    SCENARIO_TIMEOUT_MS,
  );
});

describe('long-horizon observer seats', () => {
  it(
    'aiPlaysHumanSeats leaves no human seat, and a real seat is still human without it',
    () => {
      const scenario = { ...scenarioBySeed('lh-explorer-small'), turns: 3 };
      const observed = runScenario({ ...scenario, aiPlaysHumanSeats: true });
      const withSeat = runScenario({ ...scenario, aiPlaysHumanSeats: false });

      expect(Object.values(observed.finalState.civilizations).filter(civ => civ.isHuman)).toEqual([]);
      expect(observed.finalState.opponentAI?.majorCivs.player?.lastExecutedTurn).toBeGreaterThan(0);
      expect(Object.values(withSeat.finalState.civilizations).filter(civ => civ.isHuman).map(civ => civ.id))
        .toEqual(['player']);
    },
    SCENARIO_TIMEOUT_MS,
  );
});

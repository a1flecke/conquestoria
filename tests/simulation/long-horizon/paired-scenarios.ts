import type { LongHorizonScenario } from './campaign-report';

/**
 * Campaigns only the paired-seeds comparison plays (`yarn test:ai-paired`, `paired-seeds-plan.ts`). They left the
 * long-horizon suite with #2313: many seeds of a fast campaign tell a real change from luck, one game does not.
 */
export const PAIRED_ONLY_SCENARIOS: readonly LongHorizonScenario[] = [
  {
    seed: 'lh-veteran-small', challenge: 'veteran', mapSize: 'small',
    humanCount: 1, aiCount: 3, turns: 300,
    personalities: ['aggressive', 'expansionist', 'trader'], lateEra: false, stopOnGameOver: true,
    aiPlaysHumanSeats: true,
  },
  {
    seed: 'lh-hotseat-medium', challenge: 'standard', mapSize: 'medium',
    humanCount: 2, aiCount: 2, turns: 300,
    personalities: ['aggressive', 'trader'], lateEra: false, stopOnGameOver: true, aiPlaysHumanSeats: true,
  },
  {
    seed: 'lh-standard-medium', challenge: 'standard', mapSize: 'medium',
    humanCount: 1, aiCount: 3, turns: 400,
    personalities: ['diplomatic', 'trader', 'expansionist'], lateEra: false, stopOnGameOver: true,
    aiPlaysHumanSeats: true,
  },
];

import { engineCombatCommandPort, engineMovementCommandPort } from '@/engine/commands';
import { processRebelTurn } from '@/systems/rebel-behavior';
import type { RoundPhase } from './types';

/**
 * #2312: rebel bands act after the barbarians and before the city-states, so a revolt that started this round shows
 * on the map before its band first moves against it.
 */
export const rebelsPhase: RoundPhase = { id: 'rebels', run: (state, context) => processRebelTurn(state, context.bus, engineMovementCommandPort, engineCombatCommandPort) };

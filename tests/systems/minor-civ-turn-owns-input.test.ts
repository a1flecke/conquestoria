import { workingStateOf } from '@/core/working-state';
import { describe, expect, it, vi } from 'vitest';
import { deepFreeze } from '@/kernel/published-state-freeze';
import { EventBus } from '@/kernel/event-bus';
import { createNewGame } from '@/engine/setup/game-state';
import { processTurn } from '@/engine/turn/turn-manager';
import type { GameState } from '@/core/types';
import { foundCityInState } from '@/systems/city-founding-system';
import { processMinorCivTurn as rawProcessMinorCivTurn } from '@/domain/minor-civs/minor-civ.turn';
import { fallbackCombatCommandPort } from '@/systems/combat-command-fallback';
const processMinorCivTurn = (
  state: Parameters<typeof rawProcessMinorCivTurn>[0],
  bus: Parameters<typeof rawProcessMinorCivTurn>[1],
) => rawProcessMinorCivTurn(state, bus, undefined, fallbackCombatCommandPort);
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedDiplomacy } from '../helpers/owned-state';
import { isWholeState } from '../helpers/whole-state';

/**
 * The city-states' turn works on the round's state without a whole-state copy (#1934) and never writes to it (#1976),
 * including where it compares with the state it started from: a vassal joins a war its overlord entered in the turn.
 */

function recordingBus(): { bus: EventBus; emitted: unknown[] } {
  const bus = new EventBus();
  const emitted: unknown[] = [];
  const emit = bus.emit.bind(bus);
  bus.emit = ((type: string, payload: unknown) => {
    emitted.push([type, structuredClone(payload)]);
    return emit(type as never, payload as never);
  }) as typeof bus.emit;
  return { bus, emitted };
}

function foundCapital(state: GameState, civId: string): GameState {
  const settlerId = state.civilizations[civId]!.units.find(id => state.units[id]?.type === 'settler');
  if (!settlerId) throw new Error(`${civId} has no settler`);
  return foundCityInState(state, settlerId).state;
}

/** The player is the overlord of ai-1, and a city-state coalition against the player declares war this turn. */
function overlordAttackedByCoalition(): { state: GameState; memberId: string } {
  let state = createNewGame(undefined, '1934-minor-civ-owns-input', 'small');
  state = workingStateOf(foundCapital(foundCapital(state, 'player'), 'ai-1'));
  ownedDiplomacy(owned(state.civilizations, 'player')).vassalage.vassals = ['ai-1'];
  ownedDiplomacy(owned(state.civilizations, 'ai-1')).vassalage.overlord = 'player';
  const memberId = Object.keys(state.minorCivs).find(id => !state.minorCivs[id]!.isDestroyed);
  if (!memberId) throw new Error('no city-state');
  state.minorCivCoalitions = {
    'coalition-1': {
      id: 'coalition-1', targetCivId: 'player', memberIds: [memberId],
      status: 'forming', createdTurn: state.turn, updatedTurn: state.turn, cooldownUntilTurn: state.turn,
    },
  };
  return { state, memberId };
}

describe('city-states\' turn on a frozen state (#1934, #1976)', () => {
  it('drags the vassal into its overlord\'s new war', () => {
    const { state, memberId } = overlordAttackedByCoalition();
    const before = structuredClone(state);
    const { bus, emitted } = recordingBus();

    const next = processMinorCivTurn(deepFreeze(state), bus);

    expect(next.civilizations.player!.diplomacy.atWarWith).toContain(memberId);
    expect(next.civilizations['ai-1']!.diplomacy.atWarWith).toContain(memberId);
    expect(emitted).toContainEqual(['diplomacy:vassal-auto-war', { vassalId: 'ai-1', overlordId: 'player', targetCivId: memberId }]);
    assertSimulationEquivalent(state, before, 'input untouched');
  });

  // 10.7 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('plays a city-state world over many rounds without writing to its input', () => {
    let state = createNewGame({ civType: 'rome', mapSize: 'medium', opponentCount: 2, gameTitle: 'Owned minor turn', seed: '1934-minor-civ-rounds' });
    for (let round = 0; round < 30; round += 1) {
      const before = structuredClone(state);
      const input = deepFreeze(state);
      const clone = vi.spyOn(globalThis, 'structuredClone');
      processMinorCivTurn(input, new EventBus());
      const wholeStateCopies = clone.mock.calls.filter(([value]) => isWholeState(value)).length;
      clone.mockRestore();
      expect(wholeStateCopies, `round ${round}`).toBe(0);
      assertSimulationEquivalent(input, before, `round ${round}: input untouched`);
      state = workingStateOf(processTurn(input, new EventBus()));
    }
  }, simTimeout(5_360));
});

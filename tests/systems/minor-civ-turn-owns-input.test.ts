import { describe, expect, it } from 'vitest';
import { EventBus } from '@/core/event-bus';
import { createNewGame } from '@/core/game-state';
import { processTurn } from '@/core/turn-manager';
import type { GameState } from '@/core/types';
import { foundCityInState } from '@/systems/city-founding-system';
import { processMinorCivTurn } from '@/systems/minor-civ-system';
import { assertSimulationEquivalent } from '../helpers/deterministic-state';
import { simTimeout } from '../helpers/sim-timeout';
import { owned, ownedDiplomacy } from '../helpers/owned-state';


/**
 * #1934: the world turn hands the city-states' turn its own working state (`ownsInput`), so the turn skips its
 * whole-state copy. Working in place must give exactly what the copying turn gives, including the one comparison the
 * turn makes with the state it started from: a vassal joins a war its overlord entered during the turn.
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
  return foundCityInState(state, settlerId, new EventBus()).state;
}

/** The player is the overlord of ai-1, and a city-state coalition against the player declares war this turn. */
function overlordAttackedByCoalition(): { state: GameState; memberId: string } {
  let state = createNewGame(undefined, '1934-minor-civ-owns-input', 'small');
  state = foundCapital(foundCapital(state, 'player'), 'ai-1');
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

describe('city-states\' turn on an owned state (#1934)', () => {
  it('drags the vassal into its overlord\'s new war exactly as the copying turn does', () => {
    const { state, memberId } = overlordAttackedByCoalition();
    const copying = recordingBus();
    const owning = recordingBus();

    const input = structuredClone(state);
    const copied = processMinorCivTurn(input, copying.bus);
    const owned = processMinorCivTurn(structuredClone(state), owning.bus, { ownsInput: true });

    expect(copied.civilizations.player!.diplomacy.atWarWith).toContain(memberId);
    expect(copied.civilizations['ai-1']!.diplomacy.atWarWith).toContain(memberId);
    expect(copying.emitted).toContainEqual(['diplomacy:vassal-auto-war', { vassalId: 'ai-1', overlordId: 'player', targetCivId: memberId }]);
    assertSimulationEquivalent(owned, copied, 'owned turn');
    expect(owning.emitted).toEqual(copying.emitted);
    assertSimulationEquivalent(input, state, 'the copying turn leaves its input alone');
  });

  // 9.8 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  // 10.7 s in a loaded full-suite profile; budget from scripts/test-budget.mjs (#2085).
  it('plays a city-state world the same over many rounds', () => {
    let state = createNewGame({ civType: 'rome', mapSize: 'medium', opponentCount: 2, gameTitle: 'Owned minor turn', seed: '1934-minor-civ-rounds' });
    for (let round = 0; round < 30; round += 1) {
      const copying = recordingBus();
      const owning = recordingBus();
      const copied = processMinorCivTurn(structuredClone(state), copying.bus);
      const owned = processMinorCivTurn(structuredClone(state), owning.bus, { ownsInput: true });
      assertSimulationEquivalent(owned, copied, `round ${round}`);
      expect(owning.emitted).toEqual(copying.emitted);
      state = processTurn(state, new EventBus());
    }
  }, simTimeout(5_360));
});

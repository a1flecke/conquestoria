import { fixtureValue } from '../helpers/fixture-value';
import { describe, expect, it } from 'vitest';
import { EventBus, announced } from '@/kernel/event-bus';
import { runCompletedRound } from '@/engine/turn/completed-round-orchestrator';
import { processTurn } from '@/engine/turn/turn-manager';
import { acceptDiplomaticRequest, applyDiplomaticAction } from '@/domain/diplomacy/diplomacy.commands';
import { checkDominationVictory } from '@/domain/victory/victory.queries';
import { withoutOwnedAssets } from '../systems/helpers/civilization-liveness-fixture';
import { makeVassalageFixture } from '../systems/helpers/vassalage-fixture';

function candidateState() {
  const bus = new EventBus();
  const pending = announced(bus, applyDiplomaticAction(makeVassalageFixture(), 'vassal', 'overlord', 'offer_vassalage')).state;
  return withoutOwnedAssets(
    announced(bus, acceptDiplomaticRequest(pending, 'overlord', fixtureValue(pending.pendingDiplomacyRequests![0]).id)).state,
    'third',
  );
}

describe('domination completed-round boundary', () => {
  it('checks victory only after later completed-round phases retain the candidate condition', () => {
    const bus = new EventBus();
    const startEvents: number[] = [];
    bus.on('turn:start', event => startEvents.push(event.turn));
    const initial = candidateState();

    const result = runCompletedRound(initial, bus, {
      improvements: current => {
        expect(checkDominationVictory(current)).toBe('overlord');
        return current;
      },
      majors: (current, eventBus) => announced(eventBus, applyDiplomaticAction(current, 'overlord', 'vassal', 'release_vassal')).state,
      world: current => processTurn(current, bus),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw result.error;
    expect(result.state.gameOver).toBe(false);
    expect(startEvents).toEqual([initial.turn + 1]);
    expect(result.state.turn).toBe(startEvents[0]);
  });

  it('marks a stable final candidate before the next turn:start event', () => {
    const bus = new EventBus();
    const startEvents: number[] = [];
    bus.on('turn:start', event => startEvents.push(event.turn));
    const initial = candidateState();

    const result = processTurn(initial, bus);

    expect(result).toMatchObject({
      gameOver: true,
      winner: 'overlord',
      gameOverReason: 'domination',
      turn: initial.turn + 1,
    });
    expect(startEvents).toEqual([result.turn]);
  });
});

import { describe, expect, it } from 'vitest';
import { EventBus } from '@/kernel/event-bus';
import { registerGrandContestPresentation } from '@/application/presentation/register-grand-contest-presentation';
import { makePresentationContext } from '../../helpers/presentation-context';
import { createContestGame, majorIds } from '../../helpers/grand-contest-fixture';

describe('Grand Contest presentation (#1693)', () => {
  function setup(currentPlayer: (ids: string[]) => string) {
    const state = createContestGame('grand-contest-registrar');
    const ids = majorIds(state);
    state.currentPlayer = currentPlayer(ids);
    for (const id of ids) state.civilizations[id] = { ...state.civilizations[id]!, isHuman: id === state.currentPlayer };
    const ctx = makePresentationContext({ state });
    const bus = new EventBus();
    const dispose = registerGrandContestPresentation(bus, ctx);
    return { ids, ctx, bus, dispose };
  }

  it('opened and closing-soon notify every living major', () => {
    const { ids, ctx, bus } = setup(ids => ids[0]!);
    bus.emit('grand-contest:opened', { contestId: 'grand-exhibition', edition: 1, closesAfterTurn: 20 });
    bus.emit('grand-contest:closing-soon', { contestId: 'grand-exhibition', edition: 1, turnsLeft: 3 });
    expect(ctx.deliver).toHaveBeenCalledTimes(ids.length * 2);
  });

  it('a close queues the medal ceremony for the human seat that won, and not for one that did not', () => {
    const won = setup(ids => ids[0]!);
    won.bus.emit('grand-contest:closed', {
      contestId: 'grand-exhibition', edition: 1, results: [{ civId: won.ids[0]!, medal: 'silver', champion: false }],
    });
    expect(won.ctx.ceremonies.enqueueGrandContestMedal).toHaveBeenCalledTimes(1);
    expect(won.ctx.deliver).toHaveBeenCalledWith(won.ids[0], 'You earned Silver in the Grand Exhibition.', 'success');

    const lost = setup(ids => ids[1]!);
    lost.bus.emit('grand-contest:closed', {
      contestId: 'grand-exhibition', edition: 1, results: [{ civId: lost.ids[0]!, medal: 'silver', champion: false }],
    });
    expect(lost.ctx.ceremonies.enqueueGrandContestMedal).not.toHaveBeenCalled();
  });

  it("a fading prize is delivered to the winner's seat only (#2045)", () => {
    const { ids, ctx, bus } = setup(ids => ids[1]!);
    bus.emit('grand-contest:prize-faded', { civId: ids[0]!, contestId: 'grand-exhibition', edition: 1, strength: 0.5 });
    expect(ctx.deliver).toHaveBeenCalledTimes(1);
    expect(ctx.deliver).toHaveBeenCalledWith(ids[0], expect.stringContaining('half strength'), 'info');
  });

  it('disposing removes every subscription this registrar added', () => {
    const { ctx, bus, dispose } = setup(ids => ids[0]!);
    dispose();
    bus.emit('grand-contest:opened', { contestId: 'grand-exhibition', edition: 1, closesAfterTurn: 20 });
    bus.emit('grand-contest:closing-soon', { contestId: 'grand-exhibition', edition: 1, turnsLeft: 3 });
    bus.emit('grand-contest:closed', { contestId: 'grand-exhibition', edition: 1, results: [] });
    bus.emit('grand-contest:prize-faded', { civId: 'player', contestId: 'grand-exhibition', edition: 1, strength: 0 });
    expect(ctx.deliver).not.toHaveBeenCalled();
  });
});
